//! Configuration, layered like the feed client's: defaults < TOML file <
//! environment < flags. A flag left at its default does not override the file
//! (`ArgMatches::value_source`), so `.run/ais.toml` is the source of truth in
//! the stack and a flag on the command line still wins.

use crate::error::{ConnectorError, Result};
use clap::Parser;
use serde::{Deserialize, Serialize};
use std::net::IpAddr;
use std::path::PathBuf;
use std::str::FromStr;
use std::time::Duration;

/// How sentences reach the connector.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum InputKind {
    /// Listen for datagrams (AIS-catcher `-u host port`, rtl-ais default).
    Udp,
    /// Connect to the decoder's TCP server (AIS-catcher `-S port`).
    Tcp,
}

impl FromStr for InputKind {
    type Err = String;
    fn from_str(s: &str) -> std::result::Result<Self, String> {
        match s.trim().to_ascii_lowercase().as_str() {
            "udp" => Ok(InputKind::Udp),
            "tcp" => Ok(InputKind::Tcp),
            other => Err(format!("input must be 'udp' or 'tcp', not '{other}'")),
        }
    }
}

impl std::fmt::Display for InputKind {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            InputKind::Udp => "udp",
            InputKind::Tcp => "tcp",
        })
    }
}

fn default_config_path() -> PathBuf {
    PathBuf::from("/etc/adsb/ais.toml")
}
fn default_source_id() -> String {
    "kraspberryPi".into()
}
fn default_input() -> InputKind {
    InputKind::Udp
}
fn default_udp_bind() -> String {
    "0.0.0.0".into()
}
fn default_ais_port() -> u16 {
    10110
}
fn default_tcp_host() -> String {
    "127.0.0.1".into()
}
fn default_forwarders() -> Vec<String> {
    vec!["mqtt".into()]
}
fn default_file_path() -> PathBuf {
    PathBuf::from("ais-sentences.log")
}
fn default_mqtt_broker() -> String {
    "localhost".into()
}
fn default_mqtt_port() -> u16 {
    1883
}
fn default_mqtt_topic() -> String {
    "adsb/sbs/raw".into()
}
fn default_metrics_bind() -> IpAddr {
    IpAddr::from([127, 0, 0, 1])
}
fn default_log_level() -> String {
    "info".into()
}
fn default_read_timeout_secs() -> u64 {
    600
}
fn default_connect_timeout_secs() -> u64 {
    10
}
fn default_initial_retry_secs() -> u64 {
    1
}
fn default_max_retry_secs() -> u64 {
    30
}
fn default_max_line_bytes() -> usize {
    4096
}
fn default_retry_queue_max() -> usize {
    10_000
}

#[derive(Debug, Clone, Parser, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
#[command(
    name = "ais-connector",
    version,
    about = "Forward AIS !AIVDM sentences from an AIS decoder to MQTT"
)]
pub struct Config {
    /// TOML configuration file; values in it apply where no flag or env var is given.
    #[arg(long, env = "AIS_CONNECTOR_CONFIG", default_value_os_t = default_config_path())]
    #[serde(skip, default = "default_config_path")]
    pub config: PathBuf,

    /// Print the effective configuration as TOML and exit.
    #[arg(long)]
    #[serde(skip)]
    pub print_config: bool,

    /// Receiver identity, the same as the ADS-B feed's on this machine.
    #[arg(long, env = "AIS_SOURCE_ID", default_value_t = default_source_id())]
    #[serde(default = "default_source_id")]
    pub source_id: String,

    /// `udp` (listen for datagrams) or `tcp` (connect to the decoder).
    #[arg(long, env = "AIS_INPUT", default_value_t = default_input())]
    #[serde(default = "default_input")]
    pub input: InputKind,

    /// Address to listen on for UDP datagrams.
    #[arg(long, env = "AIS_UDP_BIND", default_value_t = default_udp_bind())]
    #[serde(default = "default_udp_bind")]
    pub udp_bind: String,

    /// UDP port to listen on (AIS-catcher's `-u` target).
    #[arg(long, env = "AIS_UDP_PORT", default_value_t = default_ais_port())]
    #[serde(default = "default_ais_port")]
    pub udp_port: u16,

