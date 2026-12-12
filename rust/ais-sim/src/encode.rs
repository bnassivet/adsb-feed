//! AIVDM encoding: bit packing, six-bit armouring, fragmenting, checksum.
//!
//! The inverse of `adsb_data_engine::ais_parser`, which the tests use to
//! round-trip every message type emitted here.

/// Longest payload a single sentence carries. 60 characters keeps the whole
/// sentence under NMEA's 82-character limit.
pub const MAX_PAYLOAD_CHARS: usize = 60;

/// Accumulates fields MSB first, as AIS transmits them.
#[derive(Debug, Default, Clone)]
pub struct BitWriter {
    bits: Vec<u8>,
}

impl BitWriter {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn len(&self) -> usize {
        self.bits.len()
    }

    pub fn is_empty(&self) -> bool {
        self.bits.is_empty()
    }

    /// Unsigned field of `len` bits; higher bits of `value` are dropped.
    pub fn u(&mut self, len: usize, value: u64) -> &mut Self {
        for shift in (0..len).rev() {
            self.bits.push(((value >> shift) & 1) as u8);
        }
        self
    }

    /// Two's-complement field of `len` bits.
    pub fn i(&mut self, len: usize, value: i64) -> &mut Self {
        let mask = if len >= 64 {
            u64::MAX
        } else {
            (1u64 << len) - 1
        };
        self.u(len, (value as u64) & mask)
    }

    pub fn flag(&mut self, value: bool) -> &mut Self {
        self.u(1, u64::from(value))
    }

    /// Six-bit ASCII text padded with `@` to `chars` characters. Lowercase is
    /// upper-cased; characters outside the AIS set become `?`.
    pub fn text(&mut self, chars: usize, value: &str) -> &mut Self {
        let mut it = value.chars().map(|c| c.to_ascii_uppercase());
        for _ in 0..chars {
            let c = it.next().unwrap_or('@');
            let code = c as u32;
            let six = match code {
                64..=95 => code - 64,
                32..=63 => code,
                _ => '?' as u32,
            };
            self.u(6, u64::from(six));
        }
        self
    }

    /// Armoured payload and the number of fill bits added to reach a multiple of 6.
    pub fn armour(&self) -> (String, u8) {
        let fill = (6 - self.bits.len() % 6) % 6;
        let mut padded = self.bits.clone();
        padded.extend(std::iter::repeat_n(0, fill));
        let payload = padded
            .chunks(6)
            .map(|c| {
                let v = c.iter().fold(0u8, |acc, b| (acc << 1) | b);
                let code = if v < 40 { v + 48 } else { v + 56 };
                code as char
            })
            .collect();
        (payload, fill as u8)
    }
}

/// XOR of the bytes between `!` and `*`.
pub fn checksum(body: &str) -> u8 {
    body.bytes().fold(0, |acc, b| acc ^ b)
}

/// Wraps a payload into one or more `!AIVDM` sentences. `seq_id` is used only
/// when the payload needs several fragments; the fill bits go on the last one.
pub fn sentences(bits: &BitWriter, seq_id: u8, channel: char) -> Vec<String> {
    let (payload, fill) = bits.armour();
    let chunks: Vec<&str> = payload
        .as_bytes()
        .chunks(MAX_PAYLOAD_CHARS)
        .map(|c| std::str::from_utf8(c).expect("armoured payload is ASCII"))
        .collect();
    let count = chunks.len();
    chunks
        .iter()
        .enumerate()
        .map(|(i, chunk)| {
            let seq = if count > 1 {
                seq_id.to_string()
            } else {
                String::new()
            };
            let f = if i + 1 == count { fill } else { 0 };
            let body = format!("AIVDM,{count},{},{seq},{channel},{chunk},{f}", i + 1);
            format!("!{body}*{:02X}", checksum(&body))
        })
        .collect()
}

/// What a position report carries. Units as transmitted, not raw fields.
#[derive(Debug, Clone, PartialEq)]
pub struct PositionReport {
    pub mmsi: u32,
    pub nav_status: u8,
    pub rot_deg_min: f64,
    pub sog_kn: f64,
    pub lat: f64,
    pub lon: f64,
    pub cog_deg: f64,
    /// `None` encodes 511, "not available".
    pub heading_deg: Option<u16>,
    pub utc_second: u8,
}

