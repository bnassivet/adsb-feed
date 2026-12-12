//! Differential test of `ais_parser` against an independent decoder,
//! `nmea-parser` (a dev-dependency only).
//!
//! Seeded random payloads of every type both decoders know go through both,
//! and the fields they share are compared. Random bits reach corners a
//! handful of reference sentences never do: sentinels, negative coordinates,
//! odd lengths.
//!
//! Where the two disagree, the spec (ITU-R M.1371-5, gpsd's AIVDM notes)
//! decides, and a field the oracle gets wrong is left out here with the
//! reason. Known nmea-parser 0.11 bugs:
//! - type 27 reads SOG and COG from bit 62 (inside the latitude), not 79/85;
//! - types 25/26 read an unaddressed message's application id at bit 70, not
//!   40, and drop an addressed one's;
//! - types 6, 7 and 8 are not checked: 7 and 8 are not decoded by it at all;
//! - type 21 reads `off_position` at bit 243 (inside the starboard
//!   dimension), not 259;
//! - out-of-range coordinates, headings and courses come back as values
//!   (latitude 110, heading 456) where the spec says "not available": they
//!   are normalised to `None` before comparing (`lat`, `lon`, `deg`);
//! - text and binary data are read into the fill bits (a phantom last
//!   character, extra payload bits), so lengths here are whole characters.

use adsb_data_engine::ais_parser::{AisAssembler, AisMessage, ControlKind, nmea_checksum};
use nmea_parser::{NmeaParser, ParsedMessage};

/// xorshift64*: deterministic, no dependency.
struct Rng(u64);

impl Rng {
    fn next(&mut self) -> u64 {
        self.0 ^= self.0 >> 12;
        self.0 ^= self.0 << 25;
        self.0 ^= self.0 >> 27;
        self.0.wrapping_mul(0x2545_F491_4F6C_DD1D)
    }

    fn bits(&mut self, n: usize) -> Vec<u8> {
        (0..n).map(|_| (self.next() >> 63) as u8).collect()
    }
}

/// Text fields of each type, `(start, chars)`. They are overwritten with
/// letters, digits and spaces: random six-bit text is mostly `@` padding
/// mid-string, where the two decoders' trimming rules legitimately differ.
fn text_fields(msg_type: u8, len: usize) -> Vec<(usize, usize)> {
    match msg_type {
        5 => vec![(70, 7), (112, 20), (302, 20)],
        12 => vec![(72, (len - 72) / 6)],
        14 => vec![(40, (len - 40) / 6)],
        21 => vec![(43, 20), (272, (len - 272) / 6)],
        _ => vec![],
    }
}

/// A random payload of `len` bits with the type and a non-zero MMSI set.
fn payload(rng: &mut Rng, msg_type: u8, len: usize) -> Vec<u8> {
    let mut b = rng.bits(len);
    put(&mut b, 0, 6, u64::from(msg_type));
    put(&mut b, 6, 2, 0);
    put(&mut b, 8, 30, 1 + rng.next() % 999_999_998);
    // A valid UTC date most of the time, so the oracle (which refuses an
    // impossible one) has something to compare; one in ten stays random.
    if matches!(msg_type, 4 | 11) && !rng.next().is_multiple_of(10) {
        put(&mut b, 38, 14, 2000 + rng.next() % 40);
        put(&mut b, 52, 4, 1 + rng.next() % 12);
        put(&mut b, 56, 5, 1 + rng.next() % 28);
        put(&mut b, 61, 5, rng.next() % 24);
        put(&mut b, 66, 6, rng.next() % 60);
        put(&mut b, 72, 6, rng.next() % 60);
    }
    const ALPHABET: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789 ";
    for (start, chars) in text_fields(msg_type, len) {
        for k in 0..chars {
            let c = ALPHABET[(rng.next() % ALPHABET.len() as u64) as usize];
            put(
                &mut b,
                start + 6 * k,
                6,
                u64::from(if c >= 64 { c - 64 } else { c }),
            );
        }
    }
    b
}

fn put(b: &mut [u8], start: usize, len: usize, v: u64) {
    for k in 0..len {
        b[start + k] = ((v >> (len - 1 - k)) & 1) as u8;
    }
}

