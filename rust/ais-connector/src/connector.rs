//! The connector: input loop (UDP or TCP), sentence checks, forwarding.
//!
//! Shaped like `adsb_pulsar_client::ADSBFeedClient`: forwarders are
//! independent (one down does not stop the others), each has a bounded retry
//! queue drained once a second, and a broadcast tap lets tests observe exactly
//! what was forwarded.

use crate::config::{Config, InputKind};
use crate::error::{ConnectorError, Result};
use crate::metrics::AisMetrics;
use crate::nmea::{self, LineError};
use adsb_pulsar_client::forwarder::file::FileForwarder;
use adsb_pulsar_client::forwarder::mqtt_forwarder::MqttForwarder;
use adsb_pulsar_client::forwarder::{MessageForwarder, NoopForwarder};
use bytes::BytesMut;
use std::collections::VecDeque;
use std::sync::Arc;
use std::time::Duration;
use tokio::io::AsyncReadExt;
use tokio::net::{TcpStream, UdpSocket};
use tokio::sync::{broadcast, watch};
use tracing::{debug, info, warn};

/// Largest UDP datagram read. AIS-catcher sends one sentence per datagram
/// (< 100 bytes); some decoders batch a few.
const MAX_DATAGRAM: usize = 8192;

/// Asks a running connector to stop. Cheap to clone.
#[derive(Clone)]
pub struct ShutdownHandle(Arc<watch::Sender<bool>>);

impl ShutdownHandle {
    pub fn shutdown(&self) {
        let _ = self.0.send(true);
    }
}

/// Builds the configured forwarders. `test_mode` gets a single no-op.
pub fn build_forwarders(config: &Config) -> Result<Vec<Box<dyn MessageForwarder>>> {
    if config.test_mode {
        return Ok(vec![Box::new(NoopForwarder)]);
    }
    config
        .forwarders
        .iter()
        .map(|kind| -> Result<Box<dyn MessageForwarder>> {
            Ok(match kind.as_str() {
                "mqtt" => Box::new(
                    MqttForwarder::new(&config.feed_config())
                        .with_topic(config.publish_topic())
                        .with_client_id(config.mqtt_client_id())
                        .with_availability_topic(config.availability_topic())
                        .without_announcement(),
                ),
                "file" => Box::new(FileForwarder::new(config.file_path.clone())),
                "noop" => Box::new(NoopForwarder),
                other => {
                    return Err(ConnectorError::Config(format!(
                        "unknown forwarder '{other}'"
                    )));
                }
            })
        })
        .collect()
}

pub struct AisConnector {
    config: Config,
    metrics: AisMetrics,
    forwarders: Vec<Box<dyn MessageForwarder>>,
    retry: Vec<VecDeque<Vec<u8>>>,
    line_buffer: BytesMut,
    /// `drop_types`: sentences of these types are not forwarded.
    gate: nmea::TypeGate,
    tap: Option<broadcast::Sender<String>>,
    shutdown_tx: Arc<watch::Sender<bool>>,
    shutdown_rx: watch::Receiver<bool>,
}

impl AisConnector {
    pub fn new(config: Config, forwarders: Vec<Box<dyn MessageForwarder>>) -> Result<Self> {
        config.validate()?;
        let (tx, rx) = watch::channel(false);
        let retry = forwarders.iter().map(|_| VecDeque::new()).collect();
        let gate = nmea::TypeGate::new(&config.drop_types).map_err(ConnectorError::Config)?;
        Ok(Self {
            config,
            metrics: AisMetrics::new(),
            forwarders,
            retry,
            line_buffer: BytesMut::with_capacity(4096),
            gate,
            tap: None,
            shutdown_tx: Arc::new(tx),
            shutdown_rx: rx,
        })
    }

    /// A receiver of every sentence forwarded, in order.
    pub fn with_message_tap(&mut self, capacity: usize) -> broadcast::Receiver<String> {
        let (tx, rx) = broadcast::channel(capacity);
        self.tap = Some(tx);
        rx
    }