/// What static reports carry.
#[derive(Debug, Clone, PartialEq, Default)]
pub struct StaticReport {
    pub mmsi: u32,
    pub imo: u32,
    pub callsign: String,
    pub name: String,
    pub ship_type: u8,
    pub to_bow_m: u16,
    pub to_stern_m: u16,
    pub to_port_m: u16,
    pub to_starboard_m: u16,
    pub draught_m: f64,
    pub destination: String,
}

fn rot_raw(deg_min: f64) -> i64 {
    if deg_min == 0.0 {
        return 0;
    }
    let v = (4.733 * deg_min.abs().sqrt()).round().min(126.0) as i64;
    if deg_min < 0.0 { -v } else { v }
}

fn sog_raw(kn: f64) -> u64 {
    ((kn * 10.0).round() as u64).min(1022)
}

fn cog_raw(deg: f64) -> u64 {
    ((deg.rem_euclid(360.0) * 10.0).round() as u64) % 3600
}

fn latlon(lat: f64, lon: f64) -> (i64, i64) {
    (
        (lat * 600_000.0).round() as i64,
        (lon * 600_000.0).round() as i64,
    )
}

/// Type 1, Class A scheduled position report. 168 bits.
pub fn type1(r: &PositionReport) -> BitWriter {
    let (lat, lon) = latlon(r.lat, r.lon);
    let mut w = BitWriter::new();
    w.u(6, 1)
        .u(2, 0)
        .u(30, u64::from(r.mmsi))
        .u(4, u64::from(r.nav_status))
        .i(8, rot_raw(r.rot_deg_min))
        .u(10, sog_raw(r.sog_kn))
        .flag(true)
        .i(28, lon)
        .i(27, lat)
        .u(12, cog_raw(r.cog_deg))
        .u(9, u64::from(r.heading_deg.unwrap_or(511)))
        .u(6, u64::from(r.utc_second))
        .u(2, 0) // manoeuvre indicator
        .u(3, 0) // spare
        .flag(false) // RAIM
        .u(19, 0); // radio status
    w
}

/// Type 5, Class A static and voyage data. 426 bits: always two sentences.
pub fn type5(s: &StaticReport) -> BitWriter {
    let mut w = BitWriter::new();
    w.u(6, 5)
        .u(2, 0)
        .u(30, u64::from(s.mmsi))
        .u(2, 0) // AIS version
        .u(30, u64::from(s.imo))
        .text(7, &s.callsign)
        .text(20, &s.name)
        .u(8, u64::from(s.ship_type))
        .u(9, u64::from(s.to_bow_m))
        .u(9, u64::from(s.to_stern_m))
        .u(6, u64::from(s.to_port_m))
        .u(6, u64::from(s.to_starboard_m))
        .u(4, 1) // EPFD: GPS
        .u(4, 0) // ETA month: not available
        .u(5, 0)
        .u(5, 24)
        .u(6, 60)
        .u(8, ((s.draught_m * 10.0).round() as u64).min(255))
        .text(20, &s.destination)
        .flag(false) // DTE ready
        .u(1, 0);
    w
}

/// Type 18, Class B CS position report. 168 bits.
pub fn type18(r: &PositionReport) -> BitWriter {
    let (lat, lon) = latlon(r.lat, r.lon);
    let mut w = BitWriter::new();
    w.u(6, 18)
        .u(2, 0)
        .u(30, u64::from(r.mmsi))
        .u(8, 0) // regional reserved
        .u(10, sog_raw(r.sog_kn))
        .flag(false)
        .i(28, lon)
        .i(27, lat)
        .u(12, cog_raw(r.cog_deg))
        .u(9, u64::from(r.heading_deg.unwrap_or(511)))
        .u(6, u64::from(r.utc_second))
        .u(2, 0) // regional reserved
        .flag(true) // CS unit
        .flag(false) // display
        .flag(false) // DSC
        .flag(true) // band
        .flag(false) // message 22
        .flag(false) // assigned
        .flag(false) // RAIM
        .u(20, 0); // radio status
    w
}

/// Type 24 part A: the name. 160 bits.
pub fn type24a(s: &StaticReport) -> BitWriter {
    let mut w = BitWriter::new();
    w.u(6, 24)
        .u(2, 0)
        .u(30, u64::from(s.mmsi))
        .u(2, 0)
        .text(20, &s.name);
    w
}

