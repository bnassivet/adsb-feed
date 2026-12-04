//! Load profiles: how many aircraft fly at a given moment, and how often
//! they are swapped for new ones.

/// Smallest ramp step. The ramp doubles from here up to the configured count.
pub const RAMP_START: usize = 250;

#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Profile {
    /// The configured count, all the time.
    Steady,
    /// 250, 500, 1000, ... doubling every `step_s` until the configured count.
    Ramp { step_s: u64 },
    /// The configured count, with `percent_per_minute` of it replaced by new
    /// aircraft every minute. The old ones go silent and expire in the UI.
    Churn { percent_per_minute: f64 },
    /// The configured count, 30% of it inside a 10 NM hotspot.
    Cluster,
}

impl Profile {
    /// Share of the fleet that lives in the hotspot.
    pub fn cluster_share(&self) -> f64 {
        if matches!(self, Profile::Cluster) {
            0.3
        } else {
            0.0
        }
    }

    /// The ramp's steps for a final count of `n`.
    pub fn ramp_steps(n: usize) -> Vec<usize> {
        let mut steps: Vec<usize> = std::iter::successors(Some(RAMP_START), |s| Some(s * 2))
            .take_while(|&s| s < n)
            .collect();
        steps.push(n);
        steps
    }

    /// How many aircraft fly `elapsed_s` seconds into the run.
    pub fn count_at(&self, n: usize, elapsed_s: f64) -> usize {
        match *self {
            Profile::Ramp { step_s } => {
                let steps = Self::ramp_steps(n);
                let i = (elapsed_s.max(0.0) / step_s.max(1) as f64) as usize;
                steps[i.min(steps.len() - 1)]
            }
            _ => n,
        }
    }

    /// Replacements made in total by `elapsed_s` (0 unless churning). The
    /// generator replaces the difference since its last tick.
    pub fn replacements_by(&self, n: usize, elapsed_s: f64) -> u64 {
        match *self {
            Profile::Churn { percent_per_minute } => {
                (n as f64 * percent_per_minute / 100.0 * elapsed_s.max(0.0) / 60.0).floor() as u64
            }
            _ => 0,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ramp_doubles_up_to_the_target() {
        assert_eq!(Profile::ramp_steps(4000), vec![250, 500, 1000, 2000, 4000]);
        assert_eq!(Profile::ramp_steps(3000), vec![250, 500, 1000, 2000, 3000]);
        assert_eq!(Profile::ramp_steps(100), vec![100]);
    }

    #[test]
    fn ramp_count_follows_steps_then_holds() {
        let p = Profile::Ramp { step_s: 120 };
        assert_eq!(p.count_at(4000, 0.0), 250);
        assert_eq!(p.count_at(4000, 119.9), 250);
        assert_eq!(p.count_at(4000, 120.0), 500);
        assert_eq!(p.count_at(4000, 480.0), 4000);
        assert_eq!(p.count_at(4000, 99_999.0), 4000);
    }

    #[test]
    fn other_profiles_hold_the_count() {
        for p in [
            Profile::Steady,
            Profile::Cluster,
            Profile::Churn {
                percent_per_minute: 10.0,
            },
        ] {
            assert_eq!(p.count_at(2000, 0.0), 2000);
            assert_eq!(p.count_at(2000, 3600.0), 2000);
        }
    }

    #[test]
    fn churn_replaces_its_percentage_per_minute() {
        let p = Profile::Churn {
            percent_per_minute: 10.0,
        };
        assert_eq!(p.replacements_by(2000, 0.0), 0);
        assert_eq!(p.replacements_by(2000, 60.0), 200);
        assert_eq!(p.replacements_by(2000, 30.0), 100);
        assert_eq!(p.replacements_by(2000, 3600.0), 12_000);
        assert_eq!(Profile::Steady.replacements_by(2000, 3600.0), 0);
    }

    #[test]
    fn only_cluster_has_a_hotspot() {
        assert_eq!(Profile::Cluster.cluster_share(), 0.3);
        assert_eq!(Profile::Steady.cluster_share(), 0.0);
    }
}