fn sentence(bits: &[u8]) -> String {
    let fill = (6 - bits.len() % 6) % 6;
    let mut b = bits.to_vec();
    b.extend(std::iter::repeat_n(0, fill));
    let armoured: String = b
        .chunks(6)
        .map(|c| {
            let v = c.iter().fold(0u8, |a, x| (a << 1) | x);
            (if v < 40 { v + 48 } else { v + 56 }) as char
        })
        .collect();
    let body = format!("AIVDM,1,1,,A,{armoured},{fill}");
    format!("!{body}*{:02X}", nmea_checksum(&body))
}

fn ours(line: &str) -> AisMessage {
    let mut msgs = AisAssembler::default().push("rx", line, 0).unwrap();
    assert!(!msgs.is_empty(), "{line}");
    msgs.remove(0)
}

fn theirs(line: &str) -> Option<ParsedMessage> {
    NmeaParser::new().parse_sentence(line).ok()
}

/// Coordinates agree to the resolution of the field, or are both absent.
fn same_coord(a: Option<f64>, b: Option<f64>) -> bool {
    match (a, b) {
        (Some(x), Some(y)) => (x - y).abs() < 1e-6,
        (None, None) => true,
        _ => false,
    }
}

/// The oracle's value, `None` when out of the range the spec allows.
fn lat(v: Option<f64>) -> Option<f64> {
    v.filter(|x| (-90.0..=90.0).contains(x))
}

fn lon(v: Option<f64>) -> Option<f64> {
    v.filter(|x| (-180.0..=180.0).contains(x))
}

fn deg(v: Option<f64>) -> Option<f64> {
    v.filter(|x| (0.0..360.0).contains(x))
}

fn tidy(s: &str) -> Option<String> {
    let t = s.trim_end_matches(['@', ' ']).trim();
    (!t.is_empty()).then(|| t.to_string())
}

/// Runs `n` random messages of `msg_type`, `len` bits long, through `check`.
fn fuzz(msg_type: u8, len: usize, n: usize, check: impl Fn(&str, AisMessage, ParsedMessage)) {
    let mut rng = Rng(0x9E37_79B9_7F4A_7C15 ^ u64::from(msg_type) << 32 ^ len as u64);
    let mut compared = 0;
    for _ in 0..n {
        let line = sentence(&payload(&mut rng, msg_type, len));
        // The oracle refuses some values outright (it panics or errors on a
        // few enumerations); those lines say nothing about our decoder.
        let Some(t) = std::panic::catch_unwind(|| theirs(&line)).ok().flatten() else {
            continue;
        };
        check(&line, ours(&line), t);
        compared += 1;
    }
    assert!(
        compared * 2 >= n,
        "type {msg_type}: only {compared} of {n} compared"
    );
}

const N: usize = 300;

#[test]
fn class_a_and_b_positions_agree() {
    for (t, len) in [(1u8, 168), (2, 168), (3, 168), (18, 168)] {
        fuzz(t, len, N, |line, o, p| {
            let (AisMessage::Position(o), ParsedMessage::VesselDynamicData(p)) = (o, p) else {
                panic!("{line}")
            };
            assert_eq!(o.mmsi, p.mmsi, "{line}");
            assert!(
                same_coord(o.latitude, lat(p.latitude)),
                "lat {line}: {o:?} / {p:?}"
            );
            assert!(
                same_coord(o.longitude, lon(p.longitude)),
                "lon {line}: {o:?} / {p:?}"
            );
            assert!(
                same_coord(o.sog_kn, p.sog_knots),
                "sog {line}: {o:?} / {p:?}"
            );
            assert!(
                same_coord(o.cog_deg, deg(p.cog)),
                "cog {line}: {o:?} / {p:?}"
            );
            assert!(
                same_coord(o.heading_deg.map(f64::from), deg(p.heading_true)),
                "heading {line}: {o:?} / {p:?}"
            );
            assert_eq!(o.position_accuracy, p.high_position_accuracy, "{line}");
        });
    }
}

#[test]
fn long_range_position_coordinates_agree() {
    fuzz(27, 96, N, |line, o, p| {
        let (AisMessage::Position(o), ParsedMessage::VesselDynamicData(p)) = (o, p) else {
            panic!("{line}")
        };
        assert_eq!(o.mmsi, p.mmsi);
        assert!(
            same_coord(o.latitude, lat(p.latitude)),
            "lat {line}: {o:?} / {p:?}"
        );
        assert!(
            same_coord(o.longitude, lon(p.longitude)),
            "lon {line}: {o:?} / {p:?}"
        );
        // SOG / COG: oracle bug, see the module comment.
    });
}