/// Type 24 part B: type, call sign, dimensions. 168 bits.
pub fn type24b(s: &StaticReport) -> BitWriter {
    let mut w = BitWriter::new();
    w.u(6, 24)
        .u(2, 0)
        .u(30, u64::from(s.mmsi))
        .u(2, 1)
        .u(8, u64::from(s.ship_type))
        .text(7, "SIM") // vendor id
        .text(7, &s.callsign)
        .u(9, u64::from(s.to_bow_m))
        .u(9, u64::from(s.to_stern_m))
        .u(6, u64::from(s.to_port_m))
        .u(6, u64::from(s.to_starboard_m))
        .u(6, 0); // spare
    w
}

/// A base station's report (type 4): its clock and its surveyed position.
#[derive(Debug, Clone, PartialEq)]
pub struct BaseStationReport {
    pub mmsi: u32,
    /// UTC, epoch ms; sent to the second.
    pub utc_ms: i64,
    pub lat: f64,
    pub lon: f64,
}

/// Epoch ms to `[year, month, day, hour, minute, second]` UTC, for 1970 on
/// (H. Hinnant's days-to-civil; no date crate in the simulator).
fn civil_utc(utc_ms: i64) -> [u64; 6] {
    let secs = utc_ms.max(0) / 1000;
    let (days, rem) = (secs / 86_400, secs % 86_400);
    let z = days + 719_468;
    let era = z / 146_097;
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + i64::from(month <= 2);
    [year, month, day, rem / 3600, rem % 3600 / 60, rem % 60].map(|v| v as u64)
}

/// Type 4, base station report. 168 bits.
pub fn type4(r: &BaseStationReport) -> BitWriter {
    let [year, month, day, hour, minute, second] = civil_utc(r.utc_ms);
    let (lat, lon) = latlon(r.lat, r.lon);
    let mut w = BitWriter::new();
    w.u(6, 4)
        .u(2, 0)
        .u(30, u64::from(r.mmsi))
        .u(14, year)
        .u(4, month)
        .u(5, day)
        .u(5, hour)
        .u(6, minute)
        .u(6, second)
        .flag(true) // accuracy: surveyed
        .i(28, lon)
        .i(27, lat)
        .u(4, 7) // EPFD: surveyed
        .u(10, 0) // spare
        .flag(false) // RAIM
        .u(19, 0); // radio status
    w
}

/// What a SAR aircraft reports (type 9).
#[derive(Debug, Clone, PartialEq)]
pub struct SarReport {
    pub mmsi: u32,
    pub altitude_m: u16,
    /// Whole knots on the air.
    pub sog_kn: f64,
    pub lat: f64,
    pub lon: f64,
    pub cog_deg: f64,
    pub utc_second: u8,
}

/// Type 9, standard SAR aircraft position report. 168 bits.
pub fn type9(r: &SarReport) -> BitWriter {
    let (lat, lon) = latlon(r.lat, r.lon);
    let mut w = BitWriter::new();
    w.u(6, 9)
        .u(2, 0)
        .u(30, u64::from(r.mmsi))
        .u(12, u64::from(r.altitude_m.min(4094)))
        .u(10, (r.sog_kn.round() as u64).min(1022))
        .flag(true)
        .i(28, lon)
        .i(27, lat)
        .u(12, cog_raw(r.cog_deg))
        .u(6, u64::from(r.utc_second))
        .u(8, 0) // regional reserved
        .flag(false) // DTE
        .u(3, 0) // spare
        .flag(false) // assigned
        .flag(false) // RAIM
        .u(20, 0); // radio status
    w
}

/// What an aid to navigation reports (type 21).
#[derive(Debug, Clone, PartialEq, Default)]
pub struct AtonReport {
    pub mmsi: u32,
    /// 0-31: 20-23 cardinal marks, 24/25 lateral, 28 isolated danger...
    pub aid_type: u8,
    /// Up to 34 characters: 20 in the name, the rest in the name extension.
    pub name: String,
    pub lat: f64,
    pub lon: f64,
    pub length_m: u16,
    pub beam_m: u16,
    pub utc_second: u8,
    pub off_position: bool,
    pub virtual_aid: bool,
}