    pub fn metrics(&self) -> AisMetrics {
        self.metrics.clone()
    }

    pub fn shutdown_handle(&self) -> ShutdownHandle {
        ShutdownHandle(Arc::clone(&self.shutdown_tx))
    }

    /// Runs until shutdown or a fatal error.
    pub async fn run(&mut self) -> Result<()> {
        self.connect_forwarders().await;
        match self.config.input {
            InputKind::Udp => {
                let addr = format!("{}:{}", self.config.udp_bind, self.config.udp_port);
                let socket = UdpSocket::bind(&addr).await.map_err(|e| {
                    ConnectorError::Config(format!("cannot listen for UDP on {addr}: {e}"))
                })?;
                info!("Listening for AIS sentences on udp://{addr}");
                self.run_udp_on(socket).await
            }
            InputKind::Tcp => self.run_tcp().await,
        }
    }

    async fn connect_forwarders(&mut self) {
        if self.config.test_mode {
            info!("Test mode: no forwarder connects");
            return;
        }
        for f in &mut self.forwarders {
            // A forwarder that cannot connect now retries on its own (MQTT) or
            // fails each send into the retry queue: never fatal at startup.
            if let Err(e) = f.connect().await {
                warn!("Forwarder {} not connected yet: {e}", f.name());
            }
        }
    }

    /// The UDP loop on an already-bound socket (tests bind port 0).
    pub async fn run_udp_on(&mut self, socket: UdpSocket) -> Result<()> {
        let mut shutdown = self.shutdown_rx.clone();
        let mut buf = vec![0u8; MAX_DATAGRAM];
        let mut housekeeping = tokio::time::interval(Duration::from_secs(1));
        loop {
            tokio::select! {
                _ = shutdown.changed() => return Ok(()),
                r = socket.recv_from(&mut buf) => match r {
                    Ok((n, _peer)) => {
                        self.metrics.add_bytes_received(n);
                        let text = String::from_utf8_lossy(&buf[..n]).into_owned();
                        for line in text.split('\n') {
                            self.handle_line(line).await;
                        }
                    }
                    Err(e) => {
                        // ECONNREFUSED from an earlier send and the like: transient.
                        debug!("UDP receive error: {e}");
                        self.metrics.inc_errors();
                    }
                },
                _ = housekeeping.tick() => self.housekeeping().await,
            }
        }
    }

    async fn run_tcp(&mut self) -> Result<()> {
        let addr = format!("{}:{}", self.config.tcp_host, self.config.tcp_port);
        let mut shutdown = self.shutdown_rx.clone();
        let mut delay = self.config.initial_retry();
        loop {
            if *shutdown.borrow() {
                return Ok(());
            }
            match tokio::time::timeout(self.config.connect_timeout(), TcpStream::connect(&addr))
                .await
            {
                Ok(Ok(mut stream)) => {
                    info!("Connected to AIS decoder at tcp://{addr}");
                    delay = self.config.initial_retry();
                    self.line_buffer.clear();
                    match self.receive_tcp(&mut stream).await {
                        Err(ConnectorError::Shutdown) => return Ok(()),
                        Err(e) if e.is_recoverable() => warn!("AIS decoder link lost: {e}"),
                        Err(e) => return Err(e),
                        Ok(()) => {}
                    }
                }
                Ok(Err(e)) => warn!("Cannot connect to tcp://{addr}: {e}"),
                Err(_) => warn!("Connecting to tcp://{addr} timed out"),
            }
            self.metrics.inc_reconnections();
            tokio::select! {
                _ = shutdown.changed() => return Ok(()),
                _ = tokio::time::sleep(delay) => {}
            }
            delay = (delay * 2)
                .min(self.config.max_retry())
                .max(Duration::from_millis(100));
        }
    }

