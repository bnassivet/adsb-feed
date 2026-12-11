//! Shared SBS-1 ingest pipeline.
//!
//! This is the parse → merge → throttle → persist path that turns a stream of
//! raw SBS-1 lines into `AircraftPosition` batches. It lives here, in the data
//! engine, rather than in any one consumer, because **two** processes need it
//! and they must not drift: the Tauri desktop app and the headless
//! `adsb-data-server` daemon on the Raspberry Pi.
//!
//! The only thing the two consumers disagree about is what to do with a flushed
//! batch — the desktop emits it to the webview, the daemon does not — so that
//! single difference is abstracted behind [`BatchSink`]. Everything else, in
//! particular [`merge_into_buffer`], is shared.
//!
//! # Why the buffer merges rather than inserts
//!
//! SBS-1 splits one aircraft's state across message subtypes (MSG1 carries the
//! callsign, MSG3 the position, MSG4 the speed). A blind `HashMap::insert`
//! would overwrite a MSG3's latitude/longitude with the `None`s of a MSG1
//! arriving later in the same flush window. `merge_into_buffer` keeps the
//! best-known state per aircraft, which is why it is the most test-covered
//! function in this module.

use crate::sbs_parser::{
    AircraftPosition, extract_sbs_timestamp, parse_sbs_message, parse_sbs_raw_fields,
    updates_aircraft_state,
};
use crate::storage::StorageHandle;
use crate::types::RawSbsRecord;
use std::collections::HashMap;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use tokio::sync::{RwLock, broadcast, mpsc};
use tokio::time::{Duration, Instant, MissedTickBehavior, interval};
use tracing::warn;

/// Shared DuckDB storage: `Arc<RwLock<Option<StorageHandle>>>`.
///
/// `None` means storage is unavailable or was intentionally released; every
/// write path treats that as a silent no-op rather than an error, so the feed
/// keeps running in real-time-only mode.
pub type SharedStorage = Arc<RwLock<Option<StorageHandle>>>;

/// Receives each flushed batch of merged aircraft positions.
///
/// The one place the desktop app and the headless daemon differ: the desktop
/// emits the batch to the webview, the daemon discards it (it has already been
/// persisted). Implementations must not block — they run on the flush path.
pub trait BatchSink: Send {
    /// Called once per flush with the merged positions for that window.
    fn on_positions(&self, batch: &[AircraftPosition]);

    /// Called once per flush with the raw lines of the watched aircraft (see
    /// [`IngestPipeline::with_raw_watch`]), `timestamp_ms` resolved, in
    /// arrival order. Never called with an empty slice. Independent of the
    /// raw-recording switch: watching is for display, not for the archive.
    fn on_raw(&self, _batch: &[RawSbsRecord]) {}
}

/// The hex ident whose raw lines a pipeline hands to [`BatchSink::on_raw`].
///
/// A std lock, not tokio's: it is read once per flush and written on a UI
/// selection change, never held across an await.
pub type RawWatch = Arc<std::sync::RwLock<Option<String>>>;

/// A [`BatchSink`] that discards batches. Used by the headless daemon, whose
/// only consumer of the data is DuckDB.
pub struct NoopSink;

impl BatchSink for NoopSink {
    fn on_positions(&self, _batch: &[AircraftPosition]) {}
}

/// Where flush time goes and what is lost, for load tests and dashboards.
///
/// Shared like the other counters: the pipeline and its writer task write it,
/// a metrics task reads it. Two sides, timed separately since the write left
/// the receive loop: a *flush* (emit the batch, queue it for the writer) is
/// what the loop pays; a *write* (DuckDB) is what the writer pays. "last"
/// values describe the most recent of each; the maxes cover the window since
/// [`IngestStats::take_window`], so a once-a-second reporter sees the worst
/// of its second, not just the last one.
#[derive(Debug, Default)]
pub struct IngestStats {
    lines_lagged: AtomicU64,
    flushes: AtomicU64,
    last_batch_size: AtomicU64,
    last_persist_us: AtomicU64,
    last_raw_persist_us: AtomicU64,
    last_sink_us: AtomicU64,
    last_queue_wait_us: AtomicU64,
    window_max_flush_us: AtomicU64,
    window_max_persist_us: AtomicU64,
}

/// A copy of [`IngestStats`], in milliseconds.
#[derive(Debug, Clone, Copy, Default, PartialEq, serde::Serialize, serde::Deserialize)]
pub struct IngestStatsSnapshot {
    /// Lines dropped because the pipeline fell behind its input channel.
    pub lines_lagged_total: u64,
    pub flushes_total: u64,
    /// Aircraft in the last flushed batch.
    pub last_batch_size: u64,
    /// Time writing the last batch's positions to DuckDB (writer task).
    pub last_persist_ms: f64,
    /// Time writing the last flush's raw lines to DuckDB (writer task).
    pub last_raw_persist_ms: f64,
    /// Time handing the last batch to the sink (the desktop's webview emit).
    pub last_sink_ms: f64,
    /// Time the last flush waited for room in the writer's queue. Above zero
    /// only when the writer has fallen a whole queue behind.
    #[serde(default)]
    pub last_queue_wait_ms: f64,
    /// Longest flush (emit + queue wait) since the window was last taken:
    /// how long the receive loop stopped reading.
    pub max_flush_ms: f64,
    /// Longest write (positions + raw) since the window was last taken.
    #[serde(default)]
    pub max_persist_ms: f64,
}

impl IngestStats {
    /// Lines lost to a lagging receiver.
    pub fn record_lagged(&self, n: u64) {
        self.lines_lagged.fetch_add(n, Ordering::Relaxed);
    }

    /// One non-empty flush, in the receive loop: emitting, then queueing.
    pub fn record_flush(&self, batch_size: usize, queue_wait: Duration, sink: Duration) {
        self.flushes.fetch_add(1, Ordering::Relaxed);
        self.last_batch_size
            .store(batch_size as u64, Ordering::Relaxed);
        self.last_sink_us.store(us(sink), Ordering::Relaxed);
        self.last_queue_wait_us
            .store(us(queue_wait), Ordering::Relaxed);
        self.window_max_flush_us
            .fetch_max(us(queue_wait + sink), Ordering::Relaxed);
    }

    /// One write, in the writer task.
    pub fn record_persist(&self, persist: Duration, raw_persist: Duration) {
        self.last_persist_us.store(us(persist), Ordering::Relaxed);
        self.last_raw_persist_us
            .store(us(raw_persist), Ordering::Relaxed);
        self.window_max_persist_us
            .fetch_max(us(persist + raw_persist), Ordering::Relaxed);
    }

    /// Current values, leaving the window alone.
    pub fn snapshot(&self) -> IngestStatsSnapshot {
        self.read(
            self.window_max_flush_us.load(Ordering::Relaxed),
            self.window_max_persist_us.load(Ordering::Relaxed),
        )
    }

    /// Current values, and start a new window for the maxes.
    pub fn take_window(&self) -> IngestStatsSnapshot {
        self.read(
            self.window_max_flush_us.swap(0, Ordering::Relaxed),
            self.window_max_persist_us.swap(0, Ordering::Relaxed),
        )
    }

    fn read(&self, max_flush_us: u64, max_persist_us: u64) -> IngestStatsSnapshot {
        let ms = |a: &AtomicU64| a.load(Ordering::Relaxed) as f64 / 1000.0;
        IngestStatsSnapshot {
            lines_lagged_total: self.lines_lagged.load(Ordering::Relaxed),
            flushes_total: self.flushes.load(Ordering::Relaxed),
            last_batch_size: self.last_batch_size.load(Ordering::Relaxed),
            last_persist_ms: ms(&self.last_persist_us),
            last_raw_persist_ms: ms(&self.last_raw_persist_us),
            last_sink_ms: ms(&self.last_sink_us),
            last_queue_wait_ms: ms(&self.last_queue_wait_us),
            max_flush_ms: max_flush_us as f64 / 1000.0,
            max_persist_ms: max_persist_us as f64 / 1000.0,
        }
    }
}