/// Type 21, aid-to-navigation report: 272 bits, plus the name extension.
pub fn type21(r: &AtonReport) -> BitWriter {
    let (lat, lon) = latlon(r.lat, r.lon);
    let name: String = r.name.chars().take(34).collect();
    let (head, ext) = name.split_at(name.len().min(20));
    let mut w = BitWriter::new();
    w.u(6, 21)
        .u(2, 0)
        .u(30, u64::from(r.mmsi))
        .u(5, u64::from(r.aid_type & 31))
        .text(20, head)
        .flag(false) // accuracy
        .i(28, lon)
        .i(27, lat)
        .u(9, u64::from(r.length_m / 2))
        .u(9, u64::from(r.length_m - r.length_m / 2))
        .u(6, u64::from(r.beam_m / 2))
        .u(6, u64::from(r.beam_m - r.beam_m / 2))
        .u(4, 1) // EPFD: GPS
        .u(6, u64::from(r.utc_second))
        .flag(r.off_position)
        .u(8, 0) // regional reserved
        .flag(false) // RAIM
        .flag(r.virtual_aid)
        .flag(false) // assigned
        .u(1, 0); // spare
    if !ext.is_empty() {
        w.text(ext.len(), ext);
    }
    w
}

/// Type 14, safety-related broadcast: free text, up to 161 characters.
pub fn type14(mmsi: u32, text: &str) -> BitWriter {
    let text: String = text.chars().take(161).collect();
    let mut w = BitWriter::new();
    w.u(6, 14).u(2, 0).u(30, u64::from(mmsi)).u(2, 0);
    w.text(text.len(), &text);
    w
}

/// Type 8, binary broadcast: an application id (DAC/FI) and its payload.
pub fn type8(mmsi: u32, dac: u16, fi: u8, payload: &[u8]) -> BitWriter {
    let mut w = BitWriter::new();
    w.u(6, 8)
        .u(2, 0)
        .u(30, u64::from(mmsi))
        .u(2, 0)
        .u(10, u64::from(dac))
        .u(6, u64::from(fi));
    for &b in payload {
        w.u(8, u64::from(b));
    }
    w
}

/// Type 27, long-range position report (satellite reception). 96 bits.
pub fn type27(
    mmsi: u32,
    nav_status: u8,
    lat: f64,
    lon: f64,
    sog_kn: f64,
    cog_deg: f64,
) -> BitWriter {
    let mut w = BitWriter::new();
    w.u(6, 27)
        .u(2, 3)
        .u(30, u64::from(mmsi))
        .flag(false) // accuracy
        .flag(false) // RAIM
        .u(4, u64::from(nav_status))
        .i(18, (lon * 600.0).round() as i64)
        .i(17, (lat * 600.0).round() as i64)
        .u(6, (sog_kn.round() as u64).min(62))
        .u(9, (cog_deg.rem_euclid(360.0).round() as u64) % 360)
        .flag(false) // GNSS position status: current
        .u(1, 0);
    w
}

#[cfg(test)]
mod tests {
    use super::*;
    use adsb_data_engine::ais_parser::{AisAssembler, AisMessage, VesselClass};

    fn decode(lines: &[String]) -> Vec<AisMessage> {
        let mut a = AisAssembler::default();
        lines
            .iter()
            .flat_map(|l| a.push("sim", l, 0).unwrap_or_else(|e| panic!("{l}: {e}")))
            .collect()
    }

    fn report() -> PositionReport {
        PositionReport {
            mmsi: 227_000_001,
            nav_status: 0,
            rot_deg_min: -10.0,
            sog_kn: 14.5,
            lat: 46.512_345,
            lon: -2.654_321,
            cog_deg: 320.4,
            heading_deg: Some(321),
            utc_second: 42,
        }
    }

    fn statics() -> StaticReport {
        StaticReport {
            mmsi: 227_000_001,
            imo: 9_876_543,
            callsign: "FSIM1".into(),
            name: "Sim Atlantique".into(),
            ship_type: 70,
            to_bow_m: 150,
            to_stern_m: 30,
            to_port_m: 14,
            to_starboard_m: 14,
            draught_m: 9.4,
            destination: "SIM PORT".into(),
        }
    }

    #[test]
    fn armour_is_the_inverse_of_the_decoders_table() {
        let mut w = BitWriter::new();
        for v in 0..64u64 {
            w.u(6, v);
        }
        let (p, fill) = w.armour();
        assert_eq!(fill, 0);
        assert!(p.starts_with("0123456789:;<=>?@ABCDEFGHIJKLMNOPQRSTUVW`abcdefghijklmnopqrstuvw"));
    }

