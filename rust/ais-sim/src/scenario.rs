//! Scenario file: the ships to simulate, and optionally fixed stations
//! (`[[station]]`: AIS base stations and aids to navigation) and SAR aircraft
//! (`[[sar]]`).
//!
//! A ship starts either relative to the centre point (the receiver), as a
//! bearing and a distance, so the same file works for any receiver, or at a
//! fixed `latitude` / `longitude`, for a ship that belongs to one place.
//!
//! ```toml
//! [[ship]]
//! mmsi = 227000001
//! class = "A"
//! name = "SIM ATLANTIQUE"
//! bearing_deg = 250
//! distance_nm = 12
//! sog_kn = 14.5
//! cog_deg = 320
//! ```

use serde::Deserialize;

/// The scenario shipped with the simulator.
pub const DEMO: &str = include_str!("../scenarios/demo.toml");

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
pub enum ShipClass {
    A,
    B,
}

/// One waypoint, relative to the centre: `[bearing_deg, distance_nm]`.
pub type RelativePoint = [f64; 2];

#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ShipSpec {
    pub mmsi: u32,
    pub class: ShipClass,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub callsign: String,
    #[serde(default)]
    pub imo: u32,
    /// AIS ship type: 30 fishing, 36 sailing, 37 pleasure, 60 passenger,
    /// 70 cargo, 80 tanker...
    #[serde(default)]
    pub ship_type: u8,
    #[serde(default)]
    pub length_m: u16,
    #[serde(default)]
    pub beam_m: u16,
    #[serde(default)]
    pub draught_m: f64,
    #[serde(default)]
    pub destination: String,
    /// Start position relative to the centre...
    #[serde(default)]
    pub bearing_deg: Option<f64>,
    #[serde(default)]
    pub distance_nm: Option<f64>,
    /// ...or a fixed one, in degrees (WGS84). Exactly one of the two pairs.
    #[serde(default)]
    pub latitude: Option<f64>,
    #[serde(default)]
    pub longitude: Option<f64>,
    #[serde(default)]
    pub sog_kn: f64,
    #[serde(default)]
    pub cog_deg: f64,
    /// Class A only: 0 under way using engine, 1 at anchor, 5 moored,
    /// 7 engaged in fishing, 8 under way sailing.
    #[serde(default)]
    pub nav_status: u8,
    /// Class A only, degrees per minute; positive = turning right.
    #[serde(default)]
    pub rot_deg_min: f64,
    /// A loop the ship sails around at `sog_kn`, relative to the centre. Empty
    /// = straight line on `cog_deg` (turning by `rot_deg_min`).
    #[serde(default)]
    pub waypoints: Vec<RelativePoint>,
}

