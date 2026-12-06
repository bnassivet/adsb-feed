//! The SQL workbook's own tables: the history of finished jobs and the
//! saved (named) queries.
//!
//! Both are authored tables, local in every mode: in remote mode they live in
//! `adsb_local.db`, never on the recorder.

use super::{Storage, StorageHandle};
use crate::error::StorageError;
use crate::types::{SavedSqlQuery, SqlHistoryEntry, UpsertSavedSqlQuery};
use duckdb::params;

/// History rows kept; older ones are deleted as new ones arrive.
pub const SQL_HISTORY_KEPT: usize = 1000;

pub(super) const SCHEMA_SQL_WORKBOOK: &str = r#"
    CREATE TABLE IF NOT EXISTS sql_query_history (
        id              TEXT    PRIMARY KEY,
        session_title   TEXT    NOT NULL,
        sql             TEXT    NOT NULL,
        kind            TEXT    NOT NULL,
        execution       TEXT    NOT NULL,
        state           TEXT    NOT NULL,
        submitted_at_ms BIGINT  NOT NULL,
        queue_ms        BIGINT,
        exec_ms         BIGINT,
        row_count       BIGINT,
        truncated       BOOLEAN NOT NULL DEFAULT false,
        error           TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_sql_history_submitted ON sql_query_history (submitted_at_ms);

    CREATE TABLE IF NOT EXISTS sql_saved_queries (
        id            TEXT   PRIMARY KEY,
        name          TEXT   NOT NULL,
        sql           TEXT   NOT NULL,
        created_at_ms BIGINT NOT NULL,
        updated_at_ms BIGINT NOT NULL
    );
"#;

const HISTORY_COLUMNS: &str = "id, session_title, sql, kind, execution, state, submitted_at_ms, \
                               queue_ms, exec_ms, row_count, truncated, error";

impl StorageHandle {
    fn lock_storage(&self) -> Result<std::sync::MutexGuard<'_, Storage>, StorageError> {
        self.inner
            .lock()
            .map_err(|e| StorageError::Query(format!("Lock poisoned: {e}")))
    }

    /// Records a finished job, keeping the newest [`SQL_HISTORY_KEPT`] rows.
    /// Recording the same job again replaces its row.
    pub fn record_sql_history_sync(&self, entry: &SqlHistoryEntry) -> Result<(), StorageError> {
        self.record_sql_history_keeping(entry, SQL_HISTORY_KEPT)
    }

    fn record_sql_history_keeping(
        &self,
        entry: &SqlHistoryEntry,
        keep: usize,
    ) -> Result<(), StorageError> {
        let storage = self.lock_storage()?;
        storage.conn.execute(
            &format!(
                "INSERT OR REPLACE INTO sql_query_history ({HISTORY_COLUMNS})
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
            ),
            params![
                entry.id,
                entry.session_title,
                entry.sql,
                entry.kind,
                entry.execution,
                entry.state,
                entry.submitted_at_ms,
                entry.queue_ms,
                entry.exec_ms,
                entry.row_count,
                entry.truncated,
                entry.error,
            ],
        )?;
        storage.conn.execute(
            "DELETE FROM sql_query_history WHERE id NOT IN (
                 SELECT id FROM sql_query_history
                 ORDER BY submitted_at_ms DESC, id DESC LIMIT ?)",
            params![keep as i64],
        )?;
        Ok(())
    }

    /// The newest `limit` history rows, newest first.
    pub fn list_sql_history_sync(
        &self,
        limit: usize,
    ) -> Result<Vec<SqlHistoryEntry>, StorageError> {
        let storage = self.lock_storage()?;
        let mut stmt = storage.conn.prepare(&format!(
            "SELECT {HISTORY_COLUMNS} FROM sql_query_history
             ORDER BY submitted_at_ms DESC, id DESC LIMIT ?"
        ))?;
        let rows = stmt.query_map(params![limit.min(i64::MAX as usize) as i64], |r| {
            Ok(SqlHistoryEntry {
                id: r.get(0)?,
                session_title: r.get(1)?,
                sql: r.get(2)?,
                kind: r.get(3)?,
                execution: r.get(4)?,
                state: r.get(5)?,
                submitted_at_ms: r.get(6)?,
                queue_ms: r.get(7)?,
                exec_ms: r.get(8)?,
                row_count: r.get(9)?,
                truncated: r.get(10)?,
                error: r.get(11)?,
            })
        })?;
        Ok(rows.collect::<Result<_, _>>()?)
    }

    /// Deletes one history row; `false` when there was none.
    pub fn delete_sql_history_sync(&self, id: &str) -> Result<bool, StorageError> {
        let storage = self.lock_storage()?;
        let n = storage
            .conn
            .execute("DELETE FROM sql_query_history WHERE id = ?", params![id])?;
        Ok(n > 0)
    }

    /// Deletes every history row; returns how many there were.
    pub fn clear_sql_history_sync(&self) -> Result<usize, StorageError> {
        let storage = self.lock_storage()?;
        Ok(storage.conn.execute("DELETE FROM sql_query_history", [])?)
    }

    /// Creates a saved query (no `id`) or replaces the name and SQL of an
    /// existing one. Both are required, so nothing is left half-updated.
    pub fn upsert_saved_sql_query_sync(
        &self,
        query: &UpsertSavedSqlQuery,
    ) -> Result<SavedSqlQuery, StorageError> {
        let name = query.name.trim();
        if name.is_empty() || query.sql.trim().is_empty() {
            return Err(StorageError::Query(
                "a saved query needs a name and some SQL".into(),
            ));
        }
        let now = chrono::Utc::now().timestamp_millis();
        let storage = self.lock_storage()?;
        let id = match &query.id {
            None => {
                let id = uuid::Uuid::new_v4().to_string();
                storage.conn.execute(
                    "INSERT INTO sql_saved_queries (id, name, sql, created_at_ms, updated_at_ms)
                     VALUES (?, ?, ?, ?, ?)",
                    params![id, name, query.sql, now, now],
                )?;
                id
            }
            Some(id) => {
                let n = storage.conn.execute(
                    "UPDATE sql_saved_queries SET name = ?, sql = ?, updated_at_ms = ? WHERE id = ?",
                    params![name, query.sql, now, id],
                )?;
                if n == 0 {
                    return Err(StorageError::Query(format!("Saved query not found: {id}")));
                }
                id.clone()
            }
        };
        Ok(storage.conn.query_row(
            "SELECT id, name, sql, created_at_ms, updated_at_ms FROM sql_saved_queries WHERE id = ?",
            params![id],
            saved_query_from_row,
        )?)
    }

    /// Saved queries by name, ignoring case.
    pub fn list_saved_sql_queries_sync(&self) -> Result<Vec<SavedSqlQuery>, StorageError> {
        let storage = self.lock_storage()?;
        let mut stmt = storage.conn.prepare(
            "SELECT id, name, sql, created_at_ms, updated_at_ms FROM sql_saved_queries
             ORDER BY lower(name), name, id",
        )?;
        let rows = stmt.query_map([], saved_query_from_row)?;
        Ok(rows.collect::<Result<_, _>>()?)
    }

    pub fn delete_saved_sql_query_sync(&self, id: &str) -> Result<(), StorageError> {
        let storage = self.lock_storage()?;
        let n = storage
            .conn
            .execute("DELETE FROM sql_saved_queries WHERE id = ?", params![id])?;
        if n == 0 {
            return Err(StorageError::Query(format!("Saved query not found: {id}")));
        }
        Ok(())
    }
}