#[test]
fn class_a_static_data_agrees() {
    fuzz(5, 424, N, |line, o, p| {
        let (AisMessage::Static(o), ParsedMessage::VesselStaticData(p)) = (o, p) else {
            panic!("{line}")
        };
        assert_eq!(o.mmsi, p.mmsi);
        assert_eq!(o.imo, p.imo_number.filter(|n| *n != 0), "imo {line}");
        assert_eq!(o.callsign, p.call_sign.as_deref().and_then(tidy), "{line}");
        assert_eq!(o.name, p.name.as_deref().and_then(tidy), "{line}");
        assert_eq!(
            o.destination,
            p.destination.as_deref().and_then(tidy),
            "{line}"
        );
        assert_eq!(o.to_bow_m, p.dimension_to_bow.filter(|d| *d != 0), "{line}");
        assert_eq!(
            o.to_stern_m,
            p.dimension_to_stern.filter(|d| *d != 0),
            "{line}"
        );
        assert_eq!(
            o.to_port_m,
            p.dimension_to_port.filter(|d| *d != 0),
            "{line}"
        );
        assert_eq!(
            o.to_starboard_m,
            p.dimension_to_starboard.filter(|d| *d != 0),
            "{line}"
        );
    });
}

#[test]
fn base_station_and_utc_response_positions_agree() {
    for t in [4u8, 11] {
        fuzz(t, 168, N, |line, o, p| {
            let p = match p {
                ParsedMessage::BaseStationReport(p) | ParsedMessage::UtcDateResponse(p) => p,
                other => panic!("{line}: {other:?}"),
            };
            let AisMessage::BaseStation(o) = o else {
                panic!("{line}")
            };
            assert_eq!(o.mmsi, p.mmsi);
            assert!(
                same_coord(o.latitude, lat(p.latitude)),
                "lat {line}: {o:?} / {p:?}"
            );
            assert!(
                same_coord(o.longitude, lon(p.longitude)),
                "lon {line}: {o:?} / {p:?}"
            );
            assert_eq!(o.position_accuracy, p.high_position_accuracy);
            if let (Some(ours), Some(theirs)) = (o.utc_ms, p.timestamp) {
                assert_eq!(ours, theirs.timestamp_millis(), "utc {line}");
            }
        });
    }
}

#[test]
fn sar_aircraft_agrees() {
    fuzz(9, 168, N, |line, o, p| {
        let (AisMessage::SarAircraft(o), ParsedMessage::StandardSarAircraftPositionReport(p)) =
            (o, p)
        else {
            panic!("{line}")
        };
        assert_eq!(o.mmsi, p.mmsi);
        assert_eq!(o.altitude_m, p.altitude, "alt {line}");
        assert_eq!(o.sog_kn, p.sog_knots.map(f64::from), "sog {line}");
        assert!(same_coord(o.latitude, lat(p.latitude)), "lat {line}");
        assert!(same_coord(o.longitude, lon(p.longitude)), "lon {line}");
        assert!(
            same_coord(o.cog_deg, deg(p.cog)),
            "cog {line}: {o:?} / {p:?}"
        );
        assert_eq!(o.assigned, p.assigned);
    });
}

#[test]
fn aid_to_navigation_agrees() {
    for len in [272usize, 314, 356] {
        fuzz(21, len, N, |line, o, p| {
            let (AisMessage::AidToNavigation(o), ParsedMessage::AidToNavigationReport(p)) = (o, p)
            else {
                panic!("{line}")
            };
            assert_eq!(o.mmsi, p.mmsi);
            // A name whose 20th character is a space keeps it before the
            // extension here (the extension continues the name); the oracle
            // trims the first part, so compare without spaces.
            let squash = |n: Option<String>| n.map(|n| n.replace(' ', ""));
            assert_eq!(squash(o.name), squash(tidy(&p.name)), "name {line}");
            assert!(same_coord(o.latitude, lat(p.latitude)), "lat {line}");
            assert!(same_coord(o.longitude, lon(p.longitude)), "lon {line}");
            assert_eq!(o.to_bow_m, p.dimension_to_bow.filter(|d| *d != 0), "{line}");
            assert_eq!(
                o.to_port_m,
                p.dimension_to_port.filter(|d| *d != 0),
                "{line}"
            );
            // off_position: oracle bug, see the module comment.
            assert_eq!(o.virtual_aid, p.virtual_aid_flag);
            assert_eq!(o.assigned, p.assigned_mode_flag);
        });
    }
}

