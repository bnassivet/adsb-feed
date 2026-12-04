//! Message-rate statistics over stored streams (`raw_messages`, `positions`,
//! `opensky_states`): mean, standard deviation, percentiles and a histogram
//! of per-second (or per-minute) rates.
//!
//! Three choices shape every number here, and the UI states them:
//!
//! - **Zero-filled.** A second with no message is a rate of 0, not a missing
//!   row. Counting only the seconds that have rows would inflate the mean and
//!   every percentile on a quiet receiver.
//! - **Offline runs excluded.** A run of zero units lasting at least the
//!   query's `offline_gap_ms` (the desktop sends its connection-lost
//!   threshold; [`RATE_OFFLINE_GAP_MS`] otherwise) is the feed being down (or not recording), not
//!   traffic being quiet; those units leave the statistics and are reported as
//!   `offline_seconds`. Found as islands: a running count of non-zero units
//!   gives every zero run its own group, and the run's length is its group's
//!   zero count.
//! - **Resolution.** 1 s for SBS-1 streams; 60 s for OpenSky, whose polls are
//!   20-60 s apart, so a per-second rate would be a comb of bursts and zeros.
//!   Rates are still expressed per second.
//!
//! Plain SQL over table names, so it runs unchanged against the views that
//! shadow an attached Quack catalog in remote mode.

use super::StorageHandle;
use crate::error::StorageError;
use crate::types::{
    HistogramBin, RATE_OFFLINE_GAP_MS, RateMetric, RateStats, RateStatsBucket, RateStatsQuery,
    RateSummary,
};

const DEFAULT_HISTOGRAM_BINS: u32 = 24;

impl RateMetric {
    /// Counting unit in ms.
    fn resolution_ms(self) -> i64 {
        match self {
            RateMetric::RawMessages | RateMetric::Positions => 1_000,
            RateMetric::OpenskyStates => 60_000,
        }
    }

    /// Event timestamps (ms) of the stream, as a subquery with one column `ts`.
    fn source_sql(self) -> &'static str {
        match self {
            RateMetric::RawMessages => "SELECT timestamp_ms AS ts FROM raw_messages",
            RateMetric::Positions => "SELECT timestamp_ms AS ts FROM positions",
            RateMetric::OpenskyStates => "SELECT fetched_ms AS ts FROM opensky_states",
        }
    }
}

/// Zero runs at least this many units long are offline: the gap rounded up
/// to whole units, so a run is never called an outage before the threshold.
/// At least 3 units at minute resolution, so one or two empty OpenSky
/// minutes between polls are not an outage.
fn offline_gap_units(resolution_ms: i64, gap_ms: i64) -> i64 {
    let units = (gap_ms.max(1) + resolution_ms - 1) / resolution_ms;
    if resolution_ms > 1_000 {
        units.max(3)
    } else {
        units
    }
}

/// Bucket width: `range / num_buckets`, rounded down to whole resolution
/// units, never below one unit.
fn bucket_width_ms(start_ms: i64, end_ms: i64, num_buckets: u32, resolution_ms: i64) -> i64 {
    let raw = (end_ms - start_ms) / i64::from(num_buckets.max(1));
    (raw / resolution_ms * resolution_ms).max(resolution_ms)
}

/// Histogram layout over [0, p99]: `(bin width, bin count)`. A bin is never
/// narrower than one event per unit, since counts are integers and a finer
/// bin would only add empty bars.
fn histogram_layout(p99: f64, max: f64, bins: u32, resolution_s: f64) -> (f64, u32) {
    let step = 1.0 / resolution_s;
    let top = if p99 > 0.0 { p99 } else { max };
    let width = (top / f64::from(bins)).max(step);
    let count = ((top / width).floor() as u32 + 1).min(bins).max(1);
    (width, count)
}