fn us(d: Duration) -> u64 {
    d.as_micros() as u64
}

/// Flushes the writer may fall behind before a flush waits for it: 16 s at
/// the production 500 ms. Deep enough to absorb a checkpoint-sized stall;
/// bounded, so sustained overload pushes back instead of growing memory.
const WRITE_QUEUE: usize = 32;

/// What one flush leaves for the writer.
struct WriteJob {
    positions: Vec<AircraftPosition>,
    raw: Vec<RawSbsRecord>,
}

/// Static configuration for an [`IngestPipeline`].
#[derive(Debug, Clone)]
pub struct IngestConfig {
    /// Identifier for this receiver, stamped onto every raw record.
    pub source_id: String,
    /// Store rows under `source_id` rather than the storage handle's own id,
    /// and register it as a receiver. A central recorder runs one pipeline
    /// per receiver and sets this; the desktop does not, so what it records
    /// stays under its own storage id.
    pub attribute_source_id: bool,
    /// Timezone of the dump1090 timestamps, passed through to storage.
    pub dump1090_tz: String,
    /// How often the buffer is flushed. 500 ms in production (~2 updates/sec).
    pub flush_interval: Duration,
}

impl Default for IngestConfig {
    fn default() -> Self {
        Self {
            source_id: String::new(),
            attribute_source_id: false,
            dump1090_tz: "Local".to_string(),
            flush_interval: Duration::from_millis(500),
        }
    }
}

/// Parses, merges and persists a stream of raw SBS-1 lines.
pub struct IngestPipeline {
    storage: SharedStorage,
    config: IngestConfig,
    record_positions: Arc<AtomicBool>,
    record_raw: Arc<AtomicBool>,
    /// The aircraft whose raw lines go to [`BatchSink::on_raw`]; none when `None`.
    raw_watch: RawWatch,
    /// Every line delivered to the pipeline, parsed or not (the hits/s rate).
    lines_received: Arc<AtomicU64>,
    /// MSG lines merged into aircraft state (the msgs/s rate): see
    /// [`updates_aircraft_state`].
    messages_parsed: Arc<AtomicU64>,
    /// MSG lines that carry a latitude/longitude fix (the position rate).
    positions_parsed: Arc<AtomicU64>,
    last_message_time: Arc<RwLock<Instant>>,
    stats: Arc<IngestStats>,
    /// Tests only: the first write takes this long, like a DuckDB checkpoint.
    #[cfg(test)]
    slow_first_write: Option<Duration>,
}

impl IngestPipeline {
    /// Creates a pipeline writing to `storage`.
    ///
    /// Both recording toggles start enabled; callers that expose them in a UI
    /// should share the handles returned by [`Self::record_positions`] and
    /// [`Self::record_raw`].
    pub fn new(storage: SharedStorage, config: IngestConfig) -> Self {
        Self {
            storage,
            config,
            record_positions: Arc::new(AtomicBool::new(true)),
            record_raw: Arc::new(AtomicBool::new(true)),
            raw_watch: Arc::new(std::sync::RwLock::new(None)),
            lines_received: Arc::new(AtomicU64::new(0)),
            messages_parsed: Arc::new(AtomicU64::new(0)),
            positions_parsed: Arc::new(AtomicU64::new(0)),
            last_message_time: Arc::new(RwLock::new(Instant::now())),
            stats: Arc::new(IngestStats::default()),
            #[cfg(test)]
            slow_first_write: None,
        }
    }

    /// Tests only: make the first write take `d`.
    #[cfg(test)]
    fn with_slow_first_write(mut self, d: Duration) -> Self {
        self.slow_first_write = Some(d);
        self
    }

    /// Replaces the flush statistics with a caller-owned handle.
    pub fn with_stats(mut self, stats: Arc<IngestStats>) -> Self {
        self.stats = stats;
        self
    }

    /// Handle to the flush statistics.
    pub fn stats(&self) -> Arc<IngestStats> {
        Arc::clone(&self.stats)
    }

    /// Replaces the position-recording toggle with a caller-owned handle.
    pub fn with_record_positions(mut self, flag: Arc<AtomicBool>) -> Self {
        self.record_positions = flag;
        self
    }

    /// Replaces the raw-recording toggle with a caller-owned handle.
    pub fn with_record_raw(mut self, flag: Arc<AtomicBool>) -> Self {
        self.record_raw = flag;
        self
    }

    /// Replaces the raw-line watch with a caller-owned handle.
    ///
    /// The desktop sets it to the hex of the aircraft whose messages the
    /// details panel lists, so a selection change takes effect on the next
    /// flush without restarting the feed.
    pub fn with_raw_watch(mut self, watch: RawWatch) -> Self {
        self.raw_watch = watch;
        self
    }

    /// Replaces the received-line counter with a caller-owned handle.
    pub fn with_lines_received(mut self, counter: Arc<AtomicU64>) -> Self {
        self.lines_received = counter;
        self
    }

    /// Replaces the parsed-message counter with a caller-owned handle.
    pub fn with_messages_parsed(mut self, counter: Arc<AtomicU64>) -> Self {
        self.messages_parsed = counter;
        self
    }

    /// Replaces the position-fix counter with a caller-owned handle.
    pub fn with_positions_parsed(mut self, counter: Arc<AtomicU64>) -> Self {
        self.positions_parsed = counter;
        self
    }

    /// Replaces the activity clock with a caller-owned handle.
    ///
    /// Consumers drive connection-liveness UI from this: it is updated on every
    /// received line, whether or not the line parses.
    pub fn with_last_message_time(mut self, clock: Arc<RwLock<Instant>>) -> Self {
        self.last_message_time = clock;
        self
    }

    /// Handle to the position-recording toggle.
    pub fn record_positions(&self) -> Arc<AtomicBool> {
        Arc::clone(&self.record_positions)
    }

    /// Handle to the raw-recording toggle.
    pub fn record_raw(&self) -> Arc<AtomicBool> {
        Arc::clone(&self.record_raw)
    }

    /// Handle to the received-line counter (every line, parsed or not).
    pub fn lines_received(&self) -> Arc<AtomicU64> {
        Arc::clone(&self.lines_received)
    }

    /// Handle to the parsed-message counter (MSG lines merged into an aircraft).
    pub fn messages_parsed(&self) -> Arc<AtomicU64> {
        Arc::clone(&self.messages_parsed)
    }

    /// Handle to the position-fix counter (MSG lines with a lat/lon).
    pub fn positions_parsed(&self) -> Arc<AtomicU64> {
        Arc::clone(&self.positions_parsed)
    }

    /// Handle to the activity clock.
    pub fn last_message_time(&self) -> Arc<RwLock<Instant>> {
        Arc::clone(&self.last_message_time)
    }

    /// The pipeline's configuration.
    pub fn config(&self) -> &IngestConfig {
        &self.config
    }

