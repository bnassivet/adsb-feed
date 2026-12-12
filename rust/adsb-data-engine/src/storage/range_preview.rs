//! The DB History panel's Browse step: what a time range holds, counted
//! without computing anything from it. Load runs the analytics afterwards.
//!
//! **One table per statement.** In remote mode every observed table is a view
//! over the Quack-attached catalog, and a statement that scans two of them
//! fails with *"Multiple streaming scans"*. So each count is its own query,
//! never subqueries of one SELECT.
//!
//! **What a count costs.** `COUNT(*)` reads no values, so each statement
//! costs what its `WHERE` scans. DuckDB skips every row group whose min/max
//! (zone map) lies outside the range; the recorder appends in time order, so
//! that skips nearly all of them. The ART indexes (`idx_positions_ts`, ...)
//! play no part: DuckDB uses them for point lookups, never for ranges, so an
//! index is not the way to make these faster. A `col * 1000` bound is
//! rewritten to a plain column bound and prunes the same way. Measured
//! 2026-12-12 on 50 M rows: 0.4 ms time-ordered, 2.7 ms shuffled.

use super::StorageHandle;
use crate::error::StorageError;
use crate::types::RangePreview;

impl StorageHandle {
    /// Counts what `[start_ms, end_ms]` (epoch ms, inclusive) holds.
    ///
    /// OpenSky counts are tolerant, like `get_stats_sync`'s: a daemon older
    /// than OpenSky recording has neither table, and answers 0.
    pub fn get_range_preview_sync(
        &self,
        start_ms: i64,
        end_ms: i64,
    ) -> Result<RangePreview, StorageError> {
        let storage = self
            .inner
            .lock()
            .map_err(|e| StorageError::Query(format!("Lock poisoned: {e}")))?;
        let conn = &storage.conn;

        // The flight list's overlap rule (`get_flight_summary_sync`).
        let (flight_count, aircraft_count): (i64, i64) = conn.query_row(
            "SELECT COUNT(*), COUNT(DISTINCT hex_ident) FROM flights \
             WHERE last_seen_ms >= ? AND first_seen_ms <= ?",
            duckdb::params![start_ms, end_ms],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )?;
        let (position_count, first_ms, last_ms): (i64, Option<i64>, Option<i64>) = conn.query_row(
            "SELECT COUNT(*), MIN(timestamp_ms), MAX(timestamp_ms) FROM positions \
                 WHERE timestamp_ms >= ? AND timestamp_ms <= ?",
            duckdb::params![start_ms, end_ms],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )?;
        let raw_message_count: i64 = conn.query_row(
            "SELECT COUNT(*) FROM raw_messages WHERE timestamp_ms >= ? AND timestamp_ms <= ?",
            duckdb::params![start_ms, end_ms],
            |row| row.get(0),
        )?;
        // Same rules as `get_opensky_state_count_sync` and
        // `query_opensky_tracks_range_sync`.
        let opensky_state_count: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM opensky_states \
                 WHERE time_position_s * 1000 >= ? AND time_position_s * 1000 <= ?",
                duckdb::params![start_ms, end_ms],
                |row| row.get(0),
            )
            .unwrap_or(0);
        // SUM of an INTEGER is a HUGEINT in DuckDB: cast it back.
        let (opensky_track_count, opensky_track_position_count): (i64, i64) = conn
            .query_row(
                "SELECT COUNT(*), COALESCE(SUM(waypoint_count), 0)::BIGINT FROM opensky_tracks \
                 WHERE start_time_s * 1000 <= ? AND end_time_s * 1000 >= ?",
                duckdb::params![end_ms, start_ms],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .unwrap_or((0, 0));

        Ok(RangePreview {
            aircraft_count: aircraft_count as u64,
            flight_count: flight_count as u64,
            position_count: position_count as u64,
            raw_message_count: raw_message_count as u64,
            opensky_state_count: opensky_state_count as u64,
            opensky_track_count: opensky_track_count as u64,
            opensky_track_position_count: opensky_track_position_count as u64,
            first_ms,
            last_ms,
        })
    }

