//! The workbook's sessions: at most [`MAX_SESSIONS`] at a time, all on the
//! same database, embedded or remote.
//!
//! A job is addressed by its id alone, whichever session runs it, so a
//! consumer (the desktop UI, later an agent) needs nothing else to follow,
//! cancel or fetch it.

use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde::{Deserialize, Serialize};

use super::WorkbookError;
use super::export::ExportFormat;
use super::session::{JobEventSink, JobInfo, JobOptions, SchemaColumn, Session};
use crate::storage::StorageHandle;
use crate::types::{RemoteConfig, SqlHistoryEntry};

/// Sessions open at once. Each holds a connection, and on a remote database
/// a Quack connection to the recorder.
pub const MAX_SESSIONS: usize = 4;

/// Where sessions get their connection.
#[derive(Clone)]
pub enum SessionSource {
    /// A clone of the embedded database's connection.
    Local(StorageHandle),
    /// A new instance attached to the recorder.
    Remote(RemoteConfig),
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SessionInfo {
    pub session_id: String,
    pub title: String,
    pub opened_at_ms: i64,
    /// The session runs against the recorder (Quack), not the embedded file.
    pub remote: bool,
}

pub struct WorkbookManager {
    source: SessionSource,
    /// Where finished jobs are recorded (`sql_query_history`), if anywhere.
    history: Option<StorageHandle>,
    on_event: JobEventSink,
    state: Mutex<State>,
}

struct State {
    /// `None` once shut down.
    sessions: Option<Vec<(SessionInfo, Arc<Session>)>>,
}

impl WorkbookManager {
    /// Sessions from `source`; each finished job is recorded in `history`'s
    /// `sql_query_history` (the local database, in either mode) and sent to
    /// `on_event` like every other state change.
    pub fn new(
        source: SessionSource,
        history: Option<StorageHandle>,
        on_event: JobEventSink,
    ) -> Self {
        Self {
            source,
            history,
            on_event,
            state: Mutex::new(State {
                sessions: Some(Vec::new()),
            }),
        }
    }

    /// Opens a session. Fails with [`WorkbookError::TooManySessions`] when
    /// [`MAX_SESSIONS`] are open.
    pub fn open_session(&self, title: &str) -> Result<SessionInfo, WorkbookError> {
        self.check_room()?;
        // Opened without the lock: a remote session attaches over the network.
        let session_id = uuid::Uuid::new_v4().to_string();
        let sink = self.session_sink(title);
        let session = match &self.source {
            SessionSource::Local(storage) => Session::local(storage, session_id.clone(), sink)?,
            SessionSource::Remote(config) => Session::remote(config, session_id.clone(), sink)?,
        };
        let info = SessionInfo {
            session_id,
            title: title.to_string(),
            opened_at_ms: chrono::Utc::now().timestamp_millis(),
            remote: matches!(self.source, SessionSource::Remote(_)),
        };
        // Checked again: another open or a shutdown may have come meanwhile.
        // A refused session is closed when it drops, after the lock.
        let mut state = self.lock()?;
        match state.sessions.as_mut() {
            None => Err(WorkbookError::ShutDown),
            Some(open) if open.len() >= MAX_SESSIONS => {
                Err(WorkbookError::TooManySessions(MAX_SESSIONS))
            }
            Some(open) => {
                open.push((info.clone(), Arc::new(session)));
                Ok(info)
            }
        }
    }

    /// Closes a session: its running job is stopped and its connection
    /// closed when this returns.
    pub fn close_session(&self, session_id: &str) -> Result<(), WorkbookError> {
        let session = {
            let mut state = self.lock()?;
            let open = state.sessions.as_mut().ok_or(WorkbookError::ShutDown)?;
            let at = open
                .iter()
                .position(|(info, _)| info.session_id == session_id)
                .ok_or_else(|| WorkbookError::UnknownSession(session_id.to_string()))?;
            open.remove(at).1
        };
        session.close();
        Ok(())
    }

    /// Open sessions, in the order they were opened.
    pub fn sessions(&self) -> Vec<SessionInfo> {
        self.lock()
            .ok()
            .and_then(|state| {
                state
                    .sessions
                    .as_ref()
                    .map(|open| open.iter().map(|(info, _)| info.clone()).collect())
            })
            .unwrap_or_default()
    }

    pub fn submit(
        &self,
        session_id: &str,
        sql: &str,
        options: JobOptions,
    ) -> Result<JobInfo, WorkbookError> {
        self.session(session_id)?.submit(sql, options)
    }