impl ShipSpec {
    /// Anchored or moored: reported every 3 minutes and does not move.
    pub fn is_stationary(&self) -> bool {
        self.class == ShipClass::A && matches!(self.nav_status, 1 | 5)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum StationKind {
    /// AIS base station: type 4 every 10 s.
    Base,
    /// Aid to navigation: type 21 every 3 min.
    Aton,
}

/// A fixed station: a base station or an aid to navigation.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct StationSpec {
    pub mmsi: u32,
    pub kind: StationKind,
    /// Aids only: up to 34 characters.
    #[serde(default)]
    pub name: String,
    /// Aids only, 0-31: 20-23 cardinal N/E/S/W, 24 port, 25 starboard,
    /// 28 isolated danger, 29 safe water, 30 special mark.
    #[serde(default)]
    pub aid_type: u8,
    /// Aids only: broadcast for a mark that carries no AIS of its own.
    #[serde(default)]
    pub virtual_aid: bool,
    /// Aids only: the buoy reports itself away from its charted position.
    #[serde(default)]
    pub off_position: bool,
    #[serde(default)]
    pub length_m: u16,
    #[serde(default)]
    pub beam_m: u16,
    #[serde(default)]
    pub bearing_deg: Option<f64>,
    #[serde(default)]
    pub distance_nm: Option<f64>,
    #[serde(default)]
    pub latitude: Option<f64>,
    #[serde(default)]
    pub longitude: Option<f64>,
    /// A safety broadcast (type 14) this station repeats every 10 minutes.
    #[serde(default)]
    pub safety_text: Option<String>,
}

/// A search-and-rescue aircraft (type 9 every 10 s).
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SarSpec {
    pub mmsi: u32,
    pub altitude_m: u16,
    #[serde(default)]
    pub sog_kn: f64,
    #[serde(default)]
    pub cog_deg: f64,
    #[serde(default)]
    pub bearing_deg: Option<f64>,
    #[serde(default)]
    pub distance_nm: Option<f64>,
    #[serde(default)]
    pub latitude: Option<f64>,
    #[serde(default)]
    pub longitude: Option<f64>,
    /// A loop flown at `sog_kn`, relative to the centre (a search pattern).
    #[serde(default)]
    pub waypoints: Vec<RelativePoint>,
}

impl SarSpec {
    /// Flown with the ships' kinematics: as a ship that is never at rest.
    pub fn as_ship(&self) -> ShipSpec {
        ShipSpec {
            mmsi: self.mmsi,
            class: ShipClass::A,
            name: String::new(),
            callsign: String::new(),
            imo: 0,
            ship_type: 0,
            length_m: 0,
            beam_m: 0,
            draught_m: 0.0,
            destination: String::new(),
            bearing_deg: self.bearing_deg,
            distance_nm: self.distance_nm,
            latitude: self.latitude,
            longitude: self.longitude,
            sog_kn: self.sog_kn,
            cog_deg: self.cog_deg,
            nav_status: 0,
            rot_deg_min: 0.0,
            waypoints: self.waypoints.clone(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Scenario {
    #[serde(default)]
    pub ship: Vec<ShipSpec>,
    #[serde(default)]
    pub station: Vec<StationSpec>,
    #[serde(default)]
    pub sar: Vec<SarSpec>,
}

/// Exactly one of the two placements, on the globe.
fn check_position(
    mmsi: u32,
    rel: (Option<f64>, Option<f64>),
    abs: (Option<f64>, Option<f64>),
) -> Result<(), String> {
    match (rel.0, rel.1, abs.0, abs.1) {
        (Some(_), Some(d), None, None) if d < 0.0 => {
            Err(format!("mmsi {mmsi}: negative speed or distance"))
        }
        (Some(_), Some(_), None, None) => Ok(()),
        (None, None, Some(lat), Some(lon)) => {
            if !(-90.0..=90.0).contains(&lat) || !(-180.0..=180.0).contains(&lon) {
                return Err(format!("mmsi {mmsi}: latitude/longitude out of range"));
            }
            Ok(())
        }
        _ => Err(format!(
            "mmsi {mmsi}: give bearing_deg + distance_nm, or latitude + longitude"
        )),
    }
}

impl Scenario {
    pub fn parse(text: &str) -> Result<Self, String> {
        let s: Scenario = toml::from_str(text).map_err(|e| e.to_string())?;
        s.validate()?;
        Ok(s)
    }

    pub fn demo() -> Self {
        Self::parse(DEMO).expect("the bundled demo scenario is valid")
    }

    fn validate(&self) -> Result<(), String> {
        if self.ship.is_empty() && self.station.is_empty() && self.sar.is_empty() {
            return Err("scenario defines no [[ship]], [[station]] or [[sar]]".into());
        }
        let mut seen = std::collections::HashSet::new();
        let all = self
            .ship
            .iter()
            .map(|s| s.mmsi)
            .chain(self.station.iter().map(|s| s.mmsi))
            .chain(self.sar.iter().map(|s| s.mmsi));
        for mmsi in all {
            if !(1..=999_999_999).contains(&mmsi) {
                return Err(format!("mmsi {mmsi} is not a 9-digit number"));
            }
            if !seen.insert(mmsi) {
                return Err(format!("mmsi {mmsi} is used twice"));
            }
        }
        for st in &self.station {
            if st.aid_type > 31 {
                return Err(format!(
                    "mmsi {}: aid_type {} above 31",
                    st.mmsi, st.aid_type
                ));
            }
            check_position(
                st.mmsi,
                (st.bearing_deg, st.distance_nm),
                (st.latitude, st.longitude),
            )?;
        }
        for sar in &self.sar {
            if sar.sog_kn < 0.0 {
                return Err(format!("mmsi {}: negative speed or distance", sar.mmsi));
            }
            check_position(
                sar.mmsi,
                (sar.bearing_deg, sar.distance_nm),
                (sar.latitude, sar.longitude),
            )?;
        }
        for s in &self.ship {
            if s.nav_status > 15 {
                return Err(format!(
                    "mmsi {}: nav_status {} above 15",
                    s.mmsi, s.nav_status
                ));
            }
            if s.sog_kn < 0.0 {
                return Err(format!("mmsi {}: negative speed or distance", s.mmsi));
            }
            check_position(
                s.mmsi,
                (s.bearing_deg, s.distance_nm),
                (s.latitude, s.longitude),
            )?;
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn demo_has_class_a_and_b_ships_and_an_anchored_one() {
        let s = Scenario::demo();
        assert!(s.ship.len() >= 4);
        assert!(s.ship.iter().filter(|s| s.class == ShipClass::A).count() >= 2);
        assert!(s.ship.iter().filter(|s| s.class == ShipClass::B).count() >= 2);
        assert!(s.ship.iter().any(ShipSpec::is_stationary));
        assert!(s.ship.iter().any(|s| !s.waypoints.is_empty()));
    }

    #[test]
    fn minimal_ship_uses_defaults() {
        let s = Scenario::parse(
            "[[ship]]\nmmsi = 227000009\nclass = \"B\"\nbearing_deg = 90\ndistance_nm = 2\n",
        )
        .unwrap();
        assert_eq!(s.ship[0].sog_kn, 0.0);
        assert_eq!(s.ship[0].name, "");
        assert!(!s.ship[0].is_stationary());
    }

    #[test]
    fn a_ship_is_placed_either_relative_or_absolute_never_both() {
        let abs = Scenario::parse("[[ship]]\nmmsi=1\nclass=\"B\"\nlatitude=46.7\nlongitude=-2.3\n")
            .unwrap();
        assert_eq!(abs.ship[0].latitude, Some(46.7));
        for bad in [
            // Neither.
            "[[ship]]\nmmsi=1\nclass=\"B\"\n",
            // Both.
            "[[ship]]\nmmsi=1\nclass=\"B\"\nlatitude=46.7\nlongitude=-2.3\nbearing_deg=0\ndistance_nm=1\n",
            // Half of each.
            "[[ship]]\nmmsi=1\nclass=\"B\"\nlatitude=46.7\nbearing_deg=0\n",
            // Off the globe.
            "[[ship]]\nmmsi=1\nclass=\"B\"\nlatitude=96.7\nlongitude=-2.3\n",
        ] {
            assert!(Scenario::parse(bad).is_err(), "accepted: {bad}");
        }
    }

    #[test]
    fn rejects_duplicates_bad_mmsi_unknown_keys_and_empty() {
        let dup = "[[ship]]\nmmsi=1\nclass=\"A\"\nbearing_deg=0\ndistance_nm=1\n".repeat(2);
        assert!(Scenario::parse(&dup).unwrap_err().contains("twice"));
        assert!(
            Scenario::parse("[[ship]]\nmmsi=0\nclass=\"A\"\nbearing_deg=0\ndistance_nm=1\n")
                .is_err()
        );
        assert!(
            Scenario::parse(
                "[[ship]]\nmmsi=1\nclass=\"A\"\nbearing_deg=0\ndistance_nm=1\nspeed=3\n"
            )
            .is_err()
        );
        assert!(Scenario::parse("").unwrap_err().contains("no [[ship]]"));
    }

    #[test]
    fn stations_and_sar_aircraft_are_parsed_and_validated() {
        let s = Scenario::parse(
            "[[station]]\nmmsi=2275000\nkind=\"base\"\nbearing_deg=90\ndistance_nm=1\nsafety_text=\"SECURITE\"\n\
             [[station]]\nmmsi=992271001\nkind=\"aton\"\naid_type=20\nvirtual_aid=true\nlatitude=46.5\nlongitude=-2.5\n\
             [[sar]]\nmmsi=111227001\naltitude_m=300\nsog_kn=90\nbearing_deg=200\ndistance_nm=5\n",
        )
        .unwrap();
        assert_eq!(s.station[0].kind, StationKind::Base);
        assert_eq!(s.station[0].safety_text.as_deref(), Some("SECURITE"));
        assert!(s.station[1].virtual_aid);
        assert_eq!(s.sar[0].altitude_m, 300);
        assert!(s.ship.is_empty());
        for bad in [
            // A station and a ship sharing an MMSI.
            "[[station]]\nmmsi=1\nkind=\"base\"\nbearing_deg=0\ndistance_nm=1\n[[ship]]\nmmsi=1\nclass=\"A\"\nbearing_deg=0\ndistance_nm=1\n",
            "[[station]]\nmmsi=1\nkind=\"aton\"\naid_type=40\nbearing_deg=0\ndistance_nm=1\n",
            "[[station]]\nmmsi=1\nkind=\"light\"\nbearing_deg=0\ndistance_nm=1\n",
            "[[sar]]\nmmsi=1\naltitude_m=300\n",
        ] {
            assert!(Scenario::parse(bad).is_err(), "accepted: {bad}");
        }
    }

    #[test]
    fn demo_has_a_base_station_aids_a_sar_aircraft_and_a_safety_broadcast() {
        let s = Scenario::demo();
        assert!(
            s.station
                .iter()
                .any(|st| st.kind == StationKind::Base && st.safety_text.is_some())
        );
        assert!(
            s.station
                .iter()
                .any(|st| st.kind == StationKind::Aton && !st.virtual_aid)
        );
        assert!(s.station.iter().any(|st| st.virtual_aid));
        assert_eq!(s.sar.len(), 1);
    }
}