#[test]
fn safety_texts_agree() {
    for len in [72usize, 150, 300] {
        fuzz(12, len, N, |line, o, p| {
            let (AisMessage::SafetyText(o), ParsedMessage::AddressedSafetyRelatedMessage(p)) =
                (o, p)
            else {
                panic!("{line}")
            };
            assert_eq!(o.mmsi, p.source_mmsi);
            assert_eq!(o.dest_mmsi, Some(p.destination_mmsi));
            assert_eq!(o.sequence, Some(p.sequence_number));
            assert_eq!(o.retransmit, p.retransmit_flag);
            assert_eq!(o.text, tidy(&p.text), "{line}");
        });
    }
    for len in [40usize, 100, 298] {
        fuzz(14, len, N, |line, o, p| {
            let (AisMessage::SafetyText(o), ParsedMessage::SafetyRelatedBroadcastMessage(p)) =
                (o, p)
            else {
                panic!("{line}")
            };
            assert_eq!(o.mmsi, p.mmsi);
            assert_eq!(o.text, tidy(&p.text), "{line}");
        });
    }
}

#[test]
fn dgnss_position_agrees() {
    fuzz(17, 204, N, |line, o, p| {
        let (AisMessage::Control(o), ParsedMessage::DgnssBroadcastBinaryMessage(p)) = (o, p) else {
            panic!("{line}")
        };
        assert_eq!(o.mmsi, p.mmsi);
        let ControlKind::Dgnss {
            latitude,
            longitude,
            payload_hex,
        } = o.kind
        else {
            panic!()
        };
        assert!(same_coord(latitude, lat(p.latitude)), "lat {line}");
        assert!(same_coord(longitude, lon(p.longitude)), "lon {line}");
        assert_eq!(payload_hex.len(), p.payload.len().div_ceil(4));
    });
}

#[test]
fn utc_inquiry_and_acknowledge_agree() {
    fuzz(10, 72, N, |line, o, p| {
        let (AisMessage::Control(o), ParsedMessage::UtcDateInquiry(p)) = (o, p) else {
            panic!("{line}")
        };
        assert_eq!(o.mmsi, p.source_mmsi);
        assert_eq!(
            o.kind,
            ControlKind::UtcInquiry {
                dest_mmsi: p.destination_mmsi
            }
        );
    });
    fuzz(13, 168, N, |line, o, p| {
        let (AisMessage::Control(o), ParsedMessage::SafetyRelatedAcknowledgement(p)) = (o, p)
        else {
            panic!("{line}")
        };
        assert_eq!(o.mmsi, p.mmsi);
        let expected: Vec<(u32, u8)> = [
            (p.mmsi1, p.mmsi1_seq),
            (p.mmsi2, p.mmsi2_seq),
            (p.mmsi3, p.mmsi3_seq),
            (p.mmsi4, p.mmsi4_seq),
        ]
        .into_iter()
        .filter(|(m, _)| *m != 0)
        .collect();
        assert_eq!(o.kind, ControlKind::Ack { acks: expected }, "{line}");
    });
}

#[test]
fn binary_envelopes_agree_on_addressing() {
    for t in [25u8, 26] {
        fuzz(t, 168, N, |line, o, p| {
            let AisMessage::Binary(o) = o else {
                panic!("{line}")
            };
            let (mmsi, dest) = match p {
                ParsedMessage::SingleSlotBinaryMessage(p) => (p.mmsi, p.dest_mmsi),
                ParsedMessage::MultipleSlotBinaryMessage(p) => (p.mmsi, p.dest_mmsi),
                other => panic!("{line}: {other:?}"),
            };
            assert_eq!((o.mmsi, o.dest_mmsi), (mmsi, dest), "{line}");
            // Application id: oracle bug, see the module comment.
        });
    }
}