    /// Queues an export of all the rows of `sql` to `path` (see
    /// [`Session::export`]).
    pub fn export(
        &self,
        session_id: &str,
        sql: &str,
        format: ExportFormat,
        path: PathBuf,
        options: JobOptions,
    ) -> Result<JobInfo, WorkbookError> {
        self.session(session_id)?.export(sql, format, path, options)
    }

    /// The columns a session can query (see [`Session::schema`]).
    pub fn schema(&self, session_id: &str) -> Result<Vec<SchemaColumn>, WorkbookError> {
        self.session(session_id)?.schema()
    }

    /// The jobs a session keeps, oldest first.
    pub fn jobs(&self, session_id: &str) -> Result<Vec<JobInfo>, WorkbookError> {
        Ok(self.session(session_id)?.jobs())
    }

    pub fn job(&self, job_id: &str) -> Option<JobInfo> {
        self.session_of_job(job_id)?.job(job_id)
    }

    pub fn result_arrow(&self, job_id: &str) -> Option<Arc<Vec<u8>>> {
        self.session_of_job(job_id)?.result_arrow(job_id)
    }

    pub fn cancel(&self, job_id: &str) -> Option<JobInfo> {
        self.session_of_job(job_id)?.cancel(job_id)
    }

    /// Waits for a job without holding the manager: other calls go on.
    pub fn wait(&self, job_id: &str, timeout: Duration) -> Option<JobInfo> {
        self.session_of_job(job_id)?.wait(job_id, timeout)
    }

    /// Closes every session. When this returns no workbook connection is open,
    /// so the database can be released or swapped. Later calls fail with
    /// [`WorkbookError::ShutDown`]. Idempotent.
    ///
    /// A session still referenced elsewhere (a `wait` in progress) is closed
    /// all the same: [`Session::close`] does not wait for its last owner.
    pub fn shutdown(&self) {
        let open = self
            .lock()
            .ok()
            .and_then(|mut state| state.sessions.take())
            .unwrap_or_default();
        // Together: each close may wait CLOSE_GRACE on a server that does
        // not answer, and the app's exit waits for this.
        std::thread::scope(|scope| {
            for (_, session) in &open {
                scope.spawn(|| session.close());
            }
        });
    }

    /// The session's events: the manager's sink, and a history row for each
    /// finished job. A failed write is logged; the job is unaffected.
    fn session_sink(&self, title: &str) -> JobEventSink {
        let (on_event, history, title) = (
            self.on_event.clone(),
            self.history.clone(),
            title.to_string(),
        );
        Arc::new(move |job: &JobInfo| {
            if let Some(history) = &history
                && job.state.is_terminal()
                && let Err(e) = history.record_sql_history_sync(&history_entry(&title, job))
            {
                tracing::warn!(
                    "workbook: could not record job {} in the history: {e}",
                    job.job_id
                );
            }
            on_event(job);
        })
    }

    fn lock(&self) -> Result<std::sync::MutexGuard<'_, State>, WorkbookError> {
        self.state
            .lock()
            .map_err(|e| WorkbookError::Internal(e.to_string()))
    }

    fn check_room(&self) -> Result<(), WorkbookError> {
        let state = self.lock()?;
        match state.sessions.as_ref() {
            None => Err(WorkbookError::ShutDown),
            Some(open) if open.len() >= MAX_SESSIONS => {
                Err(WorkbookError::TooManySessions(MAX_SESSIONS))
            }
            Some(_) => Ok(()),
        }
    }

    fn session(&self, session_id: &str) -> Result<Arc<Session>, WorkbookError> {
        let state = self.lock()?;
        let open = state.sessions.as_ref().ok_or(WorkbookError::ShutDown)?;
        open.iter()
            .find(|(info, _)| info.session_id == session_id)
            .map(|(_, session)| session.clone())
            .ok_or_else(|| WorkbookError::UnknownSession(session_id.to_string()))
    }

    /// The session that knows the job (at most four to ask).
    fn session_of_job(&self, job_id: &str) -> Option<Arc<Session>> {
        let sessions: Vec<Arc<Session>> = {
            let state = self.lock().ok()?;
            state
                .sessions
                .as_ref()?
                .iter()
                .map(|(_, s)| s.clone())
                .collect()
        };
        sessions.into_iter().find(|s| s.job(job_id).is_some())
    }
}

