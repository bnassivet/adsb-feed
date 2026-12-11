//! Scenario file: the ships to simulate.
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

#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Scenario {
    #[serde(default)]
    pub ship: Vec<ShipSpec>,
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
        if self.ship.is_empty() {
            return Err("scenario defines no [[ship]]".into());
        }
        let mut seen = std::collections::HashSet::new();
        for s in &self.ship {
            if !(1..=999_999_999).contains(&s.mmsi) {
                return Err(format!("mmsi {} is not a 9-digit number", s.mmsi));
            }
            if !seen.insert(s.mmsi) {
                return Err(format!("mmsi {} is used twice", s.mmsi));
            }
            if s.nav_status > 15 {
                return Err(format!(
                    "mmsi {}: nav_status {} above 15",
                    s.mmsi, s.nav_status
                ));
            }
            match (s.bearing_deg, s.distance_nm, s.latitude, s.longitude) {
                (Some(_), Some(_), None, None) => {}
                (None, None, Some(lat), Some(lon)) => {
                    if !(-90.0..=90.0).contains(&lat) || !(-180.0..=180.0).contains(&lon) {
                        return Err(format!("mmsi {}: latitude/longitude out of range", s.mmsi));
                    }
                }
                _ => {
                    return Err(format!(
                        "mmsi {}: give bearing_deg + distance_nm, or latitude + longitude",
                        s.mmsi
                    ));
                }
            }
            if s.sog_kn < 0.0 || s.distance_nm.is_some_and(|d| d < 0.0) {
                return Err(format!("mmsi {}: negative speed or distance", s.mmsi));
            }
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
}
