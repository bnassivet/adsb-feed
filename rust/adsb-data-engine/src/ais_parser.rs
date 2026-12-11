//! AIS (maritime Automatic Identification System) NMEA decoder.
//!
//! A decoder such as AIS-catcher turns the VHF signal into NMEA 0183
//! sentences: `!AIVDM,<count>,<number>,<seq>,<channel>,<payload>,<fill>*<cs>`.
//! The payload is a bit string armoured six bits per character. This module
//! checks the sentence, reassembles multi-fragment messages and decodes the
//! types a vessel picture needs:
//!
//! | Type    | What                                    |
//! |---------|-----------------------------------------|
//! | 1, 2, 3 | Class A position report                 |
//! | 5       | Class A static and voyage data (2 parts)|
//! | 18      | Class B position report                 |
//! | 19      | Class B extended position (+ static)    |
//! | 24      | Class B static data, part A or B        |
//!
//! Every other type decodes to [`AisMessage::Other`], so a caller can count it.
//! Pure and std-only, like [`crate::sbs_parser`]: the connector uses
//! [`validate_sentence`], the recorder and the desktop the [`AisAssembler`].

use serde::{Deserialize, Serialize};
use std::collections::HashMap;

/// Why a line was not decoded.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum AisError {
    #[error("not an AIVDM/AIVDO sentence")]
    NotAis,
    #[error("malformed sentence: {0}")]
    Malformed(&'static str),
    #[error("checksum mismatch: sentence says {expected:02X}, computed {actual:02X}")]
    Checksum { expected: u8, actual: u8 },
    #[error("invalid payload character {0:?}")]
    BadPayloadChar(char),
    #[error("payload too short for message type {0}")]
    TooShort(u8),
}

/// One NMEA sentence, checked but not decoded.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NmeaSentence {
    /// `AIVDM` (received from others) or `AIVDO` (own vessel).
    pub kind: String,
    pub fragment_count: u8,
    pub fragment_number: u8,
    /// Ties the fragments of one message together; empty on single ones.
    pub sequence_id: Option<u8>,
    /// Radio channel, `A` (161.975 MHz) or `B` (162.025 MHz). Some decoders
    /// write `1`/`2`; kept as given.
    pub channel: Option<char>,
    pub payload: String,
    pub fill_bits: u8,
}

/// Vessel equipment class: A for SOLAS ships, B for smaller craft.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum VesselClass {
    A,
    B,
}

impl VesselClass {
    pub fn as_str(&self) -> &'static str {
        match self {
            VesselClass::A => "A",
            VesselClass::B => "B",
        }
    }
}

/// A position report (types 1, 2, 3, 18, 19). `None` = "not available".
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AisPosition {
    pub msg_type: u8,
    pub mmsi: u32,
    pub class: VesselClass,
    /// Navigational status (Class A only): 0 under way using engine,
    /// 1 at anchor, 5 moored, 15 undefined...
    pub nav_status: Option<u8>,
    /// Rate of turn in degrees per minute (Class A only).
    pub rot_deg_min: Option<f64>,
    pub sog_kn: Option<f64>,
    pub position_accuracy: bool,
    pub latitude: Option<f64>,
    pub longitude: Option<f64>,
    pub cog_deg: Option<f64>,
    pub heading_deg: Option<u16>,
    /// UTC second of the report (0-59); `None` for 60-63.
    pub utc_second: Option<u8>,
}

/// Static and voyage data (types 5, 19, 24). Fields a message does not carry
/// are `None`: a type 24 part A carries only the name.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct AisStatic {
    pub msg_type: u8,
    pub mmsi: u32,
    pub class: Option<VesselClass>,
    pub imo: Option<u32>,
    pub callsign: Option<String>,
    pub name: Option<String>,
    pub ship_type: Option<u8>,
    pub to_bow_m: Option<u16>,
    pub to_stern_m: Option<u16>,
    pub to_port_m: Option<u16>,
    pub to_starboard_m: Option<u16>,
    pub draught_m: Option<f64>,
    pub destination: Option<String>,
    /// Estimated time of arrival as sent, `MM-DD HH:MM` UTC, no year.
    pub eta: Option<String>,
}