    /// [`Self::get_range_preview_sync`] off the async runtime.
    pub async fn get_range_preview(
        &self,
        start_ms: i64,
        end_ms: i64,
    ) -> Result<RangePreview, StorageError> {
        let handle = self.clone();
        tokio::task::spawn_blocking(move || handle.get_range_preview_sync(start_ms, end_ms))
            .await
            .map_err(|e| StorageError::Query(format!("Task join error: {e}")))?
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::types::{FlightSummaryQuery, OpenSkyStateRow, OpenSkyTrackRecord, StorageConfig};
    use duckdb::params;

    fn storage() -> StorageHandle {
        StorageHandle::open(StorageConfig::default()).unwrap()
    }

    /// One position row. Flights are inserted separately, so each test sets
    /// exactly the flight spans it means.
    fn position(s: &StorageHandle, hex: &str, ts_ms: i64) {
        let storage = s.inner.lock().unwrap();
        storage
            .conn
            .execute(
                "INSERT INTO positions (hex_ident, latitude, longitude, timestamp_ms, source_id)
                 VALUES (?, 47.0, -1.5, ?, 'test')",
                params![hex, ts_ms],
            )
            .unwrap();
    }

    fn flight(s: &StorageHandle, hex: &str, num: i32, first: i64, last: i64) {
        let storage = s.inner.lock().unwrap();
        storage
            .conn
            .execute(
                "INSERT INTO flights (hex_ident, flight_num, flight_id, position_count, first_seen_ms, last_seen_ms)
                 VALUES (?, ?, ?, 2, ?, ?)",
                params![hex, num, format!("{hex}_{num}"), first, last],
            )
            .unwrap();
    }

    fn raw(s: &StorageHandle, ts_ms: i64) {
        let storage = s.inner.lock().unwrap();
        storage
            .conn
            .execute(
                "INSERT INTO raw_messages (hex_ident, msg_type, raw_message, timestamp_ms, source_id)
                 VALUES ('ABC123', 'MSG,3', 'MSG,3', ?, 'test')",
                params![ts_ms],
            )
            .unwrap();
    }

    fn state(icao: &str, t_s: i64) -> OpenSkyStateRow {
        OpenSkyStateRow {
            icao24: icao.into(),
            time_position_s: t_s,
            fetched_ms: t_s * 1_000,
            data_time_s: t_s,
            callsign: None,
            latitude: 47.0,
            longitude: -2.0,
            altitude_ft: None,
            ground_speed_kt: None,
            track_deg: None,
            vertical_rate_fpm: None,
            on_ground: None,
            matched: "icao24".into(),
        }
    }

    fn track(icao: &str, start_s: i64, end_s: i64) -> OpenSkyTrackRecord {
        track_with(icao, start_s, end_s, 2)
    }

    fn track_with(icao: &str, start_s: i64, end_s: i64, waypoints: i32) -> OpenSkyTrackRecord {
        OpenSkyTrackRecord {
            icao24: icao.into(),
            callsign: None,
            start_time_s: start_s,
            end_time_s: end_s,
            fetched_ms: end_s * 1_000,
            waypoint_count: waypoints,
            path_json: format!("[{{\"time\":{start_s}}},{{\"time\":{end_s}}}]"),
        }
    }

    #[test]
    fn counts_what_the_range_holds() {
        let s = storage();
        // Window: 100_000 ..= 200_000 ms.
        position(&s, "AAA111", 50_000); // before
        position(&s, "AAA111", 120_000);
        position(&s, "BBB222", 150_000);
        position(&s, "BBB222", 200_000); // inclusive end
        position(&s, "CCC333", 250_000); // after
        flight(&s, "AAA111", 0, 50_000, 120_000); // overlaps the start
        flight(&s, "BBB222", 0, 150_000, 200_000);
        flight(&s, "BBB222", 1, 190_000, 300_000); // overlaps the end
        flight(&s, "CCC333", 0, 250_000, 260_000); // outside
        raw(&s, 99_999);
        raw(&s, 100_000);
        raw(&s, 180_000);
        s.insert_opensky_states_sync(&[state("3c6444", 110), state("3c6444", 400)])
            .unwrap();
        s.upsert_opensky_track_sync(&track_with("3c6444", 90, 130, 17))
            .unwrap();
        // Outside the window: neither counted nor summed.
        s.upsert_opensky_track_sync(&track_with("39de4f", 500, 600, 40))
            .unwrap();

        let p = s.get_range_preview_sync(100_000, 200_000).unwrap();
        assert_eq!(
            p,
            RangePreview {
                aircraft_count: 2,
                flight_count: 3,
                position_count: 3,
                raw_message_count: 2,
                opensky_state_count: 1,
                opensky_track_count: 1,
                opensky_track_position_count: 17,
                first_ms: Some(120_000),
                last_ms: Some(200_000),
            }
        );
    }

    #[test]
    fn its_flight_count_is_the_flight_list_s_length() {
        let s = storage();
        flight(&s, "AAA111", 0, 0, 10_000);
        flight(&s, "AAA111", 1, 20_000, 30_000);
        flight(&s, "BBB222", 0, 25_000, 90_000);
        let list = s
            .get_flight_summary_sync(&FlightSummaryQuery {
                start_ms: Some(5_000),
                end_ms: Some(26_000),
            })
            .unwrap();
        let p = s.get_range_preview_sync(5_000, 26_000).unwrap();
        assert_eq!(p.flight_count as usize, list.len());
        assert_eq!(p.aircraft_count, 2);
    }

    #[test]
    fn an_empty_range_is_all_zero_with_no_bounds() {
        let s = storage();
        position(&s, "AAA111", 1_000);
        assert_eq!(
            s.get_range_preview_sync(5_000, 6_000).unwrap(),
            RangePreview::default()
        );
    }
}