fn saved_query_from_row(r: &duckdb::Row<'_>) -> duckdb::Result<SavedSqlQuery> {
    Ok(SavedSqlQuery {
        id: r.get(0)?,
        name: r.get(1)?,
        sql: r.get(2)?,
        created_at_ms: r.get(3)?,
        updated_at_ms: r.get(4)?,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::types::StorageConfig;

    fn handle() -> StorageHandle {
        StorageHandle::open(StorageConfig {
            db_path: None,
            source_id: "test".into(),
            gap_threshold_ms: 3_600_000,
            share: None,
            remote: None,
        })
        .unwrap()
    }

    fn entry(id: &str, submitted_at_ms: i64) -> SqlHistoryEntry {
        SqlHistoryEntry {
            id: id.into(),
            session_title: "Flights".into(),
            sql: format!("SELECT {submitted_at_ms}"),
            kind: "query".into(),
            execution: "server".into(),
            state: "succeeded".into(),
            submitted_at_ms,
            queue_ms: Some(1),
            exec_ms: Some(12),
            row_count: Some(1),
            truncated: false,
            error: None,
        }
    }

    #[test]
    fn history_rows_come_back_newest_first_and_whole() {
        let h = handle();
        let mut failed = entry("b", 2000);
        failed.state = "failed".into();
        failed.error = Some("Catalog Error: x".into());
        failed.queue_ms = None;
        failed.row_count = None;
        h.record_sql_history_sync(&entry("a", 1000)).unwrap();
        h.record_sql_history_sync(&failed).unwrap();
        h.record_sql_history_sync(&entry("c", 3000)).unwrap();

        let rows = h.list_sql_history_sync(10).unwrap();
        let ids: Vec<&str> = rows.iter().map(|r| r.id.as_str()).collect();
        assert_eq!(ids, ["c", "b", "a"]);
        assert_eq!(rows[1], failed);
        assert_eq!(h.list_sql_history_sync(2).unwrap().len(), 2);
    }

    #[test]
    fn history_keeps_only_the_newest_rows() {
        let h = handle();
        // The public call keeps SQL_HISTORY_KEPT; 1000 inserts take a minute
        // in a debug build, so the rule is checked with a smaller cap.
        for i in 0..8 {
            h.record_sql_history_keeping(&entry(&format!("j{i}"), i), 5)
                .unwrap();
        }
        let rows = h.list_sql_history_sync(usize::MAX).unwrap();
        assert_eq!(rows.len(), 5);
        assert_eq!(rows.last().unwrap().id, "j3", "the three oldest are gone");
    }

    #[test]
    fn history_rows_can_be_deleted_one_by_one_or_all() {
        let h = handle();
        for (id, t) in [("a", 1), ("b", 2), ("c", 3)] {
            h.record_sql_history_sync(&entry(id, t)).unwrap();
        }
        assert!(h.delete_sql_history_sync("b").unwrap());
        assert!(!h.delete_sql_history_sync("b").unwrap());
        assert_eq!(h.list_sql_history_sync(10).unwrap().len(), 2);
        assert_eq!(h.clear_sql_history_sync().unwrap(), 2);
        assert!(h.list_sql_history_sync(10).unwrap().is_empty());
    }

    #[test]
    fn a_saved_query_is_created_then_updated_in_place() {
        let h = handle();
        let created = h
            .upsert_saved_sql_query_sync(&UpsertSavedSqlQuery {
                id: None,
                name: "Busiest hours".into(),
                sql: "SELECT 1".into(),
            })
            .unwrap();
        assert!(!created.id.is_empty());
        assert_eq!(created.created_at_ms, created.updated_at_ms);

        std::thread::sleep(std::time::Duration::from_millis(5));
        let updated = h
            .upsert_saved_sql_query_sync(&UpsertSavedSqlQuery {
                id: Some(created.id.clone()),
                name: "Busiest hours (UTC)".into(),
                sql: "SELECT 2".into(),
            })
            .unwrap();
        assert_eq!(updated.id, created.id);
        assert_eq!(updated.created_at_ms, created.created_at_ms);
        assert!(updated.updated_at_ms > created.updated_at_ms);
        assert_eq!(
            (updated.name.as_str(), updated.sql.as_str()),
            ("Busiest hours (UTC)", "SELECT 2")
        );
        assert_eq!(h.list_saved_sql_queries_sync().unwrap(), [updated]);
    }

    #[test]
    fn saved_queries_are_listed_by_name() {
        let h = handle();
        for name in ["zeta", "Alpha", "beta"] {
            h.upsert_saved_sql_query_sync(&UpsertSavedSqlQuery {
                id: None,
                name: name.into(),
                sql: "SELECT 1".into(),
            })
            .unwrap();
        }
        let names: Vec<String> = h
            .list_saved_sql_queries_sync()
            .unwrap()
            .into_iter()
            .map(|q| q.name)
            .collect();
        assert_eq!(names, ["Alpha", "beta", "zeta"], "case-insensitive");
    }

    #[test]
    fn a_saved_query_needs_a_name_and_sql_and_an_existing_id_to_update() {
        let h = handle();
        for (name, sql) in [("  ", "SELECT 1"), ("n", " ")] {
            assert!(
                h.upsert_saved_sql_query_sync(&UpsertSavedSqlQuery {
                    id: None,
                    name: name.into(),
                    sql: sql.into()
                })
                .is_err()
            );
        }
        assert!(
            h.upsert_saved_sql_query_sync(&UpsertSavedSqlQuery {
                id: Some("missing".into()),
                name: "n".into(),
                sql: "SELECT 1".into(),
            })
            .is_err()
        );
        assert!(h.delete_saved_sql_query_sync("missing").is_err());
    }

    #[test]
    fn a_saved_query_can_be_deleted() {
        let h = handle();
        let q = h
            .upsert_saved_sql_query_sync(&UpsertSavedSqlQuery {
                id: None,
                name: "n".into(),
                sql: "SELECT 1".into(),
            })
            .unwrap();
        h.delete_saved_sql_query_sync(&q.id).unwrap();
        assert!(h.list_saved_sql_queries_sync().unwrap().is_empty());
    }
}
