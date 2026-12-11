//! Ships: AIS position reports (`ais_positions`) and what is known about each
//! vessel (`ais_vessels`).
//!
//! Observed tables, written by a recorder (the data server, or an embedded
//! desktop) from the AIS connector's MQTT topic, and read through views in
//! remote mode. Kept apart from the aircraft tables.
//!
//! Positions go in with an Appender (one batch per flush, no per-row
//! statement). Vessels are upserted with `COALESCE` so a message carrying only
//! some static fields never erases the others.

use super::StorageHandle;
use crate::error::StorageError;
use crate::types::{AisPositionRow, AisVesselRow};
use duckdb::params;

const POSITION_COLUMNS: &str = "timestamp_ms, receiver_id, mmsi, vessel_class, msg_type, \
     latitude, longitude, sog_kn, cog_deg, heading_deg, nav_status, rot_deg_min";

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
            vessel_class: "A".into(),
            msg_type: 1,
            latitude: lat,
            longitude: -3.0,
            sog_kn: Some(12.0),
            cog_deg: Some(90.0),
            heading_deg: None,
            nav_status: Some(0),
            rot_deg_min: None,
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
            (row.mmsi, row.vessel_class.as_str(), row.nav_status),
            (477_553_000, "A", Some(5))
        );
        let v = AisVesselRow::from_position(p, 42);
        assert_eq!(v.vessel_class.as_deref(), Some("A"));
        assert_eq!(v.name, None);

        let mut no_fix = p.clone();
        no_fix.latitude = None;
        assert!(AisPositionRow::from_report(&no_fix, 42, None).is_none());
    }

    #[tokio::test]
    async fn prune_removes_old_positions_and_keeps_vessels() {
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
        s.prune_sync(10_000).unwrap();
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
