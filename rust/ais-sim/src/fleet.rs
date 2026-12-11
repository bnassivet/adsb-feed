//! Ship motion: dead reckoning on a flat earth, optionally around waypoints.
//!
//! Flat-earth geometry is plenty for a few tens of miles; the helpers mirror
//! `adsb-load-sim`'s, copied rather than shared so the simulators stay
//! independent crates.

use crate::scenario::ShipSpec;

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct GeoPoint {
    pub lat: f64,
    pub lon: f64,
}

/// Initial bearing from `a` to `b`, degrees true, flat-earth.
pub fn bearing_deg(a: GeoPoint, b: GeoPoint) -> f64 {
    let dlat = b.lat - a.lat;
    let dlon = (b.lon - a.lon) * a.lat.to_radians().cos();
    dlon.atan2(dlat).to_degrees().rem_euclid(360.0)
}

/// Distance in nautical miles, flat-earth.
pub fn distance_nm(a: GeoPoint, b: GeoPoint) -> f64 {
    let dlat = (b.lat - a.lat) * 60.0;
    let dlon = (b.lon - a.lon) * 60.0 * a.lat.to_radians().cos();
    dlat.hypot(dlon)
}

/// The point `dist_nm` away from `p` on `bearing_deg`, flat-earth.
pub fn offset(p: GeoPoint, bearing_deg: f64, dist_nm: f64) -> GeoPoint {
    let b = bearing_deg.to_radians();
    GeoPoint {
        lat: p.lat + dist_nm * b.cos() / 60.0,
        lon: p.lon + dist_nm * b.sin() / (60.0 * p.lat.to_radians().cos()),
    }
}

/// One simulated ship: its spec plus where it is now.
#[derive(Debug, Clone)]
pub struct Ship {
    pub spec: ShipSpec,
    pub position: GeoPoint,
    pub cog_deg: f64,
    pub sog_kn: f64,
    /// The waypoint loop, absolute.
    waypoints: Vec<GeoPoint>,
    /// Index of the waypoint being sailed to.
    next_wp: usize,
}

impl Ship {
    pub fn new(spec: ShipSpec, centre: GeoPoint) -> Self {
        let position = match (spec.latitude, spec.longitude) {
            (Some(lat), Some(lon)) => GeoPoint { lat, lon },
            // Validated: otherwise both relative fields are present.
            _ => offset(
                centre,
                spec.bearing_deg.unwrap_or(0.0),
                spec.distance_nm.unwrap_or(0.0),
            ),
        };
        let waypoints: Vec<GeoPoint> = spec
            .waypoints
            .iter()
            .map(|[b, d]| offset(centre, *b, *d))
            .collect();
        let sog_kn = if spec.is_stationary() {
            0.0
        } else {
            spec.sog_kn
        };
        let mut ship = Ship {
            cog_deg: spec.cog_deg.rem_euclid(360.0),
            sog_kn,
            spec,
            position,
            waypoints,
            next_wp: 0,
        };
        // Head for the first waypoint that is not where we already are.
        if !ship.waypoints.is_empty() {
            if distance_nm(ship.position, ship.waypoints[0]) < 0.05 {
                ship.next_wp = 1 % ship.waypoints.len();
            }
            ship.cog_deg = bearing_deg(ship.position, ship.waypoints[ship.next_wp]);
        }
        ship
    }

    /// True heading reported: the course when making way, the spec's course
    /// when at rest (a moored ship still points somewhere).
    pub fn heading_deg(&self) -> u16 {
        (self.cog_deg.round() as u16) % 360
    }