impl AisStatic {
    /// Overall length, when both bow and stern distances are known.
    pub fn length_m(&self) -> Option<u16> {
        Some(self.to_bow_m? + self.to_stern_m?)
    }

    /// Overall beam, when both side distances are known.
    pub fn beam_m(&self) -> Option<u16> {
        Some(self.to_port_m? + self.to_starboard_m?)
    }
}

/// A decoded AIS message.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub enum AisMessage {
    Position(AisPosition),
    Static(AisStatic),
    /// A type this module does not decode (base stations, safety text...).
    Other {
        msg_type: u8,
        mmsi: u32,
    },
}

impl AisMessage {
    pub fn mmsi(&self) -> u32 {
        match self {
            AisMessage::Position(p) => p.mmsi,
            AisMessage::Static(s) => s.mmsi,
            AisMessage::Other { mmsi, .. } => *mmsi,
        }
    }

    pub fn msg_type(&self) -> u8 {
        match self {
            AisMessage::Position(p) => p.msg_type,
            AisMessage::Static(s) => s.msg_type,
            AisMessage::Other { msg_type, .. } => *msg_type,
        }
    }
}

/// NMEA checksum: XOR of every byte between the leading `!`/`$` and `*`.
pub fn nmea_checksum(body: &str) -> u8 {
    body.bytes().fold(0, |acc, b| acc ^ b)
}

/// Drops an NMEA 4.0 tag block (`\s:rx1,c:1700000000*5B\`) some decoders
/// prefix, and surrounding whitespace.
fn strip_tag_block(line: &str) -> &str {
    let line = line.trim();
    if let Some(rest) = line.strip_prefix('\\')
        && let Some(end) = rest.find('\\')
    {
        return rest[end + 1..].trim();
    }
    line
}

/// Checks a line is a well-formed AIVDM/AIVDO sentence with a correct
/// checksum, without decoding the payload. What the connector forwards.
pub fn validate_sentence(line: &str) -> Result<(), AisError> {
    parse_sentence(line).map(|_| ())
}

/// Splits and checks one sentence.
pub fn parse_sentence(line: &str) -> Result<NmeaSentence, AisError> {
    let line = strip_tag_block(line);
    let body_and_cs = line
        .strip_prefix('!')
        .or_else(|| line.strip_prefix('$'))
        .ok_or(AisError::NotAis)?;
    let (body, cs) = body_and_cs
        .rsplit_once('*')
        .ok_or(AisError::Malformed("no checksum"))?;
    let kind = body.get(..5).ok_or(AisError::NotAis)?;
    if !kind.ends_with("VDM") && !kind.ends_with("VDO") {
        return Err(AisError::NotAis);
    }
    let expected = u8::from_str_radix(cs.get(..2).unwrap_or(cs), 16)
        .map_err(|_| AisError::Malformed("checksum is not hex"))?;
    let actual = nmea_checksum(body);
    if expected != actual {
        return Err(AisError::Checksum { expected, actual });
    }

    let fields: Vec<&str> = body.split(',').collect();
    if fields.len() != 7 {
        return Err(AisError::Malformed("expected 7 fields"));
    }
    let num = |s: &str, what: &'static str| s.parse::<u8>().map_err(|_| AisError::Malformed(what));
    let fragment_count = num(fields[1], "fragment count")?;
    let fragment_number = num(fields[2], "fragment number")?;
    if fragment_count == 0 || fragment_number == 0 || fragment_number > fragment_count {
        return Err(AisError::Malformed("fragment number out of range"));
    }
    let sequence_id = if fields[3].is_empty() {
        None
    } else {
        Some(num(fields[3], "sequence id")?)
    };
    let fill_bits = if fields[6].is_empty() {
        0
    } else {
        num(fields[6], "fill bits")?
    };
    if fill_bits > 5 {
        return Err(AisError::Malformed("fill bits above 5"));
    }
    Ok(NmeaSentence {
        kind: kind.to_string(),
        fragment_count,
        fragment_number,
        sequence_id,
        channel: fields[4].chars().next(),
        payload: fields[5].to_string(),
        fill_bits,
    })
}

