//! Turns the fleet into sentences, each ship on its own reporting schedule,
//! and the fixed stations and SAR aircraft on theirs.

use crate::encode::{self, AtonReport, BaseStationReport, PositionReport, SarReport, StaticReport};
use crate::fleet::{GeoPoint, Ship, offset};
use crate::scenario::{Scenario, ShipClass, StationKind, StationSpec};
use crate::schedule::{
    AIS_BASE_INTERVAL_S, ATON_INTERVAL_S, SAFETY_INTERVAL_S, SAR_INTERVAL_S, STATIC_INTERVAL_S,
    position_interval_s,
};

struct Slot {
    ship: Ship,
    next_position_s: f64,
    next_static_s: f64,
}

struct StationSlot {
    spec: StationSpec,
    position: GeoPoint,
    next_report_s: f64,
    /// A safety broadcast waits a minute, so it does not land with the first burst.
    next_safety_s: f64,
}

struct SarSlot {
    aircraft: Ship,
    altitude_m: u16,
    next_report_s: f64,
}

/// The simulator's clock and every ship's next report.
///
/// Time is simulated: `advance(real_dt)` moves the ships and the schedule by
/// `real_dt * time_scale`, so a time scale of 10 shows ten minutes of
/// traffic, reports included, in one minute.
pub struct Generator {
    slots: Vec<Slot>,
    stations: Vec<StationSlot>,
    sar: Vec<SarSlot>,
    sim_time_s: f64,
    /// UTC at simulated time 0, epoch ms: what base stations broadcast as their clock.
    start_utc_ms: i64,
    time_scale: f64,
    /// Sequential message id for multi-fragment messages, 0-9.
    seq: u8,
    /// Alternates A/B like a transponder's two channels.
    next_channel_b: bool,
}

impl Generator {
    /// Every ship reports its position and static data at once, then on its
    /// own schedule.
    pub fn new(scenario: &Scenario, centre: GeoPoint, time_scale: f64) -> Self {
        let slots = scenario
            .ship
            .iter()
            .map(|spec| Slot {
                ship: Ship::new(spec.clone(), centre),
                next_position_s: 0.0,
                next_static_s: 0.0,
            })
            .collect();
        let stations = scenario
            .station
            .iter()
            .map(|spec| StationSlot {
                position: match (spec.latitude, spec.longitude) {
                    (Some(lat), Some(lon)) => GeoPoint { lat, lon },
                    _ => offset(
                        centre,
                        spec.bearing_deg.unwrap_or(0.0),
                        spec.distance_nm.unwrap_or(0.0),
                    ),
                },
                spec: spec.clone(),
                next_report_s: 0.0,
                next_safety_s: 60.0,
            })
            .collect();
        let sar = scenario
            .sar
            .iter()
            .map(|spec| SarSlot {
                aircraft: Ship::new(spec.as_ship(), centre),
                altitude_m: spec.altitude_m,
                next_report_s: 0.0,
            })
            .collect();
        Self {
            slots,
            stations,
            sar,
            sim_time_s: 0.0,
            start_utc_ms: 0,
            time_scale: time_scale.max(0.0),
            seq: 0,
            next_channel_b: false,
        }
    }

    /// Sets the UTC clock base stations broadcast, at simulated time 0.
    pub fn with_start_utc_ms(mut self, utc_ms: i64) -> Self {
        self.start_utc_ms = utc_ms;
        self
    }

    pub fn ships(&self) -> impl Iterator<Item = &Ship> {
        self.slots.iter().map(|s| &s.ship)
    }

    pub fn sim_time_s(&self) -> f64 {
        self.sim_time_s
    }

    fn channel(&mut self) -> char {
        let c = if self.next_channel_b { 'B' } else { 'A' };
        self.next_channel_b = !self.next_channel_b;
        c
    }

    fn next_seq(&mut self) -> u8 {
        let s = self.seq;
        self.seq = (self.seq + 1) % 10;
        s
    }