    /// Runs until the message channel closes, then until everything queued
    /// has been written.
    ///
    /// Buffers incoming lines by `hex_ident`, keeping the best-known state per
    /// aircraft, and flushes every `flush_interval`. Each flush hands the batch
    /// to `sink`, then queues it for a writer task that persists to DuckDB
    /// (when the corresponding toggle is on and storage is attached).
    ///
    /// The write is NOT awaited here: while this loop waits it reads nothing,
    /// and the input channel overflows. At 2000 aircraft a 4 s write dropped
    /// 87% of lines, and even a ~215 ms one still dropped ~9% in the desktop.
    pub async fn run(self, mut rx: broadcast::Receiver<Vec<u8>>, sink: impl BatchSink) {
        let (jobs, job_rx) = mpsc::channel::<WriteJob>(WRITE_QUEUE);
        let writer = tokio::spawn(
            Writer {
                storage: Arc::clone(&self.storage),
                config: self.config.clone(),
                receiver_registered: false,
                stats: Arc::clone(&self.stats),
                #[cfg(test)]
                slow_first_write: self.slow_first_write,
            }
            .run(job_rx),
        );

        // The next flush is always a full interval after the previous one
        // ENDED (`reset` below). tokio's default, Burst, fires every tick a
        // slow flush missed the moment it returns -- and Delay still fires one
        // -- flushing whatever arrived in microseconds: tiny batches that each
        // pay the persist and emit overhead (L1: median batch of 2 aircraft).
        let mut flush_interval = interval(self.config.flush_interval);
        flush_interval.set_missed_tick_behavior(MissedTickBehavior::Delay);
        let mut buffer: HashMap<String, AircraftPosition> = HashMap::new();
        let mut message_counts: HashMap<String, u64> = HashMap::new();
        let mut raw_buffer: Vec<RawSbsRecord> = Vec::new();

        loop {
            tokio::select! {
                msg = rx.recv() => {
                    match msg {
                        Ok(data) => {
                            *self.last_message_time.write().await = Instant::now();
                            self.absorb(&data, &mut buffer, &mut message_counts, &mut raw_buffer);
                        }
                        Err(broadcast::error::RecvError::Lagged(n)) => {
                            self.stats.record_lagged(n);
                            warn!("Ingest lagged, skipped {} messages", n);
                        }
                        Err(broadcast::error::RecvError::Closed) => {
                            self.flush(&mut buffer, &mut message_counts, &mut raw_buffer, &sink, &jobs).await;
                            break;
                        }
                    }
                }
                _ = flush_interval.tick() => {
                    self.flush(&mut buffer, &mut message_counts, &mut raw_buffer, &sink, &jobs).await;
                    flush_interval.reset();
                }
            }
        }
        // Closing the queue lets the writer finish what it holds, then stop.
        drop(jobs);
        if let Err(e) = writer.await {
            warn!("Ingest writer task failed: {e}");
        }
    }

    /// Parses one received line into the position and raw buffers.
    fn absorb(
        &self,
        data: &[u8],
        buffer: &mut HashMap<String, AircraftPosition>,
        message_counts: &mut HashMap<String, u64>,
        raw_buffer: &mut Vec<RawSbsRecord>,
    ) {
        self.lines_received.fetch_add(1, Ordering::Relaxed);
        let Ok(line) = std::str::from_utf8(data) else {
            return;
        };

        // Collect the raw message for audit/replay before parsing, so a line
        // that fails position parsing (or is not merged, like MSG8) is still
        // recoverable from the archive.
        let raw_fields = parse_sbs_raw_fields(line);
        let trans_type = raw_fields.as_ref().and_then(|(_, _, t)| *t);
        if let Some((hex, msg_type, _)) = raw_fields
            && let Some(ts) = extract_sbs_timestamp(line)
        {
            raw_buffer.push(RawSbsRecord {
                hex_ident: hex,
                msg_type,
                transmission_type: trans_type,
                timestamp: ts,
                timestamp_ms: 0,
                raw_message: line.to_string(),
                source_id: self.config.source_id.clone(),
            });
        }

        if !updates_aircraft_state(trans_type) {
            return;
        }
        if let Some(pos) = parse_sbs_message(line) {
            self.messages_parsed.fetch_add(1, Ordering::Relaxed);
            if pos.latitude.is_some() && pos.longitude.is_some() {
                self.positions_parsed.fetch_add(1, Ordering::Relaxed);
            }
            *message_counts.entry(pos.hex_ident.clone()).or_insert(0) += 1;
            merge_into_buffer(buffer, pos);
        }
    }

    /// Drains both buffers: hands positions to the sink, then queues what is
    /// to be recorded for the writer.
    async fn flush(
        &self,
        buffer: &mut HashMap<String, AircraftPosition>,
        message_counts: &mut HashMap<String, u64>,
        raw_buffer: &mut Vec<RawSbsRecord>,
        sink: &impl BatchSink,
        jobs: &mpsc::Sender<WriteJob>,
    ) {
        let (mut positions, mut sink_time, mut batch_size) = (Vec::new(), Duration::ZERO, 0);
        if !buffer.is_empty() {
            let mut batch: Vec<AircraftPosition> = buffer.drain().map(|(_, v)| v).collect();
            let tz = &self.config.dump1090_tz;
            for pos in &mut batch {
                if let Some(count) = message_counts.remove(&pos.hex_ident) {
                    pos.message_count = count;
                }
                if pos.position_time_ms.is_none() {
                    pos.position_time_ms = pos
                        .position_timestamp
                        .as_deref()
                        .map(|ts| crate::storage::parse_timestamp_to_ms(ts, tz));
                }
            }
            // The live view first: it no longer waits for the database.
            let started = Instant::now();
            sink.on_positions(&batch);
            sink_time = started.elapsed();
            batch_size = batch.len();
            if self.record_positions.load(Ordering::Relaxed) {
                positions = batch;
            }
        }

        // Before the recording switch below can clear the buffer.
        self.tap_watched_raw(raw_buffer, sink);

        let had_raw = !raw_buffer.is_empty();
        let raw = if self.record_raw.load(Ordering::Relaxed) {
            std::mem::take(raw_buffer)
        } else {
            raw_buffer.clear();
            Vec::new()
        };

        let mut queue_wait = Duration::ZERO;
        if !positions.is_empty() || !raw.is_empty() {
            let started = Instant::now();
            if jobs.send(WriteJob { positions, raw }).await.is_err() {
                warn!("Ingest writer is gone; a flush was not recorded");
            }
            queue_wait = started.elapsed();
        }

        // Idle ticks are not flushes: counting them would bury the real ones.
        if batch_size > 0 || had_raw {
            self.stats.record_flush(batch_size, queue_wait, sink_time);
        }
    }
}

impl IngestPipeline {
    /// Hands the watched aircraft's lines of this flush to the sink.
    fn tap_watched_raw(&self, raw_buffer: &[RawSbsRecord], sink: &impl BatchSink) {
        let watched = match self.raw_watch.read() {
            Ok(guard) => guard.clone(),
            Err(_) => return,
        };
        let Some(hex) = watched else { return };
        let tz = &self.config.dump1090_tz;
        let batch: Vec<RawSbsRecord> = raw_buffer
            .iter()
            .filter(|r| r.hex_ident.eq_ignore_ascii_case(&hex))
            .map(|r| RawSbsRecord {
                timestamp_ms: crate::storage::parse_timestamp_to_ms(&r.timestamp, tz),
                ..r.clone()
            })
            .collect();
        if !batch.is_empty() {
            sink.on_raw(&batch);
        }
    }
}

/// Writes queued flushes to DuckDB, off the receive loop, in flush order.
struct Writer {
    storage: SharedStorage,
    config: IngestConfig,
    /// Whether this pipeline's receiver has been registered yet (attributing
    /// pipelines only).
    receiver_registered: bool,
    stats: Arc<IngestStats>,
    #[cfg(test)]
    slow_first_write: Option<Duration>,
}

