//! Sentence checks: what the connector needs to forward a line, and no more.
//!
//! Deliberately not `adsb_data_engine::ais_parser`: the engine links DuckDB,
//! which an edge connector must not carry. This is only framing and checksum;
//! the tests share their reference sentences with the engine's decoder.

/// Why a line is not forwarded.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LineError {
    /// Not an `!xxVDM` / `!xxVDO` sentence (other NMEA, noise).
    NotAis,
    /// No `*hh` checksum or not hex.
    Malformed,
    /// Checksum does not match: corrupted in transit.
    Checksum,
}

/// Checks one line and returns the sentence to forward: trimmed, with any NMEA
/// 4.0 tag block (`\s:rx,c:...*hh\`) kept, since it carries the decoder's
/// timestamp and is part of what consumers accept.
pub fn check(line: &str) -> Result<&str, LineError> {
    let line = line.trim();
    let sentence = match line.strip_prefix('\\') {
        Some(rest) => rest
            .find('\\')
            .map(|i| &rest[i + 1..])
            .ok_or(LineError::Malformed)?,
        None => line,
    };
    let body_cs = sentence.strip_prefix('!').ok_or(LineError::NotAis)?;
    let (body, cs) = body_cs.rsplit_once('*').ok_or(LineError::Malformed)?;
    let kind = body.get(2..5).ok_or(LineError::NotAis)?;
    if kind != "VDM" && kind != "VDO" {
        return Err(LineError::NotAis);
    }
    let expected = cs
        .get(..2)
        .and_then(|h| u8::from_str_radix(h, 16).ok())
        .ok_or(LineError::Malformed)?;
    let actual = body.bytes().fold(0u8, |a, b| a ^ b);
    if expected != actual {
        return Err(LineError::Checksum);
    }
    Ok(line)
}

/// How long the fragments of a dropped message are waited for.
pub const FRAGMENT_MAX_AGE_MS: i64 = 5_000;

/// Drops sentences of configured message types (`drop_types`) before they
/// reach MQTT, without decoding them. The type is the first six bits of the
/// payload, i.e. its first character, but only the first fragment of a
/// multi-sentence message carries it, so the gate remembers which messages it
/// is dropping (by channel and sequence id) until their last fragment.
#[derive(Debug, Default)]
pub struct TypeGate {
    drop: u32,
    /// `(channel, sequence id)` of a message being dropped -> when it began.
    dropping: std::collections::HashMap<(String, String), i64>,
}

impl TypeGate {
    /// A type outside 1..=27 is refused, so a typo fails loudly.
    pub fn new(types: &[u8]) -> Result<Self, String> {
        let mut drop = 0u32;
        for &t in types {
            if !(1..=27).contains(&t) {
                return Err(format!("drop_types: AIS message type {t} is not in 1..=27"));
            }
            drop |= 1 << t;
        }
        Ok(Self {
            drop,
            dropping: Default::default(),
        })
    }

    pub fn is_empty(&self) -> bool {
        self.drop == 0
    }

    /// Whether a sentence that passed [`check`] is dropped.
    pub fn drops(&mut self, sentence: &str, now_ms: i64) -> bool {
        if self.drop == 0 {
            return false;
        }
        self.dropping
            .retain(|_, started| now_ms - *started <= FRAGMENT_MAX_AGE_MS);
        let Some(f) = Fields::of(sentence) else {
            return false;
        };
        let key = (f.channel.to_string(), f.sequence.to_string());
        if f.number == 1 {
            // A new first fragment ends whatever used that sequence id before.
            self.dropping.remove(&key);
            let dropped = sixbit_type(f.payload).is_some_and(|t| self.drop & (1 << t) != 0);
            if dropped && f.count > 1 {
                self.dropping.insert(key, now_ms);
            }
            return dropped;
        }
        let dropped = self.dropping.contains_key(&key);
        if dropped && f.number == f.count {
            self.dropping.remove(&key);
        }
        dropped
    }
}

/// The framing fields of a checked sentence.
struct Fields<'a> {
    count: u8,
    number: u8,
    sequence: &'a str,
    channel: &'a str,
    payload: &'a str,
}

impl<'a> Fields<'a> {
    fn of(sentence: &'a str) -> Option<Self> {
        let s = match sentence.strip_prefix('\\') {
            Some(rest) => &rest[rest.find('\\')? + 1..],
            None => sentence,
        };
        let body = s.strip_prefix('!')?.rsplit_once('*')?.0;
        let f: Vec<&str> = body.split(',').collect();
        if f.len() != 7 {
            return None;
        }
        Some(Self {
            count: f[1].parse().ok()?,
            number: f[2].parse().ok()?,
            sequence: f[3],
            channel: f[4],
            payload: f[5],
        })
    }
}