    /// Decoder's TCP server host, for `input = tcp`.
    #[arg(long, env = "AIS_TCP_HOST", default_value_t = default_tcp_host())]
    #[serde(default = "default_tcp_host")]
    pub tcp_host: String,

    /// Decoder's TCP server port, for `input = tcp`.
    #[arg(long, env = "AIS_TCP_PORT", default_value_t = default_ais_port())]
    #[serde(default = "default_ais_port")]
    pub tcp_port: u16,

    /// Forwarders, comma-separated: `mqtt`, `file`, `noop`.
    #[arg(long, env = "AIS_FORWARDERS", value_delimiter = ',', default_values_t = default_forwarders())]
    #[serde(default = "default_forwarders")]
    pub forwarders: Vec<String>,

    /// Output file for the `file` forwarder.
    #[arg(long, env = "AIS_FILE_PATH", default_value_os_t = default_file_path())]
    #[serde(default = "default_file_path")]
    pub file_path: PathBuf,

    #[arg(long, env = "AIS_MQTT_BROKER", default_value_t = default_mqtt_broker())]
    #[serde(default = "default_mqtt_broker")]
    pub mqtt_broker: String,

    #[arg(long, env = "AIS_MQTT_PORT", default_value_t = default_mqtt_port())]
    #[serde(default = "default_mqtt_port")]
    pub mqtt_port: u16,

    /// The stack's SBS-1 base topic. The AIS topic is derived from it
    /// (`adsb/<stage>/sbs/raw` -> `adsb/<stage>/ais/raw`) unless
    /// `mqtt_ais_topic` is set.
    #[arg(long, env = "AIS_MQTT_TOPIC", default_value_t = default_mqtt_topic())]
    #[serde(default = "default_mqtt_topic")]
    pub mqtt_topic: String,

    /// Explicit AIS base topic; empty derives it from `mqtt_topic`.
    #[arg(long, env = "AIS_MQTT_AIS_TOPIC", default_value = "")]
    #[serde(default)]
    pub mqtt_ais_topic: String,

    /// Publish to `<ais_topic>/<source_id>` rather than `<ais_topic>`.
    #[arg(long, env = "AIS_MQTT_PER_RECEIVER_TOPIC", default_value_t = false, action = clap::ArgAction::Set)]
    #[serde(default)]
    pub mqtt_per_receiver_topic: bool,

    /// 0, 1 or 2.
    #[arg(long, env = "AIS_MQTT_QOS", default_value_t = 0)]
    #[serde(default)]
    pub mqtt_qos: u8,

    /// MQTT client id; empty means `<source_id>-ais`. Never the feed's id:
    /// two clients sharing one evict each other.
    #[arg(long, env = "AIS_MQTT_CLIENT_ID", default_value = "")]
    #[serde(default)]
    pub mqtt_client_id: String,

    /// Port of the Prometheus `/metrics` endpoint; 0 disables it.
    #[arg(long, env = "AIS_METRICS_PORT", default_value_t = 0)]
    #[serde(default)]
    pub metrics_port: u16,

    #[arg(long, env = "AIS_METRICS_BIND", default_value_t = default_metrics_bind())]
    #[serde(default = "default_metrics_bind")]
    pub metrics_bind: IpAddr,

    #[arg(long, env = "AIS_LOG_LEVEL", default_value_t = default_log_level())]
    #[serde(default = "default_log_level")]
    pub log_level: String,

    /// TCP input: reconnect after this long without a byte. AIS can be quiet
    /// for minutes in a calm area, hence far longer than the feed's.
    #[arg(long, env = "AIS_READ_TIMEOUT_SECS", default_value_t = default_read_timeout_secs())]
    #[serde(default = "default_read_timeout_secs")]
    pub read_timeout_secs: u64,

    #[arg(long, env = "AIS_CONNECT_TIMEOUT_SECS", default_value_t = default_connect_timeout_secs())]
    #[serde(default = "default_connect_timeout_secs")]
    pub connect_timeout_secs: u64,

    #[arg(long, env = "AIS_INITIAL_RETRY_SECS", default_value_t = default_initial_retry_secs())]
    #[serde(default = "default_initial_retry_secs")]
    pub initial_retry_secs: u64,