    async fn receive_tcp(&mut self, stream: &mut TcpStream) -> Result<()> {
        let mut shutdown = self.shutdown_rx.clone();
        let mut buf = vec![0u8; 8192];
        let mut housekeeping = tokio::time::interval(Duration::from_secs(1));
        let read_timeout = self.config.read_timeout();
        let deadline = tokio::time::sleep(read_timeout);
        tokio::pin!(deadline);
        loop {
            tokio::select! {
                _ = shutdown.changed() => return Err(ConnectorError::Shutdown),
                r = stream.read(&mut buf) => {
                    let n = r?;
                    if n == 0 {
                        return Err(ConnectorError::Closed);
                    }
                    deadline.as_mut().reset(tokio::time::Instant::now() + read_timeout);
                    self.metrics.add_bytes_received(n);
                    match self.process_buffer(&buf[..n]) {
                        Ok(lines) => for line in lines {
                            self.handle_line(&line).await;
                        },
                        Err(e) => {
                            warn!("{e}");
                            self.metrics.inc_errors();
                        }
                    }
                }
                _ = &mut deadline => return Err(ConnectorError::ReadTimeout(read_timeout.as_secs())),
                _ = housekeeping.tick() => self.housekeeping().await,
            }
        }
    }

    /// Splits TCP bytes into complete lines, keeping a partial tail. A tail
    /// that outgrows `max_line_bytes` is discarded (and reported) so a source
    /// that never sends a newline cannot grow memory without bound.
    pub fn process_buffer(&mut self, data: &[u8]) -> Result<Vec<String>> {
        self.line_buffer.extend_from_slice(data);
        let mut lines = Vec::new();
        while let Some(pos) = self.line_buffer.iter().position(|&b| b == b'\n') {
            let line = self.line_buffer.split_to(pos + 1);
            let text = String::from_utf8_lossy(&line[..pos]);
            if !text.trim().is_empty() {
                lines.push(text.into_owned());
            }
        }
        if self.line_buffer.len() > self.config.max_line_bytes {
            let current = self.line_buffer.len();
            self.line_buffer.clear();
            return Err(ConnectorError::BufferOverflow {
                current,
                limit: self.config.max_line_bytes,
            });
        }
        Ok(lines)
    }

    /// Checks one line and forwards it when it is a valid AIS sentence.
    pub async fn handle_line(&mut self, line: &str) {
        if line.trim().is_empty() {
            return;
        }
        match nmea::check(line) {
            Ok(sentence) => {
                self.metrics.record_sentence();
                if self.gate.drops(sentence, crate::metrics::now_ms()) {
                    self.metrics.inc_filtered();
                    return;
                }
                let sentence = sentence.to_string();
                self.forward(sentence).await;
            }
            Err(LineError::Checksum) => {
                debug!("Checksum error, dropped: {}", line.trim());
                self.metrics.inc_checksum_errors();
            }
            Err(_) => {
                debug!("Not an AIS sentence, dropped: {}", line.trim());
                self.metrics.inc_invalid();
            }
        }
    }

    async fn forward(&mut self, sentence: String) {
        if let Some(tap) = &self.tap {
            let _ = tap.send(sentence.clone());
        }
        if self.config.test_mode {
            self.metrics.inc_sentences_sent();
            return;
        }
        let bytes = sentence.into_bytes();
        for i in 0..self.forwarders.len() {
            // Keep order: while a queue is non-empty, new sentences join it.
            if !self.retry[i].is_empty() {
                self.enqueue(i, bytes.clone());
                continue;
            }
            match self.forwarders[i].send(&bytes).await {
                Ok(()) => self.metrics.inc_sentences_sent(),
                Err(e) => {
                    debug!("Forwarder {} failed: {e}", self.forwarders[i].name());
                    self.metrics.inc_errors();
                    self.enqueue(i, bytes.clone());
                }
            }
        }
        self.update_retry_metric();
    }

    fn enqueue(&mut self, i: usize, msg: Vec<u8>) {
        let q = &mut self.retry[i];
        if q.len() >= self.config.retry_queue_max {
            q.pop_front();
        }
        q.push_back(msg);
    }

