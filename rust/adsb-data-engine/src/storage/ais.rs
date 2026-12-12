//! Ships: AIS position reports (`ais_positions`, SAR aircraft included), what
//! is known about each vessel (`ais_vessels`), fixed stations
//! (`ais_stations`: base stations and aids to navigation) and the text,
//! binary and link-management messages (`ais_messages`).
//!
//! Observed tables, written by a recorder (the data server, or an embedded
//! desktop) from the AIS connector's MQTT topic, and read through views in
//! remote mode. Kept apart from the aircraft tables.
//!
//! Positions and messages go in with an Appender (one batch per flush, no
//! per-row statement). Vessels and stations are upserted with `COALESCE` so a
//! message carrying only some fields never erases the others.

use super::StorageHandle;
use crate::error::StorageError;
use crate::types::{AisMessageRow, AisPositionRow, AisStationRow, AisVesselRow};
use duckdb::params;

const POSITION_COLUMNS: &str = "timestamp_ms, receiver_id, mmsi, vessel_class, msg_type, \
     latitude, longitude, sog_kn, cog_deg, heading_deg, nav_status, rot_deg_min, altitude_m";

const STATION_COLUMNS: &str = "mmsi, kind, name, aid_type, latitude, longitude, virtual_aid, \
     off_position, epfd, length_m, beam_m, last_utc_ms, receiver_id, first_seen_ms, last_seen_ms";

const MESSAGE_COLUMNS: &str = "timestamp_ms, receiver_id, msg_type, mmsi, dest_mmsi, dac, fi, \
     text, payload_hex, details_json";

const VESSEL_COLUMNS: &str = "mmsi, vessel_class, name, callsign, imo, ship_type, length_m, \
     beam_m, draught_m, destination, eta, first_seen_ms, last_seen_ms";

fn position_from_row(row: &duckdb::Row<'_>) -> duckdb::Result<AisPositionRow> {
    Ok(AisPositionRow {
        timestamp_ms: row.get(0)?,
        receiver_id: row.get(1)?,
        mmsi: row.get(2)?,
        vessel_class: row.get(3)?,
        msg_type: row.get(4)?,
        latitude: row.get(5)?,
        longitude: row.get(6)?,
        sog_kn: row.get(7)?,
        cog_deg: row.get(8)?,
        heading_deg: row.get(9)?,
        nav_status: row.get(10)?,
        rot_deg_min: row.get(11)?,
        altitude_m: row.get(12)?,
    })
}

fn station_from_row(row: &duckdb::Row<'_>) -> duckdb::Result<AisStationRow> {
    Ok(AisStationRow {
        mmsi: row.get(0)?,
        kind: row.get(1)?,
        name: row.get(2)?,
        aid_type: row.get(3)?,
        latitude: row.get(4)?,
        longitude: row.get(5)?,
        virtual_aid: row.get(6)?,
        off_position: row.get(7)?,
        epfd: row.get(8)?,
        length_m: row.get(9)?,
        beam_m: row.get(10)?,
        last_utc_ms: row.get(11)?,
        receiver_id: row.get(12)?,
        first_seen_ms: row.get(13)?,
        last_seen_ms: row.get(14)?,
    })
}

fn message_from_row(row: &duckdb::Row<'_>) -> duckdb::Result<AisMessageRow> {
    Ok(AisMessageRow {
        timestamp_ms: row.get(0)?,
        receiver_id: row.get(1)?,
        msg_type: row.get(2)?,
        mmsi: row.get(3)?,
        dest_mmsi: row.get(4)?,
        dac: row.get(5)?,
        fi: row.get(6)?,
        text: row.get(7)?,
        payload_hex: row.get(8)?,
        details_json: row.get(9)?,
    })
}

fn vessel_from_row(row: &duckdb::Row<'_>) -> duckdb::Result<AisVesselRow> {
    Ok(AisVesselRow {
        mmsi: row.get(0)?,
        vessel_class: row.get(1)?,
        name: row.get(2)?,
        callsign: row.get(3)?,
        imo: row.get(4)?,
        ship_type: row.get(5)?,
        length_m: row.get(6)?,
        beam_m: row.get(7)?,
        draught_m: row.get(8)?,
        destination: row.get(9)?,
        eta: row.get(10)?,
        first_seen_ms: row.get(11)?,
        last_seen_ms: row.get(12)?,
    })
}

/// Folds rows for the same MMSI into one, in order, so an upsert batch has
/// one row per vessel.
pub fn merge_vessel_rows(rows: impl IntoIterator<Item = AisVesselRow>) -> Vec<AisVesselRow> {
    let mut by_mmsi: std::collections::BTreeMap<i64, AisVesselRow> = Default::default();
    for r in rows {
        match by_mmsi.get_mut(&r.mmsi) {
            Some(held) => held.merge(&r),
            None => {
                by_mmsi.insert(r.mmsi, r);
            }
        }
    }
    by_mmsi.into_values().collect()
}