/// De-armours a payload into bits (one `u8` 0/1 per bit), dropping fill.
fn payload_bits(payload: &str, fill_bits: u8) -> Result<Vec<u8>, AisError> {
    let mut bits = Vec::with_capacity(payload.len() * 6);
    for c in payload.chars() {
        let code = c as u32;
        if !(48..=119).contains(&code) || (88..=95).contains(&code) {
            return Err(AisError::BadPayloadChar(c));
        }
        let mut v = code - 48;
        if v > 40 {
            v -= 8;
        }
        for shift in (0..6).rev() {
            bits.push(((v >> shift) & 1) as u8);
        }
    }
    let keep = bits.len().saturating_sub(fill_bits as usize);
    bits.truncate(keep);
    Ok(bits)
}

/// Reads fields from a bit string. Reads past the end are zeros: senders
/// often trim a message's trailing spare bits.
struct Bits<'a>(&'a [u8]);

impl Bits<'_> {
    fn u(&self, start: usize, len: usize) -> u32 {
        (start..start + len).fold(0u32, |acc, i| {
            (acc << 1) | u32::from(*self.0.get(i).unwrap_or(&0))
        })
    }

    fn i(&self, start: usize, len: usize) -> i32 {
        let raw = self.u(start, len);
        if len > 0 && raw >> (len - 1) & 1 == 1 {
            raw as i32 - (1i32 << len)
        } else {
            raw as i32
        }
    }

    fn flag(&self, start: usize) -> bool {
        self.u(start, 1) == 1
    }

    /// Six-bit ASCII text, trailing `@` padding and spaces removed.
    fn text(&self, start: usize, len: usize) -> Option<String> {
        let s: String = (start..start + len)
            .step_by(6)
            .map(|i| {
                let c = self.u(i, 6) as u8;
                (if c < 32 { c + 64 } else { c }) as char
            })
            .collect();
        let s = s.trim_end_matches(['@', ' ']).trim();
        (!s.is_empty()).then(|| s.to_string())
    }

    fn len(&self) -> usize {
        self.0.len()
    }
}

fn lon(raw: i32) -> Option<f64> {
    let v = raw as f64 / 600_000.0;
    (-180.0..=180.0).contains(&v).then_some(v)
}

fn lat(raw: i32) -> Option<f64> {
    let v = raw as f64 / 600_000.0;
    (-90.0..=90.0).contains(&v).then_some(v)
}

fn sog(raw: u32) -> Option<f64> {
    (raw != 1023).then(|| raw as f64 / 10.0)
}

fn cog(raw: u32) -> Option<f64> {
    (raw < 3600).then(|| raw as f64 / 10.0)
}

fn heading(raw: u32) -> Option<u16> {
    (raw < 360).then_some(raw as u16)
}

fn second(raw: u32) -> Option<u8> {
    (raw < 60).then_some(raw as u8)
}

fn nonzero_u16(raw: u32) -> Option<u16> {
    (raw != 0).then_some(raw as u16)
}

/// ROT_AIS → degrees per minute: `sign * (raw / 4.733)^2`. -128 = no data.
fn rot(raw: i32) -> Option<f64> {
    match raw {
        -128 => None,
        r => {
            let v = (r.abs() as f64 / 4.733).powi(2);
            Some(if r < 0 { -v } else { v })
        }
    }
}

fn need(bits: &Bits, n: usize, msg_type: u8) -> Result<(), AisError> {
    if bits.len() < n {
        Err(AisError::TooShort(msg_type))
    } else {
        Ok(())
    }
}

