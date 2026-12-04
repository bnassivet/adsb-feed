//! Command line. Flags fall back to the same `MOCK_*` variables as
//! `mock_dump1090.py`, so `stack.sh` starts either one the same way.

use crate::fleet::GeoPoint;
use crate::generator::GeneratorConfig;
use crate::profile::Profile;
use clap::{Parser, ValueEnum};

#[derive(Debug, Clone, Copy, PartialEq, Eq, ValueEnum)]
pub enum ProfileName {
    Steady,
    Ramp,
    Churn,
    Cluster,
}

/// Serve simulated aircraft as dump1090 SBS-1 on a TCP port, for load tests.
#[derive(Debug, Parser)]
#[command(name = "adsb-load-sim", version)]
pub struct Cli {
    #[arg(long, env = "MOCK_HOST", default_value = "127.0.0.1")]
    pub host: String,
    #[arg(long, env = "MOCK_PORT", default_value_t = 30003)]
    pub port: u16,
    /// Receiver latitude: the fleet flies around it.
    #[arg(long, env = "MOCK_RX_LAT", allow_negative_numbers = true)]
    pub lat: f64,
    /// Receiver longitude.
    #[arg(long, env = "MOCK_RX_LON", allow_negative_numbers = true)]
    pub lon: f64,
    /// Aircraft count (the ramp's final step).
    #[arg(long, env = "LOAD_AIRCRAFT", default_value_t = 2000)]
    pub aircraft: usize,
    #[arg(long, env = "LOAD_PROFILE", value_enum, default_value_t = ProfileName::Steady)]
    pub profile: ProfileName,
    /// Ramp: seconds per step.
    #[arg(long, env = "LOAD_STEP_SECS", default_value_t = 120)]
    pub step_secs: u64,
    /// Churn: share of the fleet replaced every minute, in percent.
    #[arg(long, env = "LOAD_CHURN_PCT", default_value_t = 10.0)]
    pub churn_pct: f64,
    #[arg(long, env = "LOAD_SEED", default_value_t = 1)]
    pub seed: u64,
    /// Radius of the area the fleet covers, in nautical miles.
    #[arg(long, env = "LOAD_RADIUS_NM", default_value_t = 150.0)]
    pub radius_nm: f64,
    /// Multiplies every message rate (1.0 = ~5.8 lines/s per aircraft).
    #[arg(long, env = "LOAD_RATE_SCALE", default_value_t = 1.0)]
    pub rate_scale: f64,
    /// Exit after this many seconds (default: run until stopped).
    #[arg(long)]
    pub duration_secs: Option<u64>,
}

impl Cli {
    pub fn generator_config(&self) -> GeneratorConfig {
        GeneratorConfig {
            aircraft: self.aircraft,
            profile: match self.profile {
                ProfileName::Steady => Profile::Steady,
                ProfileName::Ramp => Profile::Ramp {
                    step_s: self.step_secs,
                },
                ProfileName::Churn => Profile::Churn {
                    percent_per_minute: self.churn_pct,
                },
                ProfileName::Cluster => Profile::Cluster,
            },
            seed: self.seed,
            center: GeoPoint {
                lat: self.lat,
                lon: self.lon,
            },
            radius_nm: self.radius_nm,
            rate_scale: self.rate_scale,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parse(args: &[&str]) -> Cli {
        let base = ["adsb-load-sim", "--lat", "46.7", "--lon", "-2.3"];
        Cli::try_parse_from(base.iter().chain(args)).unwrap()
    }

    #[test]
    fn defaults_are_2000_steady_aircraft() {
        let c = parse(&[]).generator_config();
        assert_eq!(c.aircraft, 2000);
        assert_eq!(c.profile, Profile::Steady);
        assert_eq!(
            c.center,
            GeoPoint {
                lat: 46.7,
                lon: -2.3
            }
        );
        assert_eq!((c.radius_nm, c.rate_scale, c.seed), (150.0, 1.0, 1));
    }

    #[test]
    fn profiles_carry_their_parameters() {
        let ramp = parse(&[
            "--profile",
            "ramp",
            "--step-secs",
            "60",
            "--aircraft",
            "4000",
        ])
        .generator_config();
        assert_eq!(
            (ramp.profile, ramp.aircraft),
            (Profile::Ramp { step_s: 60 }, 4000)
        );
        let churn = parse(&["--profile", "churn", "--churn-pct", "25"]).generator_config();
        assert_eq!(
            churn.profile,
            Profile::Churn {
                percent_per_minute: 25.0
            }
        );
        assert_eq!(
            parse(&["--profile", "cluster"]).generator_config().profile,
            Profile::Cluster
        );
    }

    #[test]
    fn rejects_an_unknown_profile() {
        let r = Cli::try_parse_from([
            "adsb-load-sim",
            "--lat",
            "1",
            "--lon",
            "2",
            "--profile",
            "huge",
        ]);
        assert!(r.is_err());
    }
}
