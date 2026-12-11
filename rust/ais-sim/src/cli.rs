//! Command line. Flags or `AIS_SIM_*` environment variables, like
//! `adsb-load-sim`; the scenario itself is a TOML file.

use crate::fleet::GeoPoint;
use crate::scenario::Scenario;
use clap::Parser;
use std::net::SocketAddr;
use std::path::PathBuf;

#[derive(Debug, Parser)]
#[command(
    name = "ais-sim",
    version,
    about = "Simulated AIS ships emitting !AIVDM sentences over UDP and/or TCP"
)]
pub struct Cli {
    /// Scenario file ([[ship]] tables). Unset: the bundled demo scenario.
    #[arg(long, env = "AIS_SIM_SCENARIO")]
    pub scenario: Option<PathBuf>,

    /// Centre latitude: ships are placed relative to it (the receiver).
    #[arg(long, env = "AIS_SIM_LAT", allow_hyphen_values = true)]
    pub lat: f64,

    /// Centre longitude.
    #[arg(long, env = "AIS_SIM_LON", allow_hyphen_values = true)]
    pub lon: f64,

    /// Send each sentence as a UDP datagram to host:port (AIS-catcher's -u).
    /// Empty disables UDP.
    #[arg(long, env = "AIS_SIM_UDP", default_value = "127.0.0.1:10110")]
    pub udp: String,

    /// Also serve the sentences to TCP clients on host:port (AIS-catcher's -S).
    #[arg(long, env = "AIS_SIM_TCP_LISTEN")]
    pub tcp_listen: Option<String>,

    /// Simulated seconds per real second: motion and reporting both speed up.
    #[arg(long, env = "AIS_SIM_TIME_SCALE", default_value_t = 1.0)]
    pub time_scale: f64,

    /// Exit after this many seconds (tests, scripted runs).
    #[arg(long, env = "AIS_SIM_DURATION_SECS")]
    pub duration_secs: Option<u64>,
}

impl Cli {
    pub fn centre(&self) -> GeoPoint {
        GeoPoint {
            lat: self.lat,
            lon: self.lon,
        }
    }

    pub fn load_scenario(&self) -> Result<Scenario, String> {
        match &self.scenario {
            None => Ok(Scenario::demo()),
            Some(path) => {
                let text = std::fs::read_to_string(path)
                    .map_err(|e| format!("{}: {e}", path.display()))?;
                Scenario::parse(&text).map_err(|e| format!("{}: {e}", path.display()))
            }
        }
    }

    pub fn udp_target(&self) -> Result<Option<SocketAddr>, String> {
        if self.udp.trim().is_empty() {
            return Ok(None);
        }
        self.udp
            .parse()
            .map(Some)
            .map_err(|e| format!("--udp {}: {e}", self.udp))
    }

    pub fn validate(&self) -> Result<(), String> {
        if !(-90.0..=90.0).contains(&self.lat) || !(-180.0..=180.0).contains(&self.lon) {
            return Err("centre --lat/--lon out of range".into());
        }
        if self.time_scale <= 0.0 {
            return Err("--time-scale must be positive".into());
        }
        if self.udp_target()?.is_none() && self.tcp_listen.is_none() {
            return Err("no output: give --udp and/or --tcp-listen".into());
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn cli(args: &[&str]) -> Cli {
        let mut v = vec!["ais-sim", "--lat", "46", "--lon", "-3"];
        v.extend_from_slice(args);
        Cli::try_parse_from(v).unwrap()
    }

    #[test]
    fn defaults_send_udp_to_aiscatcher_port_with_the_demo() {
        let c = cli(&[]);
        assert_eq!(
            c.udp_target().unwrap(),
            Some("127.0.0.1:10110".parse().unwrap())
        );
        assert!(c.load_scenario().is_ok());
        c.validate().unwrap();
    }

    #[test]
    fn needs_at_least_one_output() {
        assert!(cli(&["--udp", ""]).validate().is_err());
        cli(&["--udp", "", "--tcp-listen", "127.0.0.1:10111"])
            .validate()
            .unwrap();
    }

    #[test]
    fn rejects_bad_centre_and_time_scale() {
        assert!(cli(&["--time-scale", "0"]).validate().is_err());
        let c = Cli::try_parse_from(["ais-sim", "--lat", "95", "--lon", "0"]).unwrap();
        assert!(c.validate().is_err());
    }
}