impl StorageHandle {
    /// Rate statistics for one stored stream over `[start_ms, end_ms)`.
    pub fn get_rate_stats_sync(&self, query: RateStatsQuery) -> Result<RateStats, StorageError> {
        let res_ms = query.metric.resolution_ms();
        let res_s = res_ms / 1_000;
        let gap_ms = query.offline_gap_ms.unwrap_or(RATE_OFFLINE_GAP_MS);
        let empty = RateStats {
            resolution_s: res_s,
            bucket_width_ms: res_ms,
            offline_gap_ms: gap_ms,
            ..Default::default()
        };
        if query.end_ms <= query.start_ms {
            return Ok(empty);
        }

        let u0 = query.start_ms.div_euclid(res_ms);
        let u1 = (query.end_ms - 1).div_euclid(res_ms) + 1;
        let total_units = u1 - u0;
        let bw = bucket_width_ms(query.start_ms, query.end_ms, query.num_buckets, res_ms);
        let bins = if query.histogram_bins == 0 {
            DEFAULT_HISTOGRAM_BINS
        } else {
            query.histogram_bins
        };

        // Every interpolated value below is an i64 computed here, never user
        // text, so formatting them into the SQL is safe.
        let active = format!(
            "CREATE OR REPLACE TEMP TABLE rate_stats_active AS
             WITH counts AS (
                 SELECT ts // {res_ms} AS u, COUNT(*) AS n
                 FROM ({src}) s
                 WHERE ts >= {start} AND ts < {end}
                 GROUP BY 1
             ),
             filled AS (
                 SELECT r.u, COALESCE(c.n, 0) AS n
                 FROM range({u0}, {u1}) r(u) LEFT JOIN counts c ON c.u = r.u
             ),
             islands AS (
                 SELECT u, n,
                        SUM(CASE WHEN n > 0 THEN 1 ELSE 0 END)
                            OVER (ORDER BY u ROWS UNBOUNDED PRECEDING) AS grp
                 FROM filled
             ),
             runs AS (
                 SELECT u, n,
                        SUM(CASE WHEN n = 0 THEN 1 ELSE 0 END) OVER (PARTITION BY grp) AS zrun
                 FROM islands
             )
             SELECT u, n, n::DOUBLE / {res_s} AS rate
             FROM runs
             WHERE NOT (n = 0 AND zrun >= {gap})",
            src = query.metric.source_sql(),
            start = query.start_ms,
            end = query.end_ms,
            gap = offline_gap_units(res_ms, gap_ms),
        );

        let storage = self
            .inner
            .lock()
            .map_err(|e| StorageError::Query(format!("Lock poisoned: {e}")))?;
        let conn = &storage.conn;
        // Materialised once and read three times (summary, buckets,
        // histogram): recomputing the zero-filled series per query tripled
        // the cost of a 7-day range. A temp table is connection-local, and
        // the storage lock is held throughout, so the fixed name is safe; it
        // lives in the temp schema, so remote (read-only Quack) mode is fine.
        conn.execute_batch(&active)?;
        let result = Self::rate_stats_from_active(conn, res_ms, total_units, bw, bins, empty);
        conn.execute_batch("DROP TABLE IF EXISTS rate_stats_active")?;
        result
    }