/// Decodes one complete payload (all fragments concatenated). Type 19 yields
/// a position and a static record; everything else one message.
pub fn decode_payload(payload: &str, fill_bits: u8) -> Result<Vec<AisMessage>, AisError> {
    let raw = payload_bits(payload, fill_bits)?;
    let b = Bits(&raw);
    if b.len() < 38 {
        return Err(AisError::TooShort(b.u(0, 6) as u8));
    }
    let msg_type = b.u(0, 6) as u8;
    let mmsi = b.u(8, 30);
    let out = match msg_type {
        1..=3 => {
            need(&b, 149, msg_type)?;
            vec![AisMessage::Position(AisPosition {
                msg_type,
                mmsi,
                class: VesselClass::A,
                nav_status: Some(b.u(38, 4) as u8),
                rot_deg_min: rot(b.i(42, 8)),
                sog_kn: sog(b.u(50, 10)),
                position_accuracy: b.flag(60),
                longitude: lon(b.i(61, 28)),
                latitude: lat(b.i(89, 27)),
                cog_deg: cog(b.u(116, 12)),
                heading_deg: heading(b.u(128, 9)),
                utc_second: second(b.u(137, 6)),
            })]
        }
        5 => {
            need(&b, 420, msg_type)?;
            let (month, day, hour, minute) = (b.u(274, 4), b.u(278, 5), b.u(283, 5), b.u(288, 6));
            let eta = (month != 0 && day != 0 && hour < 24 && minute < 60)
                .then(|| format!("{month:02}-{day:02} {hour:02}:{minute:02}"));
            let draught = b.u(294, 8);
            vec![AisMessage::Static(AisStatic {
                msg_type,
                mmsi,
                class: Some(VesselClass::A),
                imo: (b.u(40, 30) != 0).then(|| b.u(40, 30)),
                callsign: b.text(70, 42),
                name: b.text(112, 120),
                ship_type: (b.u(232, 8) != 0).then(|| b.u(232, 8) as u8),
                to_bow_m: nonzero_u16(b.u(240, 9)),
                to_stern_m: nonzero_u16(b.u(249, 9)),
                to_port_m: nonzero_u16(b.u(258, 6)),
                to_starboard_m: nonzero_u16(b.u(264, 6)),
                draught_m: (draught != 0).then(|| draught as f64 / 10.0),
                destination: b.text(302, 120),
                eta,
            })]
        }
        18 | 19 => {
            need(&b, if msg_type == 18 { 139 } else { 301 }, msg_type)?;
            let position = AisMessage::Position(AisPosition {
                msg_type,
                mmsi,
                class: VesselClass::B,
                nav_status: None,
                rot_deg_min: None,
                sog_kn: sog(b.u(46, 10)),
                position_accuracy: b.flag(56),
                longitude: lon(b.i(57, 28)),
                latitude: lat(b.i(85, 27)),
                cog_deg: cog(b.u(112, 12)),
                heading_deg: heading(b.u(124, 9)),
                utc_second: second(b.u(133, 6)),
            });
            if msg_type == 18 {
                vec![position]
            } else {
                vec![
                    position,
                    AisMessage::Static(AisStatic {
                        msg_type,
                        mmsi,
                        class: Some(VesselClass::B),
                        name: b.text(143, 120),
                        ship_type: (b.u(263, 8) != 0).then(|| b.u(263, 8) as u8),
                        to_bow_m: nonzero_u16(b.u(271, 9)),
                        to_stern_m: nonzero_u16(b.u(280, 9)),
                        to_port_m: nonzero_u16(b.u(289, 6)),
                        to_starboard_m: nonzero_u16(b.u(295, 6)),
                        ..AisStatic::default()
                    }),
                ]
            }
        }
        24 => {
            need(&b, 40, msg_type)?;
            let base = AisStatic {
                msg_type,
                mmsi,
                class: Some(VesselClass::B),
                ..AisStatic::default()
            };
            match b.u(38, 2) {
                0 => {
                    need(&b, 160, msg_type)?;
                    vec![AisMessage::Static(AisStatic {
                        name: b.text(40, 120),
                        ..base
                    })]
                }
                1 => {
                    need(&b, 162, msg_type)?;
                    vec![AisMessage::Static(AisStatic {
                        ship_type: (b.u(40, 8) != 0).then(|| b.u(40, 8) as u8),
                        callsign: b.text(90, 42),
                        to_bow_m: nonzero_u16(b.u(132, 9)),
                        to_stern_m: nonzero_u16(b.u(141, 9)),
                        to_port_m: nonzero_u16(b.u(150, 6)),
                        to_starboard_m: nonzero_u16(b.u(156, 6)),
                        ..base
                    })]
                }
                _ => vec![AisMessage::Other { msg_type, mmsi }],
            }
        }
        _ => vec![AisMessage::Other { msg_type, mmsi }],
    };
    Ok(out)
}

