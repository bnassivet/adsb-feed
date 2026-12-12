//! AIS (maritime Automatic Identification System) NMEA decoder.
//!
//! A decoder such as AIS-catcher turns the VHF signal into NMEA 0183
//! sentences: `!AIVDM,<count>,<number>,<seq>,<channel>,<payload>,<fill>*<cs>`.
//! The payload is a bit string armoured six bits per character. This module
//! checks the sentence, reassembles multi-fragment messages and decodes every
//! ITU-R M.1371 message type, 1 to 27:
//!
//! | Variant                        | Types                              |
//! |--------------------------------|------------------------------------|
//! | [`AisMessage::Position`]       | 1, 2, 3 (Class A), 18, 19 (Class B), 27 (long range) |
//! | [`AisMessage::Static`]         | 5 (Class A), 19, 24 A/B (Class B)  |
//! | [`AisMessage::SarAircraft`]    | 9                                  |
//! | [`AisMessage::BaseStation`]    | 4, 11                              |
//! | [`AisMessage::AidToNavigation`]| 21                                 |
//! | [`AisMessage::SafetyText`]     | 12, 14                             |
//! | [`AisMessage::Binary`]         | 6, 8, 25, 26 (envelope, data as hex)|
//! | [`AisMessage::Control`]        | 7, 10, 13, 15, 16, 17, 20, 22, 23  |
//!
//! Reserved types (0, 28-63) decode to [`AisMessage::Other`], so a caller can
//! count them. Pure, like [`crate::sbs_parser`]: the connector uses
//! [`validate_sentence`], the recorder and the desktop the [`AisAssembler`].
//! `tests/ais_oracle.rs` cross-checks it against an independent decoder.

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

/// A position report (types 1, 2, 3, 18, 19, 27). `None` = "not available".
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AisPosition {
    pub msg_type: u8,
    pub mmsi: u32,
    /// `None` for a long-range report (27), which Class A and Class B send
    /// alike: a receiver keeps the class it already knows.
    pub class: Option<VesselClass>,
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

/// Standard search and rescue aircraft position report (type 9).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AisSarAircraft {
    pub mmsi: u32,
    /// Altitude above sea level in metres (GNSS). 4094 means "4094 or more".
    pub altitude_m: Option<u16>,
    /// Ground speed in whole knots. 1022 means "1022 or more".
    pub sog_kn: Option<f64>,
    pub position_accuracy: bool,
    pub latitude: Option<f64>,
    pub longitude: Option<f64>,
    pub cog_deg: Option<f64>,
    pub utc_second: Option<u8>,
    pub assigned: bool,
}

/// Base station report (type 4) or UTC/date response (type 11): a fixed
/// station, or a mobile answering a type 10 inquiry, with its UTC clock.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AisBaseStation {
    pub msg_type: u8,
    pub mmsi: u32,
    /// The station's UTC time, epoch ms; `None` when any part is unavailable.
    pub utc_ms: Option<i64>,
    pub position_accuracy: bool,
    pub latitude: Option<f64>,
    pub longitude: Option<f64>,
    /// Type of position fix device (1 GPS ... 7 surveyed); `None` = undefined.
    pub epfd: Option<u8>,
}

/// Aid-to-navigation report (type 21): a buoy, beacon or light, physical or
/// virtual (broadcast for a position where nothing is moored).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AisAidToNavigation {
    pub mmsi: u32,
    /// 0-31, see [`aid_type_name`].
    pub aid_type: u8,
    /// Name, with the name extension appended.
    pub name: Option<String>,
    pub position_accuracy: bool,
    pub latitude: Option<f64>,
    pub longitude: Option<f64>,
    pub to_bow_m: Option<u16>,
    pub to_stern_m: Option<u16>,
    pub to_port_m: Option<u16>,
    pub to_starboard_m: Option<u16>,
    pub epfd: Option<u8>,
    pub utc_second: Option<u8>,
    /// The aid is off its charted position (meaningful for floating aids,
    /// and only while `utc_second` is valid).
    pub off_position: bool,
    pub virtual_aid: bool,
    pub assigned: bool,
}

/// Safety-related text: addressed (type 12) or broadcast (type 14).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AisSafetyText {
    pub msg_type: u8,
    pub mmsi: u32,
    pub sequence: Option<u8>,
    pub dest_mmsi: Option<u32>,
    pub retransmit: bool,
    pub text: Option<String>,
}

/// Binary message: addressed (6), broadcast (8), single slot (25) or
/// multiple slot (26). Only the envelope is decoded; the application data,
/// identified by DAC (area code) and FI (function), stays as hex.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AisBinary {
    pub msg_type: u8,
    pub mmsi: u32,
    pub sequence: Option<u8>,
    pub dest_mmsi: Option<u32>,
    pub retransmit: bool,
    /// Designated area code; `None` for an unstructured 25/26.
    pub dac: Option<u16>,
    /// Function identifier; `None` for an unstructured 25/26.
    pub fi: Option<u8>,
    /// Application data, most significant bit first, last nibble zero-padded.
    pub payload_hex: String,
    pub payload_bits: usize,
}

/// A rectangle given by its north-east and south-west corners, degrees.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct AisArea {
    pub ne_lat: Option<f64>,
    pub ne_lon: Option<f64>,
    pub sw_lat: Option<f64>,
    pub sw_lon: Option<f64>,
}

/// One message type asked of a station by an interrogation (type 15).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AisInterrogationRequest {
    pub mmsi: u32,
    pub msg_type: u8,
    pub slot_offset: u16,
}

/// One station told to report on assigned slots (type 16).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AisSlotAssignment {
    pub mmsi: u32,
    pub offset: u16,
    pub increment: u16,
}

/// One block of slots a base station reserves (type 20).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AisSlotReservation {
    pub offset: u16,
    pub slots: u8,
    pub timeout_min: u8,
    pub increment: u16,
}