    #[test]
    fn sentence_has_a_valid_checksum_and_no_seq_when_single() {
        let s = sentences(&type1(&report()), 3, 'A');
        assert_eq!(s.len(), 1);
        assert!(s[0].starts_with("!AIVDM,1,1,,A,"));
        assert!(s[0].len() <= 82);
        adsb_data_engine::ais_parser::validate_sentence(&s[0]).unwrap();
    }

    #[test]
    fn type1_round_trips() {
        let msgs = decode(&sentences(&type1(&report()), 0, 'A'));
        let AisMessage::Position(p) = &msgs[0] else {
            panic!("{msgs:?}")
        };
        assert_eq!(p.msg_type, 1);
        assert_eq!(p.mmsi, 227_000_001);
        assert_eq!(p.class, Some(VesselClass::A));
        assert_eq!(p.nav_status, Some(0));
        assert_eq!(p.sog_kn, Some(14.5));
        assert!((p.latitude.unwrap() - 46.512_345).abs() < 1e-5);
        assert!((p.longitude.unwrap() + 2.654_321).abs() < 1e-5);
        assert_eq!(p.cog_deg, Some(320.4));
        assert_eq!(p.heading_deg, Some(321));
        assert_eq!(p.utc_second, Some(42));
        assert!((p.rot_deg_min.unwrap() + 10.0).abs() < 1.0);
    }

    #[test]
    fn type5_is_two_fragments_and_round_trips() {
        let lines = sentences(&type5(&statics()), 7, 'B');
        assert_eq!(lines.len(), 2);
        assert!(lines[0].starts_with("!AIVDM,2,1,7,B,"));
        assert!(lines[1].starts_with("!AIVDM,2,2,7,B,"));
        let msgs = decode(&lines);
        let AisMessage::Static(s) = &msgs[0] else {
            panic!("{msgs:?}")
        };
        assert_eq!(s.msg_type, 5);
        assert_eq!(s.imo, Some(9_876_543));
        assert_eq!(s.callsign.as_deref(), Some("FSIM1"));
        assert_eq!(s.name.as_deref(), Some("SIM ATLANTIQUE"));
        assert_eq!(s.ship_type, Some(70));
        assert_eq!(s.length_m(), Some(180));
        assert_eq!(s.beam_m(), Some(28));
        assert_eq!(s.draught_m, Some(9.4));
        assert_eq!(s.destination.as_deref(), Some("SIM PORT"));
        assert_eq!(s.eta, None);
    }

    #[test]
    fn type18_round_trips_with_unavailable_heading() {
        let r = PositionReport {
            heading_deg: None,
            ..report()
        };
        let msgs = decode(&sentences(&type18(&r), 0, 'A'));
        let AisMessage::Position(p) = &msgs[0] else {
            panic!("{msgs:?}")
        };
        assert_eq!(p.msg_type, 18);
        assert_eq!(p.class, Some(VesselClass::B));
        assert_eq!(p.heading_deg, None);
        assert_eq!(p.sog_kn, Some(14.5));
    }

    #[test]
    fn type24_parts_round_trip() {
        let a = decode(&sentences(&type24a(&statics()), 0, 'A'));
        let AisMessage::Static(sa) = &a[0] else {
            panic!()
        };
        assert_eq!(sa.name.as_deref(), Some("SIM ATLANTIQUE"));
        let b = decode(&sentences(&type24b(&statics()), 0, 'A'));
        let AisMessage::Static(sb) = &b[0] else {
            panic!()
        };
        assert_eq!(sb.callsign.as_deref(), Some("FSIM1"));
        assert_eq!(sb.ship_type, Some(70));
        assert_eq!(sb.length_m(), Some(180));
    }

    fn one(bits: &BitWriter) -> AisMessage {
        let mut out = decode(&sentences(bits, 3, 'A'));
        assert_eq!(out.len(), 1);
        out.remove(0)
    }

    fn close(a: Option<f64>, b: f64) -> bool {
        a.is_some_and(|a| (a - b).abs() < 1e-4)
    }