    #[arg(long, env = "AIS_MAX_RETRY_SECS", default_value_t = default_max_retry_secs())]
    #[serde(default = "default_max_retry_secs")]
    pub max_retry_secs: u64,

    /// Longest line kept while waiting for its newline (TCP).
    #[arg(long, env = "AIS_MAX_LINE_BYTES", default_value_t = default_max_line_bytes())]
    #[serde(default = "default_max_line_bytes")]
    pub max_line_bytes: usize,

    /// Sentences kept per forwarder while it is down; older ones are dropped.
    #[arg(long, env = "AIS_RETRY_QUEUE_MAX", default_value_t = default_retry_queue_max())]
    #[serde(default = "default_retry_queue_max")]
    pub retry_queue_max: usize,

    /// AIS message types (1-27) not forwarded at all, e.g. `4,20` when a
    /// nearby base station floods the bus. Subscribers never see them; to
    /// keep them on the bus but out of storage, use the recorder's
    /// `ais_ignore_types` instead.
    #[arg(long, env = "AIS_DROP_TYPES", value_delimiter = ',')]
    #[serde(default)]
    pub drop_types: Vec<u8>,

    /// Do not connect any forwarder: count and log only (tests, dry runs).
    #[arg(long, env = "AIS_TEST_MODE")]
    #[serde(default)]
    pub test_mode: bool,
}

impl Default for Config {
    fn default() -> Self {
        Self::parse_from(["ais-connector"])
    }
}

impl Config {
    /// Flags/env, then the TOML file for whatever they left at default.
    pub fn load() -> Result<Self> {
        Self::load_from(std::env::args_os())
    }

    pub fn load_from<I, T>(args: I) -> Result<Self>
    where
        I: IntoIterator<Item = T>,
        T: Into<std::ffi::OsString> + Clone,
    {
        use clap::parser::ValueSource;
        use clap::{CommandFactory, FromArgMatches};

        let matches = <Self as CommandFactory>::command()
            .try_get_matches_from(args)
            .map_err(|e| ConnectorError::Config(e.to_string()))?;
        let mut cfg =
            Self::from_arg_matches(&matches).map_err(|e| ConnectorError::Config(e.to_string()))?;
        if cfg.config.exists() {
            let text = std::fs::read_to_string(&cfg.config).map_err(|e| {
                ConnectorError::Config(format!("reading {}: {e}", cfg.config.display()))
            })?;
            let file: toml::Value = toml::from_str(&text).map_err(|e| {
                ConnectorError::Config(format!("parsing {}: {e}", cfg.config.display()))
            })?;
            cfg.overlay_file(&file, &|id| {
                matches!(
                    matches.value_source(id),
                    Some(ValueSource::DefaultValue) | None
                )
            })?;
        }
        Ok(cfg)
    }

    /// Applies file keys to fields `is_defaulted` reports as untouched. The
    /// file is parsed as a whole `Config` first, so a wrong type or an unknown
    /// key is an error naming the key instead of a silent default.
    pub fn overlay_file(
        &mut self,
        file: &toml::Value,
        is_defaulted: &dyn Fn(&str) -> bool,
    ) -> Result<()> {
        let parsed: Config = file
            .clone()
            .try_into()
            .map_err(|e: toml::de::Error| ConnectorError::Config(e.to_string()))?;
        let Some(table) = file.as_table() else {
            return Ok(());
        };
        macro_rules! take {
            ($($field:ident),* $(,)?) => {$(
                if table.contains_key(stringify!($field)) && is_defaulted(stringify!($field)) {
                    self.$field = parsed.$field.clone();
                }
            )*};
        }
        take!(
            source_id,
            input,
            udp_bind,
            udp_port,
            tcp_host,
            tcp_port,
            forwarders,
            file_path,
            mqtt_broker,
            mqtt_port,
            mqtt_topic,
            mqtt_ais_topic,
            mqtt_per_receiver_topic,
            mqtt_qos,
            mqtt_client_id,
            metrics_port,
            metrics_bind,
            log_level,
            read_timeout_secs,
            connect_timeout_secs,
            initial_retry_secs,
            max_retry_secs,
            max_line_bytes,
            retry_queue_max,
            drop_types,
            test_mode,
        );
        Ok(())
    }