    fn update_retry_metric(&self) {
        self.metrics
            .set_retry_queue(self.retry.iter().map(VecDeque::len).sum());
    }

    async fn housekeeping(&mut self) {
        if self.config.test_mode {
            return;
        }
        for i in 0..self.forwarders.len() {
            while let Some(msg) = self.retry[i].front() {
                if self.forwarders[i].send(msg).await.is_err() {
                    break;
                }
                self.retry[i].pop_front();
                self.metrics.inc_sentences_sent();
            }
            let _ = self.forwarders[i].flush().await;
        }
        self.update_retry_metric();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn connector() -> AisConnector {
        let cfg = Config {
            test_mode: true,
            max_line_bytes: 64,
            ..Config::default()
        };
        let fw = build_forwarders(&cfg).unwrap();
        AisConnector::new(cfg, fw).unwrap()
    }

    #[test]
    fn process_buffer_keeps_partial_lines_and_skips_blanks() {
        let mut c = connector();
        assert_eq!(
            c.process_buffer(b"!AIVDM,a\r\n\n!AIV").unwrap(),
            vec!["!AIVDM,a\r"]
        );
        assert_eq!(c.process_buffer(b"DM,b\n").unwrap(), vec!["!AIVDM,b"]);
    }

    #[test]
    fn process_buffer_overflow_is_reported_and_cleared() {
        let mut c = connector();
        assert!(matches!(
            c.process_buffer(&[b'x'; 100]),
            Err(ConnectorError::BufferOverflow { .. })
        ));
        assert_eq!(c.process_buffer(b"ok\n").unwrap(), vec!["ok"]);
    }

    #[tokio::test]
    async fn handle_line_counts_valid_bad_checksum_and_noise() {
        let mut c = connector();
        let mut tap = c.with_message_tap(8);
        c.handle_line("!AIVDM,1,1,,B,177KQJ5000G?tO`K>RA1wUbN0TKH,0*5C\r")
            .await;
        c.handle_line("!AIVDM,1,1,,B,177KQJ5000G?tO`K>RA1wUbN0TKH,0*5D")
            .await;
        c.handle_line("garbage").await;
        let m = c.metrics();
        assert_eq!(
            (
                m.sentences_received(),
                m.checksum_errors(),
                m.invalid_sentences()
            ),
            (1, 1, 1)
        );
        assert_eq!(
            tap.recv().await.unwrap(),
            "!AIVDM,1,1,,B,177KQJ5000G?tO`K>RA1wUbN0TKH,0*5C"
        );
    }

    #[tokio::test]
    async fn dropped_types_are_counted_and_never_forwarded() {
        let mut c = AisConnector::new(
            Config {
                test_mode: true,
                drop_types: vec![4],
                ..Config::default()
            },
            Vec::new(),
        )
        .unwrap();
        let mut tap = c.with_message_tap(8);
        c.handle_line("!AIVDM,1,1,,A,403OviQuMGCqWrRO9>E6fE700@GO,0*4D")
            .await;
        c.handle_line("!AIVDM,1,1,,B,177KQJ5000G?tO`K>RA1wUbN0TKH,0*5C")
            .await;
        let m = c.metrics();
        assert_eq!(
            (m.sentences_received(), m.filtered(), m.sentences_sent()),
            (2, 1, 1)
        );
        assert!(tap.recv().await.unwrap().starts_with("!AIVDM,1,1,,B,1"));
        assert!(tap.try_recv().is_err());
    }

    #[test]
    fn mqtt_forwarder_is_built_for_the_ais_topic() {
        let cfg = Config {
            source_id: "pi-dev".into(),
            mqtt_topic: "adsb/dev/sbs/raw".into(),
            ..Config::default()
        };
        let f = build_forwarders(&cfg).unwrap();
        assert_eq!(f.len(), 1);
        assert_eq!(f[0].name(), "mqtt");
    }
}
