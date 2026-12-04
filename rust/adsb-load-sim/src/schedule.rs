//! Which messages fall due on which tick.
//!
//! Rates are what dump1090 reports for a well-received ADS-B aircraft:
//! position and velocity at 2 Hz each, surveillance altitude at 1 Hz, ACAS
//! altitude at 0.5 Hz, identification every 5 s, squawk every 10 s: about
//! 5.8 lines/s, so ~11.6k lines/s for 2000 aircraft. Each aircraft has its
//! own phase, so a tick carries an even share instead of everything at once.

/// One scheduler tick. The generator wakes, advances the fleet and writes
/// whatever fell due, 20 times a second.
pub const TICK_MS: u64 = 50;
pub const TICKS_PER_SECOND: u64 = 1000 / TICK_MS;

/// (transmission type, period in ticks at rate scale 1, offset in ticks).
/// MSG2 and MSG3 never apply to the same aircraft (surface vs airborne).
const STREAMS: [(u8, u64, u64); 7] = [
    (3, 10, 0),
    (2, 10, 0),
    (4, 10, 5),
    (5, 20, 3),
    (7, 40, 13),
    (1, 100, 7),
    (6, 200, 57),
];

/// Per-stream periods for a rate scale: 2.0 doubles every rate, 0.5 halves it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Schedule {
    periods: [u64; 7],
}

impl Schedule {
    pub fn new(rate_scale: f64) -> Self {
        let scale = if rate_scale.is_finite() && rate_scale > 0.0 {
            rate_scale
        } else {
            1.0
        };
        Self {
            periods: STREAMS.map(|(_, period, _)| ((period as f64 / scale).round() as u64).max(1)),
        }
    }

    /// Transmission types due on `tick` for an aircraft with this `id`.
    /// Callers still filter by `Aircraft::transmits`.
    pub fn due(&self, tick: u64, id: u32) -> impl Iterator<Item = u8> + '_ {
        // 7919 is prime and coprime with every period, so consecutive ids land
        // on different residues and spread evenly across the ticks.
        let phase = u64::from(id).wrapping_mul(7919);
        STREAMS
            .iter()
            .zip(self.periods)
            .filter_map(move |(&(tt, _, offset), period)| {
                (tick.wrapping_add(phase).wrapping_add(offset) % period == 0).then_some(tt)
            })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::fleet::{Fleet, FleetConfig, GeoPoint, Kind, Quirk};

    fn fleet(n: usize) -> Fleet {
        let mut f = Fleet::new(FleetConfig::new(
            1,
            GeoPoint {
                lat: 46.7,
                lon: -2.3,
            },
            150.0,
        ));
        f.resize(n);
        f
    }

    fn lines_in(s: &Schedule, f: &Fleet, ticks: std::ops::Range<u64>) -> Vec<usize> {
        ticks
            .map(|t| {
                f.aircraft()
                    .iter()
                    .map(|a| s.due(t, a.id).filter(|&tt| a.transmits(tt)).count())
                    .sum()
            })
            .collect()
    }

    #[test]
    fn a_normal_airborne_aircraft_sends_58_lines_per_10_s() {
        let s = Schedule::new(1.0);
        let f = fleet(200);
        let a = f
            .aircraft()
            .iter()
            .find(|a| a.kind == Kind::Airliner && a.quirk == Quirk::None)
            .unwrap();
        let mut per_type = std::collections::BTreeMap::new();
        for t in 0..10 * TICKS_PER_SECOND {
            for tt in s.due(t, a.id).filter(|&tt| a.transmits(tt)) {
                *per_type.entry(tt).or_insert(0) += 1;
            }
        }
        let expect: std::collections::BTreeMap<u8, i32> =
            [(1, 2), (3, 20), (4, 20), (5, 10), (6, 1), (7, 5)].into();
        assert_eq!(per_type, expect);
    }

    #[test]
    fn rate_scale_multiplies_rates() {
        let f = fleet(500);
        let one: usize = lines_in(&Schedule::new(1.0), &f, 0..200).iter().sum();
        let two: usize = lines_in(&Schedule::new(2.0), &f, 0..200).iter().sum();
        let ratio = two as f64 / one as f64;
        assert!((1.8..=2.2).contains(&ratio), "ratio {ratio}");
    }

    #[test]
    fn about_11k_lines_per_second_at_2000_aircraft() {
        let per_tick = lines_in(&Schedule::new(1.0), &fleet(2000), 0..200);
        let per_s = per_tick.iter().sum::<usize>() as f64 / 10.0;
        assert!((10_000.0..=12_500.0).contains(&per_s), "{per_s} lines/s");
    }

    #[test]
    fn ticks_carry_an_even_share_not_bursts() {
        let per_tick = lines_in(&Schedule::new(1.0), &fleet(2000), 0..200);
        let mean = per_tick.iter().sum::<usize>() as f64 / per_tick.len() as f64;
        let (min, max) = (
            *per_tick.iter().min().unwrap(),
            *per_tick.iter().max().unwrap(),
        );
        assert!(
            max as f64 <= mean * 1.3 && min as f64 >= mean * 0.7,
            "min {min} mean {mean} max {max}"
        );
    }
}
