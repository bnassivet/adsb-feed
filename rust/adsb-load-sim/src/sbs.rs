//! SBS-1 (BaseStation) line formatting, field-compatible with dump1090's
//! port 30003 output and with `skills/run-adsb-desktop/mock_dump1090.py`.

/// The variable part of an SBS-1 line: fields 10–21. `None` is an empty field.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct SbsFields {
    pub callsign: Option<String>,
    pub altitude_ft: Option<i32>,
    pub ground_speed_kts: Option<f64>,
    pub track_deg: Option<f64>,
    pub lat: Option<f64>,
    pub lon: Option<f64>,
    pub vertical_rate_fpm: Option<i32>,
    pub squawk: Option<String>,
    pub emergency: bool,
    pub on_ground: bool,
}

/// Date and time fields as dump1090 writes them: `2026/12/03`, `14:05:09.123`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SbsTime {
    pub date: String,
    pub time: String,
}

impl SbsTime {
    pub fn from_datetime<Tz: chrono::TimeZone>(t: &chrono::DateTime<Tz>) -> Self
    where
        Tz::Offset: std::fmt::Display,
    {
        Self {
            date: t.format("%Y/%m/%d").to_string(),
            time: t.format("%H:%M:%S%.3f").to_string(),
        }
    }

    /// Local wall-clock time, as dump1090 stamps it (the pipeline resolves it
    /// with `dump1090_tz`).
    pub fn now() -> Self {
        Self::from_datetime(&chrono::Local::now())
    }
}

/// One full SBS-1 line, `\r\n`-terminated, 22 comma-separated fields.
pub fn format_line(transmission_type: u8, hex: &str, time: &SbsTime, f: &SbsFields) -> String {
    use std::fmt::Write;
    let SbsTime { date, time } = time;
    let mut s = String::with_capacity(160);
    // Fields 0-9: type, transmission type, session, aircraft id, hex, flight id,
    // generated date/time, logged date/time (dump1090 writes the same instant).
    let _ = write!(
        s,
        "MSG,{transmission_type},1,1,{hex},1,{date},{time},{date},{time},"
    );
    push_opt(&mut s, f.callsign.as_deref());
    push_num(&mut s, f.altitude_ft.map(|v| v.to_string()));
    push_num(&mut s, f.ground_speed_kts.map(|v| format!("{v:.1}")));
    push_num(&mut s, f.track_deg.map(|v| format!("{v:.1}")));
    push_num(&mut s, f.lat.map(|v| format!("{v:.5}")));
    push_num(&mut s, f.lon.map(|v| format!("{v:.5}")));
    push_num(&mut s, f.vertical_rate_fpm.map(|v| v.to_string()));
    push_opt(&mut s, f.squawk.as_deref());
    // alert, emergency, spi, on-ground: dump1090 writes -1 for true.
    let flag = |b: bool| if b { "-1" } else { "0" };
    let _ = write!(s, "0,{},0,{}\r\n", flag(f.emergency), flag(f.on_ground));
    s
}

fn push_opt(s: &mut String, v: Option<&str>) {
    s.push_str(v.unwrap_or(""));
    s.push(',');
}

fn push_num(s: &mut String, v: Option<String>) {
    push_opt(s, v.as_deref());
}

#[cfg(test)]
mod tests {
    use super::*;
    use adsb_data_engine::sbs_parser::{parse_sbs_message, parse_sbs_raw_fields};
    use chrono::TimeZone;

    fn t() -> SbsTime {
        let dt = chrono::Utc.with_ymd_and_hms(2026, 12, 3, 14, 5, 9).unwrap()
            + chrono::Duration::milliseconds(7);
        SbsTime::from_datetime(&dt)
    }

    #[test]
    fn time_fields_match_dump1090_layout() {
        assert_eq!(
            t(),
            SbsTime {
                date: "2026/12/03".into(),
                time: "14:05:09.007".into()
            }
        );
    }

    #[test]
    fn line_has_22_fields_and_crlf() {
        let line = format_line(3, "F00001", &t(), &SbsFields::default());
        assert!(line.ends_with("\r\n"));
        assert_eq!(line.trim_end().split(',').count(), 22);
        assert!(
            line.starts_with("MSG,3,1,1,F00001,1,2026/12/03,14:05:09.007,2026/12/03,14:05:09.007,")
        );
    }

    #[test]
    fn position_round_trips_through_the_pipeline_parser() {
        let f = SbsFields {
            altitude_ft: Some(35000),
            lat: Some(46.71791),
            lon: Some(-2.33717),
            ..Default::default()
        };
        let line = format_line(3, "F00001", &t(), &f);
        let p = parse_sbs_message(line.trim_end()).expect("parses");
        assert_eq!(p.hex_ident, "F00001");
        assert_eq!(p.altitude, Some(35000.0));
        assert!((p.latitude.unwrap() - 46.71791).abs() < 1e-5);
        assert!((p.longitude.unwrap() + 2.33717).abs() < 1e-5);
        assert_eq!(p.is_on_ground, Some(false));
        assert_eq!(p.timestamp, "2026/12/03 14:05:09.007");
        let (_, kind, tt) = parse_sbs_raw_fields(line.trim_end()).unwrap();
        assert_eq!((kind.as_str(), tt), ("MSG,3", Some(3)));
    }

    #[test]
    fn every_field_round_trips() {
        let f = SbsFields {
            callsign: Some("LD0042".into()),
            altitude_ft: Some(1200),
            ground_speed_kts: Some(15.0),
            track_deg: Some(271.5),
            lat: Some(1.0),
            lon: Some(2.0),
            vertical_rate_fpm: Some(-640),
            squawk: Some("7700".into()),
            emergency: true,
            on_ground: true,
        };
        let p = parse_sbs_message(format_line(2, "F0ABCD", &t(), &f).trim_end()).unwrap();
        assert_eq!(p.callsign.as_deref(), Some("LD0042"));
        assert_eq!(p.ground_speed, Some(15.0));
        assert_eq!(p.track, Some(271.5));
        assert_eq!(p.vertical_rate, Some(-640.0));
        assert_eq!(p.squawk.as_deref(), Some("7700"));
        assert_eq!(p.is_on_ground, Some(true));
    }

    #[test]
    fn empty_fields_parse_as_absent() {
        let p = parse_sbs_message(format_line(5, "F00002", &t(), &SbsFields::default()).trim_end())
            .unwrap();
        assert_eq!((p.callsign, p.altitude, p.latitude), (None, None, None));
    }
}
