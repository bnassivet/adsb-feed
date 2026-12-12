//! Layered configuration: defaults < TOML file < environment < CLI flags.

use adsb_data_engine::types::ShareLimits;
use adsb_data_engine::{ShareConfig, StorageConfig};
use clap::Parser;
use serde::{Deserialize, Serialize};
use std::path::PathBuf;

/// Runtime configuration for the recorder daemon.
///
/// Every field is settable four ways, in increasing precedence: the `Default`
/// impl, a TOML file, an environment variable, an explicit CLI flag.
#[derive(Debug, Clone, Parser, Serialize, Deserialize)]
#[command(
    name = "adsb-data-server",
    about = "Headless ADS-B recorder: MQTT ingest to DuckDB, with Quack sharing",
    version
)]
pub struct ServerConfig {
    /// Path to a TOML config file. Not itself settable from the file.
    #[arg(
        long,
        env = "ADSB_SERVER_CONFIG",
        default_value = "/etc/adsb/data-server.toml"
    )]
    #[serde(skip)]
    pub config: PathBuf,

    /// Print the effective configuration as TOML and exit.
    ///
    /// With four layers in play (defaults, file, environment, flags), "what did
    /// this node actually load?" is otherwise unanswerable on a running daemon.
    #[arg(long, help = "Print the effective configuration and exit")]
    #[serde(skip)]
    pub print_config: bool,

    /// A one-off command to run instead of recording (see [`Command`]).
    #[command(subcommand)]
    #[serde(skip)]
    pub command: Option<Command>,

    /// Identifier for this receiver, stamped onto every stored record.
    #[arg(long, env = "ADSB_SOURCE_ID", default_value = "adsb-edge")]
    #[serde(default = "default_source_id")]
    pub source_id: String,

    /// Where the DuckDB database lives.
    #[arg(long, env = "ADSB_DB_PATH", default_value = "/var/lib/adsb/adsb.db")]
    #[serde(default = "default_db_path")]
    pub db_path: PathBuf,

    /// MQTT broker hostname or IP.
    #[arg(long, env = "ADSB_MQTT_BROKER", default_value = "localhost")]
    #[serde(default = "default_mqtt_broker")]
    pub mqtt_broker: String,

    /// MQTT broker port.
    #[arg(long, env = "ADSB_MQTT_PORT", default_value = "1883")]
    #[serde(default = "default_mqtt_port")]
    pub mqtt_port: u16,

    /// MQTT topic carrying raw SBS-1 lines.
    #[arg(long, env = "ADSB_MQTT_TOPIC", default_value = "adsb/sbs/raw")]
    #[serde(default = "default_mqtt_topic")]
    pub mqtt_topic: String,

    /// MQTT topic carrying the weather grid. Empty derives it from `mqtt_topic`.
    ///
    /// Empty-means-derive matches `adsb_pulsar_client::Config`, whose
    /// `weather_topic()` this daemon reuses rather than reimplementing: the
    /// rule already lives in two places that must agree (that function and
    /// `scripts/render-config.py`), and a third copy is how they drift.
    #[arg(long, env = "ADSB_MQTT_WEATHER_TOPIC", default_value = "")]
    #[serde(default)]
    pub mqtt_weather_topic: String,

    /// MQTT topic carrying OpenSky polls; its `tracks` sibling carries fetched
    /// tracks. Empty derives it from `mqtt_topic` (`Config::opensky_topic`).
    #[arg(long, env = "ADSB_MQTT_OPENSKY_TOPIC", default_value = "")]
    #[serde(default)]
    pub mqtt_opensky_topic: String,

    /// Record what the OpenSky service publishes (`opensky_states`,
    /// `opensky_tracks`), kept apart from the receiver's own positions.
    #[arg(long, env = "ADSB_RECORD_OPENSKY", default_value_t = true, action = clap::ArgAction::Set)]
    #[serde(default = "default_true")]
    pub record_opensky: bool,

    /// MQTT base topic of raw AIS lines from `ais-connector`; lines on
    /// `<topic>/<receiver>` are recorded under that receiver. Empty derives it
    /// from `mqtt_topic` (`Config::ais_topic`).
    #[arg(long, env = "ADSB_MQTT_AIS_TOPIC", default_value = "")]
    #[serde(default)]
    pub mqtt_ais_topic: String,

    /// Record ships heard by an AIS connector (`ais_positions`, `ais_vessels`).
    #[arg(long, env = "ADSB_RECORD_AIS", default_value_t = true, action = clap::ArgAction::Set)]
    #[serde(default = "default_true")]
    pub record_ais: bool,

    /// AIS message types (1-27) decoded and counted but not stored, e.g.
    /// `4,20` for a base station flooding the table. Validated at startup.
    #[arg(long, env = "ADSB_AIS_IGNORE_TYPES", value_delimiter = ',')]
    #[serde(default)]
    pub ais_ignore_types: Vec<u8>,

    /// Timezone of the dump1090 timestamps.
    #[arg(long, env = "ADSB_DUMP1090_TZ", default_value = "Local")]
    #[serde(default = "default_tz")]
    pub dump1090_tz: String,

    /// Milliseconds of silence that separate one flight from the next.
    #[arg(long, env = "ADSB_GAP_THRESHOLD_MS", default_value = "3600000")]
    #[serde(default = "default_gap_threshold_ms")]
    pub gap_threshold_ms: i64,

    /// Seconds between DuckDB checkpoints. 0 disables maintenance.
    #[arg(long, env = "ADSB_CHECKPOINT_SECS", default_value = "300")]
    #[serde(default = "default_checkpoint_secs")]
    pub checkpoint_secs: u64,

    /// Discard data older than this many hours. 0 keeps everything.
    #[arg(long, env = "ADSB_RETENTION_HOURS", default_value = "0")]
    #[serde(default)]
    pub retention_hours: u64,

    /// Serve the read-only HTTP query API on this port. 0 disables it.
    #[arg(long, env = "ADSB_HTTP_PORT", default_value = "8787")]
    #[serde(default = "default_http_port")]
    pub http_port: u16,

    /// Address the HTTP query API binds.
    ///
    /// Loopback by default: the API has no authentication, so reaching it from
    /// another machine is a deliberate choice. It was hardcoded to 127.0.0.1,
    /// which meant a Prometheus or an agent on another host could not reach it
    /// at all and there was no way to say otherwise.
    #[arg(long, env = "ADSB_HTTP_BIND", default_value = "127.0.0.1")]
    #[serde(default = "default_http_bind")]
    pub http_bind: String,

    /// Expose the database over Quack so other processes can ATTACH.
    #[arg(long, env = "ADSB_SHARE")]
    #[serde(default)]
    pub share: bool,

    /// Quack URI to bind when sharing.
    #[arg(long, env = "ADSB_SHARE_URI", default_value = "quack:0.0.0.0:9494")]
    #[serde(default = "default_share_uri")]
    pub share_uri: String,

    /// Quack auth token. Unset lets DuckDB generate one at serve time.
    #[arg(long, env = "ADSB_SHARE_TOKEN")]
    #[serde(default)]
    pub share_token: Option<String>,

    /// DuckDB `memory_limit` applied before serving, e.g. `384MB`. Bounds the
    /// whole instance, recording included: keep it under the unit's
    /// `MemoryMax`. Unset leaves DuckDB's default (80% of RAM).
    #[arg(long, env = "ADSB_SHARE_MEMORY_LIMIT")]
    #[serde(default)]
    pub share_memory_limit: Option<String>,

    /// `quack_server_max_connections`. TCP connections, not clients: a
    /// desktop opens one per CPU thread. Unset leaves DuckDB's 1024.
    #[arg(long, env = "ADSB_SHARE_MAX_CONNECTIONS")]
    #[serde(default)]
    pub share_max_connections: Option<u64>,

    /// `quack_server_stream_buffer_bytes`, the server's per-stream budget.
    /// Unset leaves DuckDB's 256 MiB, capped at a quarter of the memory limit.
    #[arg(long, env = "ADSB_SHARE_STREAM_BUFFER_BYTES")]
    #[serde(default)]
    pub share_stream_buffer_bytes: Option<u64>,

    /// Longest a client's query may run over Quack, in seconds; the recorder
    /// cancels older ones. Nothing else ends the query of a desktop that died
    /// or quit. Unset: no limit.
    #[arg(long, env = "ADSB_SHARE_MAX_QUERY_SECONDS")]
    #[serde(default)]
    pub share_max_query_seconds: Option<u64>,

    /// Receiver antenna latitude. With the longitude, enables the reception-
    /// range check that quarantines decode glitches; without, only the speed
    /// check runs.
    #[arg(long, env = "ADSB_RECEIVER_LATITUDE")]
    #[serde(default)]
    pub receiver_latitude: Option<f64>,

    /// Receiver antenna longitude. See `receiver_latitude`.
    #[arg(long, env = "ADSB_RECEIVER_LONGITUDE", allow_hyphen_values = true)]
    #[serde(default)]
    pub receiver_longitude: Option<f64>,

    /// Receiver antenna altitude in feet. Stored with the location history.
    #[arg(long, env = "ADSB_RECEIVER_ALTITUDE_FT", allow_hyphen_values = true)]
    #[serde(default)]
    pub receiver_altitude_ft: Option<f64>,

    /// Log level.
    #[arg(long, env = "ADSB_LOG_LEVEL", default_value = "info")]
    #[serde(default = "default_log_level")]
    pub log_level: String,
}