/// What a link-management message (types 7, 10, 13, 15, 16, 17, 20, 22, 23)
/// says. These keep the radio network running rather than describe a ship.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ControlKind {
    /// Binary (7) or safety (13) acknowledgement: (destination, sequence).
    Ack {
        acks: Vec<(u32, u8)>,
    },
    /// UTC/date inquiry (10), answered by a type 11.
    UtcInquiry {
        dest_mmsi: u32,
    },
    Interrogation {
        requests: Vec<AisInterrogationRequest>,
    },
    AssignedMode {
        assignments: Vec<AisSlotAssignment>,
    },
    /// DGNSS corrections (17); the correction data stays as hex.
    Dgnss {
        latitude: Option<f64>,
        longitude: Option<f64>,
        payload_hex: String,
    },
    DataLinkManagement {
        reservations: Vec<AisSlotReservation>,
    },
    /// Channel management (22), for an area or for up to two stations.
    ChannelManagement {
        channel_a: u16,
        channel_b: u16,
        txrx_mode: u8,
        low_power: bool,
        area: Option<AisArea>,
        dest_mmsis: Vec<u32>,
        zone_size_nm: u8,
    },
    /// Group assignment (23): how the stations of an area must report.
    GroupAssignment {
        area: AisArea,
        station_type: u8,
        ship_type: Option<u8>,
        txrx_mode: u8,
        interval: u8,
        quiet_min: Option<u8>,
    },
}

/// A link-management message, see [`ControlKind`].
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AisControl {
    pub msg_type: u8,
    pub mmsi: u32,
    #[serde(flatten)]
    pub kind: ControlKind,
}

/// A decoded AIS message.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub enum AisMessage {
    /// Types 1, 2, 3, 18, 19 and 27.
    Position(AisPosition),
    /// Types 5, 19 and 24.
    Static(AisStatic),
    SarAircraft(AisSarAircraft),
    BaseStation(AisBaseStation),
    AidToNavigation(AisAidToNavigation),
    SafetyText(AisSafetyText),
    Binary(AisBinary),
    Control(AisControl),
    /// A reserved type (0, 28-63) or an invalid part number.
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
            AisMessage::SarAircraft(s) => s.mmsi,
            AisMessage::BaseStation(b) => b.mmsi,
            AisMessage::AidToNavigation(a) => a.mmsi,
            AisMessage::SafetyText(t) => t.mmsi,
            AisMessage::Binary(b) => b.mmsi,
            AisMessage::Control(c) => c.mmsi,
            AisMessage::Other { mmsi, .. } => *mmsi,
        }
    }

    pub fn msg_type(&self) -> u8 {
        match self {
            AisMessage::Position(p) => p.msg_type,
            AisMessage::Static(s) => s.msg_type,
            AisMessage::SarAircraft(_) => 9,
            AisMessage::BaseStation(b) => b.msg_type,
            AisMessage::AidToNavigation(_) => 21,
            AisMessage::SafetyText(t) => t.msg_type,
            AisMessage::Binary(b) => b.msg_type,
            AisMessage::Control(c) => c.msg_type,
            AisMessage::Other { msg_type, .. } => *msg_type,
        }
    }
}

/// Short English name of a message type, for counters and logs.
pub fn msg_type_name(msg_type: u8) -> &'static str {
    match msg_type {
        1..=3 => "Position report (Class A)",
        4 => "Base station report",
        5 => "Static and voyage data",
        6 => "Binary addressed",
        7 => "Binary acknowledge",
        8 => "Binary broadcast",
        9 => "SAR aircraft position",
        10 => "UTC/date inquiry",
        11 => "UTC/date response",
        12 => "Safety text addressed",
        13 => "Safety acknowledge",
        14 => "Safety text broadcast",
        15 => "Interrogation",
        16 => "Assigned mode command",
        17 => "DGNSS corrections",
        18 => "Position report (Class B)",
        19 => "Extended position report (Class B)",
        20 => "Data link management",
        21 => "Aid to navigation",
        22 => "Channel management",
        23 => "Group assignment",
        24 => "Static data (Class B)",
        25 => "Binary single slot",
        26 => "Binary multiple slot",
        27 => "Long-range position",
        _ => "Reserved",
    }
}

/// Name of an aid-to-navigation type (type 21 `aid_type`).
pub fn aid_type_name(aid_type: u8) -> &'static str {
    match aid_type {
        1 => "Reference point",
        2 => "RACON",
        3 => "Fixed structure off shore",
        4 => "Emergency wreck marking buoy",
        5 => "Light, without sectors",
        6 => "Light, with sectors",
        7 => "Leading light front",
        8 => "Leading light rear",
        9 => "Beacon, cardinal N",
        10 => "Beacon, cardinal E",
        11 => "Beacon, cardinal S",
        12 => "Beacon, cardinal W",
        13 => "Beacon, port hand",
        14 => "Beacon, starboard hand",
        15 => "Beacon, preferred channel port hand",
        16 => "Beacon, preferred channel starboard hand",
        17 => "Beacon, isolated danger",
        18 => "Beacon, safe water",
        19 => "Beacon, special mark",
        20 => "Cardinal mark N",
        21 => "Cardinal mark E",
        22 => "Cardinal mark S",
        23 => "Cardinal mark W",
        24 => "Port hand mark",
        25 => "Starboard hand mark",
        26 => "Preferred channel port hand",
        27 => "Preferred channel starboard hand",
        28 => "Isolated danger",
        29 => "Safe water",
        30 => "Special mark",
        31 => "Light vessel / LANBY / rig",
        _ => "Not specified",
    }
}

/// The message types decoders produce, 1 to 27.
pub const AIS_MESSAGE_TYPES: std::ops::RangeInclusive<u8> = 1..=27;

/// A static set of message types to leave out, from configuration.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct AisTypeFilter(u32);

impl AisTypeFilter {
    /// Refuses a type outside 1..=27, so a typo fails loudly.
    pub fn from_list(types: &[u8]) -> Result<Self, String> {
        let mut bits = 0u32;
        for &t in types {
            if !AIS_MESSAGE_TYPES.contains(&t) {
                return Err(format!("AIS message type {t} is not in 1..=27"));
            }
            bits |= 1 << t;
        }
        Ok(Self(bits))
    }

