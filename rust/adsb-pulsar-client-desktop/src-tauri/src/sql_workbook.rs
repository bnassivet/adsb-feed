//! The SQL workbook in the desktop: one [`WorkbookManager`], started on first
//! use from the storage in effect and shut down before that storage is
//! released, swapped or replaced.
//!
//! The manager holds clones of the [`StorageHandle`] (local sessions, the
//! history table) and each local session a clone of its connection, so the
//! database file stays open until [`WorkbookSlot::shutdown`] has run. The
//! commands that close or replace the database call it first.
//!
//! Kept apart from `commands.rs` so it is testable without a Tauri app.

use std::sync::{Arc, Mutex};
use std::time::Duration;

use adsb_data_engine::StorageHandle;
use adsb_data_engine::types::RemoteConfig;
use adsb_data_engine::workbook::{
    Execution, JobEventSink, JobOptions, SessionSource, WorkbookManager,
};

/// Every job state change, as a `JobInfo`.
pub const SQL_JOB_EVENT: &str = "adsb:sql-job";
/// The workbook was shut down (database released, swapped or its mode
/// changed): every session is gone, and the tabs must reopen theirs.
pub const SQL_SESSIONS_RESET_EVENT: &str = "adsb:sql-sessions-reset";

pub const STORAGE_NOT_AVAILABLE: &str = "Storage not available";
pub const NO_SQL_SESSION: &str = "No SQL session is open";

/// The workbook, if one has been started.
#[derive(Default)]
pub struct WorkbookSlot {
    manager: Mutex<Option<Arc<WorkbookManager>>>,
}

impl WorkbookSlot {
    /// The running workbook, started now if there is none: sessions attach
    /// the recorder when `remote` is set, otherwise clone `storage`'s
    /// connection. History goes to `storage` in both modes (the local file).
    pub fn get_or_start(
        &self,
        storage: Option<&StorageHandle>,
        remote: Option<&RemoteConfig>,
        on_event: impl FnOnce() -> JobEventSink,
    ) -> Result<Arc<WorkbookManager>, String> {
        let mut slot = self.lock();
        if let Some(manager) = slot.as_ref() {
            return Ok(manager.clone());
        }
        let storage = storage.ok_or(STORAGE_NOT_AVAILABLE)?;
        let source = match remote {
            Some(config) => SessionSource::Remote(config.clone()),
            None => SessionSource::Local(storage.clone()),
        };
        let manager = Arc::new(WorkbookManager::new(
            source,
            Some(storage.clone()),
            on_event(),
        ));
        *slot = Some(manager.clone());
        Ok(manager)
    }

    /// The running workbook, without starting one.
    pub fn running(&self) -> Result<Arc<WorkbookManager>, String> {
        self.lock()
            .clone()
            .ok_or_else(|| NO_SQL_SESSION.to_string())
    }