fn history_entry(session_title: &str, job: &JobInfo) -> SqlHistoryEntry {
    let ms = |v: Option<u64>| v.map(|v| v as i64);
    SqlHistoryEntry {
        id: job.job_id.clone(),
        session_title: session_title.to_string(),
        sql: job.sql.clone(),
        kind: job.kind.as_str().to_string(),
        execution: job.execution.as_str().to_string(),
        state: job.state.as_str().to_string(),
        submitted_at_ms: job.submitted_at_ms,
        queue_ms: ms(job.queue_ms),
        exec_ms: ms(job.exec_ms),
        row_count: ms(job.row_count),
        truncated: job.truncated,
        error: job.error.clone(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::types::StorageConfig;
    use crate::workbook::session::{JobState, no_events};
    use std::time::Instant;

    const WAIT: Duration = Duration::from_secs(30);
    const ENDLESS: &str = "SELECT count(*) FROM range(1000000) a, range(1000000) b \
                           WHERE hash(a.range * 7 + b.range) = 42";

    fn storage(db_path: Option<std::path::PathBuf>) -> StorageHandle {
        StorageHandle::open(StorageConfig {
            db_path,
            source_id: "test".into(),
            gap_threshold_ms: 3_600_000,
            share: None,
            remote: None,
        })
        .unwrap()
    }

    fn manager() -> WorkbookManager {
        WorkbookManager::new(SessionSource::Local(storage(None)), None, no_events())
    }

    fn wait_running(m: &WorkbookManager, job_id: &str) {
        let deadline = Instant::now() + WAIT;
        while m.job(job_id).unwrap().state != JobState::Running {
            assert!(Instant::now() < deadline, "never started");
            std::thread::sleep(Duration::from_millis(5));
        }
    }

    #[test]
    fn at_most_four_sessions_are_open_at_once() {
        let m = manager();
        let opened: Vec<SessionInfo> = (0..MAX_SESSIONS)
            .map(|i| m.open_session(&format!("Tab {i}")).unwrap())
            .collect();
        assert!(matches!(
            m.open_session("one too many"),
            Err(WorkbookError::TooManySessions(MAX_SESSIONS))
        ));
        m.close_session(&opened[1].session_id).unwrap();
        m.open_session("again").unwrap();
    }

    #[test]
    fn sessions_are_listed_in_opening_order_with_their_titles() {
        let m = manager();
        let a = m.open_session("Flights").unwrap();
        let b = m.open_session("Positions").unwrap();
        assert_ne!(a.session_id, b.session_id);
        assert!(!a.remote);
        let titles: Vec<String> = m.sessions().into_iter().map(|s| s.title).collect();
        assert_eq!(titles, ["Flights", "Positions"]);
        m.close_session(&a.session_id).unwrap();
        assert_eq!(m.sessions(), [b]);
    }

    #[test]
    fn a_job_is_followed_by_its_id_alone() {
        let m = manager();
        let _first = m.open_session("a").unwrap();
        let second = m.open_session("b").unwrap();
        let job = m
            .submit(
                &second.session_id,
                "SELECT count(*) FROM positions",
                JobOptions::default(),
            )
            .unwrap();
        assert_eq!(job.session_id, second.session_id);
        let done = m.wait(&job.job_id, WAIT).unwrap();
        assert_eq!(done.state, JobState::Succeeded, "{:?}", done.error);
        assert_eq!(m.job(&job.job_id).unwrap(), done);
        assert!(m.result_arrow(&job.job_id).is_some());
        assert_eq!(m.jobs(&second.session_id).unwrap(), [done]);
        assert!(m.job("nope").is_none() && m.cancel("nope").is_none());
    }

    #[test]
    fn a_running_job_can_be_cancelled_through_the_manager() {
        let m = manager();
        let s = m.open_session("a").unwrap();
        let job = m
            .submit(&s.session_id, ENDLESS, JobOptions::default())
            .unwrap();
        wait_running(&m, &job.job_id);
        m.cancel(&job.job_id).unwrap();
        assert_eq!(
            m.wait(&job.job_id, WAIT).unwrap().state,
            JobState::Cancelled
        );
    }

    #[test]
    fn an_unknown_session_is_an_error() {
        let m = manager();
        assert!(matches!(
            m.submit("nope", "SELECT 1", JobOptions::default()),
            Err(WorkbookError::UnknownSession(id)) if id == "nope"
        ));
        assert!(matches!(
            m.close_session("nope"),
            Err(WorkbookError::UnknownSession(_))
        ));
        assert!(matches!(
            m.jobs("nope"),
            Err(WorkbookError::UnknownSession(_))
        ));
    }

    #[test]
    fn a_refused_statement_is_reported_by_submit() {
        let m = manager();
        let s = m.open_session("a").unwrap();
        assert!(matches!(
            m.submit(&s.session_id, "DROP TABLE positions", JobOptions::default()),
            Err(WorkbookError::Guard(_))
        ));
    }

    #[test]
    fn closing_a_session_stops_its_running_job() {
        let m = manager();
        let s = m.open_session("a").unwrap();
        let job = m
            .submit(&s.session_id, ENDLESS, JobOptions::default())
            .unwrap();
        wait_running(&m, &job.job_id);
        let t0 = Instant::now();
        m.close_session(&s.session_id).unwrap();
        assert!(
            t0.elapsed() < Duration::from_secs(5),
            "took {:?}",
            t0.elapsed()
        );
        assert!(m.job(&job.job_id).is_none(), "its jobs go with it");
    }

    #[test]
    fn shutdown_stops_everything_and_refuses_what_follows() {
        let m = manager();
        let a = m.open_session("a").unwrap();
        let b = m.open_session("b").unwrap();
        let job = m
            .submit(&a.session_id, ENDLESS, JobOptions::default())
            .unwrap();
        m.submit(&a.session_id, "SELECT 1", JobOptions::default())
            .unwrap();
        wait_running(&m, &job.job_id);

        let t0 = Instant::now();
        m.shutdown();
        assert!(
            t0.elapsed() < Duration::from_secs(5),
            "took {:?}",
            t0.elapsed()
        );
        assert!(m.sessions().is_empty());
        assert!(matches!(m.open_session("c"), Err(WorkbookError::ShutDown)));
        assert!(matches!(
            m.submit(&b.session_id, "SELECT 1", JobOptions::default()),
            Err(WorkbookError::ShutDown)
        ));
        m.shutdown(); // idempotent
    }

    #[test]
    fn shutdown_closes_connections_even_while_someone_waits_on_a_job() {
        // The database is released after `shutdown`: no workbook connection
        // may survive it, even one whose session is still referenced.
        let m = Arc::new(manager());
        let s = m.open_session("a").unwrap();
        let job = m
            .submit(&s.session_id, ENDLESS, JobOptions::default())
            .unwrap();
        wait_running(&m, &job.job_id);
        let waiter = {
            let (m, id) = (m.clone(), job.job_id.clone());
            std::thread::spawn(move || m.wait(&id, WAIT))
        };
        std::thread::sleep(Duration::from_millis(50));
        m.shutdown();
        let seen = waiter.join().unwrap().expect("the waiter sees the end");
        assert_eq!(seen.state, JobState::Cancelled);
    }

    #[test]
    fn every_job_event_carries_its_session() {
        let seen = Arc::new(Mutex::new(Vec::new()));
        let sink: JobEventSink = {
            let seen = seen.clone();
            Arc::new(move |j: &JobInfo| seen.lock().unwrap().push(j.session_id.clone()))
        };
        let m = WorkbookManager::new(SessionSource::Local(storage(None)), None, sink);
        let s = m.open_session("a").unwrap();
        let job = m
            .submit(&s.session_id, "SELECT 1", JobOptions::default())
            .unwrap();
        m.wait(&job.job_id, WAIT).unwrap();
        let seen = seen.lock().unwrap();
        assert_eq!(seen.len(), 3);
        assert!(seen.iter().all(|id| *id == s.session_id));
    }

    /// The manager over `storage`, recording its history there too.
    fn recording(storage: &StorageHandle) -> WorkbookManager {
        WorkbookManager::new(
            SessionSource::Local(storage.clone()),
            Some(storage.clone()),
            no_events(),
        )
    }

    /// History rows, once `n` are there (written as each job ends).
    fn history(storage: &StorageHandle, n: usize) -> Vec<crate::types::SqlHistoryEntry> {
        let deadline = Instant::now() + WAIT;
        loop {
            let rows = storage.list_sql_history_sync(100).unwrap();
            if rows.len() >= n || Instant::now() > deadline {
                return rows;
            }
            std::thread::sleep(Duration::from_millis(5));
        }
    }

    #[test]
    fn a_finished_job_is_recorded_with_its_tab_and_timings() {
        let storage = storage(None);
        let m = recording(&storage);
        let s = m.open_session("Busiest hours").unwrap();
        let job = m
            .submit(&s.session_id, "SELECT 42 AS answer", JobOptions::default())
            .unwrap();
        let done = m.wait(&job.job_id, WAIT).unwrap();

        let rows = history(&storage, 1);
        assert_eq!(rows.len(), 1);
        let row = &rows[0];
        assert_eq!(row.id, job.job_id);
        assert_eq!(row.session_title, "Busiest hours");
        assert_eq!(row.sql, "SELECT 42 AS answer");
        assert_eq!(
            (row.kind.as_str(), row.execution.as_str()),
            ("query", "server")
        );
        assert_eq!(row.state, "succeeded");
        assert_eq!(row.submitted_at_ms, done.submitted_at_ms);
        assert_eq!(row.exec_ms, done.exec_ms.map(|v| v as i64));
        assert_eq!(row.row_count, Some(1));
    }

    #[test]
    fn failed_and_cancelled_jobs_are_recorded_refused_statements_are_not() {
        let storage = storage(None);
        let m = recording(&storage);
        let s = m.open_session("a").unwrap();
        assert!(
            m.submit(
                &s.session_id,
                "DELETE FROM positions",
                JobOptions::default()
            )
            .is_err()
        );

        let failed = m
            .submit(
                &s.session_id,
                "SELECT * FROM nowhere",
                JobOptions::default(),
            )
            .unwrap();
        m.wait(&failed.job_id, WAIT).unwrap();
        let long = m
            .submit(&s.session_id, ENDLESS, JobOptions::default())
            .unwrap();
        let queued = m
            .submit(&s.session_id, "SELECT 1", JobOptions::default())
            .unwrap();
        m.cancel(&queued.job_id).unwrap();
        m.cancel(&long.job_id).unwrap();
        m.wait(&long.job_id, WAIT).unwrap();

        let rows = history(&storage, 3);
        let states: Vec<(&str, &str)> = rows
            .iter()
            .map(|r| (r.id.as_str(), r.state.as_str()))
            .collect();
        assert_eq!(rows.len(), 3, "{states:?}");
        assert!(states.contains(&(failed.job_id.as_str(), "failed")));
        assert!(states.contains(&(queued.job_id.as_str(), "cancelled")));
        assert!(states.contains(&(long.job_id.as_str(), "cancelled")));
        let failed_row = rows.iter().find(|r| r.id == failed.job_id).unwrap();
        assert!(failed_row.error.as_deref().unwrap().contains("nowhere"));
    }

    #[test]
    fn the_execution_switch_is_part_of_the_job_and_its_history() {
        let storage = storage(None);
        let m = recording(&storage);
        let s = m.open_session("a").unwrap();
        let options = JobOptions {
            execution: crate::workbook::Execution::Local,
            ..JobOptions::default()
        };
        let job = m.submit(&s.session_id, "SELECT 1", options).unwrap();
        assert_eq!(job.execution, crate::workbook::Execution::Local);
        m.wait(&job.job_id, WAIT).unwrap();
        assert_eq!(history(&storage, 1)[0].execution, "local");
    }

    #[cfg(feature = "export")]
    #[test]
    fn an_export_is_a_job_like_any_other_and_recorded_as_one() {
        let dir = tempfile::tempdir().unwrap();
        let storage = storage(None);
        let m = recording(&storage);
        let s = m.open_session("a").unwrap();
        let path = dir.path().join("positions.parquet");
        let job = m
            .export(
                &s.session_id,
                "SELECT * FROM positions",
                ExportFormat::Parquet,
                path.clone(),
                JobOptions::default(),
            )
            .unwrap();
        let done = m.wait(&job.job_id, WAIT).unwrap();
        assert_eq!(done.state, JobState::Succeeded, "{:?}", done.error);
        assert!(path.exists());
        let row = &history(&storage, 1)[0];
        assert_eq!(
            (row.id.as_str(), row.kind.as_str()),
            (job.job_id.as_str(), "export")
        );
    }

    #[test]
    fn a_remote_manager_needs_a_reachable_server() {
        let m = WorkbookManager::new(
            SessionSource::Remote(RemoteConfig {
                uri: "quack:localhost:1".into(),
                token: Some("nope".into()),
                disable_ssl: None,
            }),
            None,
            no_events(),
        );
        assert!(matches!(m.open_session("a"), Err(WorkbookError::Remote(_))));
        assert!(m.sessions().is_empty());
    }
}