impl Writer {
    async fn run(mut self, mut jobs: mpsc::Receiver<WriteJob>) {
        while let Some(job) = jobs.recv().await {
            #[cfg(test)]
            if let Some(d) = self.slow_first_write.take() {
                tokio::time::sleep(d).await;
            }
            let started = Instant::now();
            if !job.positions.is_empty() {
                self.persist_batch(job.positions).await;
            }
            let persist = started.elapsed();
            let started = Instant::now();
            if !job.raw.is_empty() {
                self.persist_raw_batch(job.raw).await;
            }
            self.stats.record_persist(persist, started.elapsed());
        }
    }

    /// Persists positions to DuckDB. Non-fatal: a failure is logged, and a
    /// released or unavailable store silently drops the batch so the live feed
    /// never stalls on the recorder.
    async fn persist_batch(&mut self, batch: Vec<AircraftPosition>) {
        let storage = Arc::clone(&self.storage);
        let guard = storage.read().await;
        let Some(ref s) = *guard else { return };
        self.register_receiver_once(s).await;
        let tz = self.config.dump1090_tz.clone();
        let written = if self.config.attribute_source_id {
            s.insert_batch_for(self.config.source_id.clone(), batch, tz)
                .await
        } else {
            s.insert_batch(batch, tz).await
        };
        if let Err(e) = written {
            warn!("Storage insert failed: {e}");
        }
    }

    /// An attributing pipeline records its receiver as known, once.
    async fn register_receiver_once(&mut self, s: &StorageHandle) {
        if !self.config.attribute_source_id || self.receiver_registered {
            return;
        }
        let now_ms = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis() as i64)
            .unwrap_or(0);
        match s
            .register_receiver(self.config.source_id.clone(), now_ms)
            .await
        {
            Ok(_) => self.receiver_registered = true,
            Err(e) => warn!("Receiver '{}' not registered: {e}", self.config.source_id),
        }
    }

    /// Persists raw SBS-1 records to DuckDB (non-fatal on failure).
    async fn persist_raw_batch(&mut self, batch: Vec<RawSbsRecord>) {
        let storage = Arc::clone(&self.storage);
        let guard = storage.read().await;
        let Some(ref s) = *guard else { return };
        self.register_receiver_once(s).await;
        let tz = self.config.dump1090_tz.clone();
        let written = if self.config.attribute_source_id {
            s.insert_raw_batch_for(self.config.source_id.clone(), batch, tz)
                .await
        } else {
            s.insert_raw_batch(batch, tz).await
        };
        if let Err(e) = written {
            warn!("Raw storage insert failed: {e}");
        }
    }
}

