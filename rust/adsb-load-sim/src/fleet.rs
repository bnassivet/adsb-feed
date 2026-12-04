//! The simulated fleet: who flies, where, and what each one transmits.
//!
//! Motion is flat-earth dead reckoning, which is exact enough over the few
//! hundred nautical miles a receiver covers. Aircraft never leave: one that
//! strays past its home radius turns back toward home, so a steady fleet
//! keeps a constant count spread over the coverage area.

use crate::sbs::SbsFields;

/// First hex of the load block. ICAO allocates nothing usable here for this
/// purpose; `F0xxxx` is greppable and never the `000000` heartbeat.
pub const HEX_BASE: u32 = 0xF0_0000;
/// Ids available before hexes would leave the `F` block.
pub const MAX_IDS: u32 = 0x10_0000;

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct GeoPoint {
    pub lat: f64,
    pub lon: f64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Kind {
    Airliner,
    Climber,
    Descender,
    GeneralAviation,
    Ground,
}

/// The ~5% of the fleet that behaves unlike tidy traffic, so table, label and
/// detail code paths that uniform aircraft never reach are exercised too.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Quirk {
    None,
    /// Never sends MSG1: the table and labels must cope without a callsign.
    NoCallsign,
    /// Mode S without ADS-B: altitude and squawk only, never a position.
    ModeSOnly,
    /// Squawks 7700 with the emergency flag set.
    Emergency,
    /// Cruises at FL470, the top of the altitude colour scale.
    HighAltitude,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Aircraft {
    pub id: u32,
    pub hex: String,
    pub callsign: String,
    pub kind: Kind,
    pub quirk: Quirk,
    pub lat: f64,
    pub lon: f64,
    pub alt_ft: f64,
    pub speed_kts: f64,
    pub track_deg: f64,
    pub vrate_fpm: f64,
    pub turn_rate_dps: f64,
    pub squawk: String,
    pub home: GeoPoint,
    pub home_radius_nm: f64,
}

#[derive(Debug, Clone, PartialEq)]
pub struct FleetConfig {
    pub seed: u64,
    pub center: GeoPoint,
    pub radius_nm: f64,
    /// Share of aircraft that live in a small hotspot instead of the whole
    /// disc (label-collision stress). 0 for an even spread.
    pub cluster_share: f64,
    pub cluster_radius_nm: f64,
}

impl FleetConfig {
    pub fn new(seed: u64, center: GeoPoint, radius_nm: f64) -> Self {
        Self {
            seed,
            center,
            radius_nm,
            cluster_share: 0.0,
            cluster_radius_nm: 10.0,
        }
    }

    /// Centre of the hotspot: half the radius out, to the north-east.
    pub fn cluster_center(&self) -> GeoPoint {
        offset(self.center, 45.0, self.radius_nm * 0.5)
    }
}

pub struct Fleet {
    cfg: FleetConfig,
    rng: fastrand::Rng,
    next_id: u32,
    aircraft: Vec<Aircraft>,
}

impl Fleet {
    pub fn new(cfg: FleetConfig) -> Self {
        let rng = fastrand::Rng::with_seed(cfg.seed);
        Self {
            cfg,
            rng,
            next_id: 0,
            aircraft: Vec::new(),
        }
    }

    pub fn aircraft(&self) -> &[Aircraft] {
        &self.aircraft
    }

    pub fn len(&self) -> usize {
        self.aircraft.len()
    }

    pub fn is_empty(&self) -> bool {
        self.aircraft.is_empty()
    }

    /// Grow or shrink to `n` aircraft. Growing spawns new ids; shrinking drops
    /// the newest, so a ramp that steps down and up again is not all-new.
    pub fn resize(&mut self, n: usize) {
        self.aircraft.truncate(n);
        while self.aircraft.len() < n {
            let a = self.spawn();
            self.aircraft.push(a);
        }
    }

    /// Replace the aircraft at `index` with a brand-new one (new id and hex):
    /// the old one goes silent and ages out of the UI like a real departure.
    pub fn replace(&mut self, index: usize) {
        self.aircraft[index] = self.spawn();
    }

    /// Advance every aircraft by `dt_s` seconds.
    pub fn step(&mut self, dt_s: f64) {
        let rng = &mut self.rng;
        for a in &mut self.aircraft {
            a.step(dt_s, rng);
        }
    }

    fn spawn(&mut self) -> Aircraft {
        let id = self.next_id % MAX_IDS;
        self.next_id = self.next_id.wrapping_add(1);
        let rng = &mut self.rng;
        let clustered = rng.f64() < self.cfg.cluster_share;
        let quirk = if id % 20 == 0 {
            [
                Quirk::NoCallsign,
                Quirk::ModeSOnly,
                Quirk::Emergency,
                Quirk::HighAltitude,
            ][(id / 20 % 4) as usize]
        } else {
            Quirk::None
        };
        let kind = match (quirk, clustered, rng.u32(0..100)) {
            (Quirk::HighAltitude, _, _) => Kind::Airliner,
            (_, false, 0..5) => Kind::Ground,
            (_, _, 0..60) => Kind::Airliner,
            (_, _, 60..70) => Kind::Climber,
            (_, _, 70..80) => Kind::Descender,
            _ => Kind::GeneralAviation,
        };
        let (home, home_radius_nm) = match (kind, clustered) {
            (Kind::Ground, _) => (self.cfg.center, 3.0),
            (_, true) => (self.cfg.cluster_center(), self.cfg.cluster_radius_nm),
            _ => (self.cfg.center, self.cfg.radius_nm),
        };
        // Uniform over the disc: sqrt keeps the density even toward the rim.
        let pos = offset(home, rng.f64() * 360.0, home_radius_nm * rng.f64().sqrt());
        let between = |rng: &mut fastrand::Rng, lo: f64, hi: f64| lo + rng.f64() * (hi - lo);
        let (alt_ft, speed_kts, vrate_fpm) = match kind {
            Kind::Airliner if quirk == Quirk::HighAltitude => (47_000.0, 520.0, 0.0),
            Kind::Airliner => (
                (between(rng, 280.0, 410.0)).round() * 100.0,
                between(rng, 380.0, 500.0),
                0.0,
            ),
            Kind::Climber => (
                between(rng, 3_000.0, 38_000.0),
                between(rng, 250.0, 420.0),
                CLIMB_FPM,
            ),
            Kind::Descender => (
                between(rng, 3_000.0, 38_000.0),
                between(rng, 250.0, 420.0),
                -CLIMB_FPM,
            ),
            Kind::GeneralAviation => (
                (between(rng, 15.0, 95.0)).round() * 100.0,
                between(rng, 90.0, 160.0),
                0.0,
            ),
            Kind::Ground => (0.0, between(rng, 5.0, 25.0), 0.0),
        };
        let squawk = if quirk == Quirk::Emergency {
            "7700".to_string()
        } else {
            // Four octal digits, as a transponder code is.
            format!("{:04o}", rng.u32(0o1000..0o7000))
        };
        Aircraft {
            id,
            hex: format!("{:06X}", HEX_BASE + id),
            callsign: format!("LD{id:04}"),
            kind,
            quirk,
            lat: pos.lat,
            lon: pos.lon,
            alt_ft,
            speed_kts,
            track_deg: rng.f64() * 360.0,
            vrate_fpm,
            turn_rate_dps: 0.0,
            squawk,
            home,
            home_radius_nm,
        }
    }
}

const CLIMB_FPM: f64 = 1_500.0;
const FLOOR_FT: f64 = 3_000.0;
const CEILING_FT: f64 = 38_000.0;
/// Mean seconds between changes of turn rate.
const TURN_CHANGE_MEAN_S: f64 = 90.0;

impl Aircraft {
    fn step(&mut self, dt_s: f64, rng: &mut fastrand::Rng) {
        if rng.f64() < dt_s / TURN_CHANGE_MEAN_S {
            let max = match self.kind {
                Kind::Ground => 6.0,
                Kind::GeneralAviation => 3.0,
                _ => 1.5,
            };
            self.turn_rate_dps = [-max, 0.0, 0.0, 0.0, max][rng.usize(0..5)];
        }
        let here = GeoPoint {
            lat: self.lat,
            lon: self.lon,
        };
        if distance_nm(self.home, here) > self.home_radius_nm {
            // Head home, give or take 30 degrees so returning aircraft fan out.
            self.track_deg = bearing_deg(here, self.home) + rng.f64() * 60.0 - 30.0;
            self.turn_rate_dps = 0.0;
        } else {
            self.track_deg += self.turn_rate_dps * dt_s;
        }
        self.track_deg = self.track_deg.rem_euclid(360.0);

        if matches!(self.kind, Kind::Climber | Kind::Descender) {
            self.alt_ft += self.vrate_fpm * dt_s / 60.0;
            if self.alt_ft >= CEILING_FT {
                (self.alt_ft, self.vrate_fpm) = (CEILING_FT, -CLIMB_FPM);
            } else if self.alt_ft <= FLOOR_FT {
                (self.alt_ft, self.vrate_fpm) = (FLOOR_FT, CLIMB_FPM);
            }
        }

        let next = offset(here, self.track_deg, self.speed_kts * dt_s / 3600.0);
        (self.lat, self.lon) = (next.lat, next.lon);
    }

    /// Whether this aircraft sends SBS transmission type `tt` at all.
    pub fn transmits(&self, tt: u8) -> bool {
        match (self.quirk, self.kind, tt) {
            (Quirk::ModeSOnly, _, t) => matches!(t, 5..=7),
            (Quirk::NoCallsign, _, 1) => false,
            (_, Kind::Ground, t) => matches!(t, 1 | 2 | 6),
            (_, _, t) => matches!(t, 1 | 3..=7),
        }
    }

    /// The fields a dump1090 MSG of type `tt` carries for this aircraft.
    pub fn fields_for(&self, tt: u8) -> SbsFields {
        let alt = Some(self.alt_ft.round() as i32);
        let (lat, lon) = (Some(self.lat), Some(self.lon));
        match tt {
            1 => SbsFields {
                callsign: Some(self.callsign.clone()),
                ..Default::default()
            },
            2 => SbsFields {
                ground_speed_kts: Some(self.speed_kts),
                track_deg: Some(self.track_deg),
                lat,
                lon,
                on_ground: true,
                ..Default::default()
            },
            3 => SbsFields {
                altitude_ft: alt,
                lat,
                lon,
                ..Default::default()
            },
            4 => SbsFields {
                ground_speed_kts: Some(self.speed_kts),
                track_deg: Some(self.track_deg),
                vertical_rate_fpm: Some(self.vrate_fpm.round() as i32),
                ..Default::default()
            },
            6 => SbsFields {
                altitude_ft: alt,
                squawk: Some(self.squawk.clone()),
                emergency: self.quirk == Quirk::Emergency,
                ..Default::default()
            },
            _ => SbsFields {
                altitude_ft: alt,
                ..Default::default()
            },
        }
    }
}

/// Initial bearing from `a` to `b` in degrees, flat-earth.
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

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashSet;

    const RX: GeoPoint = GeoPoint {
        lat: 46.7,
        lon: -2.3,
    };

    fn fleet(n: usize, seed: u64) -> Fleet {
        let mut f = Fleet::new(FleetConfig::new(seed, RX, 150.0));
        f.resize(n);
        f
    }

    #[test]
    fn same_seed_same_fleet_and_motion() {
        let (mut a, mut b) = (fleet(300, 7), fleet(300, 7));
        a.step(10.0);
        b.step(10.0);
        assert_eq!(a.aircraft(), b.aircraft());
        assert_ne!(fleet(300, 8).aircraft(), fleet(300, 7).aircraft());
    }

    #[test]
    fn hexes_are_unique_six_digit_f_block_including_across_churn() {
        let mut f = fleet(2000, 1);
        for i in 0..5000 {
            f.replace(i % 2000);
        }
        let mut seen = HashSet::new();
        for a in f.aircraft() {
            assert_eq!(a.hex.len(), 6);
            assert!(a.hex.starts_with('F'));
            assert!(u32::from_str_radix(&a.hex, 16).is_ok());
            assert!(seen.insert(a.hex.clone()));
        }
        // Slot 0 was last replaced at i = 4000, which took id 2000 + 4000.
        assert_eq!(f.aircraft()[0].hex, format!("{:06X}", HEX_BASE + 6000));
    }

    #[test]
    fn resize_grows_and_shrinks_keeping_the_oldest() {
        let mut f = fleet(100, 1);
        let first = f.aircraft()[0].hex.clone();
        f.resize(40);
        assert_eq!(f.len(), 40);
        assert_eq!(f.aircraft()[0].hex, first);
        f.resize(250);
        assert_eq!(f.len(), 250);
    }

    #[test]
    fn about_five_percent_have_quirks_and_every_quirk_appears() {
        let f = fleet(2000, 1);
        let quirky: Vec<_> = f
            .aircraft()
            .iter()
            .filter(|a| a.quirk != Quirk::None)
            .collect();
        assert_eq!(quirky.len(), 100);
        for q in [
            Quirk::NoCallsign,
            Quirk::ModeSOnly,
            Quirk::Emergency,
            Quirk::HighAltitude,
        ] {
            assert!(quirky.iter().any(|a| a.quirk == q), "{q:?} missing");
        }
    }

    #[test]
    fn everyone_stays_near_home_for_an_hour() {
        let mut f = fleet(200, 3);
        for _ in 0..7200 {
            f.step(0.5);
            for a in f.aircraft() {
                let d = distance_nm(
                    a.home,
                    GeoPoint {
                        lat: a.lat,
                        lon: a.lon,
                    },
                );
                // A fast jet turning at 1.5 deg/s overshoots by a few nm at most.
                assert!(d < a.home_radius_nm + 15.0, "{} at {d:.1} nm", a.hex);
                assert!(
                    (0.0..=50_000.0).contains(&a.alt_ft),
                    "{} at {} ft",
                    a.hex,
                    a.alt_ft
                );
            }
        }
    }

    #[test]
    fn aircraft_actually_move_at_their_speed() {
        let mut f = fleet(50, 4);
        let before = f.aircraft()[1].clone();
        f.step(60.0);
        let after = &f.aircraft()[1];
        let d = distance_nm(
            GeoPoint {
                lat: before.lat,
                lon: before.lon,
            },
            GeoPoint {
                lat: after.lat,
                lon: after.lon,
            },
        );
        assert!(
            (d - before.speed_kts / 60.0).abs() < 0.5,
            "moved {d} nm at {} kts",
            before.speed_kts
        );
    }

    #[test]
    fn cluster_share_puts_that_share_in_the_hotspot() {
        let mut cfg = FleetConfig::new(1, RX, 150.0);
        cfg.cluster_share = 0.3;
        let hot = cfg.cluster_center();
        let mut f = Fleet::new(cfg);
        f.resize(2000);
        let inside = f
            .aircraft()
            .iter()
            .filter(|a| {
                distance_nm(
                    hot,
                    GeoPoint {
                        lat: a.lat,
                        lon: a.lon,
                    },
                ) <= 10.0
            })
            .count();
        assert!((560..=700).contains(&inside), "{inside} in the hotspot");
    }

    #[test]
    fn transmissions_follow_kind_and_quirk() {
        let f = fleet(2000, 1);
        let find =
            |p: &dyn Fn(&Aircraft) -> bool| f.aircraft().iter().find(|a| p(a)).unwrap().clone();
        let modes = find(&|a| a.quirk == Quirk::ModeSOnly);
        assert!(!modes.transmits(3) && !modes.transmits(2) && !modes.transmits(4));
        assert!(modes.transmits(5) && modes.transmits(6));
        assert!(!find(&|a| a.quirk == Quirk::NoCallsign).transmits(1));
        let ground = find(&|a| a.kind == Kind::Ground && a.quirk == Quirk::None);
        assert!(ground.transmits(2) && !ground.transmits(3));
        assert!(ground.fields_for(2).on_ground);
        let normal = find(&|a| a.kind == Kind::Airliner && a.quirk == Quirk::None);
        assert!(normal.transmits(1) && normal.transmits(3) && normal.transmits(4));
        assert!(!normal.transmits(8));
    }

    #[test]
    fn fields_carry_what_each_message_type_carries() {
        let f = fleet(2000, 1);
        let a = f
            .aircraft()
            .iter()
            .find(|a| a.kind == Kind::Airliner && a.quirk == Quirk::None)
            .unwrap();
        let m3 = a.fields_for(3);
        assert!(m3.lat.is_some() && m3.lon.is_some() && m3.altitude_ft.is_some());
        assert!(m3.callsign.is_none() && m3.ground_speed_kts.is_none());
        let m4 = a.fields_for(4);
        assert!(
            m4.ground_speed_kts.is_some()
                && m4.track_deg.is_some()
                && m4.vertical_rate_fpm.is_some()
        );
        assert!(m4.lat.is_none());
        assert_eq!(
            a.fields_for(1).callsign.as_deref(),
            Some(a.callsign.as_str())
        );
        assert!(a.fields_for(6).squawk.is_some());
        let e = f
            .aircraft()
            .iter()
            .find(|a| a.quirk == Quirk::Emergency)
            .unwrap();
        let m6 = e.fields_for(6);
        assert_eq!((m6.squawk.as_deref(), m6.emergency), (Some("7700"), true));
    }
}