    /// Closes every session and forgets the workbook; blocking. Returns
    /// whether there was one. A command still holding the manager keeps its
    /// storage clones until it returns: its calls fail with "shut down".
    pub fn shutdown(&self) -> bool {
        let manager = self.lock().take();
        match manager {
            Some(manager) => {
                manager.shutdown();
                true
            }
            None => false,
        }
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Option<Arc<WorkbookManager>>> {
        // A panic while holding this lock leaves a plain Option behind.
        self.manager.lock().unwrap_or_else(|e| e.into_inner())
    }
}

/// A job's options from a command's arguments. Unset keeps the engine's
/// default (Server, 10,000 rows, 5 min); `timeout_ms = 0` means no timeout.
pub fn job_options(
    execution: Option<Execution>,
    max_rows: Option<usize>,
    timeout_ms: Option<u64>,
) -> JobOptions {
    let defaults = JobOptions::default();
    JobOptions {
        execution: execution.unwrap_or(defaults.execution),
        max_rows: max_rows.unwrap_or(defaults.max_rows),
        timeout: match timeout_ms {
            None => defaults.timeout,
            Some(0) => None,
            Some(ms) => Some(Duration::from_millis(ms)),
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use adsb_data_engine::StorageConfig;
    use adsb_data_engine::workbook::{JobState, no_events};
    use std::sync::atomic::{AtomicUsize, Ordering};

    const WAIT: Duration = Duration::from_secs(30);

    fn memory_storage() -> StorageHandle {
        StorageHandle::open(StorageConfig::default()).unwrap()
    }

    #[test]
    fn nothing_starts_without_storage() {
        let slot = WorkbookSlot::default();
        let err = slot.get_or_start(None, None, no_events).err().unwrap();
        assert_eq!(err, STORAGE_NOT_AVAILABLE);
        assert_eq!(slot.running().err().unwrap(), NO_SQL_SESSION);
    }

    #[test]
    fn the_workbook_starts_once_and_runs_local_queries() {
        let storage = memory_storage();
        let slot = WorkbookSlot::default();
        let events = Arc::new(AtomicUsize::new(0));
        let sink = {
            let events = events.clone();
            move || -> JobEventSink {
                Arc::new(move |_| {
                    events.fetch_add(1, Ordering::SeqCst);
                })
            }
        };
        let manager = slot.get_or_start(Some(&storage), None, sink).unwrap();
        let again = slot.get_or_start(Some(&storage), None, no_events).unwrap();
        assert!(Arc::ptr_eq(&manager, &again), "one workbook per app");

        let session = manager.open_session("Tab 1").unwrap();
        assert!(!session.remote);
        let job = manager
            .submit(
                &session.session_id,
                "SELECT 42 AS answer",
                job_options(None, None, None),
            )
            .unwrap();
        let done = manager.wait(&job.job_id, WAIT).unwrap();
        assert_eq!(done.state, JobState::Succeeded, "{:?}", done.error);
        assert!(
            events.load(Ordering::SeqCst) >= 3,
            "queued, running, succeeded reach the first sink"
        );
        // History lands in the app's own database.
        assert_eq!(storage.list_sql_history_sync(10).unwrap().len(), 1);
        slot.shutdown();
    }

    #[test]
    fn a_remote_database_gives_remote_sessions() {
        // Nothing listens on this port: the session fails to attach, which
        // shows the source chosen without needing a server.
        let port = std::net::TcpListener::bind("127.0.0.1:0")
            .unwrap()
            .local_addr()
            .unwrap()
            .port();
        let remote = RemoteConfig {
            uri: format!("quack:localhost:{port}"),
            token: Some("none".into()),
            disable_ssl: Some(true),
        };
        let storage = memory_storage();
        let slot = WorkbookSlot::default();
        let manager = slot
            .get_or_start(Some(&storage), Some(&remote), no_events)
            .unwrap();
        let err = manager.open_session("Tab 1").err().unwrap().to_string();
        assert!(err.contains("cannot reach the server"), "{err}");
    }

    #[test]
    fn shutdown_closes_every_session_and_the_next_use_starts_afresh() {
        let storage = memory_storage();
        let slot = WorkbookSlot::default();
        let first = slot.get_or_start(Some(&storage), None, no_events).unwrap();
        let session = first.open_session("Tab 1").unwrap();

        assert!(slot.shutdown());
        assert!(!slot.shutdown(), "idempotent");
        assert!(first.sessions().is_empty());
        assert!(
            first
                .submit(
                    &session.session_id,
                    "SELECT 1",
                    job_options(None, None, None)
                )
                .is_err()
        );
        assert_eq!(slot.running().err().unwrap(), NO_SQL_SESSION);

        let second = slot.get_or_start(Some(&storage), None, no_events).unwrap();
        assert!(!Arc::ptr_eq(&first, &second));
        assert!(second.sessions().is_empty(), "sessions are not reopened");
    }

    #[test]
    fn after_shutdown_nothing_but_the_app_holds_the_database() {
        // What release_storage, swap_database and set_storage_mode rely on:
        // the app's handle is then the last one, so dropping it closes the
        // file. (Reopening the file is no test: DuckDB lets the same process
        // open a file twice.) Sessions' cloned connections close with them,
        // pinned in the engine (`a_closed_session_has_no_schema`).
        let storage = memory_storage();
        let slot = WorkbookSlot::default();
        let manager = slot.get_or_start(Some(&storage), None, no_events).unwrap();
        manager.open_session("Tab 1").unwrap();
        drop(manager);
        assert!(storage.holders() > 1, "the workbook holds the database");

        slot.shutdown();
        assert_eq!(storage.holders(), 1);
    }

    #[test]
    fn job_options_keep_the_engine_defaults_unless_given() {
        let defaults = JobOptions::default();
        assert_eq!(job_options(None, None, None), defaults);

        let given = job_options(Some(Execution::Local), Some(50), Some(1500));
        assert_eq!(given.execution, Execution::Local);
        assert_eq!(given.max_rows, 50);
        assert_eq!(given.timeout, Some(Duration::from_millis(1500)));

        assert_eq!(job_options(None, None, Some(0)).timeout, None, "0 = none");
    }
}