    /// Moves time on by `real_dt_s` and returns the sentences now due.
    /// `utc_second` is stamped into position reports.
    pub fn advance(&mut self, real_dt_s: f64, utc_second: u8) -> Vec<String> {
        let dt = real_dt_s.max(0.0) * self.time_scale;
        self.sim_time_s += dt;
        let now = self.sim_time_s;
        let mut out = Vec::new();
        for i in 0..self.slots.len() {
            self.slots[i].ship.step(dt);
            if now >= self.slots[i].next_position_s {
                let (bits, interval) = {
                    let s = &self.slots[i].ship;
                    let report = position_report(s, utc_second);
                    let bits = match s.spec.class {
                        ShipClass::A => encode::type1(&report),
                        ShipClass::B => encode::type18(&report),
                    };
                    (
                        bits,
                        position_interval_s(s.spec.class, s.spec.nav_status, s.sog_kn),
                    )
                };
                let ch = self.channel();
                out.extend(encode::sentences(&bits, 0, ch));
                self.slots[i].next_position_s = now + interval;
            }
            if now >= self.slots[i].next_static_s {
                let statics = static_report(&self.slots[i].ship);
                let groups = match self.slots[i].ship.spec.class {
                    ShipClass::A => vec![encode::type5(&statics)],
                    ShipClass::B => vec![encode::type24a(&statics), encode::type24b(&statics)],
                };
                for bits in groups {
                    let (seq, ch) = (self.next_seq(), self.channel());
                    out.extend(encode::sentences(&bits, seq, ch));
                }
                self.slots[i].next_static_s = now + STATIC_INTERVAL_S;
            }
        }
        for i in 0..self.sar.len() {
            self.sar[i].aircraft.step(dt);
            if now >= self.sar[i].next_report_s {
                let a = &self.sar[i].aircraft;
                let bits = encode::type9(&SarReport {
                    mmsi: a.spec.mmsi,
                    altitude_m: self.sar[i].altitude_m,
                    sog_kn: a.sog_kn,
                    lat: a.position.lat,
                    lon: a.position.lon,
                    cog_deg: a.cog_deg,
                    utc_second: utc_second.min(59),
                });
                let ch = self.channel();
                out.extend(encode::sentences(&bits, 0, ch));
                self.sar[i].next_report_s = now + SAR_INTERVAL_S;
            }
        }
        let utc_ms = self.start_utc_ms + (now * 1000.0) as i64;
        for i in 0..self.stations.len() {
            let st = &self.stations[i];
            let mut groups = Vec::new();
            if now >= st.next_report_s {
                groups.push(match st.spec.kind {
                    StationKind::Base => encode::type4(&BaseStationReport {
                        mmsi: st.spec.mmsi,
                        utc_ms,
                        lat: st.position.lat,
                        lon: st.position.lon,
                    }),
                    StationKind::Aton => encode::type21(&AtonReport {
                        mmsi: st.spec.mmsi,
                        aid_type: st.spec.aid_type,
                        name: st.spec.name.clone(),
                        lat: st.position.lat,
                        lon: st.position.lon,
                        length_m: st.spec.length_m,
                        beam_m: st.spec.beam_m,
                        utc_second: utc_second.min(59),
                        off_position: st.spec.off_position,
                        virtual_aid: st.spec.virtual_aid,
                    }),
                });
                self.stations[i].next_report_s = now
                    + match st.spec.kind {
                        StationKind::Base => AIS_BASE_INTERVAL_S,
                        StationKind::Aton => ATON_INTERVAL_S,
                    };
            }
            let st = &self.stations[i];
            if let Some(text) = st
                .spec
                .safety_text
                .as_deref()
                .filter(|_| now >= st.next_safety_s)
            {
                groups.push(encode::type14(st.spec.mmsi, text));
                self.stations[i].next_safety_s = now + SAFETY_INTERVAL_S;
            }
            for bits in groups {
                let (seq, ch) = (self.next_seq(), self.channel());
                out.extend(encode::sentences(&bits, seq, ch));
            }
        }
        out
    }
}

fn position_report(s: &Ship, utc_second: u8) -> PositionReport {
    PositionReport {
        mmsi: s.spec.mmsi,
        nav_status: if s.spec.class == ShipClass::A {
            s.spec.nav_status
        } else {
            15
        },
        rot_deg_min: if s.sog_kn > 0.0 {
            s.spec.rot_deg_min
        } else {
            0.0
        },
        sog_kn: s.sog_kn,
        lat: s.position.lat,
        lon: s.position.lon,
        cog_deg: s.cog_deg,
        heading_deg: Some(s.heading_deg()),
        utc_second: utc_second.min(59),
    }
}