/// Fragments seen so far of one multi-part message.
struct Partial {
    started_ms: i64,
    fragments: Vec<Option<String>>,
    fill_bits: u8,
}

/// Reassembles multi-fragment sentences and decodes complete messages.
///
/// The sequence id only tells fragments apart within one source and one radio
/// channel, so a caller fed by several receivers passes each receiver's id as
/// `source`. Incomplete messages are dropped after `max_age_ms`.
pub struct AisAssembler {
    partial: HashMap<(String, Option<char>, Option<u8>), Partial>,
    max_age_ms: i64,
}

impl Default for AisAssembler {
    fn default() -> Self {
        Self::new(5_000)
    }
}

impl AisAssembler {
    pub fn new(max_age_ms: i64) -> Self {
        Self {
            partial: HashMap::new(),
            max_age_ms,
        }
    }

    /// Messages waiting for more fragments.
    pub fn pending(&self) -> usize {
        self.partial.len()
    }

    /// Feeds one line. `Ok(vec![])` while a message is still incomplete.
    pub fn push(
        &mut self,
        source: &str,
        line: &str,
        now_ms: i64,
    ) -> Result<Vec<AisMessage>, AisError> {
        let max_age = self.max_age_ms;
        self.partial.retain(|_, p| now_ms - p.started_ms <= max_age);

        let s = parse_sentence(line)?;
        if s.fragment_count == 1 {
            return decode_payload(&s.payload, s.fill_bits);
        }
        let key = (source.to_string(), s.channel, s.sequence_id);
        let count = s.fragment_count as usize;
        let entry = self.partial.entry(key.clone()).or_insert_with(|| Partial {
            started_ms: now_ms,
            fragments: vec![None; count],
            fill_bits: 0,
        });
        if entry.fragments.len() != count {
            // Same sequence id reused for a message of another length: restart.
            *entry = Partial {
                started_ms: now_ms,
                fragments: vec![None; count],
                fill_bits: 0,
            };
        }
        let idx = s.fragment_number as usize - 1;
        entry.fragments[idx] = Some(s.payload);
        if s.fragment_number == s.fragment_count {
            entry.fill_bits = s.fill_bits;
        }
        if entry.fragments.iter().all(Option::is_some) {
            let done = self.partial.remove(&key).expect("entry just seen");
            let payload: String = done.fragments.into_iter().flatten().collect();
            return decode_payload(&payload, done.fill_bits);
        }
        Ok(Vec::new())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // Reference sentences from the public AIVDM/AIVDO protocol notes (gpsd)
    // and pyais documentation; expected values cross-checked by a separate
    // decoder.
    const TYPE1: &str = "!AIVDM,1,1,,B,177KQJ5000G?tO`K>RA1wUbN0TKH,0*5C";
    const TYPE5_1: &str =
        "!AIVDM,2,1,1,A,55?MbV02;H;s<HtKR20EHE:0@T4@Dn2222222216L961O5Gf0NSQEp6ClRp8,0*1C";
    const TYPE5_2: &str = "!AIVDM,2,2,1,A,88888888880,2*25";
    const TYPE18: &str = "!AIVDM,1,1,,A,B52K>;h00Fc>jpUlNV@ikwpUoP06,0*4C";
    const TYPE24A: &str = "!AIVDM,1,1,,A,H42O55i18tMET00000000000000,2*6D";
    const TYPE24B: &str = "!AIVDM,1,1,,A,H42O55lti4hhhilD3nink000?050,0*40";

    fn one(line: &str) -> AisMessage {
        let mut a = AisAssembler::default();
        let mut v = a.push("rx", line, 0).unwrap();
        assert_eq!(v.len(), 1, "{line}");
        v.remove(0)
    }

    fn close(a: f64, b: f64) -> bool {
        (a - b).abs() < 1e-5
    }

    #[test]
    fn parses_sentence_fields() {
        let s = parse_sentence(TYPE5_1).unwrap();
        assert_eq!(s.kind, "AIVDM");
        assert_eq!((s.fragment_count, s.fragment_number), (2, 1));
        assert_eq!(s.sequence_id, Some(1));
        assert_eq!(s.channel, Some('A'));
        assert_eq!(s.fill_bits, 0);
    }

    #[test]
    fn rejects_a_bad_checksum() {
        let bad = TYPE1.replace("*5C", "*5D");
        assert_eq!(
            parse_sentence(&bad),
            Err(AisError::Checksum {
                expected: 0x5D,
                actual: 0x5C
            })
        );
        assert!(validate_sentence(&bad).is_err());
        assert!(validate_sentence(TYPE1).is_ok());
    }

    #[test]
    fn rejects_non_ais_and_malformed_lines() {
        assert_eq!(parse_sentence("MSG,3,1,1,4CA2D6"), Err(AisError::NotAis));
        assert_eq!(parse_sentence("$GPGGA,1*00").unwrap_err(), AisError::NotAis);
        assert!(matches!(
            parse_sentence("!AIVDM,1,1,,A,abc,0"),
            Err(AisError::Malformed(_))
        ));
        assert!(matches!(parse_sentence(""), Err(AisError::NotAis)));
    }

    #[test]
    fn accepts_tag_block_whitespace_and_crlf() {
        let line = format!("\\s:rx1,c:1700000000*00\\{TYPE1}\r\n");
        assert!(validate_sentence(&line).is_ok());
        assert!(validate_sentence(&format!("  {TYPE1}  ")).is_ok());
    }

    #[test]
    fn decodes_class_a_position() {
        let AisMessage::Position(p) = one(TYPE1) else {
            panic!("not a position")
        };
        assert_eq!(p.msg_type, 1);
        assert_eq!(p.mmsi, 477_553_000);
        assert_eq!(p.class, VesselClass::A);
        assert_eq!(p.nav_status, Some(5));
        assert_eq!(p.rot_deg_min, Some(0.0));
        assert_eq!(p.sog_kn, Some(0.0));
        assert!(close(p.longitude.unwrap(), -122.345833));
        assert!(close(p.latitude.unwrap(), 47.582833));
        assert_eq!(p.cog_deg, Some(51.0));
        assert_eq!(p.heading_deg, Some(181));
        assert_eq!(p.utc_second, Some(15));
    }

    #[test]
    fn reassembles_and_decodes_type_5() {
        let mut a = AisAssembler::default();
        assert!(a.push("rx", TYPE5_1, 0).unwrap().is_empty());
        assert_eq!(a.pending(), 1);
        let msgs = a.push("rx", TYPE5_2, 10).unwrap();
        assert_eq!(a.pending(), 0);
        let AisMessage::Static(s) = &msgs[0] else {
            panic!("not static")
        };
        assert_eq!(s.mmsi, 351_759_000);
        assert_eq!(s.imo, Some(9_134_270));
        assert_eq!(s.callsign.as_deref(), Some("3FOF8"));
        assert_eq!(s.name.as_deref(), Some("EVER DIADEM"));
        assert_eq!(s.ship_type, Some(70));
        assert_eq!((s.to_bow_m, s.to_stern_m), (Some(225), Some(70)));
        assert_eq!((s.to_port_m, s.to_starboard_m), (Some(1), Some(31)));
        assert_eq!(s.length_m(), Some(295));
        assert_eq!(s.beam_m(), Some(32));
        assert_eq!(s.draught_m, Some(12.2));
        assert_eq!(s.destination.as_deref(), Some("NEW YORK"));
        assert_eq!(s.eta.as_deref(), Some("05-15 14:00"));
    }

    #[test]
    fn fragments_may_arrive_out_of_order() {
        let mut a = AisAssembler::default();
        assert!(a.push("rx", TYPE5_2, 0).unwrap().is_empty());
        let msgs = a.push("rx", TYPE5_1, 1).unwrap();
        assert_eq!(msgs[0].mmsi(), 351_759_000);
    }

    #[test]
    fn fragments_of_different_sources_do_not_mix() {
        let mut a = AisAssembler::default();
        assert!(a.push("rx1", TYPE5_1, 0).unwrap().is_empty());
        assert!(a.push("rx2", TYPE5_2, 0).unwrap().is_empty());
        assert_eq!(a.pending(), 2);
    }

    #[test]
    fn stale_fragments_are_dropped() {
        let mut a = AisAssembler::new(1_000);
        assert!(a.push("rx", TYPE5_1, 0).unwrap().is_empty());
        // The first part has expired by the time the second arrives.
        assert!(a.push("rx", TYPE5_2, 5_000).unwrap().is_empty());
        assert_eq!(a.pending(), 1);
    }

    #[test]
    fn decodes_class_b_position_with_heading_unavailable() {
        let AisMessage::Position(p) = one(TYPE18) else {
            panic!("not a position")
        };
        assert_eq!(p.msg_type, 18);
        assert_eq!(p.mmsi, 338_087_471);
        assert_eq!(p.class, VesselClass::B);
        assert_eq!(p.nav_status, None);
        assert_eq!(p.sog_kn, Some(0.1));
        assert!(close(p.longitude.unwrap(), -74.072132));
        assert!(close(p.latitude.unwrap(), 40.68454));
        assert_eq!(p.cog_deg, Some(79.6));
        assert_eq!(p.heading_deg, None, "511 means not available");
    }

    #[test]
    fn decodes_type_24_parts() {
        let AisMessage::Static(a) = one(TYPE24A) else {
            panic!()
        };
        assert_eq!(a.mmsi, 271_041_815);
        assert_eq!(a.name.as_deref(), Some("PROGUY"));
        assert_eq!(a.ship_type, None);

        let AisMessage::Static(b) = one(TYPE24B) else {
            panic!()
        };
        assert_eq!(b.mmsi, 271_041_815);
        assert_eq!(b.name, None);
        assert_eq!(b.ship_type, Some(60));
        assert_eq!(b.callsign.as_deref(), Some("TC6163"));
        assert_eq!((b.to_bow_m, b.to_stern_m), (None, Some(15)));
        assert_eq!(b.to_starboard_m, Some(5));
    }

    #[test]
    fn unavailable_position_sentinels_become_none() {
        assert_eq!(lon(181 * 600_000), None);
        assert_eq!(lat(91 * 600_000), None);
        assert_eq!(sog(1023), None);
        assert_eq!(cog(3600), None);
        assert_eq!(heading(511), None);
        assert_eq!(rot(-128), None);
        assert_eq!(rot(127).map(|v| v.round()), Some(720.0));
    }

    #[test]
    fn other_types_are_reported_not_rejected() {
        // Type 4 base station report.
        let line = "!AIVDM,1,1,,A,403OviQuMGCqWrRO9>E6fE700@GO,0*4D";
        let msg = one(line);
        assert!(
            matches!(msg, AisMessage::Other { msg_type: 4, .. }),
            "{msg:?}"
        );
    }

    #[test]
    fn invalid_payload_character_is_an_error() {
        let body = "AIVDM,1,1,,A,1\u{7f}000,0";
        let line = format!("!{body}*{:02X}", nmea_checksum(body));
        assert!(matches!(
            AisAssembler::default().push("rx", &line, 0),
            Err(AisError::BadPayloadChar(_))
        ));
    }
}