    pub fn validate(&self) -> Result<()> {
        let bad = |m: &str| Err(ConnectorError::Config(m.into()));
        if self.source_id.trim().is_empty() {
            return bad("source_id must not be empty");
        }
        if self.mqtt_per_receiver_topic && self.source_id.contains(['/', '+', '#']) {
            return bad("source_id must not contain '/', '+' or '#' with per-receiver topics");
        }
        if self.mqtt_qos > 2 {
            return bad("mqtt_qos must be 0, 1 or 2");
        }
        if self.max_line_bytes == 0 || self.retry_queue_max == 0 {
            return bad("max_line_bytes and retry_queue_max must be greater than 0");
        }
        if self.forwarders.is_empty() {
            return bad("at least one forwarder is required");
        }
        if let Err(e) = crate::nmea::TypeGate::new(&self.drop_types) {
            return bad(&e);
        }
        for f in &self.forwarders {
            if !matches!(f.as_str(), "mqtt" | "file" | "noop") {
                return bad(&format!(
                    "unknown forwarder '{f}' (expected mqtt, file or noop)"
                ));
            }
        }
        Ok(())
    }

    /// The AIS base topic: explicit, else derived from the SBS-1 topic by the
    /// rule of `adsb_pulsar_client::Config::ais_topic` (and `ais_topic` in
    /// `scripts/render-config.py`). One rule, delegated, never restated.
    pub fn ais_topic(&self) -> String {
        adsb_pulsar_client::Config {
            mqtt_topic: self.mqtt_topic.clone(),
            mqtt_ais_topic: self.mqtt_ais_topic.clone(),
            ..adsb_pulsar_client::Config::default()
        }
        .ais_topic()
    }

    /// Where sentences are published.
    pub fn publish_topic(&self) -> String {
        if self.mqtt_per_receiver_topic {
            format!("{}/{}", self.ais_topic(), self.source_id)
        } else {
            self.ais_topic()
        }
    }

    /// Retained `online` / last-will `offline` of this connector. Not the
    /// receiver's availability topic: that one belongs to the ADS-B feed, and
    /// AIS going down must not mark the receiver offline. Never directly under
    /// the AIS topic either, where `<ais>/+` subscribers would read it as data.
    pub fn availability_topic(&self) -> String {
        let ais = self.ais_topic();
        let base = ais.strip_suffix("/raw").unwrap_or(&ais);
        format!("{base}/connector/{}/availability", self.source_id)
    }

    pub fn mqtt_client_id(&self) -> String {
        if self.mqtt_client_id.trim().is_empty() {
            format!("{}-ais", self.source_id)
        } else {
            self.mqtt_client_id.clone()
        }
    }

    /// The feed client's config holding this connector's MQTT settings, to
    /// build its `MqttForwarder` from.
    pub fn feed_config(&self) -> adsb_pulsar_client::Config {
        adsb_pulsar_client::Config {
            source_id: self.source_id.clone(),
            mqtt_broker: self.mqtt_broker.clone(),
            mqtt_port: self.mqtt_port,
            mqtt_topic: self.mqtt_topic.clone(),
            mqtt_ais_topic: self.mqtt_ais_topic.clone(),
            mqtt_qos: self.mqtt_qos,
            ..adsb_pulsar_client::Config::default()
        }
    }