    #[test]
    fn civil_dates_cover_leap_days_and_the_epoch() {
        assert_eq!(civil_utc(0), [1970, 1, 1, 0, 0, 0]);
        // 2024-02-29 23:59:59 UTC.
        assert_eq!(civil_utc(1_709_251_199_000), [2024, 2, 29, 23, 59, 59]);
    }

    #[test]
    fn type4_round_trips() {
        // 2026-12-12 10:20:30 UTC.
        let utc_ms = 1_796_984_430_000;
        let m = one(&type4(&BaseStationReport {
            mmsi: 2_275_000,
            utc_ms,
            lat: 46.5,
            lon: -2.25,
        }));
        let AisMessage::BaseStation(b) = m else {
            panic!("{m:?}")
        };
        assert_eq!(
            (b.msg_type, b.mmsi, b.utc_ms, b.epfd),
            (4, 2_275_000, Some(utc_ms), Some(7))
        );
        assert!(close(b.latitude, 46.5) && close(b.longitude, -2.25));
    }

    #[test]
    fn type9_round_trips() {
        let r = SarReport {
            mmsi: 111_227_001,
            altitude_m: 450,
            sog_kn: 98.4,
            lat: 46.6,
            lon: -2.4,
            cog_deg: 135.0,
            utc_second: 7,
        };
        let AisMessage::SarAircraft(s) = one(&type9(&r)) else {
            panic!()
        };
        assert_eq!(
            (s.mmsi, s.altitude_m, s.sog_kn, s.utc_second),
            (111_227_001, Some(450), Some(98.0), Some(7))
        );
        assert!(close(s.cog_deg, 135.0) && close(s.latitude, 46.6) && close(s.longitude, -2.4));
    }

    #[test]
    fn type21_round_trips_with_a_long_name_and_flags() {
        let r = AtonReport {
            mmsi: 992_271_001,
            aid_type: 20,
            name: "SIM CARDINAL NORTH OF THE BANK".into(),
            lat: 46.7,
            lon: -2.5,
            length_m: 5,
            beam_m: 3,
            utc_second: 60,
            off_position: true,
            virtual_aid: true,
        };
        let AisMessage::AidToNavigation(a) = one(&type21(&r)) else {
            panic!()
        };
        assert_eq!((a.mmsi, a.aid_type), (992_271_001, 20));
        assert_eq!(a.name.as_deref(), Some("SIM CARDINAL NORTH OF THE BANK"));
        assert!(a.off_position && a.virtual_aid);
        assert_eq!(
            (a.to_bow_m, a.to_stern_m, a.to_port_m, a.to_starboard_m),
            (Some(2), Some(3), Some(1), Some(2))
        );
        assert!(close(a.latitude, 46.7) && close(a.longitude, -2.5));
        // A short name has no extension and still decodes.
        let short = AtonReport {
            name: "SIM BUOY".into(),
            ..r
        };
        let AisMessage::AidToNavigation(a) = one(&type21(&short)) else {
            panic!()
        };
        assert_eq!(a.name.as_deref(), Some("SIM BUOY"));
    }

    #[test]
    fn type14_round_trips() {
        let AisMessage::SafetyText(t) = one(&type14(2_275_000, "SECURITE SIM EXERCISE")) else {
            panic!()
        };
        assert_eq!((t.msg_type, t.mmsi, t.dest_mmsi), (14, 2_275_000, None));
        assert_eq!(t.text.as_deref(), Some("SECURITE SIM EXERCISE"));
    }

    #[test]
    fn type8_round_trips() {
        let AisMessage::Binary(b) = one(&type8(2_275_000, 1, 31, &[0xAB, 0xCD, 0xEF])) else {
            panic!()
        };
        assert_eq!((b.msg_type, b.dac, b.fi), (8, Some(1), Some(31)));
        assert!(b.payload_hex.starts_with("abcdef"), "{}", b.payload_hex);
    }

    #[test]
    fn type27_round_trips_without_a_class() {
        let AisMessage::Position(p) = one(&type27(227_000_009, 0, 46.25, -3.5, 12.0, 270.0)) else {
            panic!()
        };
        assert_eq!((p.msg_type, p.class, p.nav_status), (27, None, Some(0)));
        assert_eq!((p.sog_kn, p.cog_deg), (Some(12.0), Some(270.0)));
        assert!(close(p.latitude, 46.25) && close(p.longitude, -3.5));
    }
}