    /// A comma-separated list such as `"4, 8"`; empty means none.
    pub fn from_csv(list: &str) -> Result<Self, String> {
        let types = list
            .split(',')
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|s| {
                s.parse::<u8>()
                    .map_err(|_| format!("AIS message type {s:?} is not a number"))
            })
            .collect::<Result<Vec<u8>, String>>()?;
        Self::from_list(&types)
    }

    pub fn ignores(&self, msg_type: u8) -> bool {
        msg_type < 32 && self.0 & (1 << msg_type) != 0
    }

    pub fn is_empty(&self) -> bool {
        self.0 == 0
    }

    /// The types in the set, ascending.
    pub fn types(&self) -> Vec<u8> {
        AIS_MESSAGE_TYPES.filter(|t| self.ignores(*t)).collect()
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

    /// Six-bit ASCII characters as sent, padding included.
    fn raw_text(&self, start: usize, len: usize) -> String {
        (start..start + len)
            .step_by(6)
            .map(|i| {
                let c = self.u(i, 6) as u8;
                (if c < 32 { c + 64 } else { c }) as char
            })
            .collect()
    }

    /// Six-bit ASCII text, trailing `@` padding and spaces removed.
    fn text(&self, start: usize, len: usize) -> Option<String> {
        tidy(&self.raw_text(start, len))
    }

    /// Six-bit text from `start` to the last whole character.
    fn text_to_end(&self, start: usize) -> Option<String> {
        let chars = self.len().saturating_sub(start) / 6;
        self.text(start, chars * 6)
    }

    /// Bits `[start, end)` as hex, most significant first, the last nibble
    /// padded with zeros.
    fn hex(&self, start: usize, end: usize) -> String {
        let end = end.min(self.len());
        if start >= end {
            return String::new();
        }
        (start..end)
            .step_by(4)
            .map(|i| {
                let nibble = (0..4).fold(0u32, |acc, k| {
                    let bit = if i + k < end { self.u(i + k, 1) } else { 0 };
                    (acc << 1) | bit
                });
                char::from_digit(nibble, 16).expect("nibble < 16")
            })
            .collect()
    }

    fn len(&self) -> usize {
        self.0.len()
    }

    /// Whether the message is long enough to hold bits up to `end`.
    fn has(&self, end: usize) -> bool {
        self.len() >= end
    }
}

/// Drops `@` padding and surrounding spaces; `None` when nothing is left.
fn tidy(s: &str) -> Option<String> {
    let s = s.trim_end_matches(['@', ' ']).trim();
    (!s.is_empty()).then(|| s.to_string())
}

/// Longitude in 1/10 minute (18 bits: types 17, 22, 23, 27). 181° = n/a.
fn lon_tenth(raw: i32) -> Option<f64> {
    let v = raw as f64 / 600.0;
    (-180.0..=180.0).contains(&v).then_some(v)
}

/// Latitude in 1/10 minute (17 bits). 91° = n/a.
fn lat_tenth(raw: i32) -> Option<f64> {
    let v = raw as f64 / 600.0;
    (-90.0..=90.0).contains(&v).then_some(v)
}

fn epfd(raw: u32) -> Option<u8> {
    (raw != 0).then_some(raw as u8)
}

/// A UTC date and time as epoch ms, `None` when any part is unavailable
/// (year 0, month 0, day 0, hour 24, minute 60, second 60) or invalid
/// (the spec's years are 1-9999).
fn utc_ms(year: u32, month: u32, day: u32, hour: u32, minute: u32, second: u32) -> Option<i64> {
    if !(1..=9999).contains(&year) {
        return None;
    }
    let date = chrono::NaiveDate::from_ymd_opt(year as i32, month, day)?;
    let t = date.and_hms_opt(hour, minute, second)?;
    Some(t.and_utc().timestamp_millis())
}

/// Area of types 22 and 23: NE longitude/latitude, then SW, in 1/10 minute.
fn area(b: &Bits, start: usize) -> AisArea {
    AisArea {
        ne_lon: lon_tenth(b.i(start, 18)),
        ne_lat: lat_tenth(b.i(start + 18, 17)),
        sw_lon: lon_tenth(b.i(start + 35, 18)),
        sw_lat: lat_tenth(b.i(start + 53, 17)),
    }
}