/// The message type: the first payload character, de-armoured.
fn sixbit_type(payload: &str) -> Option<u32> {
    let c = u32::from(*payload.as_bytes().first()?);
    if !(48..=119).contains(&c) || (88..=95).contains(&c) {
        return None;
    }
    let v = c - 48;
    Some(if v > 40 { v - 8 } else { v })
}

#[cfg(test)]
mod tests {
    use super::*;

    // Shared with adsb_data_engine::ais_parser's tests.
    pub const TYPE1: &str = "!AIVDM,1,1,,B,177KQJ5000G?tO`K>RA1wUbN0TKH,0*5C";
    pub const TYPE5_2: &str = "!AIVDM,2,2,1,A,88888888880,2*25";

    #[test]
    fn accepts_valid_sentences_and_trims() {
        assert_eq!(check(TYPE1), Ok(TYPE1));
        assert_eq!(check(&format!("{TYPE5_2}\r\n")), Ok(TYPE5_2));
        assert!(check(&TYPE1.replace("AIVDM", "AIVDO").replace("*5C", "*5E")).is_ok());
    }

    #[test]
    fn keeps_a_tag_block() {
        let line = format!("\\s:rx1,c:1700000000*00\\{TYPE1}");
        assert_eq!(check(&line), Ok(line.as_str()));
    }

    #[test]
    fn rejects_bad_checksum_other_nmea_and_noise() {
        assert_eq!(
            check(&TYPE1.replace("*5C", "*5D")),
            Err(LineError::Checksum)
        );
        assert_eq!(check("$GPGGA,123519,4807.038,N*47"), Err(LineError::NotAis));
        assert_eq!(check("MSG,3,1,1,4CA2D6"), Err(LineError::NotAis));
        assert_eq!(check("!AIVDM,1,1,,A,abc,0"), Err(LineError::Malformed));
        assert_eq!(check("!AIVDM,1,1,,A,abc,0*ZZ"), Err(LineError::Malformed));
        assert_eq!(check(""), Err(LineError::NotAis));
    }

    const TYPE5_1: &str =
        "!AIVDM,2,1,1,A,55?MbV02;H;s<HtKR20EHE:0@T4@Dn2222222216L961O5Gf0NSQEp6ClRp8,0*1C";
    const TYPE21_1: &str = "!AIVDM,2,1,5,B,E1mg=5J1T4W0h97aRh6ba84<h2d;W:Te=eLvH50```q,0*46";
    const TYPE21_2: &str = "!AIVDM,2,2,5,B,:D44QDlp0C1DU00,2*36";
    const TYPE4: &str = "!AIVDM,1,1,,A,403OviQuMGCqWrRO9>E6fE700@GO,0*4D";

    #[test]
    fn an_empty_gate_drops_nothing() {
        let mut g = TypeGate::new(&[]).unwrap();
        assert!(g.is_empty());
        assert!(!g.drops(TYPE4, 0));
    }

    #[test]
    fn single_sentences_are_dropped_by_type() {
        let mut g = TypeGate::new(&[4]).unwrap();
        assert!(g.drops(TYPE4, 0));
        assert!(!g.drops(TYPE1, 0));
        // A tag block in front does not hide the type.
        assert!(g.drops(&format!("\\s:rx1*00\\{TYPE4}"), 0));
    }

    #[test]
    fn every_fragment_of_a_dropped_message_goes() {
        let mut g = TypeGate::new(&[21]).unwrap();
        assert!(g.drops(TYPE21_1, 0));
        assert!(g.drops(TYPE21_2, 10));
        // Done: the sequence id is free again.
        assert!(g.dropping.is_empty());
    }

    #[test]
    fn a_kept_message_keeps_its_fragments_even_on_a_reused_sequence_id() {
        let mut g = TypeGate::new(&[21]).unwrap();
        // A type 21 on channel A / seq 1 starts, then a type 5 reuses seq 1:
        // the type 5's second half must be forwarded.
        let t21_a1 = TYPE21_1.replace(",5,B,", ",1,A,");
        assert!(g.drops(&t21_a1, 0));
        assert!(!g.drops(TYPE5_1, 5));
        assert!(!g.drops(TYPE5_2, 6));
    }

    #[test]
    fn other_channels_and_sequences_are_not_confused() {
        let mut g = TypeGate::new(&[21]).unwrap();
        assert!(g.drops(TYPE21_1, 0)); // B, seq 5
        assert!(!g.drops(TYPE5_2, 1)); // A, seq 1: not ours
        assert!(g.drops(TYPE21_2, 2));
    }

    #[test]
    fn a_lost_last_fragment_is_forgotten_after_a_while() {
        let mut g = TypeGate::new(&[21]).unwrap();
        assert!(g.drops(TYPE21_1, 0));
        assert!(!g.drops(TYPE21_2, FRAGMENT_MAX_AGE_MS + 1));
    }

    #[test]
    fn types_outside_1_to_27_are_refused() {
        assert!(TypeGate::new(&[0]).is_err());
        assert!(TypeGate::new(&[28]).is_err());
    }
}