fn static_report(s: &Ship) -> StaticReport {
    // Antenna placed 4/5 aft and on the centre line.
    let len = s.spec.length_m;
    let beam = s.spec.beam_m;
    let to_bow = len - len / 5;
    StaticReport {
        mmsi: s.spec.mmsi,
        imo: s.spec.imo,
        callsign: s.spec.callsign.clone(),
        name: s.spec.name.clone(),
        ship_type: s.spec.ship_type,
        to_bow_m: to_bow,
        to_stern_m: len - to_bow,
        to_port_m: beam / 2,
        to_starboard_m: beam - beam / 2,
        draught_m: s.spec.draught_m,
        destination: s.spec.destination.clone(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use adsb_data_engine::ais_parser::{AisAssembler, AisMessage};
    use std::collections::{HashMap, HashSet};

    const C: GeoPoint = GeoPoint {
        lat: 46.0,
        lon: -3.0,
    };

    fn decode(lines: &[String]) -> Vec<AisMessage> {
        let mut a = AisAssembler::default();
        lines
            .iter()
            .flat_map(|l| a.push("sim", l, 0).unwrap())
            .collect()
    }

    #[test]
    fn first_tick_reports_every_ship_with_its_static_data() {
        let scenario = Scenario::demo();
        let mut g = Generator::new(&scenario, C, 1.0);
        let msgs = decode(&g.advance(0.0, 0));
        let positions: HashSet<u32> = msgs
            .iter()
            .filter(|m| matches!(m, AisMessage::Position(_)))
            .map(AisMessage::mmsi)
            .collect();
        let named: HashSet<u32> = msgs
            .iter()
            .filter_map(|m| match m {
                AisMessage::Static(s) if s.name.is_some() => Some(s.mmsi),
                _ => None,
            })
            .collect();
        let all: HashSet<u32> = scenario.ship.iter().map(|s| s.mmsi).collect();
        assert_eq!(positions, all);
        assert_eq!(named, all);
    }

    #[test]
    fn report_counts_over_ten_minutes_follow_the_schedule() {
        let scenario = Scenario::demo();
        let mut g = Generator::new(&scenario, C, 1.0);
        let mut lines = Vec::new();
        for _ in 0..=6000 {
            lines.extend(g.advance(0.1, 0)); // 600.0 s
        }
        let mut positions: HashMap<u32, usize> = HashMap::new();
        for m in decode(&lines) {
            if let AisMessage::Position(p) = m {
                *positions.entry(p.mmsi).or_default() += 1;
            }
        }
        // Cargo 14.5 kn: every 6 s.
        assert!(
            (99..=102).contains(&positions[&227_000_001]),
            "{positions:?}"
        );
        // Anchored tanker: every 3 min.
        assert_eq!(positions[&227_000_002], 4);
        // Sailing yacht, Class B at 6 kn: every 30 s.
        assert!(
            (20..=21).contains(&positions[&227_000_101]),
            "{positions:?}"
        );
    }

    #[test]
    fn time_scale_speeds_up_motion_and_reports() {
        let scenario = Scenario::demo();
        let mut g = Generator::new(&scenario, C, 10.0);
        g.advance(0.0, 0);
        let mut n = 0;
        for _ in 0..600 {
            n += g.advance(0.1, 0).len(); // 60 real seconds
        }
        assert!((g.sim_time_s() - 600.0).abs() < 1e-6);
        assert!(n > 150, "{n} sentences in 10 simulated minutes");
    }

    #[test]
    fn channels_alternate_and_static_fragments_share_a_seq_id() {
        let mut g = Generator::new(&Scenario::demo(), C, 1.0);
        let lines = g.advance(0.0, 0);
        assert!(lines.iter().any(|l| l.contains(",A,")));
        assert!(lines.iter().any(|l| l.contains(",B,")));
        let two_part: Vec<&String> = lines
            .iter()
            .filter(|l| l.starts_with("!AIVDM,2,"))
            .collect();
        assert_eq!(two_part.len() % 2, 0);
        for pair in two_part.chunks(2) {
            let seq = |l: &str| l.split(',').nth(3).unwrap().to_string();
            assert_eq!(seq(pair[0]), seq(pair[1]));
        }
    }

    #[test]
    fn stations_sar_and_safety_text_follow_their_schedules() {
        let scenario = Scenario::demo();
        let start = 1_796_984_430_000;
        let mut g = Generator::new(&scenario, C, 1.0).with_start_utc_ms(start);
        let mut lines = g.advance(0.0, 0);
        for _ in 0..6000 {
            lines.extend(g.advance(0.1, 0)); // 600.0 s
        }
        let mut count: HashMap<(u8, u32), usize> = HashMap::new();
        let mut first_utc = None;
        for m in decode(&lines) {
            if let AisMessage::BaseStation(b) = &m {
                first_utc.get_or_insert(b.utc_ms);
            }
            *count.entry((m.msg_type(), m.mmsi())).or_default() += 1;
        }
        let base = scenario
            .station
            .iter()
            .find(|s| s.kind == StationKind::Base)
            .unwrap();
        let aton = scenario
            .station
            .iter()
            .find(|s| s.kind == StationKind::Aton)
            .unwrap();
        let sar = &scenario.sar[0];
        // Base station every 10 s, aids every 3 min, SAR every 10 s.
        assert!((60..=61).contains(&count[&(4, base.mmsi)]), "{count:?}");
        assert_eq!(count[&(21, aton.mmsi)], 4);
        assert!((60..=61).contains(&count[&(9, sar.mmsi)]), "{count:?}");
        // The safety broadcast: at 1 min, then every 10 min.
        assert_eq!(count[&(14, base.mmsi)], 1);
        // The base station's clock is the simulated time.
        assert_eq!(first_utc, Some(Some(start)));
    }

    #[test]
    fn moving_ship_positions_advance_between_reports() {
        let mut g = Generator::new(&Scenario::demo(), C, 1.0);
        let first = g
            .ships()
            .find(|s| s.spec.mmsi == 227_000_001)
            .unwrap()
            .position;
        g.advance(60.0, 0);
        let later = g
            .ships()
            .find(|s| s.spec.mmsi == 227_000_001)
            .unwrap()
            .position;
        let moved = crate::fleet::distance_nm(first, later);
        assert!((moved - 14.5 / 60.0).abs() < 1e-3, "{moved}");
    }
}