    /// Statistics over the `rate_stats_active` temp table.
    fn rate_stats_from_active(
        conn: &duckdb::Connection,
        res_ms: i64,
        total_units: i64,
        bw: i64,
        bins: u32,
        empty: RateStats,
    ) -> Result<RateStats, StorageError> {
        let res_s = res_ms / 1_000;

        // Aggregates over no rows are NULL: read as 0.
        let f = |r: &duckdb::Row, i: usize| -> duckdb::Result<f64> {
            Ok(r.get::<_, Option<f64>>(i)?.unwrap_or(0.0))
        };
        let (events, active_units, p99, mut summary) = conn.query_row(
            "SELECT COALESCE(SUM(n), 0)::BIGINT, COUNT(*)::BIGINT,
                    avg(rate), stddev_samp(rate),
                    quantile_cont(rate, 0.05), quantile_cont(rate, 0.5),
                    quantile_cont(rate, 0.95), quantile_cont(rate, 0.99), max(rate)
             FROM rate_stats_active",
            [],
            |r| {
                Ok((
                    r.get::<_, i64>(0)?,
                    r.get::<_, i64>(1)?,
                    f(r, 7)?,
                    RateSummary {
                        mean: f(r, 2)?,
                        stddev: f(r, 3)?,
                        p05: f(r, 4)?,
                        p50: f(r, 5)?,
                        p95: f(r, 6)?,
                        max: f(r, 8)?,
                        ..Default::default()
                    },
                ))
            },
        )?;

        // Nothing at all in the range: no traffic to describe, and calling
        // the whole span "quiet" would be a guess. Report it all offline.
        if events == 0 {
            return Ok(RateStats {
                bucket_width_ms: bw,
                summary: RateSummary {
                    offline_seconds: total_units * res_s,
                    ..Default::default()
                },
                ..empty
            });
        }

        summary.active_seconds = active_units * res_s;
        summary.offline_seconds = (total_units - active_units) * res_s;

        let mut stmt = conn.prepare(&format!(
            "SELECT (u * {res_ms}) // {bw} * {bw} AS b,
                    avg(rate), COALESCE(stddev_samp(rate), 0),
                    quantile_cont(rate, 0.05), quantile_cont(rate, 0.5),
                    quantile_cont(rate, 0.95), max(rate)
             FROM rate_stats_active GROUP BY 1 ORDER BY 1"
        ))?;
        let buckets = stmt
            .query_map([], |r| {
                Ok(RateStatsBucket {
                    bucket_ms: r.get(0)?,
                    mean: r.get(1)?,
                    stddev: r.get(2)?,
                    p05: r.get(3)?,
                    p50: r.get(4)?,
                    p95: r.get(5)?,
                    max: r.get(6)?,
                })
            })?
            .collect::<Result<Vec<_>, _>>()?;

        let (width, nbins) = histogram_layout(p99, summary.max, bins, res_s as f64);
        let mut histogram: Vec<HistogramBin> = (0..nbins)
            .map(|i| HistogramBin {
                lo: f64::from(i) * width,
                hi: f64::from(i + 1) * width,
                count: 0,
            })
            .collect();
        let mut stmt = conn.prepare(&format!(
            "SELECT LEAST(CAST(floor(rate / {width:?}) AS BIGINT), {last}) AS b, COUNT(*)
             FROM rate_stats_active GROUP BY 1",
            last = nbins - 1,
        ))?;
        let rows = stmt
            .query_map([], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?)))?
            .collect::<Result<Vec<_>, _>>()?;
        for (b, count) in rows {
            if let Some(bin) = histogram.get_mut(b as usize) {
                bin.count = count as u64;
            }
        }
        // The last bin takes everything above P99, up to the max.
        if let Some(last) = histogram.last_mut() {
            last.hi = last.hi.max(summary.max);
        }

        Ok(RateStats {
            bucket_width_ms: bw,
            summary,
            buckets,
            histogram,
            ..empty
        })
    }

    /// Rate statistics (async via spawn_blocking: DuckDB FFI blocks).
    pub async fn get_rate_stats(&self, query: RateStatsQuery) -> Result<RateStats, StorageError> {
        let handle = self.clone();
        tokio::task::spawn_blocking(move || handle.get_rate_stats_sync(query))
            .await
            .map_err(|e| StorageError::Query(format!("Task join error: {e}")))?
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::types::StorageConfig;

    fn storage() -> StorageHandle {
        StorageHandle::open(StorageConfig::default()).unwrap()
    }

    fn exec(h: &StorageHandle, sql: &str) {
        h.inner.lock().unwrap().conn.execute_batch(sql).unwrap();
    }

    /// One raw message at each `ts` in `range(from, to, step)`, `per` times.
    fn raw_every(h: &StorageHandle, from: i64, to: i64, step: i64, per: i64) {
        exec(
            h,
            &format!(
                "INSERT INTO raw_messages (hex_ident, timestamp_ms, raw_message)
                 SELECT 'ABC123', t, 'MSG' FROM range({from}, {to}, {step}) a(t),
                                                range({per}) b(k)"
            ),
        );
    }

    fn query(metric: RateMetric, start_ms: i64, end_ms: i64, num_buckets: u32) -> RateStatsQuery {
        RateStatsQuery {
            start_ms,
            end_ms,
            num_buckets,
            metric,
            histogram_bins: 0,
            offline_gap_ms: None,
        }
    }

    fn close(a: f64, b: f64) -> bool {
        (a - b).abs() < 1e-9
    }

    #[test]
    fn empty_range_is_all_offline() {
        let h = storage();
        let s = h
            .get_rate_stats_sync(query(RateMetric::RawMessages, 0, 600_000, 10))
            .unwrap();
        assert_eq!(s.resolution_s, 1);
        assert_eq!(s.summary.active_seconds, 0);
        assert_eq!(s.summary.offline_seconds, 600);
        assert!(s.buckets.is_empty());
        assert!(s.histogram.is_empty());
    }

    #[test]
    fn inverted_range_is_empty() {
        let h = storage();
        let s = h
            .get_rate_stats_sync(query(RateMetric::RawMessages, 10_000, 5_000, 10))
            .unwrap();
        assert_eq!(s.summary, RateSummary::default());
    }

    #[test]
    fn silent_seconds_count_as_zero() {
        let h = storage();
        // One message every 2 s for 10 minutes: half the seconds are empty.
        raw_every(&h, 0, 600_000, 2_000, 1);
        let s = h
            .get_rate_stats_sync(query(RateMetric::RawMessages, 0, 600_000, 2))
            .unwrap();
        assert!(close(s.summary.mean, 0.5), "mean {}", s.summary.mean);
        assert!(close(s.summary.max, 1.0));
        assert_eq!(s.summary.active_seconds, 600);
        assert_eq!(s.summary.offline_seconds, 0);
    }

    #[test]
    fn long_silence_is_offline_and_short_silence_is_quiet() {
        let h = storage();
        // 1 msg/s, a 30 s quiet spell, a 120 s outage, then 1 msg/s again.
        raw_every(&h, 0, 100_000, 1_000, 1);
        raw_every(&h, 130_000, 300_000, 1_000, 1);
        raw_every(&h, 420_000, 600_000, 1_000, 1);
        let s = h
            .get_rate_stats_sync(query(RateMetric::RawMessages, 0, 600_000, 2))
            .unwrap();
        assert_eq!(s.summary.offline_seconds, 120);
        assert_eq!(s.summary.active_seconds, 480);
        // 450 messages over 480 active seconds; the 30 quiet ones are zeros.
        assert!(
            close(s.summary.mean, 450.0 / 480.0),
            "mean {}",
            s.summary.mean
        );
        // 30 zero seconds of 480 is over 5%, so P5 is a quiet second.
        assert!(close(s.summary.p05, 0.0));
    }

    #[test]
    fn percentiles_on_a_known_distribution() {
        let h = storage();
        // Second k (0-based) carries k+1 messages: rates 1..=100.
        for k in 0..100_i64 {
            raw_every(&h, k * 1_000, k * 1_000 + 1, 1, k + 1);
        }
        let s = h
            .get_rate_stats_sync(query(RateMetric::RawMessages, 0, 100_000, 1))
            .unwrap();
        assert!(close(s.summary.mean, 50.5));
        assert!(close(s.summary.p50, 50.5));
        assert!(close(s.summary.p95, 95.05), "p95 {}", s.summary.p95);
        assert!(close(s.summary.max, 100.0));
        // Sample standard deviation of 1..=100.
        assert!((s.summary.stddev - 29.011_491_975_882_016).abs() < 1e-6);
        assert_eq!(s.buckets.len(), 1);
        assert!(close(s.buckets[0].p50, 50.5));
    }

    #[test]
    fn histogram_covers_every_active_second() {
        let h = storage();
        for k in 0..100_i64 {
            raw_every(&h, k * 1_000, k * 1_000 + 1, 1, k + 1);
        }
        let s = h
            .get_rate_stats_sync(query(RateMetric::RawMessages, 0, 100_000, 1))
            .unwrap();
        assert_eq!(s.histogram.len(), 24);
        assert!(close(s.histogram[0].lo, 0.0));
        let total: u64 = s.histogram.iter().map(|b| b.count).sum();
        assert_eq!(total as i64, s.summary.active_seconds);
        assert!(s.histogram.last().unwrap().hi >= s.summary.max);
    }

    #[test]
    fn histogram_bins_are_never_finer_than_one_event() {
        let h = storage();
        raw_every(&h, 0, 600_000, 2_000, 1); // rates are only 0 and 1
        let s = h
            .get_rate_stats_sync(query(RateMetric::RawMessages, 0, 600_000, 2))
            .unwrap();
        let counts: Vec<u64> = s.histogram.iter().map(|b| b.count).collect();
        assert_eq!(counts, vec![300, 300]);
    }

    #[test]
    fn buckets_split_the_range() {
        let h = storage();
        raw_every(&h, 0, 300_000, 1_000, 2); // 2 msg/s
        raw_every(&h, 300_000, 600_000, 1_000, 4); // then 4 msg/s
        let s = h
            .get_rate_stats_sync(query(RateMetric::RawMessages, 0, 600_000, 2))
            .unwrap();
        assert_eq!(s.bucket_width_ms, 300_000);
        let means: Vec<f64> = s.buckets.iter().map(|b| b.mean).collect();
        assert_eq!(means, vec![2.0, 4.0]);
        assert_eq!(s.buckets[1].bucket_ms, 300_000);
    }

    #[test]
    fn positions_are_measured_from_their_own_table() {
        let h = storage();
        exec(
            &h,
            "INSERT INTO positions (hex_ident, timestamp_ms)
             SELECT 'ABC123', t FROM range(0, 60000, 1000) r(t)",
        );
        let s = h
            .get_rate_stats_sync(query(RateMetric::Positions, 0, 60_000, 1))
            .unwrap();
        assert!(close(s.summary.mean, 1.0));
        let raw = h
            .get_rate_stats_sync(query(RateMetric::RawMessages, 0, 60_000, 1))
            .unwrap();
        assert_eq!(raw.summary.active_seconds, 0);
    }

    #[test]
    fn opensky_is_counted_per_minute_by_fetch_time() {
        let h = storage();
        // 60 states fetched in minute 0, none in minute 1, 60 in minute 2.
        exec(
            &h,
            "INSERT INTO opensky_states (icao24, time_position_s, fetched_ms, data_time_s,
                                         latitude, longitude, matched)
             SELECT 'abc123', 0, f, 0, 47.0, -1.5, 'none'
             FROM (SELECT 1000 AS f UNION ALL SELECT 121000) a, range(60) b(k)",
        );
        let s = h
            .get_rate_stats_sync(query(RateMetric::OpenskyStates, 0, 180_000, 1))
            .unwrap();
        assert_eq!(s.resolution_s, 60);
        assert_eq!(s.summary.active_seconds, 180);
        // Rates per second: 1, 0, 1 -> a single empty minute is not an outage.
        assert!(close(s.summary.mean, 2.0 / 3.0), "mean {}", s.summary.mean);
        assert!(close(s.summary.max, 1.0));
    }

    /// Timing for the widest range the UI offers (7 days at 1 s). Run with
    /// `cargo test -p adsb-data-engine seven_day -- --ignored --nocapture`.
    #[test]
    #[ignore]
    fn seven_day_range_timing() {
        let h = storage();
        let week = 7 * 86_400_000;
        raw_every(&h, 0, week, 1_000, 1);
        let t = std::time::Instant::now();
        let s = h
            .get_rate_stats_sync(query(RateMetric::RawMessages, 0, week, 288))
            .unwrap();
        println!("7 days: {:?}, {} buckets", t.elapsed(), s.buckets.len());
        assert_eq!(s.buckets.len(), 288);
    }

    #[test]
    fn the_offline_threshold_is_the_callers() {
        let h = storage();
        // 1 msg/s around a 100 s silence.
        raw_every(&h, 0, 100_000, 1_000, 1);
        raw_every(&h, 200_000, 300_000, 1_000, 1);
        let mut q = query(RateMetric::RawMessages, 0, 300_000, 1);

        // Default (no threshold given): 100 s of silence is an outage.
        let s = h.get_rate_stats_sync(q.clone()).unwrap();
        assert_eq!(s.offline_gap_ms, RATE_OFFLINE_GAP_MS);
        assert_eq!(s.summary.offline_seconds, 100);

        // The desktop's connection-lost threshold, 105 s: it is quiet traffic.
        q.offline_gap_ms = Some(105_000);
        let s = h.get_rate_stats_sync(q).unwrap();
        assert_eq!(s.offline_gap_ms, 105_000);
        assert_eq!(s.summary.offline_seconds, 0);
        assert_eq!(s.summary.active_seconds, 300);
    }

    #[test]
    fn layout_helpers() {
        assert_eq!(bucket_width_ms(0, 600_000, 2, 1_000), 300_000);
        assert_eq!(bucket_width_ms(0, 1_500, 10, 1_000), 1_000);
        assert_eq!(bucket_width_ms(0, 600_000, 0, 1_000), 600_000);
        assert_eq!(offline_gap_units(1_000, 60_000), 60);
        assert_eq!(offline_gap_units(1_000, 105_500), 106); // rounded up: never shorter
        assert_eq!(offline_gap_units(60_000, 105_000), 3); // OpenSky: never under 3 polls' worth
        assert_eq!(offline_gap_units(60_000, 270_000), 5);
        assert_eq!(histogram_layout(1.0, 1.0, 24, 1.0), (1.0, 2));
        assert_eq!(histogram_layout(0.0, 0.0, 24, 1.0), (1.0, 1));
    }
}