fn default_source_id() -> String {
    "adsb-edge".into()
}
fn default_db_path() -> PathBuf {
    PathBuf::from("/var/lib/adsb/adsb.db")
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
fn default_true() -> bool {
    true
}
fn default_tz() -> String {
    "Local".into()
}
fn default_gap_threshold_ms() -> i64 {
    3_600_000
}
fn default_checkpoint_secs() -> u64 {
    300
}
fn default_http_port() -> u16 {
    8787
}
fn default_http_bind() -> String {
    "127.0.0.1".into()
}
fn default_share_uri() -> String {
    "quack:0.0.0.0:9494".into()
}
fn default_log_level() -> String {
    "info".into()
}

impl ServerConfig {
    /// Loads configuration with full layering.
    ///
    /// The subtlety this exists to handle: clap cannot distinguish "the user
    /// passed `--mqtt-port 1883`" from "the default is 1883". Applying the TOML
    /// file first and letting clap overwrite everything would mean a clap
    /// *default* silently clobbering a value the operator wrote in the file. So
    /// the file is applied only to fields whose value came from a default —
    /// `ArgMatches::value_source` is the only way to know which those are.
    pub fn load() -> anyhow::Result<Self> {
        use clap::parser::ValueSource;

        let matches = <Self as clap::CommandFactory>::command().get_matches();
        let mut cfg = Self::parse();

        let path = cfg.config.clone();
        if !path.exists() {
            return Ok(cfg);
        }

        let from_file: toml::Value = toml::from_str(&std::fs::read_to_string(&path)?)?;
        cfg.overlay_file(&from_file, &|id| {
            matches.value_source(id) == Some(ValueSource::DefaultValue)
        });
        Ok(cfg)
    }

    /// Applies file values to fields the caller reports as still-defaulted.
    ///
    /// Split out from [`Self::load`] so precedence is testable without going
    /// through a real `argv`.
    pub fn overlay_file(&mut self, file: &toml::Value, is_defaulted: &dyn Fn(&str) -> bool) {
        macro_rules! overlay {
            ($id:literal, $field:ident, $conv:expr) => {
                if is_defaulted($id)
                    && let Some(v) = file.get($id)
                    && let Some(parsed) = $conv(v)
                {
                    self.$field = parsed;
                }
            };
        }

        overlay!("source_id", source_id, |v: &toml::Value| v
            .as_str()
            .map(String::from));
        overlay!("db_path", db_path, |v: &toml::Value| v
            .as_str()
            .map(PathBuf::from));
        overlay!("mqtt_broker", mqtt_broker, |v: &toml::Value| v
            .as_str()
            .map(String::from));
        overlay!("mqtt_port", mqtt_port, |v: &toml::Value| v
            .as_integer()
            .map(|i| i as u16));
        overlay!("mqtt_topic", mqtt_topic, |v: &toml::Value| v
            .as_str()
            .map(String::from));
        overlay!(
            "mqtt_weather_topic",
            mqtt_weather_topic,
            |v: &toml::Value| v.as_str().map(String::from)
        );
        overlay!(
            "mqtt_opensky_topic",
            mqtt_opensky_topic,
            |v: &toml::Value| v.as_str().map(String::from)
        );
        overlay!("record_opensky", record_opensky, |v: &toml::Value| v
            .as_bool());
        overlay!("mqtt_ais_topic", mqtt_ais_topic, |v: &toml::Value| v
            .as_str()
            .map(String::from));
        overlay!("record_ais", record_ais, |v: &toml::Value| v.as_bool());
        overlay!("ais_ignore_types", ais_ignore_types, |v: &toml::Value| v
            .as_array()
            .map(|a| a
                .iter()
                .filter_map(|t| t.as_integer())
                .map(|t| u8::try_from(t).unwrap_or(0))
                .collect()));
        overlay!("dump1090_tz", dump1090_tz, |v: &toml::Value| v
            .as_str()
            .map(String::from));
        overlay!("gap_threshold_ms", gap_threshold_ms, |v: &toml::Value| v
            .as_integer());
        overlay!("checkpoint_secs", checkpoint_secs, |v: &toml::Value| v
            .as_integer()
            .map(|i| i as u64));
        overlay!("retention_hours", retention_hours, |v: &toml::Value| v
            .as_integer()
            .map(|i| i as u64));
        overlay!("http_port", http_port, |v: &toml::Value| v
            .as_integer()
            .map(|i| i as u16));
        overlay!("http_bind", http_bind, |v: &toml::Value| v
            .as_str()
            .map(String::from));
        overlay!("share", share, |v: &toml::Value| v.as_bool());
        overlay!("share_uri", share_uri, |v: &toml::Value| v
            .as_str()
            .map(String::from));
        overlay!("log_level", log_level, |v: &toml::Value| v
            .as_str()
            .map(String::from));

        if self.share_token.is_none()
            && let Some(t) = file.get("share_token").and_then(|v| v.as_str())
        {
            self.share_token = Some(t.to_string());
        }
        if self.share_memory_limit.is_none() {
            self.share_memory_limit = file
                .get("share_memory_limit")
                .and_then(|v| v.as_str())
                .map(String::from);
        }
        let count = |key: &str| {
            file.get(key)
                .and_then(|v| v.as_integer())
                .and_then(|i| u64::try_from(i).ok())
        };
        if self.share_max_connections.is_none() {
            self.share_max_connections = count("share_max_connections");
        }
        if self.share_stream_buffer_bytes.is_none() {
            self.share_stream_buffer_bytes = count("share_stream_buffer_bytes");
        }
        if self.share_max_query_seconds.is_none() {
            self.share_max_query_seconds = count("share_max_query_seconds");
        }
        // No clap default, so unset means "not given on the command line".
        let degrees = |v: &toml::Value| v.as_float().or_else(|| v.as_integer().map(|i| i as f64));
        if self.receiver_latitude.is_none() {
            self.receiver_latitude = file.get("receiver_latitude").and_then(degrees);
        }
        if self.receiver_longitude.is_none() {
            self.receiver_longitude = file.get("receiver_longitude").and_then(degrees);
        }
        if self.receiver_altitude_ft.is_none() {
            self.receiver_altitude_ft = file.get("receiver_altitude_ft").and_then(degrees);
        }
    }

    /// The receiver's (latitude, longitude), when both are configured.
    pub fn receiver(&self) -> Option<(f64, f64)> {
        self.receiver_latitude.zip(self.receiver_longitude)
    }

    /// The address the HTTP query API binds, or `None` when `http_bind` is not
    /// an IP address.
    ///
    /// Deliberately not a hostname: binding is not name resolution, and
    /// "localhost" resolving to two families is a silent half-bind.
    pub fn http_bind_addr(&self) -> Option<std::net::IpAddr> {
        self.http_bind.parse().ok()
    }

    /// Builds the feed-client configuration this daemon's MQTT source runs on.
    ///
    /// Built here rather than inline in `main` so the weather topic it resolves
    /// is testable, and so the derivation rule stays where it already lives —
    /// `adsb_pulsar_client::Config::weather_topic`, which
    /// `scripts/render-config.py` mirrors. Change both or neither.
    pub fn feed_config(&self) -> adsb_pulsar_client::Config {
        adsb_pulsar_client::Config {
            source_id: self.source_id.clone(),
            mqtt_broker: self.mqtt_broker.clone(),
            mqtt_port: self.mqtt_port,
            mqtt_topic: self.mqtt_topic.clone(),
            mqtt_weather_topic: self.mqtt_weather_topic.clone(),
            mqtt_opensky_topic: self.mqtt_opensky_topic.clone(),
            mqtt_ais_topic: self.mqtt_ais_topic.clone(),
            ..Default::default()
        }
    }

    /// The AIS types to leave out of storage. A type outside 1-27 is an
    /// error, so a typo stops the daemon rather than silently storing it.
    pub fn ais_ignore_filter(&self) -> Result<adsb_data_engine::ais_parser::AisTypeFilter, String> {
        adsb_data_engine::ais_parser::AisTypeFilter::from_list(&self.ais_ignore_types)
            .map_err(|e| format!("ais_ignore_types: {e}"))
    }

    /// Builds the storage configuration this daemon should open.
    pub fn storage_config(&self) -> StorageConfig {
        StorageConfig {
            db_path: Some(self.db_path.clone()),
            source_id: self.source_id.clone(),
            gap_threshold_ms: self.gap_threshold_ms,
            share: self.share.then(|| ShareConfig {
                uri: self.share_uri.clone(),
                token: self.share_token.clone(),
                // Required by DuckDB to bind anything but a local hostname.
                // The Quack server terminates no TLS of its own, so binding
                // off-host belongs behind a reverse proxy on an untrusted net.
                allow_other_hostname: true,
                auto_start: true,
                limits: ShareLimits {
                    memory_limit: self.share_memory_limit.clone(),
                    max_connections: self.share_max_connections,
                    stream_buffer_bytes: self.share_stream_buffer_bytes,
                    max_query_seconds: self.share_max_query_seconds,
                },
            }),
            // The daemon is always the owner of its database; only the desktop
            // app attaches to someone else's.
            remote: None,
        }
    }
}

/// One-off commands: run, print, exit -- the recorder does not start.
#[derive(Debug, Clone, clap::Subcommand)]
pub enum Command {
    /// Read or edit receivers' location history (SCD2).
    ///
    /// Works while the recorder runs: when the database file is locked, the
    /// change goes through the recorder's Quack share instead.
    Receiver {
        #[command(subcommand)]
        action: ReceiverAction,
    },
}

/// `adsb-data-server receiver <action>`.
///
/// `--receiver` defaults to this node's `source_id`. Instants accept `now`,
/// epoch milliseconds, `2026-10-01` (midnight UTC) or RFC 3339.
#[derive(Debug, Clone, clap::Subcommand)]
pub enum ReceiverAction {
    /// Every known receiver and its current location.
    List,
    /// One receiver's location periods, oldest first.
    History {
        #[arg(long)]
        receiver: Option<String>,
    },
    /// The receiver moved to a new position at `--at` (may be in the past):
    /// the period covering that instant is split there.
    Move {
        #[arg(long)]
        receiver: Option<String>,
        #[arg(long, allow_hyphen_values = true)]
        lat: f64,
        #[arg(long, allow_hyphen_values = true)]
        lon: f64,
        #[arg(long, allow_hyphen_values = true)]
        alt_ft: Option<f64>,
        #[arg(long, default_value = "now")]
        at: String,
        #[arg(long)]
        note: Option<String>,
    },
    /// The period starting at `--from` was really at this position.
    Correct {
        #[arg(long)]
        receiver: Option<String>,
        #[arg(long)]
        from: String,
        #[arg(long, allow_hyphen_values = true)]
        lat: f64,
        #[arg(long, allow_hyphen_values = true)]
        lon: f64,
        #[arg(long, allow_hyphen_values = true)]
        alt_ft: Option<f64>,
        #[arg(long)]
        note: Option<String>,
    },
    /// Delete the period starting at `--from`; the one before absorbs it.
    Remove {
        #[arg(long)]
        receiver: Option<String>,
        #[arg(long)]
        from: String,
    },
}

impl ReceiverAction {
    /// The command to run, with `--receiver` defaulted to `source_id` and
    /// instants resolved against `now_ms`.
    pub fn to_command(
        &self,
        source_id: &str,
        now_ms: i64,
    ) -> anyhow::Result<adsb_data_server::receiver_cli::ReceiverCommand> {
        use adsb_data_engine::{LocationChange, ReceiverPosition};
        use adsb_data_server::receiver_cli::{ReceiverCommand, parse_instant};

        let who = |r: &Option<String>| r.clone().unwrap_or_else(|| source_id.to_string());
        Ok(match self {
            Self::List => ReceiverCommand::List,
            Self::History { receiver } => ReceiverCommand::History {
                receiver: who(receiver),
            },
            Self::Move {
                receiver,
                lat,
                lon,
                alt_ft,
                at,
                note,
            } => ReceiverCommand::Change {
                receiver: who(receiver),
                change: LocationChange::Move {
                    position: ReceiverPosition::new(*lat, *lon, *alt_ft),
                    at_ms: parse_instant(at, now_ms)?,
                },
                note: note.clone(),
            },
            Self::Correct {
                receiver,
                from,
                lat,
                lon,
                alt_ft,
                note,
            } => ReceiverCommand::Change {
                receiver: who(receiver),
                change: LocationChange::Correct {
                    valid_from_ms: parse_instant(from, now_ms)?,
                    position: ReceiverPosition::new(*lat, *lon, *alt_ft),
                },
                note: note.clone(),
            },
            Self::Remove { receiver, from } => ReceiverCommand::Change {
                receiver: who(receiver),
                change: LocationChange::Remove {
                    valid_from_ms: parse_instant(from, now_ms)?,
                },
                note: None,
            },
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn defaults() -> ServerConfig {
        ServerConfig::parse_from(["adsb-data-server"])
    }

    fn file(text: &str) -> toml::Value {
        toml::from_str(text).unwrap()
    }

    fn receiver_action(args: &[&str]) -> ReceiverAction {
        let argv = ["adsb-data-server", "receiver"].iter().chain(args).copied();
        match ServerConfig::parse_from(argv).command {
            Some(Command::Receiver { action }) => action,
            other => panic!("not a receiver command: {other:?}"),
        }
    }

    #[test]
    fn no_subcommand_means_record() {
        assert!(defaults().command.is_none());
    }

    #[test]
    fn a_move_defaults_to_this_node_and_takes_negative_coordinates() {
        use adsb_data_engine::{LocationChange, ReceiverPosition};
        use adsb_data_server::receiver_cli::ReceiverCommand;
        let cmd = receiver_action(&[
            "move",
            "--lat",
            "46.7",
            "--lon",
            "-2.3",
            "--at",
            "2026-10-01",
        ])
        .to_command("pi-roof-prod", 0)
        .unwrap();
        assert_eq!(
            cmd,
            ReceiverCommand::Change {
                receiver: "pi-roof-prod".into(),
                change: LocationChange::Move {
                    position: ReceiverPosition::new(46.7, -2.3, None),
                    at_ms: 1_790_812_800_000,
                },
                note: None,
            }
        );
    }

    #[test]
    fn remove_names_its_receiver_and_period() {
        use adsb_data_engine::LocationChange;
        use adsb_data_server::receiver_cli::ReceiverCommand;
        let cmd = receiver_action(&["remove", "--receiver", "pi-a", "--from", "1000"])
            .to_command("ignored", 0)
            .unwrap();
        assert_eq!(
            cmd,
            ReceiverCommand::Change {
                receiver: "pi-a".into(),
                change: LocationChange::Remove {
                    valid_from_ms: 1_000
                },
                note: None,
            }
        );
    }

    #[test]
    fn a_bad_instant_is_an_error_not_a_panic() {
        assert!(
            receiver_action(&["remove", "--from", "yesterday-ish"])
                .to_command("x", 0)
                .is_err()
        );
    }

    #[test]
    fn the_weather_topic_comes_from_the_file() {
        // A key without an `overlay!` line is ignored in silence, and the
        // derived default usually still works -- so the bug would surface only
        // for whoever set an explicit topic. Same guard as `http_bind`.
        let mut cfg = defaults();
        cfg.overlay_file(&file("mqtt_weather_topic = 'lab/wx'"), &all_defaulted);
        assert_eq!(cfg.mqtt_weather_topic, "lab/wx");
    }

    #[test]
    fn an_unset_weather_topic_is_derived_from_the_feed_topic() {
        // The rule the weather service and the desktop both apply, reached
        // through the one implementation of it rather than a third copy.
        let mut cfg = defaults();
        cfg.mqtt_topic = "adsb/dev/sbs/raw".to_string();
        assert_eq!(
            cfg.feed_config().weather_topic(),
            "adsb/dev/weather/grid",
            "the recorder must subscribe where the weather service publishes"
        );
    }

    #[test]
    fn an_explicit_weather_topic_wins() {
        let mut cfg = defaults();
        cfg.mqtt_topic = "adsb/dev/sbs/raw".to_string();
        cfg.mqtt_weather_topic = "lab/wx".to_string();
        assert_eq!(cfg.feed_config().weather_topic(), "lab/wx");
    }

    #[test]
    fn opensky_is_recorded_by_default_and_the_file_can_turn_it_off() {
        let mut cfg = defaults();
        assert!(cfg.record_opensky);
        cfg.overlay_file(&file("record_opensky = false"), &all_defaulted);
        assert!(!cfg.record_opensky);
    }

    #[test]
    fn ais_is_recorded_by_default_on_a_derived_topic() {
        let mut cfg = defaults();
        assert!(cfg.record_ais);
        cfg.overlay_file(&file("mqtt_topic = 'adsb/dev/sbs/raw'"), &all_defaulted);
        assert_eq!(cfg.feed_config().ais_topic(), "adsb/dev/ais/raw");
        cfg.overlay_file(
            &file("record_ais = false\nmqtt_ais_topic = 'lab/ships'"),
            &all_defaulted,
        );
        assert!(!cfg.record_ais);
        assert_eq!(cfg.feed_config().ais_topic(), "lab/ships");
    }

    #[test]
    fn ais_ignore_types_come_from_the_file_and_are_validated() {
        let mut cfg = defaults();
        assert!(cfg.ais_ignore_filter().unwrap().is_empty());
        cfg.overlay_file(&file("ais_ignore_types = [4, 20]"), &all_defaulted);
        assert_eq!(cfg.ais_ignore_types, vec![4, 20]);
        assert_eq!(cfg.ais_ignore_filter().unwrap().types(), vec![4, 20]);
        let mut bad = defaults();
        bad.overlay_file(&file("ais_ignore_types = [28]"), &all_defaulted);
        assert!(bad.ais_ignore_filter().unwrap_err().contains("28"));
        let mut huge = defaults();
        huge.overlay_file(&file("ais_ignore_types = [300]"), &all_defaulted);
        assert!(huge.ais_ignore_filter().is_err());
    }

    #[test]
    fn the_opensky_topic_is_derived_unless_the_file_names_one() {
        let mut cfg = defaults();
        cfg.mqtt_topic = "adsb/dev/sbs/raw".to_string();
        assert_eq!(cfg.feed_config().opensky_topic(), "adsb/dev/opensky/states");
        cfg.overlay_file(&file("mqtt_opensky_topic = 'lab/osky'"), &all_defaulted);
        assert_eq!(cfg.feed_config().opensky_topic(), "lab/osky");
    }

    /// Stands in for clap: every field still holds its default.
    fn all_defaulted(_: &str) -> bool {
        true
    }

    /// Stands in for clap: the named fields were given explicitly.
    fn explicit(names: &'static [&'static str]) -> impl Fn(&str) -> bool {
        move |id: &str| !names.contains(&id)
    }

    #[test]
    fn file_overrides_defaults() {
        let mut cfg = defaults();
        assert_eq!(cfg.mqtt_port, 1883);
        cfg.overlay_file(&file("mqtt_port = 1884"), &all_defaulted);
        assert_eq!(cfg.mqtt_port, 1884);
    }

    #[test]
    fn explicit_flag_beats_the_file() {
        // The whole reason overlay_file takes an is_defaulted predicate: a
        // value the operator passed must survive a file that disagrees.
        let mut cfg = ServerConfig::parse_from(["adsb-data-server", "--mqtt-port", "1999"]);
        cfg.overlay_file(&file("mqtt_port = 1884"), &explicit(&["mqtt_port"]));
        assert_eq!(cfg.mqtt_port, 1999);
    }

    #[test]
    fn a_clap_default_does_not_clobber_a_file_value() {
        // The bug this design avoids: parsing the file first and letting clap
        // overwrite everything means an untouched flag's *default* silently
        // wins over what the operator wrote in the file.
        let mut cfg = defaults();
        cfg.overlay_file(
            &file("source_id = 'pi-roof'\nmqtt_broker = 'broker.lan'"),
            &all_defaulted,
        );
        assert_eq!(cfg.source_id, "pi-roof");
        assert_eq!(cfg.mqtt_broker, "broker.lan");
    }

    #[test]
    fn receiver_location_layers_from_the_file() {
        let mut cfg = defaults();
        assert_eq!(cfg.receiver(), None, "no receiver unless configured");
        // An integer degree is a valid TOML value for a coordinate.
        cfg.overlay_file(
            &file("receiver_latitude = 46\nreceiver_longitude = -2.5"),
            &all_defaulted,
        );
        assert_eq!(cfg.receiver(), Some((46.0, -2.5)));
    }

    #[test]
    fn receiver_altitude_layers_from_the_file() {
        let mut cfg = defaults();
        cfg.overlay_file(&file("receiver_altitude_ft = 20"), &all_defaulted);
        assert_eq!(cfg.receiver_altitude_ft, Some(20.0));
    }

    #[test]
    fn receiver_needs_both_coordinates() {
        let mut cfg = defaults();
        cfg.overlay_file(&file("receiver_latitude = 46.7"), &all_defaulted);
        assert_eq!(cfg.receiver(), None);
    }

    #[test]
    fn a_receiver_flag_wins_over_the_file() {
        let mut cfg = defaults();
        cfg.receiver_latitude = Some(10.0);
        cfg.receiver_longitude = Some(20.0);
        cfg.overlay_file(
            &file("receiver_latitude = 46.7\nreceiver_longitude = -2.3"),
            &all_defaulted,
        );
        assert_eq!(cfg.receiver(), Some((10.0, 20.0)));
    }

    #[test]
    fn absent_file_keys_leave_defaults_intact() {
        let mut cfg = defaults();
        cfg.overlay_file(&file("mqtt_port = 1884"), &all_defaulted);
        assert_eq!(cfg.source_id, "adsb-edge", "unrelated field was disturbed");
        assert_eq!(cfg.mqtt_topic, "adsb/sbs/raw");
    }

    #[test]
    fn wrong_typed_file_value_is_ignored_not_fatal() {
        let mut cfg = defaults();
        cfg.overlay_file(&file("mqtt_port = 'not-a-number'"), &all_defaulted);
        assert_eq!(cfg.mqtt_port, 1883);
    }

    #[test]
    fn booleans_and_tokens_layer_too() {
        let mut cfg = defaults();
        assert!(!cfg.share);
        cfg.overlay_file(
            &file("share = true\nshare_token = 'secret'"),
            &all_defaulted,
        );
        assert!(cfg.share);
        assert_eq!(cfg.share_token.as_deref(), Some("secret"));
    }

    #[test]
    fn the_query_api_is_loopback_by_default() {
        // No authentication: only an explicit http_bind opens it.
        let cfg = defaults();
        assert_eq!(cfg.http_bind, "127.0.0.1");
        assert!(cfg.http_bind_addr().expect("a valid address").is_loopback());
    }

    #[test]
    fn http_bind_comes_from_the_file() {
        // The overlay! regression guard: without that line the rendered
        // data-server.toml value is ignored with no error and no log.
        let mut cfg = defaults();
        cfg.overlay_file(&file("http_bind = '0.0.0.0'"), &all_defaulted);
        assert_eq!(cfg.http_bind, "0.0.0.0");
        assert!(!cfg.http_bind_addr().expect("a valid address").is_loopback());
    }

    #[test]
    fn an_explicit_http_bind_flag_beats_the_file() {
        let mut cfg = ServerConfig::parse_from(["adsb-data-server", "--http-bind", "0.0.0.0"]);
        cfg.overlay_file(&file("http_bind = '10.0.0.1'"), &explicit(&["http_bind"]));
        assert_eq!(cfg.http_bind, "0.0.0.0");
    }

    #[test]
    fn an_http_bind_that_is_not_an_address_is_none() {
        // The caller falls back to loopback and says so, rather than failing to
        // start a recorder over a query-API setting.
        let mut cfg = defaults();
        cfg.overlay_file(&file("http_bind = 'localhost'"), &all_defaulted);
        assert!(cfg.http_bind_addr().is_none());
    }

    #[test]
    fn share_limits_are_unset_by_default() {
        let mut cfg = defaults();
        cfg.share = true;
        let share = cfg.storage_config().share.expect("share config");
        assert_eq!(
            share.limits,
            adsb_data_engine::types::ShareLimits::default()
        );
    }

    #[test]
    fn share_limits_come_from_the_file_and_reach_the_share_config() {
        // The overlay regression guard again: a key read by nothing is
        // ignored with no error, and the recorder serves unprotected.
        let mut cfg = defaults();
        cfg.overlay_file(
            &file(
                "share = true\nshare_memory_limit = '384MB'\n\
                 share_max_connections = 256\nshare_stream_buffer_bytes = 33554432\n\
                 share_max_query_seconds = 600",
            ),
            &all_defaulted,
        );
        let limits = cfg.storage_config().share.expect("share config").limits;
        assert_eq!(limits.memory_limit.as_deref(), Some("384MB"));
        assert_eq!(limits.max_connections, Some(256));
        assert_eq!(limits.stream_buffer_bytes, Some(33_554_432));
        assert_eq!(limits.max_query_seconds, Some(600));
    }

    #[test]
    fn a_share_limit_flag_beats_the_file() {
        let mut cfg =
            ServerConfig::parse_from(["adsb-data-server", "--share-memory-limit", "256MB"]);
        cfg.overlay_file(&file("share_memory_limit = '384MB'"), &all_defaulted);
        assert_eq!(cfg.share_memory_limit.as_deref(), Some("256MB"));
    }

    #[test]
    fn sharing_is_off_unless_requested() {
        assert!(defaults().storage_config().share.is_none());
    }

    #[test]
    fn sharing_config_binds_off_host_when_enabled() {
        let mut cfg = defaults();
        cfg.share = true;
        let share = cfg.storage_config().share.expect("share config");
        assert!(share.auto_start);
        // DuckDB refuses to bind a non-local hostname without this.
        assert!(share.allow_other_hostname);
        assert_eq!(share.uri, "quack:0.0.0.0:9494");
    }

    #[test]
    fn storage_config_carries_identity_and_gap_threshold() {
        let cfg = defaults();
        let sc = cfg.storage_config();
        assert_eq!(sc.source_id, "adsb-edge");
        assert_eq!(sc.gap_threshold_ms, 3_600_000);
        assert!(
            sc.db_path.is_some(),
            "daemon must never run in-memory by accident"
        );
    }
}