/// The indexes on `ais_positions`, which DuckDB requires gone before the
/// table can be altered.
const AIS_POSITION_INDEXES: &str = "\
    CREATE INDEX IF NOT EXISTS idx_ais_positions_mmsi_time ON ais_positions (mmsi, timestamp_ms); \
    CREATE INDEX IF NOT EXISTS idx_ais_positions_time ON ais_positions (timestamp_ms);";

/// Brings an `ais_positions` written by an older version up to date. DuckDB
/// refuses to alter a table that has indexes ("entries that depend on it"),
/// so a needed change drops them, alters, and rebuilds them; a current table
/// is left alone, without rebuilding anything.
///
/// - `vessel_class` loses NOT NULL: a long-range report (type 27) does not
///   say whether the sender is Class A or B.
/// - `altitude_m` is added, for SAR aircraft (type 9).
pub(super) fn migrate_ais_positions(conn: &duckdb::Connection) -> Result<(), StorageError> {
    let (class_not_null, has_altitude): (bool, bool) = conn.query_row(
        "SELECT \
           count(*) FILTER (WHERE column_name = 'vessel_class' AND is_nullable = 'NO') > 0, \
           count(*) FILTER (WHERE column_name = 'altitude_m') > 0 \
         FROM information_schema.columns WHERE table_name = 'ais_positions'",
        [],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )?;
    if !class_not_null && has_altitude {
        return Ok(());
    }
    let mut alter = String::new();
    if class_not_null {
        alter.push_str("ALTER TABLE ais_positions ALTER COLUMN vessel_class DROP NOT NULL; ");
    }
    if !has_altitude {
        alter.push_str("ALTER TABLE ais_positions ADD COLUMN altitude_m INTEGER; ");
    }
    conn.execute_batch(&format!(
        "BEGIN; \
         DROP INDEX IF EXISTS idx_ais_positions_mmsi_time; \
         DROP INDEX IF EXISTS idx_ais_positions_time; \
         {alter} \
         {AIS_POSITION_INDEXES} \
         COMMIT;"
    ))?;
    Ok(())
}

/// Folds reports of the same station into one row per MMSI.
pub fn merge_station_rows(rows: impl IntoIterator<Item = AisStationRow>) -> Vec<AisStationRow> {
    let mut by_mmsi: std::collections::BTreeMap<i64, AisStationRow> = Default::default();
    for r in rows {
        match by_mmsi.get_mut(&r.mmsi) {
            Some(held) => held.merge(&r),
            None => {
                by_mmsi.insert(r.mmsi, r);
            }
        }
    }
    by_mmsi.into_values().collect()
}

macro_rules! blocking {
    ($src:expr => $handle:ident, $call:expr) => {{
        let $handle = $src.clone();
        tokio::task::spawn_blocking(move || $call)
            .await
            .map_err(|e| StorageError::Query(format!("Task join error: {e}")))?
    }};
}