/// Merges a newly parsed SBS position into the buffer, preserving non-null
/// fields from the existing entry.
///
/// SBS-1 splits aircraft data across message subtypes (MSG1 = callsign,
/// MSG3 = position, MSG4 = speed). A blind `insert` would overwrite a MSG3's
/// lat/lon with nulls if a MSG1 arrives afterward in the same flush window.
/// This keeps the best-known state per aircraft.
pub fn merge_into_buffer(buffer: &mut HashMap<String, AircraftPosition>, new: AircraftPosition) {
    match buffer.get_mut(&new.hex_ident) {
        Some(existing) => {
            existing.callsign = new.callsign.or(existing.callsign.take());
            existing.altitude = new.altitude.or(existing.altitude);
            existing.ground_speed = new.ground_speed.or(existing.ground_speed);
            existing.track = new.track.or(existing.track);
            existing.latitude = new.latitude.or(existing.latitude);
            existing.longitude = new.longitude.or(existing.longitude);
            existing.vertical_rate = new.vertical_rate.or(existing.vertical_rate);
            existing.squawk = new.squawk.or(existing.squawk.take());
            existing.is_on_ground = new.is_on_ground.or(existing.is_on_ground);
            existing.timestamp = new.timestamp;
            // Paired with lat/lon by the same rule, so the time stays the fix's own.
            if new.position_timestamp.is_some() {
                existing.position_timestamp = new.position_timestamp;
                existing.position_time_ms = new.position_time_ms;
            }
        }
        None => {
            buffer.insert(new.hex_ident.clone(), new);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    use crate::types::{RawMessageQuery, StorageConfig};

    const SAMPLE_MSG3: &str = "MSG,3,1,1,A1B2C3,1,2024/01/15,10:30:00.000,2024/01/15,10:30:00.000,,35000,,,45.5017,-73.5673,,,,,,0";
    const SAMPLE_MSG1: &str =
        "MSG,1,1,1,A1B2C3,1,2024/01/15,10:30:01.000,2024/01/15,10:30:01.000,AFR123 ,,,,,,,,,,,0";

    fn make_pos(hex: &str) -> AircraftPosition {
        AircraftPosition {
            hex_ident: hex.to_string(),
            callsign: None,
            altitude: None,
            ground_speed: None,
            track: None,
            latitude: None,
            longitude: None,
            vertical_rate: None,
            squawk: None,
            is_on_ground: None,
            timestamp: "2024-01-01 00:00:00".to_string(),
            message_count: 0,
            position_timestamp: None,
            position_time_ms: None,
        }
    }

    #[test]
    fn merge_inserts_new_aircraft() {
        let mut buffer = HashMap::new();
        let pos = AircraftPosition {
            latitude: Some(48.8),
            longitude: Some(2.3),
            ..make_pos("ABC123")
        };
        merge_into_buffer(&mut buffer, pos);

        assert_eq!(buffer.len(), 1);
        let entry = &buffer["ABC123"];
        assert_eq!(entry.latitude, Some(48.8));
        assert_eq!(entry.longitude, Some(2.3));
    }

    #[test]
    fn merge_preserves_position_when_non_position_msg_arrives() {
        // MSG3 arrives with lat/lon, then MSG1 arrives with callsign but no lat/lon
        let mut buffer = HashMap::new();

        let msg3 = AircraftPosition {
            latitude: Some(48.8),
            longitude: Some(2.3),
            altitude: Some(35000.0),
            timestamp: "2024-01-01 00:00:00".to_string(),
            ..make_pos("ABC123")
        };
        merge_into_buffer(&mut buffer, msg3);

        let msg1 = AircraftPosition {
            callsign: Some("BAW123".to_string()),
            timestamp: "2024-01-01 00:00:01".to_string(),
            ..make_pos("ABC123")
        };
        merge_into_buffer(&mut buffer, msg1);

        let entry = &buffer["ABC123"];
        assert_eq!(entry.latitude, Some(48.8), "lat must survive MSG1 merge");
        assert_eq!(entry.longitude, Some(2.3), "lon must survive MSG1 merge");
        assert_eq!(entry.altitude, Some(35000.0), "alt must survive MSG1 merge");
        assert_eq!(
            entry.callsign.as_deref(),
            Some("BAW123"),
            "callsign from MSG1"
        );
        assert_eq!(entry.timestamp, "2024-01-01 00:00:01", "timestamp updated");
    }

    #[test]
    fn merge_keeps_the_position_message_time_when_a_later_message_has_none() {
        // MSG3 (position) then MSG4 (velocity) in one flush window: the row's
        // `timestamp` moves to the MSG4, but the fix was received at the MSG3.
        let mut buffer = HashMap::new();
        merge_into_buffer(
            &mut buffer,
            AircraftPosition {
                latitude: Some(48.8),
                longitude: Some(2.3),
                timestamp: "2024/01/15 10:30:00.100".to_string(),
                position_timestamp: Some("2024/01/15 10:30:00.100".to_string()),
                ..make_pos("ABC123")
            },
        );
        merge_into_buffer(
            &mut buffer,
            AircraftPosition {
                ground_speed: Some(450.0),
                timestamp: "2024/01/15 10:30:00.400".to_string(),
                ..make_pos("ABC123")
            },
        );
        let entry = &buffer["ABC123"];
        assert_eq!(entry.timestamp, "2024/01/15 10:30:00.400");
        assert_eq!(
            entry.position_timestamp.as_deref(),
            Some("2024/01/15 10:30:00.100")
        );

        merge_into_buffer(
            &mut buffer,
            AircraftPosition {
                latitude: Some(48.9),
                longitude: Some(2.4),
                timestamp: "2024/01/15 10:30:00.450".to_string(),
                position_timestamp: Some("2024/01/15 10:30:00.450".to_string()),
                ..make_pos("ABC123")
            },
        );
        assert_eq!(
            buffer["ABC123"].position_timestamp.as_deref(),
            Some("2024/01/15 10:30:00.450"),
            "a newer fix brings its own time"
        );
    }

    #[test]
    fn merge_updates_position_with_newer_values() {
        let mut buffer = HashMap::new();

        let first = AircraftPosition {
            latitude: Some(48.8),
            longitude: Some(2.3),
            ..make_pos("ABC123")
        };
        merge_into_buffer(&mut buffer, first);

        let second = AircraftPosition {
            latitude: Some(49.0),
            longitude: Some(2.5),
            timestamp: "2024-01-01 00:00:02".to_string(),
            ..make_pos("ABC123")
        };
        merge_into_buffer(&mut buffer, second);

        let entry = &buffer["ABC123"];
        assert_eq!(entry.latitude, Some(49.0));
        assert_eq!(entry.longitude, Some(2.5));
    }

    #[test]
    fn merge_preserves_squawk_string_field() {
        let mut buffer = HashMap::new();

        let msg = AircraftPosition {
            squawk: Some("7700".to_string()),
            ..make_pos("ABC123")
        };
        merge_into_buffer(&mut buffer, msg);

        // Next message has no squawk
        let msg2 = AircraftPosition {
            altitude: Some(10000.0),
            ..make_pos("ABC123")
        };
        merge_into_buffer(&mut buffer, msg2);

        let entry = &buffer["ABC123"];
        assert_eq!(entry.squawk.as_deref(), Some("7700"), "squawk must survive");
        assert_eq!(entry.altitude, Some(10000.0));
    }

    #[test]
    fn merge_handles_multiple_aircraft_independently() {
        let mut buffer = HashMap::new();

        merge_into_buffer(
            &mut buffer,
            AircraftPosition {
                latitude: Some(48.8),
                ..make_pos("AAA")
            },
        );
        merge_into_buffer(
            &mut buffer,
            AircraftPosition {
                latitude: Some(51.5),
                ..make_pos("BBB")
            },
        );

        assert_eq!(buffer.len(), 2);
        assert_eq!(buffer["AAA"].latitude, Some(48.8));
        assert_eq!(buffer["BBB"].latitude, Some(51.5));
    }

    // --- Pipeline behaviour (extracted from bridge.rs::relay_messages) ---

    /// Records every batch a pipeline flushes, so tests can assert on the
    /// throttled output without a Tauri AppHandle or a DuckDB file.
    #[derive(Clone, Default)]
    struct RecordingSink {
        batches: Arc<std::sync::Mutex<Vec<Vec<AircraftPosition>>>>,
        raw: Arc<std::sync::Mutex<Vec<Vec<RawSbsRecord>>>>,
    }

    impl RecordingSink {
        fn batches(&self) -> Vec<Vec<AircraftPosition>> {
            self.batches.lock().unwrap().clone()
        }

        fn raw(&self) -> Vec<RawSbsRecord> {
            self.raw.lock().unwrap().iter().flatten().cloned().collect()
        }

        fn raw_calls(&self) -> usize {
            self.raw.lock().unwrap().len()
        }
    }

    impl BatchSink for RecordingSink {
        fn on_positions(&self, batch: &[AircraftPosition]) {
            self.batches.lock().unwrap().push(batch.to_vec());
        }

        fn on_raw(&self, batch: &[RawSbsRecord]) {
            self.raw.lock().unwrap().push(batch.to_vec());
        }
    }

    fn test_pipeline(storage: SharedStorage) -> IngestPipeline {
        IngestPipeline::new(
            storage,
            IngestConfig {
                source_id: "test-node".to_string(),
                attribute_source_id: false,
                dump1090_tz: "UTC".to_string(),
                flush_interval: Duration::from_millis(20),
            },
        )
    }

    fn no_storage() -> SharedStorage {
        Arc::new(RwLock::new(None))
    }

    #[tokio::test]
    async fn pipeline_flushes_parsed_positions_to_sink() {
        let (tx, rx) = broadcast::channel(64);
        let sink = RecordingSink::default();
        let pipeline = test_pipeline(no_storage());
        let sink_for_assert = sink.clone();

        tx.send(SAMPLE_MSG3.as_bytes().to_vec()).unwrap();
        drop(tx); // closes the channel so run() flushes and returns

        pipeline.run(rx, sink).await;

        let batches = sink_for_assert.batches();
        assert_eq!(batches.len(), 1, "expected one flush, got {:?}", batches);
        assert_eq!(batches[0].len(), 1);
        assert_eq!(batches[0][0].hex_ident, "A1B2C3");
    }

    #[tokio::test]
    async fn pipeline_merges_multiple_subtypes_into_one_aircraft() {
        // The whole point of the buffer: MSG1 (callsign) must not erase the
        // position a MSG3 established in the same flush window.
        let (tx, rx) = broadcast::channel(64);
        let sink = RecordingSink::default();
        let sink_for_assert = sink.clone();

        tx.send(SAMPLE_MSG3.as_bytes().to_vec()).unwrap();
        tx.send(SAMPLE_MSG1.as_bytes().to_vec()).unwrap();
        drop(tx);

        test_pipeline(no_storage()).run(rx, sink).await;

        let batches = sink_for_assert.batches();
        let flat: Vec<_> = batches.into_iter().flatten().collect();
        assert_eq!(flat.len(), 1, "two subtypes must merge into one aircraft");
        assert!(flat[0].latitude.is_some(), "MSG1 erased the MSG3 position");
        assert!(flat[0].callsign.is_some(), "callsign was lost");
    }

    #[tokio::test]
    async fn pipeline_resolves_the_position_time_to_epoch_ms_with_the_dump1090_zone() {
        let (tx, rx) = broadcast::channel(64);
        let sink = RecordingSink::default();
        let sink_for_assert = sink.clone();
        // Position at .123, then a velocity message 300 ms later.
        tx.send(b"MSG,3,1,1,A1B2C3,1,2024/01/15,10:30:00.123,2024/01/15,10:30:00.200,,35000,,,45.5,-73.5,,,,,,0".to_vec()).unwrap();
        tx.send(b"MSG,4,1,1,A1B2C3,1,2024/01/15,10:30:00.423,2024/01/15,10:30:00.500,,,450,90,,,0,,,,,0".to_vec()).unwrap();
        drop(tx);

        test_pipeline(no_storage()).run(rx, sink).await;

        let flat: Vec<_> = sink_for_assert.batches().into_iter().flatten().collect();
        // test_pipeline's zone is UTC.
        assert_eq!(flat[0].position_time_ms, Some(1_705_314_600_123));
    }

    // --- Raw tap: the watched aircraft's lines, live, for the details panel ---

    const OTHER_MSG3: &str = "MSG,3,1,1,DDEEFF,1,2024/01/15,10:30:00.000,2024/01/15,10:30:00.000,,12000,,,45.0,-73.0,,,,,,0";
    async fn run_watched(watch: Option<&str>, record_raw: bool, lines: &[&str]) -> RecordingSink {
        let (tx, rx) = broadcast::channel(64);
        let sink = RecordingSink::default();
        let sink_for_assert = sink.clone();
        let watched = Arc::new(std::sync::RwLock::new(watch.map(str::to_string)));
        let pipeline = test_pipeline(no_storage())
            .with_record_raw(Arc::new(AtomicBool::new(record_raw)))
            .with_raw_watch(watched);
        for line in lines {
            tx.send(line.as_bytes().to_vec()).unwrap();
        }
        drop(tx);
        pipeline.run(rx, sink).await;
        sink_for_assert
    }

    #[tokio::test]
    async fn raw_tap_delivers_only_the_watched_aircraft() {
        let sink = run_watched(
            Some("A1B2C3"),
            true,
            &[SAMPLE_MSG3, OTHER_MSG3, SAMPLE_MSG1],
        )
        .await;
        let raw = sink.raw();
        assert_eq!(raw.len(), 2, "got {raw:?}");
        assert!(raw.iter().all(|r| r.hex_ident == "A1B2C3"));
        assert_eq!(raw[0].raw_message, SAMPLE_MSG3, "in arrival order");
        assert_eq!(raw[1].raw_message, SAMPLE_MSG1);
    }

    #[tokio::test]
    async fn raw_tap_is_silent_when_nothing_is_watched() {
        let sink = run_watched(None, true, &[SAMPLE_MSG3, OTHER_MSG3]).await;
        assert_eq!(sink.raw_calls(), 0);
    }

    #[tokio::test]
    async fn raw_tap_is_silent_when_the_watched_aircraft_sent_nothing() {
        let sink = run_watched(Some("123456"), true, &[SAMPLE_MSG3]).await;
        assert_eq!(sink.raw_calls(), 0, "no empty batches");
    }

    #[tokio::test]
    async fn raw_tap_works_with_raw_recording_off() {
        // The live table must not depend on REC raw: the tap reads the buffer
        // before the recording switch clears it.
        let sink = run_watched(Some("A1B2C3"), false, &[SAMPLE_MSG3]).await;
        assert_eq!(sink.raw().len(), 1);
    }

    #[tokio::test]
    async fn raw_tap_resolves_the_generated_time_to_epoch_ms() {
        let sink = run_watched(Some("A1B2C3"), true, &[SAMPLE_MSG3]).await;
        // test_pipeline's zone is UTC: 2024-01-15 10:30:00.000.
        assert_eq!(sink.raw()[0].timestamp_ms, 1_705_314_600_000);
    }

    #[tokio::test]
    async fn raw_tap_includes_messages_that_do_not_update_aircraft_state() {
        let sink = run_watched(Some("A1B2C3"), true, &[SAMPLE_MSG8]).await;
        let raw = sink.raw();
        assert_eq!(raw.len(), 1);
        assert_eq!(raw[0].transmission_type, Some(8));
    }

    #[tokio::test]
    async fn pipeline_leaves_the_position_time_empty_without_a_position() {
        let (tx, rx) = broadcast::channel(64);
        let sink = RecordingSink::default();
        let sink_for_assert = sink.clone();
        tx.send(SAMPLE_MSG1.as_bytes().to_vec()).unwrap();
        drop(tx);

        test_pipeline(no_storage()).run(rx, sink).await;

        let flat: Vec<_> = sink_for_assert.batches().into_iter().flatten().collect();
        assert_eq!(flat[0].position_time_ms, None);
    }

    #[tokio::test]
    async fn pipeline_attaches_message_counts() {
        let (tx, rx) = broadcast::channel(64);
        let sink = RecordingSink::default();
        let sink_for_assert = sink.clone();

        for _ in 0..3 {
            tx.send(SAMPLE_MSG3.as_bytes().to_vec()).unwrap();
        }
        drop(tx);

        test_pipeline(no_storage()).run(rx, sink).await;

        let flat: Vec<_> = sink_for_assert.batches().into_iter().flatten().collect();
        assert_eq!(flat.len(), 1);
        assert_eq!(flat[0].message_count, 3);
    }

    #[tokio::test]
    async fn pipeline_counts_parsed_messages() {
        let (tx, rx) = broadcast::channel(64);
        let pipeline = test_pipeline(no_storage());
        let counter = pipeline.messages_parsed();

        tx.send(SAMPLE_MSG3.as_bytes().to_vec()).unwrap();
        tx.send(b"not an sbs line".to_vec()).unwrap();
        drop(tx);

        pipeline.run(rx, RecordingSink::default()).await;

        assert_eq!(counter.load(Ordering::Relaxed), 1, "only valid lines count");
    }

    /// MSG3 with no coordinates — a valid MSG line that is not a position fix.
    const SAMPLE_MSG3_NO_FIX: &str =
        "MSG,3,1,1,A1B2C3,1,2024/01/15,10:30:02.000,2024/01/15,10:30:02.000,,35000,,,,,,,,,,0";

    /// MSG8 all-call reply: only the on-ground flag, nothing to merge.
    const SAMPLE_MSG8: &str =
        "MSG,8,1,1,A1B2C3,1,2024/01/15,10:30:05.000,2024/01/15,10:30:05.000,,,,,,,,,,,,0";
    /// Heartbeat (hex 000000) and a non-MSG status line.
    const SAMPLE_HEARTBEAT: &str =
        "MSG,3,1,1,000000,1,2024/01/15,10:30:00.000,2024/01/15,10:30:00.000,,,,,,,,,,,,0";
    const SAMPLE_STA: &str = "STA,,1,1,A1B2C3,1,2024/01/15,10:30:00.000,2024/01/15,10:30:00.000,RM";

    /// Returns `(lines, messages, positions)` after feeding `lines` through.
    async fn count_after(lines: &[&str]) -> (u64, u64, u64) {
        let (tx, rx) = broadcast::channel(64);
        let pipeline = test_pipeline(no_storage());
        let received = pipeline.lines_received();
        let messages = pipeline.messages_parsed();
        let positions = pipeline.positions_parsed();
        for line in lines {
            tx.send(line.as_bytes().to_vec()).unwrap();
        }
        drop(tx);
        pipeline.run(rx, RecordingSink::default()).await;
        (
            received.load(Ordering::Relaxed),
            messages.load(Ordering::Relaxed),
            positions.load(Ordering::Relaxed),
        )
    }

    #[tokio::test]
    async fn every_received_line_counts_as_a_hit() {
        let (lines, messages, _) = count_after(&[
            SAMPLE_MSG3,
            SAMPLE_MSG1,
            SAMPLE_HEARTBEAT,
            SAMPLE_STA,
            "garbage",
        ])
        .await;
        assert_eq!(lines, 5, "hits count every line, parsed or not");
        assert_eq!(messages, 2, "only the MSG1 and MSG3 update an aircraft");
    }

    #[tokio::test]
    async fn invalid_utf8_still_counts_as_a_hit() {
        let (tx, rx) = broadcast::channel(64);
        let pipeline = test_pipeline(no_storage());
        let received = pipeline.lines_received();
        tx.send(vec![0xff, 0xfe]).unwrap();
        drop(tx);
        pipeline.run(rx, RecordingSink::default()).await;
        assert_eq!(received.load(Ordering::Relaxed), 1);
    }

    #[tokio::test]
    async fn pipeline_counts_only_positions_as_positions() {
        let (_, _, positions) = count_after(&[SAMPLE_MSG3, SAMPLE_MSG1, "garbage"]).await;
        assert_eq!(positions, 1, "only the MSG3 carries a lat/lon");
    }

    #[tokio::test]
    async fn msg3_without_coordinates_is_a_message_not_a_position() {
        let (_, messages, positions) = count_after(&[SAMPLE_MSG3_NO_FIX]).await;
        assert_eq!((messages, positions), (1, 0));
    }

    #[tokio::test]
    async fn msg8_is_a_hit_but_not_a_message() {
        let (lines, messages, positions) = count_after(&[SAMPLE_MSG8]).await;
        assert_eq!((lines, messages, positions), (1, 0, 0));
    }

    #[tokio::test]
    async fn msg8_alone_creates_no_aircraft() {
        let (tx, rx) = broadcast::channel(64);
        let sink = RecordingSink::default();
        let sink_for_assert = sink.clone();
        tx.send(SAMPLE_MSG8.as_bytes().to_vec()).unwrap();
        drop(tx);
        test_pipeline(no_storage()).run(rx, sink).await;
        assert!(
            sink_for_assert
                .batches()
                .into_iter()
                .flatten()
                .next()
                .is_none(),
            "an all-call reply must not surface an aircraft"
        );
    }

    #[tokio::test]
    async fn msg8_does_not_touch_an_existing_aircraft() {
        let (tx, rx) = broadcast::channel(64);
        let sink = RecordingSink::default();
        let sink_for_assert = sink.clone();
        tx.send(SAMPLE_MSG3.as_bytes().to_vec()).unwrap();
        tx.send(SAMPLE_MSG8.as_bytes().to_vec()).unwrap();
        drop(tx);
        test_pipeline(no_storage()).run(rx, sink).await;
        let flat: Vec<_> = sink_for_assert.batches().into_iter().flatten().collect();
        assert_eq!(flat.len(), 1);
        assert_eq!(
            flat[0].timestamp, "2024/01/15 10:30:00.000",
            "MSG8 must not refresh it"
        );
        assert_eq!(flat[0].message_count, 1, "MSG8 must not count toward it");
    }

    /// MSG8 is still archived: the DB History message-type charts show it.
    #[tokio::test]
    async fn msg8_is_still_recorded_as_raw() {
        let storage = StorageHandle::open(StorageConfig {
            db_path: None,
            source_id: "test-node".to_string(),
            gap_threshold_ms: 3_600_000,
            share: None,
            remote: None,
        })
        .expect("in-memory storage");
        let shared: SharedStorage = Arc::new(RwLock::new(Some(storage.clone())));
        let (tx, rx) = broadcast::channel(64);
        tx.send(SAMPLE_MSG8.as_bytes().to_vec()).unwrap();
        drop(tx);
        test_pipeline(shared).run(rx, NoopSink).await;
        let raw = storage
            .query_raw_messages_sync(RawMessageQuery {
                hex_ident: "A1B2C3".to_string(),
                start_ms: 0,
                end_ms: i64::MAX,
            })
            .expect("query raw messages");
        assert_eq!(raw.len(), 1, "MSG8 must still be archived");
        assert_eq!(raw[0].transmission_type, Some(8));
    }

    #[tokio::test]
    async fn pipeline_survives_unparseable_input() {
        let (tx, rx) = broadcast::channel(64);
        let sink = RecordingSink::default();
        let sink_for_assert = sink.clone();

        tx.send(b"garbage".to_vec()).unwrap();
        tx.send(vec![0xff, 0xfe]).unwrap(); // invalid UTF-8
        tx.send(SAMPLE_MSG3.as_bytes().to_vec()).unwrap();
        drop(tx);

        test_pipeline(no_storage()).run(rx, sink).await;

        let flat: Vec<_> = sink_for_assert.batches().into_iter().flatten().collect();
        assert_eq!(flat.len(), 1, "valid line must still arrive");
    }

    #[tokio::test]
    async fn pipeline_updates_last_message_time() {
        let (tx, rx) = broadcast::channel(64);
        let pipeline = test_pipeline(no_storage());
        let last_seen = pipeline.last_message_time();
        let before = *last_seen.read().await;

        tokio::time::sleep(Duration::from_millis(5)).await;
        tx.send(SAMPLE_MSG3.as_bytes().to_vec()).unwrap();
        drop(tx);

        pipeline.run(rx, RecordingSink::default()).await;

        assert!(
            *last_seen.read().await > before,
            "watchdog clock must advance on traffic"
        );
    }

    // --- Flush statistics: what a load test needs to see ---

    /// A sink that takes a known time, to prove where flush time is charged.
    struct SlowSink(std::time::Duration);

    impl BatchSink for SlowSink {
        fn on_positions(&self, _batch: &[AircraftPosition]) {
            std::thread::sleep(self.0);
        }
    }

    #[tokio::test]
    async fn lines_lost_to_a_lagging_receiver_are_counted() {
        // Until now a lag was only a log line: a load test could not tell a
        // healthy run from one silently dropping thousands of lines.
        let (tx, rx) = broadcast::channel(4);
        let pipeline = test_pipeline(no_storage());
        let stats = pipeline.stats();
        for _ in 0..20 {
            tx.send(SAMPLE_MSG3.as_bytes().to_vec()).unwrap();
        }
        drop(tx);
        pipeline.run(rx, NoopSink).await;
        assert_eq!(stats.snapshot().lines_lagged_total, 16);
    }

    #[tokio::test]
    async fn a_flush_records_its_batch_size_and_where_the_time_went() {
        let (tx, rx) = broadcast::channel(64);
        let pipeline = test_pipeline(no_storage());
        let stats = pipeline.stats();
        tx.send(SAMPLE_MSG3.as_bytes().to_vec()).unwrap();
        tx.send(SAMPLE_MSG3.replace("A1B2C3", "D4E5F6").into_bytes())
            .unwrap();
        drop(tx);
        pipeline
            .run(rx, SlowSink(std::time::Duration::from_millis(15)))
            .await;

        let s = stats.snapshot();
        assert_eq!(s.flushes_total, 1);
        assert_eq!(s.last_batch_size, 2);
        assert!(s.last_sink_ms >= 15.0, "sink {} ms", s.last_sink_ms);
        // No storage attached: persisting is a no-op and must not be charged.
        assert!(s.last_persist_ms < 5.0, "persist {} ms", s.last_persist_ms);
        assert!(s.max_flush_ms >= s.last_sink_ms);
    }

    const STALL: std::time::Duration = std::time::Duration::from_millis(120);

    /// Records when each flush reached the sink; the first one stalls.
    #[derive(Clone, Default)]
    struct StallOnceSink {
        at: Arc<std::sync::Mutex<Vec<std::time::Instant>>>,
    }

    impl BatchSink for StallOnceSink {
        fn on_positions(&self, _batch: &[AircraftPosition]) {
            let mut at = self.at.lock().unwrap();
            at.push(std::time::Instant::now());
            if at.len() == 1 {
                drop(at);
                std::thread::sleep(STALL);
            }
        }
    }

    /// A slow flush must not be followed by a burst of back-to-back flushes.
    /// With tokio's default (Burst), every tick missed during a 4 s write
    /// fired at once: L1 saw a median batch of 2 aircraft and 4 flushes per
    /// 5 s instead of 10 -- each still paying the persist overhead.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_slow_flush_is_followed_by_a_full_interval_not_a_burst() {
        let (tx, rx) = broadcast::channel(4096);
        let pipeline = test_pipeline(no_storage()); // 20 ms flush interval
        let sink = StallOnceSink::default();
        let at = Arc::clone(&sink.at);
        // An OS thread, like the socket in the field: lines keep arriving
        // while the pipeline is stuck in its flush. A runtime task would stall
        // with it (the blocked worker can hold the timer driver), no line would
        // queue, and the burst ticks would flush empty buffers unseen.
        let feeder = std::thread::spawn(move || {
            for i in 0..200u32 {
                let line = SAMPLE_MSG3.replace("A1B2C3", &format!("{:06X}", 0xA00000 + (i % 50)));
                let _ = tx.send(line.into_bytes());
                std::thread::sleep(std::time::Duration::from_millis(2));
            }
        });
        let run = tokio::spawn(pipeline.run(rx, sink));
        tokio::task::spawn_blocking(move || feeder.join().unwrap())
            .await
            .unwrap();
        run.await.unwrap();

        let at = at.lock().unwrap();
        assert!(at.len() >= 5, "only {} flushes", at.len());
        // The next flush must come a full interval (20 ms) after the slow one
        // ENDED. Burst fires the missed ticks the moment it returns, so a
        // flush of whatever arrived in those microseconds follows at once.
        let after_stall = at[1] - at[0] - STALL;
        assert!(
            after_stall >= std::time::Duration::from_millis(15),
            "next flush {after_stall:?} after the slow one ended"
        );
        // And no later pair closer than that. The last flush is the one the
        // closing channel forces, not a tick.
        let ticks = &at[1..at.len() - 1];
        let min_gap = ticks.windows(2).map(|w| w[1] - w[0]).min().unwrap();
        assert!(
            min_gap >= std::time::Duration::from_millis(15),
            "flushes {min_gap:?} apart"
        );
    }

    /// A slow write must not stop the pipeline reading. It was awaited inside
    /// the receive loop: a 4 s write at 2000 aircraft dropped 87% of lines,
    /// and even at ~215 ms the desktop still lost ~9%. A checkpoint-sized
    /// stall (300 ms here) must now cost no lines at all.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_slow_write_does_not_stall_reading() {
        let (tx, rx) = broadcast::channel(64);
        let pipeline =
            test_pipeline(no_storage()).with_slow_first_write(Duration::from_millis(300));
        let stats = pipeline.stats();
        let sink = RecordingSink::default();
        let seen = sink.clone();
        let feeder = std::thread::spawn(move || {
            for i in 0..300u32 {
                let line = SAMPLE_MSG3.replace("A1B2C3", &format!("{:06X}", 0xB00000 + i));
                let _ = tx.send(line.into_bytes());
                std::thread::sleep(std::time::Duration::from_millis(2));
            }
        });
        let run = tokio::spawn(pipeline.run(rx, sink));
        tokio::task::spawn_blocking(move || feeder.join().unwrap())
            .await
            .unwrap();
        run.await.unwrap();

        assert_eq!(stats.snapshot().lines_lagged_total, 0);
        let aircraft: std::collections::HashSet<String> = seen
            .batches()
            .into_iter()
            .flatten()
            .map(|p| p.hex_ident)
            .collect();
        assert_eq!(aircraft.len(), 300, "every aircraft reached the live view");
    }

    #[tokio::test]
    async fn the_window_max_resets_when_taken_but_totals_do_not() {
        let stats = IngestStats::default();
        stats.record_flush(3, Duration::from_millis(40), Duration::from_millis(2));
        stats.record_flush(3, Duration::ZERO, Duration::from_millis(1));
        stats.record_persist(Duration::from_millis(90), Duration::from_millis(10));
        stats.record_persist(Duration::from_millis(5), Duration::ZERO);
        let first = stats.take_window();
        assert_eq!(first.max_flush_ms, 42.0);
        assert_eq!(first.max_persist_ms, 100.0);
        assert_eq!(first.last_persist_ms, 5.0);
        assert_eq!(first.last_queue_wait_ms, 0.0);
        assert_eq!(first.flushes_total, 2);
        let second = stats.take_window();
        assert_eq!((second.max_flush_ms, second.max_persist_ms), (0.0, 0.0));
        assert_eq!(second.flushes_total, 2);
    }

    #[tokio::test]
    async fn pipeline_respects_record_positions_toggle() {
        // With no storage attached this only proves the toggle is readable and
        // does not panic; persistence itself is covered by storage tests.
        let (tx, rx) = broadcast::channel(64);
        let pipeline = test_pipeline(no_storage());
        pipeline.record_positions().store(false, Ordering::Relaxed);
        let sink = RecordingSink::default();
        let sink_for_assert = sink.clone();

        tx.send(SAMPLE_MSG3.as_bytes().to_vec()).unwrap();
        drop(tx);

        pipeline.run(rx, sink).await;

        // The sink still receives the batch: the toggle gates DuckDB writes,
        // not the live UI feed.
        assert_eq!(sink_for_assert.batches().len(), 1);
    }

    /// The desktop app used to write `source_id: String::new()` on every raw
    /// record. A multi-node fleet cannot tell receivers apart that way, so the
    /// pipeline stamps the configured id — proven here by round-tripping
    /// through a real in-memory DuckDB rather than by inspecting config.
    #[tokio::test]
    async fn raw_records_carry_the_configured_source_id() {
        let storage = StorageHandle::open(StorageConfig {
            db_path: None,
            source_id: "test-node".to_string(),
            gap_threshold_ms: 3_600_000,
            share: None,
            remote: None,
        })
        .expect("in-memory storage");
        let shared: SharedStorage = Arc::new(RwLock::new(Some(storage.clone())));

        let (tx, rx) = broadcast::channel(64);
        tx.send(SAMPLE_MSG3.as_bytes().to_vec()).unwrap();
        drop(tx);

        test_pipeline(shared).run(rx, NoopSink).await;

        let raw = storage
            .query_raw_messages_sync(RawMessageQuery {
                hex_ident: "A1B2C3".to_string(),
                start_ms: 0,
                end_ms: i64::MAX,
            })
            .expect("query raw messages");

        assert!(!raw.is_empty(), "raw message was not persisted");
        assert_eq!(raw[0].source_id, "test-node");
    }

    /// A central recorder runs one pipeline per receiver over one handle:
    /// each must stamp its own receiver, not the handle's id.
    #[tokio::test]
    async fn an_attributing_pipeline_stamps_its_own_receiver() {
        let storage = StorageHandle::open(StorageConfig {
            db_path: None,
            source_id: "central".to_string(),
            gap_threshold_ms: 3_600_000,
            share: None,
            remote: None,
        })
        .expect("in-memory storage");
        let shared: SharedStorage = Arc::new(RwLock::new(Some(storage.clone())));

        let (tx, rx) = broadcast::channel(64);
        tx.send(SAMPLE_MSG3.as_bytes().to_vec()).unwrap();
        drop(tx);

        IngestPipeline::new(
            shared,
            IngestConfig {
                source_id: "pi-garden".to_string(),
                attribute_source_id: true,
                dump1090_tz: "UTC".to_string(),
                flush_interval: Duration::from_millis(20),
            },
        )
        .run(rx, NoopSink)
        .await;

        let raw = storage
            .query_raw_messages_sync(RawMessageQuery {
                hex_ident: "A1B2C3".to_string(),
                start_ms: 0,
                end_ms: i64::MAX,
            })
            .expect("query raw messages");
        assert_eq!(raw[0].source_id, "pi-garden");
        // Positions do not return their source; count the receiver's instead.
        let sectors = storage
            .get_detection_range_sync(crate::types::DetectionRangeQuery {
                source_id: Some("pi-garden".to_string()),
                receiver_lat: Some(45.0),
                receiver_lon: Some(-73.0),
                start_ms: None,
                end_ms: None,
                band_width_nm: None,
            })
            .expect("detection range");
        let counted: u64 = sectors.iter().map(|s| s.position_count).sum();
        assert_eq!(counted, 1, "the position is stored under the receiver");
        assert_eq!(
            storage.list_receivers_sync().unwrap()[0].source_id,
            "pi-garden",
            "a receiver heard from is a known receiver"
        );
    }
}