    /// Advances the ship by `dt_s` seconds of simulated time.
    pub fn step(&mut self, dt_s: f64) {
        if self.sog_kn <= 0.0 || dt_s <= 0.0 {
            return;
        }
        let mut remaining_nm = self.sog_kn * dt_s / 3600.0;
        if self.waypoints.is_empty() {
            self.cog_deg = (self.cog_deg + self.spec.rot_deg_min * dt_s / 60.0).rem_euclid(360.0);
            self.position = offset(self.position, self.cog_deg, remaining_nm);
            return;
        }
        // Sail leg by leg; a long step may pass several waypoints.
        for _ in 0..=self.waypoints.len() {
            let target = self.waypoints[self.next_wp];
            let to_go = distance_nm(self.position, target);
            if to_go > remaining_nm {
                self.cog_deg = bearing_deg(self.position, target);
                self.position = offset(self.position, self.cog_deg, remaining_nm);
                return;
            }
            self.position = target;
            remaining_nm -= to_go;
            self.next_wp = (self.next_wp + 1) % self.waypoints.len();
            self.cog_deg = bearing_deg(self.position, self.waypoints[self.next_wp]);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::scenario::Scenario;

    const C: GeoPoint = GeoPoint {
        lat: 46.0,
        lon: -3.0,
    };

    fn ship(toml: &str) -> Ship {
        let spec = Scenario::parse(toml).unwrap().ship.remove(0);
        Ship::new(spec, C)
    }

    #[test]
    fn starts_at_its_bearing_and_distance_from_the_centre() {
        let s = ship("[[ship]]\nmmsi=1\nclass=\"A\"\nbearing_deg=270\ndistance_nm=10\n");
        assert!((distance_nm(C, s.position) - 10.0).abs() < 1e-6);
        assert!((bearing_deg(C, s.position) - 270.0).abs() < 1e-6);
    }

    #[test]
    fn a_fixed_position_ignores_the_centre() {
        let s = ship("[[ship]]\nmmsi=1\nclass=\"B\"\nlatitude=46.72749\nlongitude=-2.34682\n");
        assert_eq!(
            s.position,
            GeoPoint {
                lat: 46.72749,
                lon: -2.34682
            }
        );
    }

    #[test]
    fn straight_course_covers_speed_times_time() {
        let mut s = ship(
            "[[ship]]\nmmsi=1\nclass=\"A\"\nbearing_deg=0\ndistance_nm=0\nsog_kn=12\ncog_deg=90\n",
        );
        s.step(1800.0);
        assert!((distance_nm(C, s.position) - 6.0).abs() < 1e-3);
        assert!((bearing_deg(C, s.position) - 90.0).abs() < 0.1);
    }

    #[test]
    fn rate_of_turn_changes_course() {
        let mut s = ship(
            "[[ship]]\nmmsi=1\nclass=\"A\"\nbearing_deg=0\ndistance_nm=0\nsog_kn=10\ncog_deg=0\nrot_deg_min=6\n",
        );
        s.step(60.0);
        assert!((s.cog_deg - 6.0).abs() < 1e-9);
    }

    #[test]
    fn anchored_ship_does_not_move_even_with_a_speed() {
        let mut s = ship(
            "[[ship]]\nmmsi=1\nclass=\"A\"\nbearing_deg=0\ndistance_nm=1\nsog_kn=10\nnav_status=1\ncog_deg=123\n",
        );
        let before = s.position;
        s.step(3600.0);
        assert_eq!(s.position, before);
        assert_eq!(s.sog_kn, 0.0);
        assert_eq!(s.heading_deg(), 123);
    }

    #[test]
    fn sails_around_the_waypoint_loop() {
        // A 4 nm square loop at 4 kn: 4 hours brings it back to the start.
        let mut s = ship(
            "[[ship]]\nmmsi=1\nclass=\"B\"\nbearing_deg=0\ndistance_nm=0\nsog_kn=4\nwaypoints=[[0,0],[0,1],[45,1.41421356],[90,1]]\n",
        );
        assert!(
            (s.cog_deg - 0.0).abs() < 0.5,
            "heads north first: {}",
            s.cog_deg
        );
        s.step(900.0); // 1 nm: at the first corner
        s.step(60.0);
        assert!((s.cog_deg - 90.0).abs() < 1.0, "then east: {}", s.cog_deg);
        let start = s.position;
        s.step(3600.0); // one full loop
        assert!(distance_nm(start, s.position) < 0.01);
    }
}