impl StorageHandle {
    fn ais_lock(&self) -> Result<std::sync::MutexGuard<'_, super::Storage>, StorageError> {
        self.inner
            .lock()
            .map_err(|e| StorageError::Query(format!("Lock poisoned: {e}")))
    }

    /// Appends position reports. Returns how many.
    pub fn insert_ais_positions_sync(
        &self,
        rows: &[AisPositionRow],
    ) -> Result<usize, StorageError> {
        if rows.is_empty() {
            return Ok(0);
        }
        let storage = self.ais_lock()?;
        let mut appender = storage.conn.appender("ais_positions")?;
        for r in rows {
            appender.append_row(params![
                r.timestamp_ms,
                r.receiver_id,
                r.mmsi,
                r.vessel_class,
                r.msg_type,
                r.latitude,
                r.longitude,
                r.sog_kn,
                r.cog_deg,
                r.heading_deg,
                r.nav_status,
                r.rot_deg_min,
                r.altitude_m,
            ])?;
        }
        appender.flush()?;
        Ok(rows.len())
    }

    /// Inserts or updates vessels: known fields overwrite, unknown (`None`)
    /// ones keep what is stored, first/last seen widen. Rows for one MMSI
    /// should be merged first ([`merge_vessel_rows`]).
    pub fn upsert_ais_vessels_sync(&self, rows: &[AisVesselRow]) -> Result<usize, StorageError> {
        if rows.is_empty() {
            return Ok(0);
        }
        let mut storage = self.ais_lock()?;
        let tx = storage.conn.transaction()?;
        {
            let mut stmt = tx.prepare(&format!(
                "INSERT INTO ais_vessels ({VESSEL_COLUMNS}) \
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) \
                 ON CONFLICT (mmsi) DO UPDATE SET \
                   vessel_class = COALESCE(excluded.vessel_class, ais_vessels.vessel_class), \
                   name = COALESCE(excluded.name, ais_vessels.name), \
                   callsign = COALESCE(excluded.callsign, ais_vessels.callsign), \
                   imo = COALESCE(excluded.imo, ais_vessels.imo), \
                   ship_type = COALESCE(excluded.ship_type, ais_vessels.ship_type), \
                   length_m = COALESCE(excluded.length_m, ais_vessels.length_m), \
                   beam_m = COALESCE(excluded.beam_m, ais_vessels.beam_m), \
                   draught_m = COALESCE(excluded.draught_m, ais_vessels.draught_m), \
                   destination = COALESCE(excluded.destination, ais_vessels.destination), \
                   eta = COALESCE(excluded.eta, ais_vessels.eta), \
                   first_seen_ms = LEAST(excluded.first_seen_ms, ais_vessels.first_seen_ms), \
                   last_seen_ms = GREATEST(excluded.last_seen_ms, ais_vessels.last_seen_ms)"
            ))?;
            for r in rows {
                stmt.execute(params![
                    r.mmsi,
                    r.vessel_class,
                    r.name,
                    r.callsign,
                    r.imo,
                    r.ship_type,
                    r.length_m,
                    r.beam_m,
                    r.draught_m,
                    r.destination,
                    r.eta,
                    r.first_seen_ms,
                    r.last_seen_ms,
                ])?;
            }
        }
        tx.commit()?;
        Ok(rows.len())
    }

    /// Appends text, binary and link-management messages. Returns how many.
    pub fn insert_ais_messages_sync(&self, rows: &[AisMessageRow]) -> Result<usize, StorageError> {
        if rows.is_empty() {
            return Ok(0);
        }
        let storage = self.ais_lock()?;
        let mut appender = storage.conn.appender("ais_messages")?;
        for r in rows {
            appender.append_row(params![
                r.timestamp_ms,
                r.receiver_id,
                r.msg_type,
                r.mmsi,
                r.dest_mmsi,
                r.dac,
                r.fi,
                r.text,
                r.payload_hex,
                r.details_json,
            ])?;
        }
        appender.flush()?;
        Ok(rows.len())
    }

    /// Inserts or updates stations like vessels: known fields overwrite,
    /// unknown ones keep what is stored. Merge rows per MMSI first
    /// ([`merge_station_rows`]).
    pub fn upsert_ais_stations_sync(&self, rows: &[AisStationRow]) -> Result<usize, StorageError> {
        if rows.is_empty() {
            return Ok(0);
        }
        let mut storage = self.ais_lock()?;
        let tx = storage.conn.transaction()?;
        {
            let mut stmt = tx.prepare(&format!(
                "INSERT INTO ais_stations ({STATION_COLUMNS}) \
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) \
                 ON CONFLICT (mmsi) DO UPDATE SET \
                   kind = excluded.kind, \
                   name = COALESCE(excluded.name, ais_stations.name), \
                   aid_type = COALESCE(excluded.aid_type, ais_stations.aid_type), \
                   latitude = COALESCE(excluded.latitude, ais_stations.latitude), \
                   longitude = COALESCE(excluded.longitude, ais_stations.longitude), \
                   virtual_aid = COALESCE(excluded.virtual_aid, ais_stations.virtual_aid), \
                   off_position = COALESCE(excluded.off_position, ais_stations.off_position), \
                   epfd = COALESCE(excluded.epfd, ais_stations.epfd), \
                   length_m = COALESCE(excluded.length_m, ais_stations.length_m), \
                   beam_m = COALESCE(excluded.beam_m, ais_stations.beam_m), \
                   last_utc_ms = COALESCE(excluded.last_utc_ms, ais_stations.last_utc_ms), \
                   receiver_id = COALESCE(excluded.receiver_id, ais_stations.receiver_id), \
                   first_seen_ms = LEAST(excluded.first_seen_ms, ais_stations.first_seen_ms), \
                   last_seen_ms = GREATEST(excluded.last_seen_ms, ais_stations.last_seen_ms)"
            ))?;
            for r in rows {
                stmt.execute(params![
                    r.mmsi,
                    r.kind,
                    r.name,
                    r.aid_type,
                    r.latitude,
                    r.longitude,
                    r.virtual_aid,
                    r.off_position,
                    r.epfd,
                    r.length_m,
                    r.beam_m,
                    r.last_utc_ms,
                    r.receiver_id,
                    r.first_seen_ms,
                    r.last_seen_ms,
                ])?;
            }
        }
        tx.commit()?;
        Ok(rows.len())
    }

    /// Stations heard at some point in `[start_ms, end_ms]`, most recent
    /// first.
    pub fn query_ais_stations_sync(
        &self,
        start_ms: i64,
        end_ms: i64,
    ) -> Result<Vec<AisStationRow>, StorageError> {
        let storage = self.ais_lock()?;
        let mut stmt = storage.conn.prepare(&format!(
            "SELECT {STATION_COLUMNS} FROM ais_stations \
             WHERE last_seen_ms >= ? AND first_seen_ms <= ? \
             ORDER BY last_seen_ms DESC"
        ))?;
        let rows = stmt
            .query_map(params![start_ms, end_ms], station_from_row)?
            .collect::<Result<Vec<_>, _>>()?;
        Ok(rows)
    }

    /// Messages in `[start_ms, end_ms]`, newest first, optionally of some
    /// types only, at most `limit`.
    pub fn query_ais_messages_sync(
        &self,
        start_ms: i64,
        end_ms: i64,
        types: Option<&[u8]>,
        limit: u32,
    ) -> Result<Vec<AisMessageRow>, StorageError> {
        let storage = self.ais_lock()?;
        let types_csv = types.map(|t| t.iter().map(u8::to_string).collect::<Vec<_>>().join(","));
        let mut stmt = storage.conn.prepare(&format!(
            "SELECT {MESSAGE_COLUMNS} FROM ais_messages \
             WHERE timestamp_ms BETWEEN ? AND ? \
               AND (?::TEXT IS NULL \
                    OR list_contains(string_split(?::TEXT, ','), msg_type::TEXT)) \
             ORDER BY timestamp_ms DESC LIMIT ?"
        ))?;
        let rows = stmt
            .query_map(
                params![start_ms, end_ms, types_csv, types_csv, limit as i64],
                message_from_row,
            )?
            .collect::<Result<Vec<_>, _>>()?;
        Ok(rows)
    }

    /// Position reports in `[start_ms, end_ms]`, grouped by MMSI and oldest
    /// first, optionally of one vessel, at most `limit` rows. What the
    /// Analysis AIS tab draws as tracks.
    pub fn query_ais_tracks_sync(
        &self,
        start_ms: i64,
        end_ms: i64,
        mmsi: Option<i64>,
        limit: u32,
    ) -> Result<Vec<AisPositionRow>, StorageError> {
        let storage = self.ais_lock()?;
        let mut stmt = storage.conn.prepare(&format!(
            "SELECT {POSITION_COLUMNS} FROM ais_positions \
             WHERE timestamp_ms BETWEEN ? AND ? AND (? IS NULL OR mmsi = ?) \
             ORDER BY mmsi, timestamp_ms LIMIT ?"
        ))?;
        let rows = stmt
            .query_map(
                params![start_ms, end_ms, mmsi, mmsi, limit as i64],
                position_from_row,
            )?
            .collect::<Result<Vec<_>, _>>()?;
        Ok(rows)
    }

    /// Each vessel's latest position at or after `since_ms`.
    pub fn query_ais_latest_sync(
        &self,
        since_ms: i64,
    ) -> Result<Vec<AisPositionRow>, StorageError> {
        let storage = self.ais_lock()?;
        let mut stmt = storage.conn.prepare(&format!(
            "SELECT {POSITION_COLUMNS} FROM ais_positions WHERE timestamp_ms >= ? \
             QUALIFY row_number() OVER (PARTITION BY mmsi ORDER BY timestamp_ms DESC) = 1 \
             ORDER BY mmsi"
        ))?;
        let rows = stmt
            .query_map(params![since_ms], position_from_row)?
            .collect::<Result<Vec<_>, _>>()?;
        Ok(rows)
    }

    /// Vessels seen at some point in `[start_ms, end_ms]`, most recent first.
    pub fn query_ais_vessels_sync(
        &self,
        start_ms: i64,
        end_ms: i64,
    ) -> Result<Vec<AisVesselRow>, StorageError> {
        let storage = self.ais_lock()?;
        let mut stmt = storage.conn.prepare(&format!(
            "SELECT {VESSEL_COLUMNS} FROM ais_vessels \
             WHERE last_seen_ms >= ? AND first_seen_ms <= ? \
             ORDER BY last_seen_ms DESC"
        ))?;
        let rows = stmt
            .query_map(params![start_ms, end_ms], vessel_from_row)?
            .collect::<Result<Vec<_>, _>>()?;
        Ok(rows)
    }

    /// Appends position reports (async via spawn_blocking).
    pub async fn insert_ais_positions(
        &self,
        rows: Vec<AisPositionRow>,
    ) -> Result<usize, StorageError> {
        blocking!(self => handle, handle.insert_ais_positions_sync(&rows))
    }

    /// Upserts vessels (async via spawn_blocking).
    pub async fn upsert_ais_vessels(&self, rows: Vec<AisVesselRow>) -> Result<usize, StorageError> {
        blocking!(self => handle, handle.upsert_ais_vessels_sync(&rows))
    }

    /// Tracks in a range (async via spawn_blocking).
    pub async fn query_ais_tracks(
        &self,
        start_ms: i64,
        end_ms: i64,
        mmsi: Option<i64>,
        limit: u32,
    ) -> Result<Vec<AisPositionRow>, StorageError> {
        blocking!(self => handle,
            handle.query_ais_tracks_sync(start_ms, end_ms, mmsi, limit)
        )
    }

    /// Latest position per vessel (async via spawn_blocking).
    pub async fn query_ais_latest(
        &self,
        since_ms: i64,
    ) -> Result<Vec<AisPositionRow>, StorageError> {
        blocking!(self => handle, handle.query_ais_latest_sync(since_ms))
    }

    /// Appends messages (async via spawn_blocking).
    pub async fn insert_ais_messages(
        &self,
        rows: Vec<AisMessageRow>,
    ) -> Result<usize, StorageError> {
        blocking!(self => handle, handle.insert_ais_messages_sync(&rows))
    }

    /// Upserts stations (async via spawn_blocking).
    pub async fn upsert_ais_stations(
        &self,
        rows: Vec<AisStationRow>,
    ) -> Result<usize, StorageError> {
        blocking!(self => handle, handle.upsert_ais_stations_sync(&rows))
    }

    /// Stations heard in a range (async via spawn_blocking).
    pub async fn query_ais_stations(
        &self,
        start_ms: i64,
        end_ms: i64,
    ) -> Result<Vec<AisStationRow>, StorageError> {
        blocking!(self => handle, handle.query_ais_stations_sync(start_ms, end_ms))
    }

    /// Messages in a range (async via spawn_blocking).
    pub async fn query_ais_messages(
        &self,
        start_ms: i64,
        end_ms: i64,
        types: Option<Vec<u8>>,
        limit: u32,
    ) -> Result<Vec<AisMessageRow>, StorageError> {
        blocking!(self => handle,
            handle.query_ais_messages_sync(start_ms, end_ms, types.as_deref(), limit)
        )
    }

    /// Vessels seen in a range (async via spawn_blocking).
    pub async fn query_ais_vessels(
        &self,
        start_ms: i64,
        end_ms: i64,
    ) -> Result<Vec<AisVesselRow>, StorageError> {
        blocking!(self => handle, handle.query_ais_vessels_sync(start_ms, end_ms))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::types::StorageConfig;

    fn storage() -> StorageHandle {
        StorageHandle::open(StorageConfig::default()).unwrap()
    }

    fn pos(mmsi: i64, ts: i64, lat: f64) -> AisPositionRow {
        AisPositionRow {
            timestamp_ms: ts,
            receiver_id: Some("rx".into()),
            mmsi,
            vessel_class: Some("A".into()),
            msg_type: 1,
            latitude: lat,
            longitude: -3.0,
            sog_kn: Some(12.0),
            cog_deg: Some(90.0),
            heading_deg: None,
            nav_status: Some(0),
            rot_deg_min: None,
            altitude_m: None,
        }
    }

    #[test]
    fn positions_round_trip_and_tracks_group_by_vessel() {
        let s = storage();
        let rows = vec![
            pos(2, 2_000, 46.2),
            pos(1, 3_000, 46.13),
            pos(1, 1_000, 46.11),
        ];
        assert_eq!(s.insert_ais_positions_sync(&rows).unwrap(), 3);

        let all = s.query_ais_tracks_sync(0, 10_000, None, 100).unwrap();
        let order: Vec<(i64, i64)> = all.iter().map(|r| (r.mmsi, r.timestamp_ms)).collect();
        assert_eq!(order, vec![(1, 1_000), (1, 3_000), (2, 2_000)]);
        assert_eq!(all[0], rows[2]);

        let one = s.query_ais_tracks_sync(0, 10_000, Some(2), 100).unwrap();
        assert_eq!(one.len(), 1);
        assert!(
            s.query_ais_tracks_sync(5_000, 10_000, None, 100)
                .unwrap()
                .is_empty()
        );
        assert_eq!(
            s.query_ais_tracks_sync(0, 10_000, None, 2).unwrap().len(),
            2
        );
    }

    #[test]
    fn latest_is_one_row_per_vessel() {
        let s = storage();
        s.insert_ais_positions_sync(&[pos(1, 1_000, 46.1), pos(1, 2_000, 46.2), pos(2, 500, 46.3)])
            .unwrap();
        let latest = s.query_ais_latest_sync(0).unwrap();
        assert_eq!(latest.len(), 2);
        assert_eq!(latest[0].timestamp_ms, 2_000);
        assert_eq!(s.query_ais_latest_sync(1_500).unwrap().len(), 1);
    }

    #[test]
    fn vessel_upsert_keeps_fields_a_later_message_does_not_carry() {
        // The bug this guards: a full-row update wiping omitted fields.
        let s = storage();
        let part_a = AisVesselRow {
            mmsi: 7,
            vessel_class: Some("B".into()),
            name: Some("SIM VOILIER".into()),
            first_seen_ms: 1_000,
            last_seen_ms: 1_000,
            ..AisVesselRow::default()
        };
        let part_b = AisVesselRow {
            mmsi: 7,
            callsign: Some("FSIM4".into()),
            ship_type: Some(36),
            first_seen_ms: 2_000,
            last_seen_ms: 2_000,
            ..AisVesselRow::default()
        };
        let sighting = AisVesselRow {
            mmsi: 7,
            first_seen_ms: 500,
            last_seen_ms: 9_000,
            ..AisVesselRow::default()
        };
        s.upsert_ais_vessels_sync(&[part_a]).unwrap();
        s.upsert_ais_vessels_sync(&[part_b]).unwrap();
        s.upsert_ais_vessels_sync(&[sighting]).unwrap();

        let v = s.query_ais_vessels_sync(0, 10_000).unwrap();
        assert_eq!(v.len(), 1);
        assert_eq!(v[0].name.as_deref(), Some("SIM VOILIER"));
        assert_eq!(v[0].callsign.as_deref(), Some("FSIM4"));
        assert_eq!(v[0].ship_type, Some(36));
        assert_eq!(v[0].vessel_class.as_deref(), Some("B"));
        assert_eq!((v[0].first_seen_ms, v[0].last_seen_ms), (500, 9_000));
        assert!(s.query_ais_vessels_sync(10_000, 20_000).unwrap().is_empty());
    }

    #[test]
    fn merge_folds_one_row_per_mmsi() {
        let rows = merge_vessel_rows([
            AisVesselRow {
                mmsi: 1,
                name: Some("A".into()),
                first_seen_ms: 5,
                last_seen_ms: 5,
                ..Default::default()
            },
            AisVesselRow {
                mmsi: 2,
                first_seen_ms: 1,
                last_seen_ms: 1,
                ..Default::default()
            },
            AisVesselRow {
                mmsi: 1,
                callsign: Some("C".into()),
                first_seen_ms: 9,
                last_seen_ms: 9,
                ..Default::default()
            },
        ]);
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0].name.as_deref(), Some("A"));
        assert_eq!(rows[0].callsign.as_deref(), Some("C"));
        assert_eq!((rows[0].first_seen_ms, rows[0].last_seen_ms), (5, 9));
    }

    #[test]
    fn rows_are_built_from_decoded_messages() {
        use crate::ais_parser::{AisAssembler, AisMessage};
        let mut a = AisAssembler::default();
        let msgs = a
            .push("rx", "!AIVDM,1,1,,B,177KQJ5000G?tO`K>RA1wUbN0TKH,0*5C", 0)
            .unwrap();
        let AisMessage::Position(p) = &msgs[0] else {
            panic!()
        };
        let row = AisPositionRow::from_report(p, 42, Some("rx")).unwrap();
        assert_eq!(
            (row.mmsi, row.vessel_class.as_deref(), row.nav_status),
            (477_553_000, Some("A"), Some(5))
        );
        let v = AisVesselRow::from_position(p, 42);
        assert_eq!(v.vessel_class.as_deref(), Some("A"));
        assert_eq!(v.name, None);

        let mut no_fix = p.clone();
        no_fix.latitude = None;
        assert!(AisPositionRow::from_report(&no_fix, 42, None).is_none());
    }

    #[test]
    fn a_position_without_a_class_is_stored_in_an_old_or_reopened_file() {
        // Files written before type 27 have vessel_class NOT NULL; opening
        // drops the constraint, and opening again is harmless.
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("old.db");
        {
            let conn = duckdb::Connection::open(&path).unwrap();
            conn.execute_batch(
                "CREATE TABLE ais_positions (timestamp_ms BIGINT NOT NULL, receiver_id TEXT, \
                 mmsi BIGINT NOT NULL, vessel_class TEXT NOT NULL, msg_type INTEGER NOT NULL, \
                 latitude DOUBLE NOT NULL, longitude DOUBLE NOT NULL, sog_kn DOUBLE, \
                 cog_deg DOUBLE, heading_deg INTEGER, nav_status INTEGER, rot_deg_min DOUBLE); \
                 CREATE INDEX idx_ais_positions_time ON ais_positions (timestamp_ms); \
                 INSERT INTO ais_positions VALUES \
                   (500, 'rx', 8, 'A', 1, 46.0, -3.0, NULL, NULL, NULL, NULL, NULL);",
            )
            .unwrap();
        }
        let config = || StorageConfig {
            db_path: Some(path.clone()),
            ..StorageConfig::default()
        };
        drop(StorageHandle::open(config()).unwrap());
        let s = StorageHandle::open(config()).unwrap();
        let mut long_range = pos(9, 1_000, 46.0);
        long_range.vessel_class = None;
        long_range.msg_type = 27;
        let mut sar = pos(111_227_001, 1_500, 46.5);
        sar.vessel_class = Some("SAR".into());
        sar.msg_type = 9;
        sar.altitude_m = Some(300);
        s.insert_ais_positions_sync(&[long_range.clone(), sar.clone()])
            .unwrap();
        let rows = s.query_ais_tracks_sync(0, 2_000, None, 10).unwrap();
        // The row written before the migration reads back with no altitude.
        assert_eq!(rows[0].mmsi, 8);
        assert_eq!(rows[0].altitude_m, None);
        assert_eq!(&rows[1..], &[long_range, sar][..]);
    }

    fn station(mmsi: i64, ts: i64) -> AisStationRow {
        AisStationRow {
            mmsi,
            kind: "aton".into(),
            first_seen_ms: ts,
            last_seen_ms: ts,
            ..AisStationRow::default()
        }
    }

    #[test]
    fn station_upsert_keeps_fields_a_later_report_does_not_carry() {
        let s = storage();
        let first = AisStationRow {
            name: Some("SIM CARDINAL N".into()),
            aid_type: Some(20),
            latitude: Some(47.1),
            longitude: Some(-2.4),
            virtual_aid: Some(true),
            ..station(992_271_001, 1_000)
        };
        let later = AisStationRow {
            off_position: Some(true),
            receiver_id: Some("rx2".into()),
            ..station(992_271_001, 5_000)
        };
        s.upsert_ais_stations_sync(&[first]).unwrap();
        s.upsert_ais_stations_sync(&[later]).unwrap();
        let v = s.query_ais_stations_sync(0, 10_000).unwrap();
        assert_eq!(v.len(), 1);
        assert_eq!(v[0].name.as_deref(), Some("SIM CARDINAL N"));
        assert_eq!((v[0].aid_type, v[0].virtual_aid), (Some(20), Some(true)));
        assert_eq!((v[0].latitude, v[0].off_position), (Some(47.1), Some(true)));
        assert_eq!(v[0].receiver_id.as_deref(), Some("rx2"));
        assert_eq!((v[0].first_seen_ms, v[0].last_seen_ms), (1_000, 5_000));
        assert!(s.query_ais_stations_sync(6_000, 9_000).unwrap().is_empty());
    }

    #[test]
    fn merge_folds_one_station_row_per_mmsi() {
        let rows = merge_station_rows([
            AisStationRow {
                name: Some("A".into()),
                ..station(1, 5)
            },
            station(2, 1),
            AisStationRow {
                latitude: Some(46.0),
                ..station(1, 9)
            },
        ]);
        assert_eq!(rows.len(), 2);
        assert_eq!(
            (rows[0].name.as_deref(), rows[0].latitude),
            (Some("A"), Some(46.0))
        );
        assert_eq!((rows[0].first_seen_ms, rows[0].last_seen_ms), (5, 9));
    }

    fn message(ts: i64, msg_type: i32) -> AisMessageRow {
        AisMessageRow {
            timestamp_ms: ts,
            receiver_id: Some("rx".into()),
            msg_type,
            mmsi: 2_275_200,
            dest_mmsi: None,
            dac: None,
            fi: None,
            text: None,
            payload_hex: None,
            details_json: "{}".into(),
        }
    }

    #[test]
    fn messages_round_trip_newest_first_and_filter_by_type() {
        let s = storage();
        let text = AisMessageRow {
            text: Some("SECURITE".into()),
            ..message(2_000, 14)
        };
        let binary = AisMessageRow {
            dac: Some(1),
            fi: Some(31),
            payload_hex: Some("abc".into()),
            ..message(3_000, 8)
        };
        s.insert_ais_messages_sync(&[message(1_000, 7), text.clone(), binary.clone()])
            .unwrap();

        let all = s.query_ais_messages_sync(0, 10_000, None, 100).unwrap();
        let order: Vec<i32> = all.iter().map(|m| m.msg_type).collect();
        assert_eq!(order, vec![8, 14, 7]);
        assert_eq!(all[0], binary);

        let some = s
            .query_ais_messages_sync(0, 10_000, Some(&[14, 8]), 100)
            .unwrap();
        assert_eq!(some, vec![binary, text]);
        assert_eq!(
            s.query_ais_messages_sync(0, 10_000, None, 1).unwrap().len(),
            1
        );
        assert!(
            s.query_ais_messages_sync(0, 10_000, Some(&[]), 100)
                .unwrap()
                .is_empty()
        );
    }

    #[test]
    fn rows_come_from_every_decoded_kind() {
        use crate::ais_parser::{AisAssembler, AisMessage};
        let mut a = AisAssembler::default();
        let mut decode = |line: &str| a.push("rx", line, 0).unwrap().remove(0);

        let AisMessage::SarAircraft(sar) =
            decode("!AIVDM,1,1,,B,91b55wi;hbOS@OdQAC062Ch2089h,0*30")
        else {
            panic!()
        };
        let row = AisPositionRow::from_sar(&sar, 42, Some("rx")).unwrap();
        assert_eq!(
            (row.vessel_class.as_deref(), row.msg_type, row.altitude_m),
            (Some("SAR"), 9, Some(303))
        );
        assert_eq!(
            AisVesselRow::from_sar(&sar, 42).vessel_class.as_deref(),
            Some("SAR")
        );

        let AisMessage::BaseStation(b) = decode("!AIVDM,1,1,,A,403OviQuMGCqWrRO9>E6fE700@GO,0*4D")
        else {
            panic!()
        };
        let row = AisStationRow::from_base_station(&b, 42, Some("rx"));
        assert_eq!((row.kind.as_str(), row.epfd), ("base", Some(7)));
        assert_eq!(row.last_utc_ms, Some(1_179_172_659_000));

        let text = decode("!AIVDM,1,1,,A,>5?Per18=HB1U:1@E=B0m<L,2*51");
        let row = AisMessageRow::from_message(&text, 42, Some("rx")).unwrap();
        assert_eq!(
            (row.msg_type, row.text.as_deref()),
            (14, Some("RCVD YR TEST MSG"))
        );
        let details: serde_json::Value = serde_json::from_str(&row.details_json).unwrap();
        assert_eq!(details["text"], "RCVD YR TEST MSG");

        let inquiry = decode("!AIVDM,1,1,,B,:5MlU41GMK6@,0*6C");
        let row = AisMessageRow::from_message(&inquiry, 42, None).unwrap();
        assert_eq!((row.msg_type, row.dest_mmsi), (10, Some(366_832_740)));
        assert!(row.details_json.contains("\"kind\":\"utc_inquiry\""));

        let binary = decode("!AIVDM,1,1,,B,6B?n;be:cbapalgc;i6?Ow4,2*4A");
        let row = AisMessageRow::from_message(&binary, 42, None).unwrap();
        assert_eq!(
            (row.dac, row.fi, row.dest_mmsi),
            (Some(669), Some(11), Some(313_240_222))
        );

        // Positions and stations have their own tables.
        assert!(AisMessageRow::from_message(&AisMessage::BaseStation(b), 42, None).is_none());
    }

    #[tokio::test]
    async fn prune_removes_old_positions_and_messages_and_keeps_vessels_and_stations() {
        let s = storage();
        s.insert_ais_positions(vec![pos(1, 1_000, 46.1), pos(1, 50_000, 46.2)])
            .await
            .unwrap();
        s.upsert_ais_vessels(vec![AisVesselRow {
            mmsi: 1,
            first_seen_ms: 1_000,
            last_seen_ms: 50_000,
            ..Default::default()
        }])
        .await
        .unwrap();
        s.insert_ais_messages_sync(&[message(1_000, 14), message(50_000, 14)])
            .unwrap();
        s.upsert_ais_stations_sync(&[station(3, 1_000)]).unwrap();
        s.prune_sync(10_000).unwrap();
        assert_eq!(
            s.query_ais_messages_sync(0, 100_000, None, 10)
                .unwrap()
                .len(),
            1
        );
        assert_eq!(s.query_ais_stations_sync(0, 100_000).unwrap().len(), 1);
        assert_eq!(
            s.query_ais_tracks(0, 100_000, None, 10)
                .await
                .unwrap()
                .len(),
            1
        );
        assert_eq!(s.query_ais_vessels(0, 100_000).await.unwrap().len(), 1);
    }
}
