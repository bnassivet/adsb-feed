//! Fleet + schedule + profile, one tick at a time. No sockets and no clock:
//! the server calls [`Generator::tick`] every [`TICK_MS`] and writes the text.

use crate::fleet::{Fleet, FleetConfig, GeoPoint};
use crate::profile::Profile;
use crate::sbs::{SbsFields, SbsTime, format_line};
use crate::schedule::{Schedule, TICK_MS, TICKS_PER_SECOND};

#[derive(Debug, Clone, PartialEq)]
pub struct GeneratorConfig {
    /// Final aircraft count (the ramp's last step).
    pub aircraft: usize,
    pub profile: Profile,
    pub seed: u64,
    pub center: GeoPoint,
    pub radius_nm: f64,
    pub rate_scale: f64,
}

pub struct Generator {
    cfg: GeneratorConfig,
    fleet: Fleet,
    schedule: Schedule,
    tick: u64,
    replaced: u64,
}

impl Generator {
    pub fn new(cfg: GeneratorConfig) -> Self {
        let mut fleet_cfg = FleetConfig::new(cfg.seed, cfg.center, cfg.radius_nm);
        fleet_cfg.cluster_share = cfg.profile.cluster_share();
        let mut fleet = Fleet::new(fleet_cfg);
        fleet.resize(cfg.profile.count_at(cfg.aircraft, 0.0));
        let schedule = Schedule::new(cfg.rate_scale);
        Self {
            cfg,
            fleet,
            schedule,
            tick: 0,
            replaced: 0,
        }
    }

    /// Seconds of simulated time elapsed.
    pub fn elapsed_s(&self) -> f64 {
        (self.tick * TICK_MS) as f64 / 1000.0
    }

    /// Aircraft currently flying.
    pub fn aircraft_count(&self) -> usize {
        self.fleet.len()
    }

    /// Advance one tick and append every line that fell due to `out`.
    /// Returns the number of lines written.
    pub fn tick(&mut self, time: &SbsTime, out: &mut String) -> usize {
        let (n, profile, elapsed) = (self.cfg.aircraft, self.cfg.profile, self.elapsed_s());
        self.fleet.resize(profile.count_at(n, elapsed));
        let due = profile.replacements_by(n, elapsed);
        while self.replaced < due && !self.fleet.is_empty() {
            self.fleet
                .replace((self.replaced % self.fleet.len() as u64) as usize);
            self.replaced += 1;
        }
        if self.tick > 0 {
            self.fleet.step(TICK_MS as f64 / 1000.0);
        }

        let mut written = 0;
        for a in self.fleet.aircraft() {
            for tt in self
                .schedule
                .due(self.tick, a.id)
                .filter(|&tt| a.transmits(tt))
            {
                out.push_str(&format_line(tt, &a.hex, time, &a.fields_for(tt)));
                written += 1;
            }
        }
        // dump1090's once-a-second all-call heartbeat; the pipeline ignores it.
        if self.tick % TICKS_PER_SECOND == 0 {
            out.push_str(&format_line(8, "000000", time, &SbsFields::default()));
            written += 1;
        }
        self.tick += 1;
        written
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use adsb_data_engine::sbs_parser::parse_sbs_message;
    use std::collections::HashSet;

    fn cfg(n: usize, profile: Profile) -> GeneratorConfig {
        GeneratorConfig {
            aircraft: n,
            profile,
            seed: 1,
            center: GeoPoint {
                lat: 46.7,
                lon: -2.3,
            },
            radius_nm: 150.0,
            rate_scale: 1.0,
        }
    }

    fn t() -> SbsTime {
        SbsTime {
            date: "2026/12/03".into(),
            time: "12:00:00.000".into(),
        }
    }

    /// Runs `seconds` of simulated time; returns every line written.
    fn run(g: &mut Generator, seconds: u64) -> Vec<String> {
        let mut out = String::new();
        let mut written = 0;
        for _ in 0..seconds * TICKS_PER_SECOND {
            written += g.tick(&t(), &mut out);
        }
        let lines: Vec<String> = out.split_terminator("\r\n").map(str::to_string).collect();
        assert_eq!(lines.len(), written, "return value counts lines");
        lines
    }

    #[test]
    fn one_second_of_200_aircraft_is_about_1160_parseable_lines() {
        let mut g = Generator::new(cfg(200, Profile::Steady));
        let lines = run(&mut g, 1);
        assert!(
            (1050..=1250).contains(&lines.len()),
            "{} lines",
            lines.len()
        );
        let heartbeats = lines.iter().filter(|l| l.starts_with("MSG,8,")).count();
        assert_eq!(heartbeats, 1);
        for l in lines.iter().filter(|l| !l.starts_with("MSG,8,")) {
            assert!(parse_sbs_message(l).is_some(), "unparseable: {l}");
        }
    }

    #[test]
    fn every_positioned_aircraft_shows_up_on_the_map_within_a_second() {
        let mut g = Generator::new(cfg(500, Profile::Steady));
        let positioned: HashSet<String> = run(&mut g, 1)
            .iter()
            .filter_map(|l| parse_sbs_message(l))
            .filter(|p| p.latitude.is_some())
            .map(|p| p.hex_ident)
            .collect();
        // Everyone but the Mode-S-only quirk (1 in 80) reports a position.
        assert!(positioned.len() >= 490, "{} positioned", positioned.len());
    }

    #[test]
    fn positions_move_between_seconds() {
        let mut g = Generator::new(cfg(50, Profile::Steady));
        let first = run(&mut g, 1);
        let later = run(&mut g, 30);
        let pos = |ls: &[String]| {
            ls.iter()
                .filter_map(|l| parse_sbs_message(l))
                .find(|p| p.hex_ident == "F00001" && p.latitude.is_some())
                .map(|p| (p.latitude.unwrap(), p.longitude.unwrap()))
        };
        assert_ne!(pos(&first), pos(&later[later.len() / 2..]));
    }

    #[test]
    fn ramp_grows_the_fleet_on_schedule() {
        let mut g = Generator::new(cfg(1000, Profile::Ramp { step_s: 2 }));
        assert_eq!(g.aircraft_count(), 250);
        run(&mut g, 2);
        g.tick(&t(), &mut String::new());
        assert_eq!(g.aircraft_count(), 500);
        run(&mut g, 10);
        assert_eq!(g.aircraft_count(), 1000);
    }

    #[test]
    fn churn_brings_new_hexes() {
        let mut g = Generator::new(cfg(
            200,
            Profile::Churn {
                percent_per_minute: 50.0,
            },
        ));
        let hexes: HashSet<String> = run(&mut g, 60)
            .iter()
            .filter_map(|l| parse_sbs_message(l))
            .map(|p| p.hex_ident)
            .collect();
        // 200 originals + 100 replacements, give or take the last tick's.
        assert!((295..=300).contains(&hexes.len()), "{} hexes", hexes.len());
        assert_eq!(g.aircraft_count(), 200);
    }
}
