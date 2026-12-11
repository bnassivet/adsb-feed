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
}