    pub fn read_timeout(&self) -> Duration {
        Duration::from_secs(self.read_timeout_secs.max(1))
    }
    pub fn connect_timeout(&self) -> Duration {
        Duration::from_secs(self.connect_timeout_secs.max(1))
    }
    pub fn initial_retry(&self) -> Duration {
        Duration::from_secs(self.initial_retry_secs)
    }
    pub fn max_retry(&self) -> Duration {
        Duration::from_secs(self.max_retry_secs.max(self.initial_retry_secs))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parse_toml(s: &str) -> toml::Value {
        toml::from_str(s).unwrap()
    }

    #[test]
    fn defaults_listen_on_udp_10110_and_publish_to_mqtt() {
        let c = Config::default();
        assert_eq!(c.input, InputKind::Udp);
        assert_eq!(c.udp_port, 10110);
        assert_eq!(c.forwarders, vec!["mqtt"]);
        c.validate().unwrap();
    }

    #[test]
    fn topics_follow_the_stage_and_receiver() {
        let c = Config {
            source_id: "pi-dev".into(),
            mqtt_topic: "adsb/dev/sbs/raw".into(),
            ..Config::default()
        };
        assert_eq!(c.ais_topic(), "adsb/dev/ais/raw");
        assert_eq!(c.publish_topic(), "adsb/dev/ais/raw");
        assert_eq!(
            c.availability_topic(),
            "adsb/dev/ais/connector/pi-dev/availability"
        );
        assert_eq!(c.mqtt_client_id(), "pi-dev-ais");

        let per = Config {
            mqtt_per_receiver_topic: true,
            ..c.clone()
        };
        assert_eq!(per.publish_topic(), "adsb/dev/ais/raw/pi-dev");

        let explicit = Config {
            mqtt_ais_topic: "lab/ships".into(),
            ..c
        };
        assert_eq!(explicit.ais_topic(), "lab/ships");
        assert_eq!(
            explicit.availability_topic(),
            "lab/ships/connector/pi-dev/availability"
        );
    }

    #[test]
    fn file_fills_defaulted_fields_only() {
        let mut c = Config {
            udp_port: 20000, // "given on the command line"
            ..Config::default()
        };
        let file = parse_toml(
            "source_id = \"pi-prod\"\nudp_port = 1\ninput = \"tcp\"\ntcp_port = 5631\nmqtt_per_receiver_topic = true\n",
        );
        c.overlay_file(&file, &|id| id != "udp_port").unwrap();
        assert_eq!(c.source_id, "pi-prod");
        assert_eq!(c.input, InputKind::Tcp);
        assert_eq!(c.tcp_port, 5631);
        assert!(c.mqtt_per_receiver_topic);
        assert_eq!(c.udp_port, 20000);
    }

    #[test]
    fn file_with_a_bad_value_is_an_error_naming_it() {
        let mut c = Config::default();
        let err = c
            .overlay_file(&parse_toml("input = \"serial\"\n"), &|_| true)
            .unwrap_err();
        assert!(err.to_string().contains("input"), "{err}");
    }

    #[test]
    fn load_layers_flags_over_file_over_defaults() {
        let dir = std::env::temp_dir().join(format!("ais-cfg-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("ais.toml");
        std::fs::write(&path, "source_id = \"from-file\"\nudp_port = 4000\n").unwrap();
        let c = Config::load_from([
            "ais-connector",
            "--config",
            path.to_str().unwrap(),
            "--udp-port",
            "5000",
        ])
        .unwrap();
        assert_eq!(c.source_id, "from-file");
        assert_eq!(c.udp_port, 5000);
        std::fs::remove_dir_all(dir).ok();
    }

    #[test]
    fn file_with_an_unknown_key_is_an_error() {
        let mut c = Config::default();
        assert!(
            c.overlay_file(&parse_toml("udp_prot = 1\n"), &|_| true)
                .is_err()
        );
    }

    #[test]
    fn drop_types_come_from_the_file_and_are_validated() {
        let mut cfg = Config::default();
        assert!(cfg.drop_types.is_empty());
        let file: toml::Value = toml::from_str("drop_types = [4, 21]").unwrap();
        cfg.overlay_file(&file, &|_| true).unwrap();
        assert_eq!(cfg.drop_types, vec![4, 21]);
        assert!(cfg.validate().is_ok());
        cfg.drop_types = vec![30];
        assert!(cfg.validate().unwrap_err().to_string().contains("30"));
        let from_flags = Config::load_from(["ais-connector", "--drop-types", "6,7"]).unwrap();
        assert_eq!(from_flags.drop_types, vec![6, 7]);
    }

    #[test]
    fn validate_rejects_bad_values() {
        let bad = |c: Config| c.validate().is_err();
        assert!(bad(Config {
            source_id: " ".into(),
            ..Config::default()
        }));
        assert!(bad(Config {
            source_id: "a/b".into(),
            mqtt_per_receiver_topic: true,
            ..Config::default()
        }));
        assert!(bad(Config {
            mqtt_qos: 3,
            ..Config::default()
        }));
        assert!(bad(Config {
            forwarders: vec!["pulsar".into()],
            ..Config::default()
        }));
    }
}