/// Binary header of types 25 and 26 (addressed / structured flags), with
/// the payload ending at `data_end`.
fn binary_25_26(b: &Bits, msg_type: u8, mmsi: u32, data_end: usize) -> AisBinary {
    let addressed = b.flag(38);
    let structured = b.flag(39);
    let mut at = 40;
    let dest_mmsi = addressed.then(|| {
        at += 30;
        b.u(40, 30)
    });
    let (dac, fi) = if structured {
        let (dac, fi) = (b.u(at, 10) as u16, b.u(at + 10, 6) as u8);
        at += 16;
        (Some(dac), Some(fi))
    } else {
        (None, None)
    };
    AisBinary {
        msg_type,
        mmsi,
        sequence: None,
        dest_mmsi,
        retransmit: false,
        dac,
        fi,
        payload_hex: b.hex(at, data_end),
        payload_bits: data_end.saturating_sub(at),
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

fn control(msg_type: u8, mmsi: u32, kind: ControlKind) -> Vec<AisMessage> {
    vec![AisMessage::Control(AisControl {
        msg_type,
        mmsi,
        kind,
    })]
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
                class: Some(VesselClass::A),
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
                class: Some(VesselClass::B),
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
        4 | 11 => {
            need(&b, 149, msg_type)?;
            vec![AisMessage::BaseStation(AisBaseStation {
                msg_type,
                mmsi,
                utc_ms: utc_ms(
                    b.u(38, 14),
                    b.u(52, 4),
                    b.u(56, 5),
                    b.u(61, 5),
                    b.u(66, 6),
                    b.u(72, 6),
                ),
                position_accuracy: b.flag(78),
                longitude: lon(b.i(79, 28)),
                latitude: lat(b.i(107, 27)),
                epfd: epfd(b.u(134, 4)),
            })]
        }
        6 => {
            need(&b, 88, msg_type)?;
            vec![AisMessage::Binary(AisBinary {
                msg_type,
                mmsi,
                sequence: Some(b.u(38, 2) as u8),
                dest_mmsi: Some(b.u(40, 30)),
                retransmit: b.flag(70),
                dac: Some(b.u(72, 10) as u16),
                fi: Some(b.u(82, 6) as u8),
                payload_hex: b.hex(88, b.len()),
                payload_bits: b.len() - 88,
            })]
        }
        7 | 13 => {
            need(&b, 72, msg_type)?;
            let acks = (0..4)
                .map(|k| 40 + 32 * k)
                .filter(|&at| b.has(at + 32))
                .map(|at| (b.u(at, 30), b.u(at + 30, 2) as u8))
                .filter(|(m, _)| *m != 0)
                .collect();
            control(msg_type, mmsi, ControlKind::Ack { acks })
        }
        8 => {
            need(&b, 56, msg_type)?;
            vec![AisMessage::Binary(AisBinary {
                msg_type,
                mmsi,
                sequence: None,
                dest_mmsi: None,
                retransmit: false,
                dac: Some(b.u(40, 10) as u16),
                fi: Some(b.u(50, 6) as u8),
                payload_hex: b.hex(56, b.len()),
                payload_bits: b.len() - 56,
            })]
        }
        9 => {
            need(&b, 148, msg_type)?;
            let alt = b.u(38, 12);
            let speed = b.u(50, 10);
            vec![AisMessage::SarAircraft(AisSarAircraft {
                mmsi,
                altitude_m: (alt != 4095).then_some(alt as u16),
                sog_kn: (speed != 1023).then_some(speed as f64),
                position_accuracy: b.flag(60),
                longitude: lon(b.i(61, 28)),
                latitude: lat(b.i(89, 27)),
                cog_deg: cog(b.u(116, 12)),
                utc_second: second(b.u(128, 6)),
                assigned: b.flag(146),
            })]
        }
        10 => {
            need(&b, 70, msg_type)?;
            control(
                msg_type,
                mmsi,
                ControlKind::UtcInquiry {
                    dest_mmsi: b.u(40, 30),
                },
            )
        }
        12 => {
            need(&b, 72, msg_type)?;
            vec![AisMessage::SafetyText(AisSafetyText {
                msg_type,
                mmsi,
                sequence: Some(b.u(38, 2) as u8),
                dest_mmsi: Some(b.u(40, 30)),
                retransmit: b.flag(70),
                text: b.text_to_end(72),
            })]
        }
        14 => {
            need(&b, 40, msg_type)?;
            vec![AisMessage::SafetyText(AisSafetyText {
                msg_type,
                mmsi,
                sequence: None,
                dest_mmsi: None,
                retransmit: false,
                text: b.text_to_end(40),
            })]
        }
        15 => {
            need(&b, 88, msg_type)?;
            let mut requests = vec![AisInterrogationRequest {
                mmsi: b.u(40, 30),
                msg_type: b.u(70, 6) as u8,
                slot_offset: b.u(76, 12) as u16,
            }];
            if b.has(108) && b.u(90, 6) != 0 {
                requests.push(AisInterrogationRequest {
                    mmsi: b.u(40, 30),
                    msg_type: b.u(90, 6) as u8,
                    slot_offset: b.u(96, 12) as u16,
                });
            }
            if b.has(158) && b.u(110, 30) != 0 {
                requests.push(AisInterrogationRequest {
                    mmsi: b.u(110, 30),
                    msg_type: b.u(140, 6) as u8,
                    slot_offset: b.u(146, 12) as u16,
                });
            }
            control(msg_type, mmsi, ControlKind::Interrogation { requests })
        }
        16 => {
            need(&b, 92, msg_type)?;
            let assignments = [40, 92]
                .into_iter()
                .filter(|&at| b.has(at + 52))
                .map(|at| AisSlotAssignment {
                    mmsi: b.u(at, 30),
                    offset: b.u(at + 30, 12) as u16,
                    increment: b.u(at + 42, 10) as u16,
                })
                .filter(|a| a.mmsi != 0)
                .collect();
            control(msg_type, mmsi, ControlKind::AssignedMode { assignments })
        }
        17 => {
            need(&b, 80, msg_type)?;
            control(
                msg_type,
                mmsi,
                ControlKind::Dgnss {
                    longitude: lon_tenth(b.i(40, 18)),
                    latitude: lat_tenth(b.i(58, 17)),
                    payload_hex: b.hex(80, b.len()),
                },
            )
        }
        20 => {
            need(&b, 70, msg_type)?;
            let reservations = (0..4)
                .map(|k| 40 + 30 * k)
                .filter(|&at| b.has(at + 30))
                .map(|at| AisSlotReservation {
                    offset: b.u(at, 12) as u16,
                    slots: b.u(at + 12, 4) as u8,
                    timeout_min: b.u(at + 16, 3) as u8,
                    increment: b.u(at + 19, 11) as u16,
                })
                .filter(|r| r.offset != 0 || r.slots != 0)
                .collect();
            control(
                msg_type,
                mmsi,
                ControlKind::DataLinkManagement { reservations },
            )
        }
        21 => {
            need(&b, 272, msg_type)?;
            // The extension continues a full 20-character name, whose last
            // character may be a space: join before trimming.
            let ext_chars = (b.len() - 272) / 6;
            let name = tidy(&(b.raw_text(43, 120) + &b.raw_text(272, ext_chars * 6)));
            vec![AisMessage::AidToNavigation(AisAidToNavigation {
                mmsi,
                aid_type: b.u(38, 5) as u8,
                name,
                position_accuracy: b.flag(163),
                longitude: lon(b.i(164, 28)),
                latitude: lat(b.i(192, 27)),
                to_bow_m: nonzero_u16(b.u(219, 9)),
                to_stern_m: nonzero_u16(b.u(228, 9)),
                to_port_m: nonzero_u16(b.u(237, 6)),
                to_starboard_m: nonzero_u16(b.u(243, 6)),
                epfd: epfd(b.u(249, 4)),
                utc_second: second(b.u(253, 6)),
                off_position: b.flag(259),
                virtual_aid: b.flag(269),
                assigned: b.flag(270),
            })]
        }
        22 => {
            need(&b, 145, msg_type)?;
            let addressed = b.flag(139);
            let (area_v, dest_mmsis) = if addressed {
                let dests = [69, 104]
                    .into_iter()
                    .map(|at| b.u(at, 30))
                    .filter(|m| *m != 0)
                    .collect();
                (None, dests)
            } else {
                (Some(area(&b, 69)), Vec::new())
            };
            control(
                msg_type,
                mmsi,
                ControlKind::ChannelManagement {
                    channel_a: b.u(40, 12) as u16,
                    channel_b: b.u(52, 12) as u16,
                    txrx_mode: b.u(64, 4) as u8,
                    low_power: b.flag(68),
                    area: area_v,
                    dest_mmsis,
                    zone_size_nm: b.u(142, 3) as u8 + 1,
                },
            )
        }
        23 => {
            need(&b, 154, msg_type)?;
            let ship_type = b.u(114, 8);
            let quiet = b.u(150, 4);
            control(
                msg_type,
                mmsi,
                ControlKind::GroupAssignment {
                    area: area(&b, 40),
                    station_type: b.u(110, 4) as u8,
                    ship_type: (ship_type != 0).then_some(ship_type as u8),
                    txrx_mode: b.u(144, 2) as u8,
                    interval: b.u(146, 4) as u8,
                    quiet_min: (quiet != 0).then_some(quiet as u8),
                },
            )
        }
        25 => {
            need(&b, 40, msg_type)?;
            vec![AisMessage::Binary(binary_25_26(
                &b,
                msg_type,
                mmsi,
                b.len(),
            ))]
        }
        26 => {
            need(&b, 60, msg_type)?;
            // The last 20 bits are the radio status, not application data.
            vec![AisMessage::Binary(binary_25_26(
                &b,
                msg_type,
                mmsi,
                b.len() - 20,
            ))]
        }
        27 => {
            need(&b, 95, msg_type)?;
            let (speed, course) = (b.u(79, 6), b.u(85, 9));
            vec![AisMessage::Position(AisPosition {
                msg_type,
                mmsi,
                class: None,
                nav_status: Some(b.u(40, 4) as u8),
                rot_deg_min: None,
                sog_kn: (speed != 63).then_some(speed as f64),
                position_accuracy: b.flag(38),
                longitude: lon_tenth(b.i(44, 18)),
                latitude: lat_tenth(b.i(62, 17)),
                cog_deg: (course < 360).then_some(course as f64),
                heading_deg: None,
                utc_second: None,
            })]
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
        assert_eq!(p.class, Some(VesselClass::A));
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
        assert_eq!(p.class, Some(VesselClass::B));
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

    // ---- Every other type. Sentences and expected values are the test
    // vectors of the nmea-parser crate (taken from gpsd's AIVDM notes and
    // real traffic); types 7 and 8, which it lacks, are built bit by bit
    // from ITU-R M.1371 below. tests/ais_oracle.rs runs both decoders.

    /// A payload written field by field, the way the spec tables read.
    #[derive(Default)]
    struct W(Vec<u8>);

    impl W {
        fn u(mut self, len: usize, v: u64) -> Self {
            for shift in (0..len).rev() {
                self.0.push(((v >> shift) & 1) as u8);
            }
            self
        }

        fn text(mut self, chars: usize, t: &str) -> Self {
            let mut bytes = t.bytes().chain(std::iter::repeat(b'@')).take(chars);
            for _ in 0..chars {
                let c = bytes.next().unwrap();
                self = self.u(6, u64::from(if c >= 64 { c - 64 } else { c }));
            }
            self
        }

        /// One complete sentence carrying these bits.
        fn sentence(&self) -> String {
            let fill = (6 - self.0.len() % 6) % 6;
            let mut bits = self.0.clone();
            bits.extend(std::iter::repeat_n(0, fill));
            let payload: String = bits
                .chunks(6)
                .map(|c| {
                    let v = c.iter().fold(0u8, |a, b| (a << 1) | b);
                    (if v < 40 { v + 48 } else { v + 56 }) as char
                })
                .collect();
            let body = format!("AIVDM,1,1,,A,{payload},{fill}");
            format!("!{body}*{:02X}", nmea_checksum(&body))
        }
    }

    fn all(lines: &[&str]) -> Vec<AisMessage> {
        let mut a = AisAssembler::default();
        lines
            .iter()
            .flat_map(|l| a.push("rx", l, 0).unwrap())
            .collect()
    }

    fn control_of(msg: AisMessage) -> (u8, u32, ControlKind) {
        let AisMessage::Control(c) = msg else {
            panic!("{msg:?}")
        };
        (c.msg_type, c.mmsi, c.kind)
    }

    #[test]
    fn decodes_base_station_report() {
        let AisMessage::BaseStation(b) = one("!AIVDM,1,1,,A,403OviQuMGCqWrRO9>E6fE700@GO,0*4D")
        else {
            panic!()
        };
        assert_eq!((b.msg_type, b.mmsi), (4, 3_669_702));
        // 2007-05-14 19:57:39 UTC
        assert_eq!(b.utc_ms, Some(1_179_172_659_000));
        assert!(b.position_accuracy);
        assert!(close(b.latitude.unwrap(), 36.883_767));
        assert!(close(b.longitude.unwrap(), -76.352_362));
        assert_eq!(b.epfd, Some(7));
    }

    #[test]
    fn decodes_utc_response_with_trailing_decoder_fields() {
        // AIS-catcher style metadata after the checksum is ignored.
        let AisMessage::BaseStation(b) = one(
            "!AIVDM,1,1,,B,;4R33:1uUK2F`q?mOt@@GoQ00000,0*5D,s28089,d-103,T39.44353985,x147521,r08TPHI1,1242958962",
        ) else {
            panic!()
        };
        assert_eq!((b.msg_type, b.mmsi), (11, 304_137_000));
        // 2009-05-22 02:22:40 UTC
        assert_eq!(b.utc_ms, Some(1_242_958_960_000));
        assert!((b.latitude.unwrap() - 28.409).abs() < 1e-3);
        assert!((b.longitude.unwrap() + 94.407).abs() < 1e-3);
        assert_eq!(b.epfd, Some(1));
    }

    #[test]
    fn unavailable_base_station_time_is_none() {
        let line = W::default()
            .u(6, 4)
            .u(2, 0)
            .u(30, 2_275_000)
            .u(14, 0) // year 0 = n/a
            .u(4, 0)
            .u(5, 0)
            .u(5, 24)
            .u(6, 60)
            .u(6, 60)
            .u(1, 0)
            .u(28, 181 * 600_000)
            .u(27, 91 * 600_000)
            .u(4, 0)
            .u(30, 0)
            .sentence();
        let AisMessage::BaseStation(b) = one(&line) else {
            panic!()
        };
        assert_eq!(
            (b.utc_ms, b.latitude, b.longitude, b.epfd),
            (None, None, None, None)
        );
    }

    #[test]
    fn decodes_binary_addressed_envelope() {
        let AisMessage::Binary(m) = one("!AIVDM,1,1,,B,6B?n;be:cbapalgc;i6?Ow4,2*4A") else {
            panic!()
        };
        assert_eq!((m.msg_type, m.mmsi), (6, 150_834_090));
        assert_eq!(m.sequence, Some(3));
        assert_eq!(m.dest_mmsi, Some(313_240_222));
        assert!(!m.retransmit);
        assert_eq!((m.dac, m.fi), (Some(669), Some(11)));
        assert_eq!(m.payload_bits, 23 * 6 - 2 - 88);
        assert_eq!(m.payload_hex.len(), m.payload_bits.div_ceil(4));
    }

    #[test]
    fn decodes_binary_acknowledge_built_from_the_spec() {
        let line = W::default()
            .u(6, 7)
            .u(2, 0)
            .u(30, 2_470_000)
            .u(2, 0)
            .u(30, 227_000_001)
            .u(2, 1)
            .u(30, 227_000_002)
            .u(2, 3)
            .sentence();
        let (t, mmsi, kind) = control_of(one(&line));
        assert_eq!((t, mmsi), (7, 2_470_000));
        assert_eq!(
            kind,
            ControlKind::Ack {
                acks: vec![(227_000_001, 1), (227_000_002, 3)]
            }
        );
    }

    #[test]
    fn decodes_binary_broadcast_built_from_the_spec() {
        // IMO DAC 1 / FI 31 (meteo-hydro), 12 bits of data.
        let line = W::default()
            .u(6, 8)
            .u(2, 0)
            .u(30, 2_275_300)
            .u(2, 0)
            .u(10, 1)
            .u(6, 31)
            .u(12, 0xABC)
            .sentence();
        let AisMessage::Binary(m) = one(&line) else {
            panic!()
        };
        assert_eq!((m.msg_type, m.mmsi, m.dest_mmsi), (8, 2_275_300, None));
        assert_eq!((m.dac, m.fi), (Some(1), Some(31)));
        assert_eq!((m.payload_hex.as_str(), m.payload_bits), ("abc", 12));
    }

    #[test]
    fn decodes_sar_aircraft() {
        let AisMessage::SarAircraft(s) = one("!AIVDM,1,1,,B,91b55wi;hbOS@OdQAC062Ch2089h,0*30")
        else {
            panic!()
        };
        assert_eq!(s.mmsi, 111_232_511);
        assert_eq!(s.altitude_m, Some(303));
        assert_eq!(s.sog_kn, Some(42.0));
        assert!(!s.position_accuracy);
        assert!(close(s.longitude.unwrap(), -6.278_84));
        assert!(close(s.latitude.unwrap(), 58.144));
        assert_eq!(s.cog_deg, Some(154.5));
        assert_eq!(s.utc_second, Some(15));
        assert!(!s.assigned);
    }

    #[test]
    fn decodes_utc_inquiry() {
        let (t, mmsi, kind) = control_of(one("!AIVDM,1,1,,B,:5MlU41GMK6@,0*6C"));
        assert_eq!((t, mmsi), (10, 366_814_480));
        assert_eq!(
            kind,
            ControlKind::UtcInquiry {
                dest_mmsi: 366_832_740
            }
        );
    }

    #[test]
    #[allow(clippy::type_complexity)] // a row of expected fields
    fn decodes_addressed_safety_text() {
        let msgs = all(&[
            "!AIVDM,1,1,,A,<02:oP0kKcv0@<51C5PB5@?BDPD?P:?2?EB7PDB16693P381>>5<PikP,0*37",
            "!AIVDM,1,1,,A,<CR3B@<0TO3j5@PmkiP31BCPphPDB13;CPihkP=?D?PmP3B5GPpn,0*3A",
        ]);
        let texts: Vec<(u32, Option<u8>, Option<u32>, bool, Option<&str>)> = msgs
            .iter()
            .map(|m| match m {
                AisMessage::SafetyText(t) => (
                    t.mmsi,
                    t.sequence,
                    t.dest_mmsi,
                    t.retransmit,
                    t.text.as_deref(),
                ),
                other => panic!("{other:?}"),
            })
            .collect();
        assert_eq!(
            texts,
            vec![
                (
                    2_275_200,
                    Some(0),
                    Some(215_724_000),
                    false,
                    Some("PLEASE REPORT TO JOBOURG TRAFFIC CHANNEL 13")
                ),
                (
                    237_032_000,
                    Some(3),
                    Some(2_391_100),
                    true,
                    Some("EP 531 CARS 80 TRACKS 103 MOTO 5 CREW 86")
                ),
            ]
        );
    }

    #[test]
    fn decodes_safety_acknowledge() {
        let (t, mmsi, kind) = control_of(one("!AIVDM,1,1,,A,=39UOj0jFs9R,0*65"));
        assert_eq!((t, mmsi), (13, 211_378_120));
        assert_eq!(
            kind,
            ControlKind::Ack {
                acks: vec![(211_217_560, 2)]
            }
        );
    }

    #[test]
    fn decodes_broadcast_safety_text() {
        let msgs = all(&[
            "!AIVDM,1,1,,A,>5?Per18=HB1U:1@E=B0m<L,2*51",
            "!AIVDM,1,1,,A,>3R1p10E3;;R0USCR0HO>0@gN10kGJp,2*7F",
            "!AIVDM,1,1,,A,>4aDT81@E=@,2*2E",
        ]);
        let texts: Vec<(u8, u32, Option<String>)> = msgs
            .into_iter()
            .map(|m| match m {
                AisMessage::SafetyText(t) => (t.msg_type, t.mmsi, t.text),
                other => panic!("{other:?}"),
            })
            .collect();
        assert_eq!(
            texts,
            vec![
                (14, 351_809_000, Some("RCVD YR TEST MSG".into())),
                (14, 237_008_900, Some("EP228 IX48 FG3 DK7 PL56.".into())),
                (14, 311_764_000, Some("TEST".into())),
            ]
        );
    }

    #[test]
    fn decodes_interrogation() {
        let (t, mmsi, kind) = control_of(one("!AIVDM,1,1,,B,?h3Ovn1GP<K0<P@59a0,2*04"));
        assert_eq!((t, mmsi), (15, 3_669_720));
        let ControlKind::Interrogation { requests } = kind else {
            panic!()
        };
        let got: Vec<(u32, u8, u16)> = requests
            .iter()
            .map(|r| (r.mmsi, r.msg_type, r.slot_offset))
            .collect();
        assert_eq!(got, vec![(367_014_320, 3, 516), (367_014_320, 5, 617)]);
    }

    #[test]
    fn decodes_assigned_mode_command() {
        let (t, mmsi, kind) = control_of(one("!AIVDM,1,1,,A,@01uEO@mMk7P<P00,0*18"));
        assert_eq!((t, mmsi), (16, 2_053_501));
        assert_eq!(
            kind,
            ControlKind::AssignedMode {
                assignments: vec![AisSlotAssignment {
                    mmsi: 224_251_000,
                    offset: 200,
                    increment: 0
                }]
            }
        );
    }

    #[test]
    fn decodes_two_fragment_dgnss() {
        let msgs = all(&[
            "!AIVDM,2,1,5,A,A02VqLPA4I6C07h5Ed1h<OrsuBTTwS?r:C?w`?la<gno1RTRwSP9:BcurA8a,0*3A",
            "!AIVDM,2,2,5,A,:Oko02TSwu8<:Jbb,0*11",
        ]);
        let (t, mmsi, kind) = control_of(msgs.into_iter().next().unwrap());
        assert_eq!((t, mmsi), (17, 2_734_450));
        let ControlKind::Dgnss {
            latitude,
            longitude,
            payload_hex,
        } = kind
        else {
            panic!()
        };
        assert!((latitude.unwrap() - 59.987).abs() < 1e-3);
        assert!((longitude.unwrap() - 29.130).abs() < 1e-3);
        assert_eq!(payload_hex.len(), 376 / 4);
    }

    #[test]
    fn decodes_data_link_management() {
        let (t, mmsi, kind) = control_of(one("!AIVDM,1,1,,A,Dh3OvjB8IN>4,0*1D"));
        assert_eq!((t, mmsi), (20, 3_669_705));
        assert_eq!(
            kind,
            ControlKind::DataLinkManagement {
                reservations: vec![AisSlotReservation {
                    offset: 2182,
                    slots: 5,
                    timeout_min: 7,
                    increment: 225
                }]
            }
        );
    }

    #[test]
    fn decodes_two_fragment_aid_to_navigation_with_name_extension() {
        let msgs = all(&[
            "!AIVDM,2,1,5,B,E1mg=5J1T4W0h97aRh6ba84<h2d;W:Te=eLvH50```q,0*46",
            "!AIVDM,2,2,5,B,:D44QDlp0C1DU00,2*36",
        ]);
        let AisMessage::AidToNavigation(a) = &msgs[0] else {
            panic!("{msgs:?}")
        };
        assert_eq!(a.mmsi, 123_456_789);
        assert_eq!(
            (a.aid_type, aid_type_name(a.aid_type)),
            (20, "Cardinal mark N")
        );
        assert_eq!(a.name.as_deref(), Some("CHINA ROSE MURPHY EXPRESS ALERT"));
        assert!((a.latitude.unwrap() - 47.920_618_333_3).abs() < 1e-8);
        assert!((a.longitude.unwrap() + 122.698_591_667).abs() < 1e-8);
        assert_eq!(
            (a.to_bow_m, a.to_stern_m, a.to_port_m, a.to_starboard_m),
            (Some(5), Some(5), Some(5), Some(5))
        );
        assert_eq!((a.epfd, a.utc_second), (Some(1), Some(50)));
        assert!(!a.off_position && !a.virtual_aid && !a.assigned);
    }

    #[test]
    fn aton_name_extension_keeps_a_space_at_the_join() {
        let line = W::default()
            .u(6, 21)
            .u(2, 0)
            .u(30, 992_271_001)
            .u(5, 30)
            .text(20, "ABCDEFGHIJKLMNOPQRS ")
            .u(1, 0)
            .u(28, (-3.5 * 600_000.0) as i64 as u64 & 0x0FFF_FFFF)
            .u(27, (47.25 * 600_000.0) as u64)
            .u(30, 0)
            .u(4, 7)
            .u(6, 10)
            .u(1, 1) // off position
            .u(8, 0)
            .u(1, 0)
            .u(1, 1) // virtual
            .u(1, 0)
            .u(1, 0)
            .text(3, "TUV")
            .sentence();
        let AisMessage::AidToNavigation(a) = one(&line) else {
            panic!()
        };
        assert_eq!(a.name.as_deref(), Some("ABCDEFGHIJKLMNOPQRS TUV"));
        assert!(a.off_position && a.virtual_aid);
        assert!(close(a.longitude.unwrap(), -3.5) && close(a.latitude.unwrap(), 47.25));
    }

    #[test]
    fn decodes_channel_management_for_an_area() {
        let (t, mmsi, kind) = control_of(one("!AIVDM,1,1,,A,F030ot22N2P6aoQbhe4736L20000,0*1A"));
        assert_eq!((t, mmsi), (22, 3_160_048));
        let ControlKind::ChannelManagement {
            channel_a,
            channel_b,
            txrx_mode,
            low_power,
            area,
            dest_mmsis,
            zone_size_nm,
        } = kind
        else {
            panic!()
        };
        assert_eq!(
            (channel_a, channel_b, txrx_mode, low_power),
            (2087, 2088, 0, false)
        );
        let area = area.unwrap();
        assert!((area.ne_lat.unwrap() - 45.55).abs() < 0.01);
        assert!((area.ne_lon.unwrap() + 73.50).abs() < 0.01);
        assert!((area.sw_lat.unwrap() - 42.33).abs() < 0.01);
        assert!((area.sw_lon.unwrap() + 80.17).abs() < 0.01);
        assert!(dest_mmsis.is_empty());
        // Raw 4: zones are 1-8 nm for 0-7.
        assert_eq!(zone_size_nm, 5);
    }

    #[test]
    fn decodes_group_assignment() {
        let (t, mmsi, kind) = control_of(one("!AIVDM,1,1,,B,G02:Kn01R`sn@291nj600000900,2*12"));
        assert_eq!((t, mmsi), (23, 2_268_120));
        let ControlKind::GroupAssignment {
            area,
            station_type,
            ship_type,
            txrx_mode,
            interval,
            quiet_min,
        } = kind
        else {
            panic!()
        };
        assert!((area.ne_lat.unwrap() - 30642.0 / 600.0).abs() < 0.1);
        assert!((area.ne_lon.unwrap() - 1578.0 / 600.0).abs() < 0.1);
        assert!((area.sw_lat.unwrap() - 30408.0 / 600.0).abs() < 0.1);
        assert!((area.sw_lon.unwrap() - 1096.0 / 600.0).abs() < 0.1);
        // 6 = regional; interval 9 = next shorter reporting interval.
        assert_eq!(
            (station_type, ship_type, txrx_mode, interval, quiet_min),
            (6, None, 0, 9, None)
        );
    }

    #[test]
    #[allow(clippy::type_complexity)] // a row of expected fields
    fn decodes_single_slot_binary_variants() {
        let msgs = all(&[
            "!AIVDM,1,1,,A,I6SWo?8P00a3PKpEKEVj0?vNP<65,0*73",
            "!AIVDM,1,1,,A,I8IRGB40QPPa0:<HP::V=gwv0l48,0*0E",
            "!AIVDM,1,1,,A,I6SWVNP001a3P8FEKNf=Qb0@00S8,0*6B",
        ]);
        let got: Vec<(u32, Option<u32>, Option<u16>, Option<u8>)> = msgs
            .iter()
            .map(|m| match m {
                AisMessage::Binary(b) if b.msg_type == 25 => (b.mmsi, b.dest_mmsi, b.dac, b.fi),
                other => panic!("{other:?}"),
            })
            .collect();
        // Not addressed + structured: the application id (DAC 2, FI 6)
        // follows the flags at bit 40, as ITU-R M.1371 Table 74 and gpsd
        // say. nmea-parser 0.11 reads it at bit 70 and gets 16424.
        assert_eq!(
            got,
            vec![
                (440_006_460, Some(134_218_384), None, None),
                (563_648_328, None, Some(2), Some(6)),
                (440_002_170, None, None, None),
            ]
        );
    }

    #[test]
    #[allow(clippy::type_complexity)] // a row of expected fields
    fn decodes_multiple_slot_binary_without_its_radio_status() {
        let msgs = all(&[
            "!AIVDM,1,1,,A,JB3R0GO7p>vQL8tjw0b5hqpd0706kh9d3lR2vbl0400,2*40",
            "!AIVDM,1,1,,,Jl@bhbmCU`:lwOd0,0*48",
        ]);
        let got: Vec<(u32, Option<u32>, Option<u16>, Option<u8>, usize)> = msgs
            .iter()
            .map(|m| match m {
                AisMessage::Binary(b) if b.msg_type == 26 => {
                    (b.mmsi, b.dest_mmsi, b.dac, b.fi, b.payload_bits)
                }
                other => panic!("{other:?}"),
            })
            .collect();
        // 16 characters = 96 bits: 40 header, 16 application id at bit 40
        // (DAC 334, FI 22; nmea-parser 0.11 reads bit 70), 20 data bits, 20
        // bits of radio status that are not data.
        // Addressed + structured: application id after the destination, at
        // bit 70 (DAC 368, FI 35); nmea-parser 0.11 leaves it out.
        assert_eq!(
            (got[0].0, got[0].1, got[0].2, got[0].3),
            (137_920_605, Some(838_351_848), Some(368), Some(35))
        );
        assert_eq!(got[1], (285_913_259, None, Some(334), Some(22), 20));
    }

    #[test]
    fn decodes_long_range_position_without_a_class() {
        // nmea-parser's vector: position checked against it. Its SOG/COG
        // (1 kn, 290 deg) are read from bit 62, inside the latitude; the spec
        // puts speed at bit 79 and course at 85.
        let AisMessage::Position(p) = one("!AIVDM,1,1,,B,KC5E2b@U19PFdLbMuc5=ROv62<7m,0*16") else {
            panic!()
        };
        assert_eq!((p.msg_type, p.mmsi, p.class), (27, 206_914_217, None));
        assert_eq!(p.nav_status, Some(2));
        assert!((p.latitude.unwrap() - 4.84).abs() < 1e-6);
        assert!((p.longitude.unwrap() - 137.023_333).abs() < 1e-6);
        assert_eq!((p.sog_kn, p.cog_deg), (Some(57.0), Some(167.0)));
        assert_eq!(
            (p.heading_deg, p.rot_deg_min, p.utc_second),
            (None, None, None)
        );
    }

    #[test]
    fn long_range_position_built_from_the_spec() {
        let line = W::default()
            .u(6, 27)
            .u(2, 3)
            .u(30, 227_000_003)
            .u(1, 1)
            .u(1, 0)
            .u(4, 1) // at anchor
            .u(18, (-2.5 * 600.0) as i64 as u64 & 0x3FFFF)
            .u(17, (47.1_f64 * 600.0).round() as u64)
            .u(6, 63) // speed n/a
            .u(9, 511) // course n/a
            .u(1, 0)
            .u(1, 0)
            .sentence();
        let AisMessage::Position(p) = one(&line) else {
            panic!()
        };
        assert_eq!((p.msg_type, p.class, p.nav_status), (27, None, Some(1)));
        assert!(p.position_accuracy);
        assert!(close(p.longitude.unwrap(), -2.5) && close(p.latitude.unwrap(), 47.1));
        assert_eq!((p.sog_kn, p.cog_deg), (None, None));
    }

    #[test]
    fn truncated_messages_are_too_short_not_garbage() {
        let short_sar = W::default()
            .u(6, 9)
            .u(2, 0)
            .u(30, 111_232_511)
            .u(60, 0)
            .sentence();
        assert!(matches!(
            AisAssembler::default().push("rx", &short_sar, 0),
            Err(AisError::TooShort(9))
        ));
        let short_aton = W::default()
            .u(6, 21)
            .u(2, 0)
            .u(30, 992_271_001)
            .u(60, 0)
            .u(60, 0)
            .u(60, 0)
            .u(20, 0)
            .sentence();
        assert!(matches!(
            AisAssembler::default().push("rx", &short_aton, 0),
            Err(AisError::TooShort(21))
        ));
    }

    #[test]
    fn reserved_types_are_reported_not_rejected() {
        for t in [0u64, 28, 63] {
            let line = W::default()
                .u(6, t)
                .u(2, 0)
                .u(30, 227_000_001)
                .u(30, 0)
                .sentence();
            assert!(
                matches!(one(&line), AisMessage::Other { msg_type, mmsi: 227_000_001 } if u64::from(msg_type) == t),
                "type {t}"
            );
        }
    }

    #[test]
    fn every_type_has_a_name_and_a_variant() {
        assert_eq!(msg_type_name(21), "Aid to navigation");
        assert_eq!(msg_type_name(28), "Reserved");
        for t in AIS_MESSAGE_TYPES {
            assert_ne!(msg_type_name(t), "Reserved", "type {t}");
        }
    }

    #[test]
    fn messages_serialise_for_storage_and_the_webview() {
        let (_, _, kind) = control_of(one("!AIVDM,1,1,,B,:5MlU41GMK6@,0*6C"));
        let json = serde_json::to_value(AisControl {
            msg_type: 10,
            mmsi: 366_814_480,
            kind,
        })
        .unwrap();
        assert_eq!(json["kind"], "utc_inquiry");
        assert_eq!(json["dest_mmsi"], 366_832_740);
    }

    #[test]
    fn type_filter_is_static_and_refuses_unknown_types() {
        let f = AisTypeFilter::from_csv(" 4, 8,21 ").unwrap();
        assert!(f.ignores(4) && f.ignores(8) && f.ignores(21));
        assert!(!f.ignores(1) && !f.ignores(0) && !f.ignores(63));
        assert_eq!(f.types(), vec![4, 8, 21]);
        assert!(AisTypeFilter::from_csv("").unwrap().is_empty());
        assert!(AisTypeFilter::from_list(&[0]).is_err());
        assert!(AisTypeFilter::from_list(&[28]).is_err());
        assert!(AisTypeFilter::from_csv("4,x").is_err());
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
