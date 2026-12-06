//! A workbook session: one DuckDB connection with its own state (TEMP
//! objects, settings), run by a dedicated OS thread that executes jobs one at
//! a time, in submission order.
//!
//! A statement is checked by the [`guard`](super::guard) when it is submitted,
//! on a separate parse-only connection, so a refusal is immediate even while
//! a long job runs. An accepted statement becomes a job whose state, timings,
//! columns and preview (Arrow IPC, at most `max_rows` rows) can be read back.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc;
use std::sync::{Arc, Condvar, Mutex};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use arrow::ipc::writer::StreamWriter;
use duckdb::{Connection, InterruptHandle};
use serde::{Deserialize, Serialize};

use super::WorkbookError;
use super::export::{self, ExportFormat};
use super::guard::{self, StatementKind, Validated};
use crate::share::attach_sql;
use crate::storage::StorageHandle;
use crate::types::RemoteConfig;

/// Rows kept for a preview unless the job asks otherwise.
pub const DEFAULT_MAX_ROWS: usize = 10_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum JobState {
    Queued,
    Running,
    Succeeded,
    Failed,
    Cancelled,
    TimedOut,
}

impl JobState {
    /// The state as stored and serialized: `queued`, ..., `timed_out`.
    pub fn as_str(self) -> &'static str {
        match self {
            JobState::Queued => "queued",
            JobState::Running => "running",
            JobState::Succeeded => "succeeded",
            JobState::Failed => "failed",
            JobState::Cancelled => "cancelled",
            JobState::TimedOut => "timed_out",
        }
    }

    pub fn is_terminal(self) -> bool {
        !matches!(self, JobState::Queued | JobState::Running)
    }
}

/// A result column, typed so a consumer can render it without the rows.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ColumnInfo {
    pub name: String,
    /// Arrow data type, e.g. `Int64`, `Utf8`, `Timestamp(Microsecond, None)`.
    pub data_type: String,
}

/// A column the session can query, for the editor's completion.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SchemaColumn {
    /// Catalog: `edge` for the recorder's tables in a remote session.
    pub database: String,
    pub schema: String,
    pub table: String,
    pub column: String,
    /// DuckDB type name, e.g. `VARCHAR`, `BIGINT`.
    pub data_type: String,
}

/// Every non-internal column the catalog connection sees. TEMP objects are
/// per connection, so the session's own are not among them.
const SCHEMA_SQL: &str = "SELECT database_name, schema_name, table_name, column_name, data_type \
                          FROM duckdb_columns() WHERE NOT internal ORDER BY ALL";

/// What a job produces.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum JobKind {
    /// A preview of at most `max_rows` rows, kept in memory.
    Query,
    /// Every row, written to `path`.
    Export { format: ExportFormat, path: PathBuf },
}

impl JobKind {
    pub fn as_str(&self) -> &'static str {
        match self {
            JobKind::Query => "query",
            JobKind::Export { .. } => "export",
        }
    }
}

/// Everything known about a job, without its rows.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct JobInfo {
    pub job_id: String,
    pub session_id: String,
    pub kind: JobKind,
    /// The statement as run (trimmed; a PRAGMA appears rewritten).
    pub sql: String,
    pub state: JobState,
    /// Where it was asked to run (meaningful in a remote session only).
    pub execution: Execution,
    pub submitted_at_ms: i64,
    pub started_at_ms: Option<i64>,
    pub finished_at_ms: Option<i64>,
    /// Time spent waiting behind earlier jobs of the session.
    pub queue_ms: Option<u64>,
    pub exec_ms: Option<u64>,
    /// Rows in the preview.
    pub row_count: Option<u64>,
    /// The result had more rows than the preview keeps.
    pub truncated: bool,
    pub columns: Vec<ColumnInfo>,
    /// Size of the written file, for a succeeded export.
    pub output_bytes: Option<u64>,
    pub error: Option<String>,
    /// This job found the remote session's connection gone: the server
    /// restarted, became unreachable, or did not answer a stop. The session
    /// takes no further job; open a new one.
    pub session_lost: bool,
}

/// Where a remote session runs a query. Ignored by a local session.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Execution {
    /// Pushed down to the server when the query only reads the server's
    /// tables (DuckDB's remote pushdown): only the result travels.
    #[default]
    Server,
    /// Pushdown off for this job: the desktop pulls the rows and computes.
    /// Works for one remote table; a join of remote tables cannot run this way.
    Local,
}

/// Finished jobs a session keeps, with their previews; older ones are
/// forgotten. Queued and running jobs are always kept.
pub const KEPT_FINISHED_JOBS: usize = 5;

impl Execution {
    /// `server` or `local`, as stored and serialized.
    pub fn as_str(self) -> &'static str {
        match self {
            Execution::Server => "server",
            Execution::Local => "local",
        }
    }
}

/// How long a job may run unless it asks otherwise.
pub const DEFAULT_TIMEOUT: Duration = Duration::from_secs(5 * 60);

/// How long closing a session waits for its running job to stop. A job
/// still running after that is waiting on a server that does not answer
/// (frozen, unreachable): the session gives up on it rather than wait.
pub const CLOSE_GRACE: Duration = Duration::from_secs(3);

/// How long a stop (Stop, or the timeout) may take on a remote job. A job
/// still running then waits on a server that does not answer: it is given
/// up on, and the session with it (see [`JobInfo::session_lost`]).
pub const STOP_GRACE: Duration = Duration::from_secs(5);

/// The error of a job given up on, its server not answering.
const ABANDONED: &str = "the server did not answer; the job was abandoned";

/// DuckDB errors that mean the remote session's connection is gone, not
/// that the statement was wrong: a server restarted ("Invalid connection
/// id": it no longer knows the session) or out of reach.
const CONNECTION_LOST: [&str; 4] = [
    "Invalid connection id",
    "Could not connect to server",
    "Failure when receiving data from the peer",
    "Failed to send message",
];

fn is_connection_lost(message: &str) -> bool {
    CONNECTION_LOST.iter().any(|m| message.contains(m))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct JobOptions {
    pub max_rows: usize,
    pub execution: Execution,
    /// Stops the job, as a cancel would, once it has run this long. `None`
    /// lets it run until it ends or is cancelled.
    pub timeout: Option<Duration>,
}

impl Default for JobOptions {
    fn default() -> Self {
        Self {
            max_rows: DEFAULT_MAX_ROWS,
            execution: Execution::Server,
            timeout: Some(DEFAULT_TIMEOUT),
        }
    }
}

/// Called on every job state change (queued, running, finished), from the
/// submitting thread or the session thread, before anyone waiting on the job
/// is woken: when `wait` returns, the event has been handled. Keep it short.
pub type JobEventSink = Arc<dyn Fn(&JobInfo) + Send + Sync>;

/// A sink that drops every event.
pub fn no_events() -> JobEventSink {
    Arc::new(|_| {})
}

pub struct Session {
    id: String,
    tx: Mutex<Option<mpsc::Sender<QueuedJob>>>,
    shared: Arc<Shared>,
    /// Parse-only connection for the guard (`json_serialize_sql`,
    /// `duckdb_settings()`), so validation never waits for the session.
    guard_conn: Mutex<Connection>,
    /// A clone of the session's connection, for catalog lookups that must
    /// not queue behind a job. `None` once closed: in local mode it keeps the
    /// database file open.
    catalog_conn: Mutex<Option<Connection>>,
    stopper: Arc<Stopper>,
    thread: Mutex<Option<JoinHandle<()>>>,
    /// The thread [`Session::close`] gave up waiting for, if any.
    abandoned: Mutex<Option<JoinHandle<()>>>,
}

struct Shared {
    jobs: Mutex<Jobs>,
    changed: Condvar,
    on_event: JobEventSink,
    /// Set by `Drop`: the thread runs no further job.
    closing: AtomicBool,
    /// The job the session's thread is executing, from its start to its end
    /// in DuckDB, even when it was already given up on.
    current: Mutex<Option<String>>,
    /// Why the remote connection is gone; the session then takes no job.
    lost: Mutex<Option<String>>,
}

/// The session's jobs, by id and in submission order.
#[derive(Default)]
struct Jobs {
    by_id: HashMap<String, JobEntry>,
    order: Vec<String>,
}

impl Jobs {
    /// Forgets the oldest finished jobs beyond [`KEPT_FINISHED_JOBS`].
    fn prune(&mut self) {
        let by_id = &mut self.by_id;
        let mut excess = self
            .order
            .iter()
            .filter(|id| by_id.get(*id).is_some_and(|e| e.info.state.is_terminal()))
            .count()
            .saturating_sub(KEPT_FINISHED_JOBS);
        self.order.retain(|id| {
            if excess > 0 && by_id.get(id).is_some_and(|e| e.info.state.is_terminal()) {
                by_id.remove(id);
                excess -= 1;
                false
            } else {
                true
            }
        });
    }
}

struct JobEntry {
    info: JobInfo,
    arrow: Option<Arc<Vec<u8>>>,
    /// Why the running job was asked to stop, if it was.
    stop: Option<StopReason>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum StopReason {
    Cancel,
    Timeout,
}

/// Stops whatever the session's connection is running.
///
/// The local interrupt is enough for a query the desktop computes. A query
/// pushed down to a Quack server is computed there, and the interrupt does
/// not reach it: the client then waits on the server forever. `quack_cancel`
/// stops the server side, and the client gets "query was cancelled".
struct Stopper {
    interrupt: Arc<InterruptHandle>,
    remote: Option<RemoteStop>,
}

struct RemoteStop {
    /// A second connection to the session's instance: it shares the attached
    /// catalog, so it can cancel while the session's connection is busy.
    /// Dropped by [`Session::close`], so no connection outlives the session.
    control: Mutex<Option<Connection>>,
    /// One id per attach, the same for every connection of the instance.
    connection_id: String,
}

impl Stopper {
    /// Interrupts the connection's local work. Never blocks; DuckDB drops an
    /// interrupt that arrives before a query, so a late one is harmless.
    fn interrupt(&self) {
        self.interrupt.interrupt();
    }

    /// Asks the server to cancel what the session runs there, if `still_wanted`
    /// says so. A network call, which waits as long as the server does (a
    /// frozen one: indefinitely), so never made under the job table's lock.
    ///
    /// The control connection's lock is held from the check to the answer,
    /// and the session's thread takes it before starting a job ([`Self::gate`]):
    /// a cancel meant for a job that has ended cannot reach the next one.
    fn cancel_remote(&self, still_wanted: impl FnOnce() -> bool) {
        let Some(remote) = &self.remote else { return };
        let Ok(control) = remote.control.lock() else {
            return;
        };
        let Some(control) = control.as_ref() else {
            return;
        };
        if !still_wanted() {
            return;
        }
        let cancelled = control
            .prepare("SELECT * FROM quack_cancel(?, ?)")
            .and_then(|mut stmt| {
                stmt.query_map([REMOTE_CATALOG, remote.connection_id.as_str()], |_| Ok(()))
                    .map(|rows| rows.count())
            });
        if let Err(e) = cancelled {
            tracing::warn!("workbook: quack_cancel failed: {e}");
        }
    }

    /// Waits for a cancel under way: called before a job starts.
    fn gate(&self) {
        if let Some(remote) = &self.remote {
            drop(remote.control.lock());
        }
    }
}

/// How often a stop is repeated until the job it targets has ended.
const RESTOP_INTERVAL: Duration = Duration::from_millis(50);

/// Catalog name of the server in a remote session.
const REMOTE_CATALOG: &str = "edge";

/// Memory a remote session's own DuckDB instance may use on the desktop.
const REMOTE_SESSION_MEMORY_LIMIT: &str = "1GB";

#[derive(Debug, Clone, Copy)]
struct Backend {
    /// The connection is a remote session's: the server is attached and the
    /// default catalog.
    remote: bool,
}

struct QueuedJob {
    job_id: String,
    kind: JobKind,
    validated: Validated,
    options: JobOptions,
    submitted: Instant,
}

impl Session {
    /// A session over a clone of the embedded database's connection.
    pub fn local(
        storage: &StorageHandle,
        session_id: impl Into<String>,
        on_event: JobEventSink,
    ) -> Result<Self, WorkbookError> {
        let conn = storage
            .clone_connection_sync()
            .map_err(|e| WorkbookError::Storage(e.to_string()))?;
        Self::spawn(conn, session_id, on_event)
    }

    /// A session on its own in-memory DuckDB instance, with the server
    /// attached as `edge` and made the default catalog (`USE edge`), so
    /// unqualified names are the server's tables and a query that reads only
    /// them is pushed down. TEMP objects stay on the desktop.
    pub fn remote(
        config: &RemoteConfig,
        session_id: impl Into<String>,
        on_event: JobEventSink,
    ) -> Result<Self, WorkbookError> {
        let remote = |e: duckdb::Error| WorkbookError::Remote(e.to_string());
        let conn = Connection::open_in_memory().map_err(remote)?;
        conn.execute_batch(&format!(
            "INSTALL quack; LOAD quack; SET memory_limit = '{REMOTE_SESSION_MEMORY_LIMIT}';"
        ))
        .map_err(remote)?;
        conn.execute_batch(&format!(
            "{}; USE {REMOTE_CATALOG};",
            attach_sql(config, REMOTE_CATALOG)
        ))
        .map_err(remote)?;
        let connection_id: String = conn
            .query_row(
                &format!("SELECT quack_connection_id('{REMOTE_CATALOG}')::VARCHAR"),
                [],
                |r| r.get(0),
            )
            .map_err(remote)?;
        let control = conn.try_clone().map_err(remote)?;
        let stop = RemoteStop {
            control: Mutex::new(Some(control)),
            connection_id,
        };
        Self::start(
            conn,
            session_id.into(),
            on_event,
            Backend { remote: true },
            Some(stop),
        )
    }

    /// A session over `conn`, run as a local session. The session thread
    /// owns the connection from now on.
    pub fn spawn(
        conn: Connection,
        session_id: impl Into<String>,
        on_event: JobEventSink,
    ) -> Result<Self, WorkbookError> {
        Self::start(
            conn,
            session_id.into(),
            on_event,
            Backend { remote: false },
            None,
        )
    }

    fn start(
        conn: Connection,
        id: String,
        on_event: JobEventSink,
        backend: Backend,
        remote_stop: Option<RemoteStop>,
    ) -> Result<Self, WorkbookError> {
        let guard_conn =
            Connection::open_in_memory().map_err(|e| WorkbookError::Internal(e.to_string()))?;
        let catalog_conn = conn
            .try_clone()
            .map_err(|e| WorkbookError::Internal(e.to_string()))?;
        let stopper = Arc::new(Stopper {
            interrupt: conn.interrupt_handle(),
            remote: remote_stop,
        });
        let shared = Arc::new(Shared {
            jobs: Mutex::new(Jobs::default()),
            changed: Condvar::new(),
            on_event,
            closing: AtomicBool::new(false),
            current: Mutex::new(None),
            lost: Mutex::new(None),
        });
        let (tx, rx) = mpsc::channel::<QueuedJob>();
        let thread = {
            let shared = shared.clone();
            let stopper = stopper.clone();
            std::thread::Builder::new()
                .name(format!("workbook-{id}"))
                .spawn(move || {
                    for job in rx {
                        if shared.closing.load(Ordering::SeqCst) {
                            break;
                        }
                        run_job(&conn, &shared, &stopper, job, backend);
                    }
                })
                .map_err(|e| WorkbookError::Internal(e.to_string()))?
        };
        Ok(Self {
            id,
            tx: Mutex::new(Some(tx)),
            shared,
            guard_conn: Mutex::new(guard_conn),
            catalog_conn: Mutex::new(Some(catalog_conn)),
            stopper,
            thread: Mutex::new(Some(thread)),
            abandoned: Mutex::new(None),
        })
    }

    pub fn id(&self) -> &str {
        &self.id
    }

    /// Checks `sql` and queues it. A refused statement returns the guard's
    /// error and creates no job.
    pub fn submit(&self, sql: &str, options: JobOptions) -> Result<JobInfo, WorkbookError> {
        let validated = self.validate(sql)?;
        self.enqueue(validated, JobKind::Query, options)
    }

    /// Checks `sql` and queues an export of all its rows to `path`, an
    /// absolute path in an existing directory; a file there is replaced.
    /// `options.max_rows` does not apply. Only a statement that returns rows
    /// can be exported.
    pub fn export(
        &self,
        sql: &str,
        format: ExportFormat,
        path: PathBuf,
        options: JobOptions,
    ) -> Result<JobInfo, WorkbookError> {
        let validated = self.validate(sql)?;
        let returns_nothing = match &validated.kind {
            StatementKind::Query | StatementKind::Inspect => None,
            StatementKind::Explain { .. } => Some("EXPLAIN"),
            StatementKind::CreateTemp { .. } => Some("CREATE TEMP"),
            StatementKind::Set { .. } => Some("SET"),
        };
        if let Some(what) = returns_nothing {
            return Err(WorkbookError::NotExportable(format!(
                "{what} returns no rows to export"
            )));
        }
        export::check_destination(&path).map_err(WorkbookError::InvalidPath)?;
        self.enqueue(validated, JobKind::Export { format, path }, options)
    }

    fn validate(&self, sql: &str) -> Result<Validated, WorkbookError> {
        let validated = {
            let conn = self
                .guard_conn
                .lock()
                .map_err(|e| WorkbookError::Internal(e.to_string()))?;
            guard::validate(&conn, sql)?
        };
        Ok(validated)
    }

    fn enqueue(
        &self,
        validated: Validated,
        kind: JobKind,
        options: JobOptions,
    ) -> Result<JobInfo, WorkbookError> {
        if let Some(why) = self.shared.lost.lock().ok().and_then(|l| l.clone()) {
            return Err(WorkbookError::SessionLost(why));
        }
        let tx = self
            .tx
            .lock()
            .map_err(|e| WorkbookError::Internal(e.to_string()))?
            .clone()
            .ok_or(WorkbookError::SessionClosed)?;
        let info = JobInfo {
            job_id: uuid::Uuid::new_v4().to_string(),
            session_id: self.id.clone(),
            kind: kind.clone(),
            sql: validated.sql.clone(),
            state: JobState::Queued,
            execution: options.execution,
            submitted_at_ms: now_ms(),
            started_at_ms: None,
            finished_at_ms: None,
            queue_ms: None,
            exec_ms: None,
            row_count: None,
            truncated: false,
            columns: Vec::new(),
            output_bytes: None,
            session_lost: false,
            error: None,
        };
        self.shared.insert(info.clone());
        tx.send(QueuedJob {
            job_id: info.job_id.clone(),
            kind,
            validated,
            options,
            submitted: Instant::now(),
        })
        .map_err(|_| WorkbookError::SessionClosed)?;
        Ok(info)
    }

    pub fn job(&self, job_id: &str) -> Option<JobInfo> {
        let jobs = self.shared.jobs.lock().ok()?;
        jobs.by_id.get(job_id).map(|e| e.info.clone())
    }

    /// The preview of a succeeded job, as an Arrow IPC stream.
    pub fn result_arrow(&self, job_id: &str) -> Option<Arc<Vec<u8>>> {
        let jobs = self.shared.jobs.lock().ok()?;
        jobs.by_id.get(job_id).and_then(|e| e.arrow.clone())
    }

    /// Cancels a job. A queued job is cancelled at once and never runs; a
    /// running one is asked to stop, and its state becomes `cancelled` when it
    /// has (it may also finish first). A finished job is left as it is.
    /// Returns the job's state after the request.
    pub fn cancel(&self, job_id: &str) -> Option<JobInfo> {
        self.shared
            .request_stop(job_id, StopReason::Cancel, &self.stopper)
    }

    /// The session's jobs, oldest first.
    pub fn jobs(&self) -> Vec<JobInfo> {
        let Ok(jobs) = self.shared.jobs.lock() else {
            return Vec::new();
        };
        jobs.order
            .iter()
            .filter_map(|id| jobs.by_id.get(id).map(|e| e.info.clone()))
            .collect()
    }

    /// Stops the running job, cancels the queued ones and joins the thread:
    /// when this returns, the session's connection is closed. Later
    /// submissions fail with [`WorkbookError::SessionClosed`]. Idempotent.
    ///
    /// Waits [`CLOSE_GRACE`] at most. A job still running then waits on a
    /// server that does not answer: it ends cancelled ("the server did not
    /// answer"), and its thread and connection are left to end with the
    /// network wait, whenever that is. Teardown never hangs on the network.
    pub fn close(&self) {
        self.shared.closing.store(true, Ordering::SeqCst);
        if let Ok(mut tx) = self.tx.lock() {
            tx.take();
        }
        // Queued jobs end cancelled; the running one is asked to stop.
        for job in self.jobs() {
            if !job.state.is_terminal() {
                self.shared
                    .request_stop(&job.job_id, StopReason::Cancel, &self.stopper);
            }
        }
        let thread = self.thread.lock().ok().and_then(|mut t| t.take());
        if let Some(thread) = thread {
            // Repeated: a stop sent just before the thread starts a job would
            // be lost, and the thread only checks `closing` between jobs. The
            // server-side cancel goes on in the stopping thread.
            let deadline = Instant::now() + CLOSE_GRACE;
            while !thread.is_finished() && Instant::now() < deadline {
                self.stopper.interrupt();
                std::thread::sleep(Duration::from_millis(20));
            }
            if thread.is_finished() {
                let _ = thread.join();
            } else {
                self.abandon_jobs();
                if let Ok(mut abandoned) = self.abandoned.lock() {
                    *abandoned = Some(thread);
                }
            }
        }
        // Busy only while a cancel or a catalog lookup waits on the server:
        // the connection then closes with the last holder instead.
        if let Some(remote) = &self.stopper.remote
            && let Ok(mut control) = remote.control.try_lock()
        {
            control.take();
        }
        if let Ok(mut catalog) = self.catalog_conn.try_lock() {
            catalog.take();
        }
    }

    /// For an orderly shutdown after [`Session::close`] gave up on a job:
    /// waits up to `timeout` for its thread, which ends when the server
    /// answers at last. True when no thread is left.
    pub fn wait_abandoned(&self, timeout: Duration) -> bool {
        let Ok(mut abandoned) = self.abandoned.lock() else {
            return false;
        };
        let Some(thread) = abandoned.take() else {
            return true;
        };
        let deadline = Instant::now() + timeout;
        while !thread.is_finished() && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(20));
        }
        if thread.is_finished() {
            let _ = thread.join();
            true
        } else {
            *abandoned = Some(thread);
            false
        }
    }

    /// Ends every job still running or queued as cancelled: the server did
    /// not answer.
    fn abandon_jobs(&self) {
        for job in self.jobs() {
            if job.state.is_terminal() {
                continue;
            }
            tracing::warn!("workbook: giving up on job {}: {ABANDONED}", job.job_id);
            self.shared.update(&job.job_id, |e| {
                e.info.state = JobState::Cancelled;
                e.info.finished_at_ms = Some(now_ms());
                e.info.error = Some(ABANDONED.to_string());
            });
        }
    }

    /// The columns of every table and view the session can query, without
    /// waiting for its jobs. In a remote session the recorder's tables are
    /// in the `edge` catalog.
    pub fn schema(&self) -> Result<Vec<SchemaColumn>, WorkbookError> {
        let internal = |e: duckdb::Error| WorkbookError::Internal(e.to_string());
        let catalog = self
            .catalog_conn
            .lock()
            .map_err(|e| WorkbookError::Internal(e.to_string()))?;
        let conn = catalog.as_ref().ok_or(WorkbookError::SessionClosed)?;
        let mut stmt = conn.prepare(SCHEMA_SQL).map_err(internal)?;
        let rows = stmt
            .query_map([], |r| {
                Ok(SchemaColumn {
                    database: r.get(0)?,
                    schema: r.get(1)?,
                    table: r.get(2)?,
                    column: r.get(3)?,
                    data_type: r.get(4)?,
                })
            })
            .map_err(internal)?;
        rows.collect::<Result<_, _>>().map_err(internal)
    }

    /// Waits until the job is finished or `timeout` elapses, and returns its
    /// latest state.
    pub fn wait(&self, job_id: &str, timeout: Duration) -> Option<JobInfo> {
        let jobs = self.shared.jobs.lock().ok()?;
        let (jobs, _) = self
            .shared
            .changed
            .wait_timeout_while(jobs, timeout, |jobs| {
                jobs.by_id
                    .get(job_id)
                    .is_some_and(|e| !e.info.state.is_terminal())
            })
            .ok()?;
        jobs.by_id.get(job_id).map(|e| e.info.clone())
    }
}

impl Drop for Session {
    /// Stops the running job, drops the queued ones and joins the thread, so
    /// the connection is closed when this returns.
    fn drop(&mut self) {
        self.close();
    }
}

impl Shared {
    fn insert(&self, info: JobInfo) {
        if let Ok(mut jobs) = self.jobs.lock() {
            jobs.order.push(info.job_id.clone());
            jobs.by_id.insert(
                info.job_id.clone(),
                JobEntry {
                    info: info.clone(),
                    arrow: None,
                    stop: None,
                },
            );
        }
        (self.on_event)(&info);
    }

    /// Marks a queued job running and returns true, or returns false for a
    /// job cancelled while it waited.
    fn start_job(&self, job_id: &str, queue_ms: u64) -> bool {
        let info = {
            let Ok(mut jobs) = self.jobs.lock() else {
                return false;
            };
            let Some(entry) = jobs.by_id.get_mut(job_id) else {
                return false;
            };
            if entry.info.state != JobState::Queued {
                return false;
            }
            if let Ok(mut current) = self.current.lock() {
                *current = Some(job_id.to_string());
            }
            entry.info.state = JobState::Running;
            entry.info.started_at_ms = Some(now_ms());
            entry.info.queue_ms = Some(queue_ms);
            entry.info.clone()
        };
        (self.on_event)(&info);
        self.changed.notify_all();
        true
    }

    /// See [`Session::cancel`]; a timeout is the same request from the
    /// watchdog.
    ///
    /// The local interrupt is sent while the job table is locked, so the job
    /// cannot end and the next one start in between; the server-side cancel,
    /// a network call, is sent by another thread (see [`Stopper::cancel_remote`]
    /// for how it cannot reach the next job). Both are repeated until the job
    /// has ended: a job is marked running just before DuckDB starts its query,
    /// and DuckDB drops an interrupt that arrives before the query does.
    ///
    /// Returns at once: a frozen server delays the cancel, never the caller.
    fn request_stop(
        self: &Arc<Self>,
        job_id: &str,
        reason: StopReason,
        stopper: &Arc<Stopper>,
    ) -> Option<JobInfo> {
        let (info, changed) = {
            let mut jobs = self.jobs.lock().ok()?;
            let entry = jobs.by_id.get_mut(job_id)?;
            let changed = match entry.info.state {
                JobState::Queued if reason == StopReason::Cancel => {
                    entry.info.state = JobState::Cancelled;
                    entry.info.finished_at_ms = Some(now_ms());
                    true
                }
                JobState::Running if entry.stop.is_none() => {
                    entry.stop = Some(reason);
                    stopper.interrupt();
                    self.keep_stopping(job_id, stopper);
                    false
                }
                _ => false,
            };
            let info = entry.info.clone();
            if changed {
                jobs.prune();
            }
            (info, changed)
        };
        if changed {
            (self.on_event)(&info);
            self.changed.notify_all();
        }
        Some(info)
    }

    /// On its own thread: cancels the job on the server, then repeats the
    /// stop every [`RESTOP_INTERVAL`] while the job still runs, the interrupt
    /// under the job table's lock (see [`Shared::request_stop`]).
    ///
    /// A remote job still running [`STOP_GRACE`] after the stop waits on a
    /// server that does not answer: it is given up on, and the session is
    /// lost. The cancel goes on being sent until the thread lets go of the
    /// job, so a server that wakes up still gets it.
    fn keep_stopping(self: &Arc<Self>, job_id: &str, stopper: &Arc<Stopper>) {
        let (shared, stopper, job_id) = (self.clone(), stopper.clone(), job_id.to_string());
        if stopper.remote.is_some() {
            // Its own timer: the cancel below may itself wait on the server.
            let (shared, job_id) = (shared.clone(), job_id.clone());
            std::thread::spawn(move || {
                std::thread::sleep(STOP_GRACE);
                if shared.is_running(&job_id) {
                    shared.give_up(&job_id);
                }
            });
        }
        std::thread::spawn(move || {
            loop {
                stopper.cancel_remote(|| shared.is_running(&job_id));
                std::thread::sleep(RESTOP_INTERVAL);
                if !shared.is_running(&job_id) {
                    return;
                }
                stopper.interrupt();
            }
        });
    }

    /// Whether the session's thread is still executing this job.
    fn is_running(&self, job_id: &str) -> bool {
        self.current
            .lock()
            .is_ok_and(|current| current.as_deref() == Some(job_id))
    }

    /// Ends a job its server does not let go of, and loses the session.
    /// Once only: a job already ended is left as it is.
    fn give_up(&self, job_id: &str) {
        self.set_lost(ABANDONED);
        self.update(job_id, |e| {
            e.info.state = match e.stop {
                Some(StopReason::Timeout) => JobState::TimedOut,
                _ => JobState::Cancelled,
            };
            e.info.finished_at_ms = Some(now_ms());
            e.info.error = Some(ABANDONED.to_string());
            e.info.session_lost = true;
        });
    }

    fn set_lost(&self, why: &str) {
        if let Ok(mut lost) = self.lost.lock() {
            lost.get_or_insert_with(|| why.to_string());
        }
    }

    /// Applies `change` to the job, wakes waiters and emits the new state.
    /// A job already final is left as it is: one given up on (see
    /// [`Session::close`]) keeps that end if its thread ever comes back.
    fn update(&self, job_id: &str, change: impl FnOnce(&mut JobEntry)) {
        let info = {
            let Ok(mut jobs) = self.jobs.lock() else {
                return;
            };
            let Some(entry) = jobs.by_id.get_mut(job_id) else {
                return;
            };
            if entry.info.state.is_terminal() {
                return;
            }
            change(entry);
            let info = entry.info.clone();
            if info.state.is_terminal() {
                jobs.prune();
            }
            info
        };
        (self.on_event)(&info);
        self.changed.notify_all();
    }
}

/// What a succeeded job produced.
enum Outcome {
    Preview(Preview),
    Export(export::ExportOutcome),
}

/// The preview of one statement.
struct Preview {
    columns: Vec<ColumnInfo>,
    row_count: u64,
    truncated: bool,
    arrow: Vec<u8>,
}

fn run_job(
    conn: &Connection,
    shared: &Arc<Shared>,
    stopper: &Arc<Stopper>,
    job: QueuedJob,
    backend: Backend,
) {
    // A cancel of the previous job may still be on its way to the server.
    stopper.gate();
    let started = Instant::now();
    let queue_ms = started.duration_since(job.submitted).as_millis() as u64;
    if !shared.start_job(&job.job_id, queue_ms) {
        return;
    }

    // The watchdog: stops the job at its timeout unless told it is done.
    let (done, done_rx) = mpsc::channel::<()>();
    let watchdog = job.options.timeout.map(|timeout| {
        let (shared, stopper, job_id) = (shared.clone(), stopper.clone(), job.job_id.clone());
        std::thread::spawn(move || {
            if done_rx.recv_timeout(timeout) == Err(mpsc::RecvTimeoutError::Timeout) {
                shared.request_stop(&job_id, StopReason::Timeout, &stopper);
            }
        })
    });

    let work = || match &job.kind {
        JobKind::Query => {
            execute(conn, &job.validated, job.options.max_rows, backend).map(Outcome::Preview)
        }
        JobKind::Export { format, path } => {
            export::write_export(conn, &job.validated.sql, *format, path).map(Outcome::Export)
        }
    };
    let outcome = if backend.remote && job.options.execution == Execution::Local {
        without_pushdown(conn, work)
    } else {
        work()
    }
    .map_err(explain_error);
    if backend.remote && outcome.as_ref().is_err_and(|e| !is_connection_lost(e)) {
        end_aborted_server_transaction(conn);
    }
    let exec_ms = started.elapsed().as_millis() as u64;
    drop(done);
    if let Some(watchdog) = watchdog {
        let _ = watchdog.join();
    }
    let timeout = job.options.timeout.unwrap_or_default();
    shared.update(&job.job_id, |e| {
        e.info.finished_at_ms = Some(now_ms());
        e.info.exec_ms = Some(exec_ms);
        match (outcome, e.stop) {
            (Err(_), Some(StopReason::Cancel)) => e.info.state = JobState::Cancelled,
            (Err(_), Some(StopReason::Timeout)) => {
                e.info.state = JobState::TimedOut;
                e.info.error = Some(format!("timed out after {} s", timeout.as_secs_f64()));
            }
            (outcome, _) => match outcome {
                Ok(Outcome::Preview(p)) => {
                    e.info.state = JobState::Succeeded;
                    e.info.columns = p.columns;
                    e.info.row_count = Some(p.row_count);
                    e.info.truncated = p.truncated;
                    e.arrow = Some(Arc::new(p.arrow));
                }
                Ok(Outcome::Export(x)) => {
                    e.info.state = JobState::Succeeded;
                    e.info.columns = x.columns;
                    e.info.row_count = Some(x.row_count);
                    e.info.output_bytes = Some(x.bytes);
                }
                Err(message) => {
                    if backend.remote && is_connection_lost(&message) {
                        e.info.session_lost = true;
                        shared.set_lost(&message);
                    }
                    e.info.state = JobState::Failed;
                    e.info.error = Some(message);
                }
            },
        }
    });
    if let Ok(mut current) = shared.current.lock() {
        current.take();
    }
}

/// Ends the server-side transaction a stopped or failed remote job can
/// leave behind.
///
/// A remote query stopped at the wrong moment (measured: under load, about
/// one stop in three) leaves the session's connection **on the server**
/// inside an aborted transaction. Every later job of the session then fails
/// with "Current transaction is aborted (please ROLLBACK)", and a ROLLBACK
/// on the local connection does not reach it: it has to run on the server,
/// as `storage::receivers` does after a failed write. With no transaction
/// open there, the ROLLBACK fails harmlessly ("no transaction is active"),
/// so its error is ignored. The guard refuses BEGIN, so this never rolls
/// back work a user meant to keep.
fn end_aborted_server_transaction(conn: &Connection) {
    let _ = conn.execute_batch(&format!(
        "SELECT * FROM quack_query_by_name('{REMOTE_CATALOG}', 'ROLLBACK')"
    ));
}

/// Runs the statement and keeps at most `max_rows` rows. The result is
/// streamed, so reading stops at the first row past the limit and the rest is
/// never produced.
///
/// A remote session also wraps a plain query in `LIMIT max_rows + 1`, so the
/// limit is part of what is pushed to the server and the server sends at most
/// that many rows.
fn execute(
    conn: &Connection,
    validated: &Validated,
    max_rows: usize,
    backend: Backend,
) -> Result<Preview, String> {
    let sql = if backend.remote && validated.previewable() {
        format!("SELECT * FROM ({}\n) LIMIT {}", validated.sql, max_rows + 1)
    } else {
        validated.sql.clone()
    };
    let mut stmt = conn.prepare(&sql).map_err(|e| e.to_string())?;
    let stream = stmt.stream_arrow([]).map_err(|e| e.to_string())?;
    let schema = stream.get_schema();
    let columns = schema
        .fields()
        .iter()
        .map(|f| ColumnInfo {
            name: f.name().clone(),
            data_type: f.data_type().to_string(),
        })
        .collect();

    let mut writer = StreamWriter::try_new(Vec::new(), &schema).map_err(|e| e.to_string())?;
    let mut rows = 0usize;
    let mut truncated = false;
    for batch in stream {
        let batch = batch.map_err(|e| e.to_string())?;
        let room = max_rows - rows;
        if batch.num_rows() > room {
            truncated = true;
            if room > 0 {
                writer
                    .write(&batch.slice(0, room))
                    .map_err(|e| e.to_string())?;
                rows += room;
            }
            break;
        }
        writer.write(&batch).map_err(|e| e.to_string())?;
        rows += batch.num_rows();
    }
    writer.finish().map_err(|e| e.to_string())?;
    let arrow = writer.into_inner().map_err(|e| e.to_string())?;
    Ok(Preview {
        columns,
        row_count: rows as u64,
        truncated,
        arrow,
    })
}

/// Runs `f` with DuckDB's remote pushdown disabled, then restores the
/// session's previous setting. The setting is global to the instance, which
/// is the session's own in a remote session.
fn without_pushdown<T>(
    conn: &Connection,
    f: impl FnOnce() -> Result<T, String>,
) -> Result<T, String> {
    let previous: String = conn
        .query_row("SELECT current_setting('disabled_optimizers')", [], |r| {
            r.get(0)
        })
        .map_err(|e| e.to_string())?;
    let disabled = if previous.trim().is_empty() {
        "remote_pushdown".to_string()
    } else {
        format!("{previous},remote_pushdown")
    };
    conn.execute_batch(&format!("SET disabled_optimizers = '{disabled}'"))
        .map_err(|e| e.to_string())?;
    let result = f();
    let restored = conn
        .execute_batch(&format!("SET disabled_optimizers = '{previous}'"))
        .map_err(|e| format!("could not restore the pushdown: {e}"));
    let value = result?;
    restored.map(|()| value)
}

/// Adds what to do to DuckDB errors a workbook user can act on.
fn explain_error(message: String) -> String {
    if message.contains("Multiple streaming scans") {
        format!(
            "{message}\n\nThis query combines the server's tables in a way that cannot run \
             here: on the server, it must read only the server's tables (no local TEMP \
             table joined to two of them); on the desktop, it can read only one of them. \
             Materialize the server part first (CREATE TEMP TABLE x AS SELECT ... FROM the \
             server's tables), then query x."
        )
    } else if message.contains("query was cancelled") {
        // Reached only when no stop was asked here (a stop asked here ends
        // the job cancelled or timed out, whatever its message).
        format!(
            "{message}\n\nThe server cancelled this query. It ran longer than the server \
             allows (the recorder's share_max_query_seconds), or the server was stopping."
        )
    } else {
        message
    }
}

fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

#[cfg(test)]
mod tests {
    use super::*;
    use arrow::array::{Array, Int64Array, StringArray};
    use arrow::ipc::reader::StreamReader;
    use arrow::record_batch::RecordBatch;

    const WAIT: Duration = Duration::from_secs(30);

    fn session() -> Session {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE flights AS
             SELECT 'F' || range AS callsign, range * 100 AS altitude FROM range(50)",
        )
        .unwrap();
        Session::spawn(conn, "s1", no_events()).unwrap()
    }

    fn run(s: &Session, sql: &str, options: JobOptions) -> JobInfo {
        let job = s.submit(sql, options).unwrap();
        let done = s.wait(&job.job_id, WAIT).unwrap();
        assert!(done.state.is_terminal(), "{sql}: still {:?}", done.state);
        done
    }

    fn batches(bytes: &[u8]) -> Vec<RecordBatch> {
        StreamReader::try_new(bytes, None)
            .unwrap()
            .map(|b| b.unwrap())
            .collect()
    }

    #[test]
    fn a_query_returns_typed_columns_and_its_rows_as_arrow() {
        let s = session();
        let job = run(
            &s,
            "SELECT callsign, altitude FROM flights WHERE altitude < 300 ORDER BY altitude",
            JobOptions::default(),
        );
        assert_eq!(job.state, JobState::Succeeded, "{:?}", job.error);
        assert_eq!(job.session_id, "s1");
        assert_eq!(job.row_count, Some(3));
        assert!(!job.truncated);
        assert_eq!(
            job.columns,
            vec![
                ColumnInfo {
                    name: "callsign".into(),
                    data_type: "Utf8".into()
                },
                ColumnInfo {
                    name: "altitude".into(),
                    data_type: "Int64".into()
                },
            ]
        );

        let bytes = s.result_arrow(&job.job_id).unwrap();
        let b = batches(&bytes);
        let calls: Vec<&str> = b
            .iter()
            .flat_map(|b| {
                let a = b.column(0).as_any().downcast_ref::<StringArray>().unwrap();
                (0..a.len()).map(move |i| a.value(i))
            })
            .collect();
        assert_eq!(calls, ["F0", "F1", "F2"]);
        let alt = b[0]
            .column(1)
            .as_any()
            .downcast_ref::<Int64Array>()
            .unwrap();
        assert_eq!(alt.value(2), 200);
    }

    #[test]
    fn the_preview_stops_at_max_rows_and_says_so() {
        let s = session();
        let small = JobOptions {
            max_rows: 10,
            ..JobOptions::default()
        };
        let job = run(&s, "SELECT * FROM range(25)", small);
        assert_eq!((job.row_count, job.truncated), (Some(10), true));
        let rows: usize = batches(&s.result_arrow(&job.job_id).unwrap())
            .iter()
            .map(RecordBatch::num_rows)
            .sum();
        assert_eq!(rows, 10);

        let job = run(&s, "SELECT * FROM range(10)", small);
        assert_eq!(
            (job.row_count, job.truncated),
            (Some(10), false),
            "exactly max_rows"
        );

        // Across DuckDB's 2048-row chunks.
        let job = run(
            &s,
            "SELECT * FROM range(100000)",
            JobOptions {
                max_rows: 5000,
                ..JobOptions::default()
            },
        );
        assert_eq!((job.row_count, job.truncated), (Some(5000), true));
        let rows: usize = batches(&s.result_arrow(&job.job_id).unwrap())
            .iter()
            .map(RecordBatch::num_rows)
            .sum();
        assert_eq!(rows, 5000);
    }

    #[test]
    fn an_empty_result_still_carries_its_columns() {
        let s = session();
        let job = run(
            &s,
            "SELECT callsign FROM flights WHERE false",
            JobOptions::default(),
        );
        assert_eq!(job.state, JobState::Succeeded);
        assert_eq!(job.row_count, Some(0));
        assert_eq!(job.columns.len(), 1);
        let bytes = s.result_arrow(&job.job_id).unwrap();
        let reader = StreamReader::try_new(&bytes[..], None).unwrap();
        assert_eq!(reader.schema().field(0).name(), "callsign");
    }

    #[test]
    fn jobs_run_one_at_a_time_in_submission_order() {
        let s = session();
        // Submitted back to back, without waiting: each depends on the previous.
        let a = s
            .submit(
                "CREATE TEMP TABLE big AS SELECT * FROM range(3000000)",
                JobOptions::default(),
            )
            .unwrap();
        let b = s
            .submit(
                "CREATE TEMP VIEW v AS SELECT count(*) AS n FROM big",
                JobOptions::default(),
            )
            .unwrap();
        let c = s.submit("SELECT n FROM v", JobOptions::default()).unwrap();
        assert_eq!(a.state, JobState::Queued);

        let c = s.wait(&c.job_id, WAIT).unwrap();
        let a = s.job(&a.job_id).unwrap();
        let b = s.job(&b.job_id).unwrap();
        for j in [&a, &b, &c] {
            assert_eq!(j.state, JobState::Succeeded, "{}: {:?}", j.sql, j.error);
        }
        assert!(b.started_at_ms >= a.finished_at_ms);
        assert!(c.started_at_ms >= b.finished_at_ms);
        // c waited from its own submission until a and b were done (1 ms of
        // slack: queue_ms comes from an Instant, the stamps from the clock).
        let behind_a = (a.finished_at_ms.unwrap() - c.submitted_at_ms) as u64;
        assert!(
            c.queue_ms.unwrap() + 1 >= behind_a,
            "c waited behind a: {c:?} {a:?}"
        );
    }

    #[test]
    fn timings_are_recorded() {
        let s = session();
        let job = run(
            &s,
            "SELECT count(*) FROM range(1000)",
            JobOptions::default(),
        );
        let (sub, start, end) = (
            job.submitted_at_ms,
            job.started_at_ms.unwrap(),
            job.finished_at_ms.unwrap(),
        );
        assert!(sub <= start && start <= end);
        assert!(job.queue_ms.is_some() && job.exec_ms.is_some());
    }

    #[test]
    fn a_refused_statement_creates_no_job() {
        let s = session();
        let err = s
            .submit("DELETE FROM flights", JobOptions::default())
            .unwrap_err();
        assert!(
            matches!(err, WorkbookError::Guard(guard::GuardError::NotAQuery(_))),
            "{err:?}"
        );
    }

    #[test]
    fn a_failing_query_is_a_failed_job() {
        let s = session();
        let job = run(&s, "SELECT * FROM no_such_table", JobOptions::default());
        assert_eq!(job.state, JobState::Failed);
        assert!(
            job.error.as_deref().unwrap().contains("no_such_table"),
            "{:?}",
            job.error
        );
        assert!(s.result_arrow(&job.job_id).is_none());
        // The session goes on.
        assert_eq!(
            run(&s, "SELECT 1", JobOptions::default()).state,
            JobState::Succeeded
        );
    }

    #[test]
    fn settings_temp_objects_and_inspection_statements_run() {
        let s = session();
        for sql in [
            "SET search_path = 'main'",
            "CREATE TEMP TABLE t AS SELECT 1 AS x",
            "DESCRIBE t",
            "EXPLAIN SELECT * FROM t",
            "PRAGMA table_info('flights')",
            "SUMMARIZE flights",
        ] {
            let job = run(&s, sql, JobOptions::default());
            assert_eq!(job.state, JobState::Succeeded, "{sql}: {:?}", job.error);
        }
        assert_eq!(
            run(&s, "PRAGMA table_info('flights')", JobOptions::default()).row_count,
            Some(2)
        );
    }

    #[test]
    fn sessions_over_one_database_have_separate_state() {
        let storage = StorageHandle::open(crate::types::StorageConfig {
            db_path: None,
            source_id: "test".into(),
            gap_threshold_ms: 3_600_000,
            share: None,
            remote: None,
        })
        .unwrap();
        let a = Session::local(&storage, "a", no_events()).unwrap();
        let b = Session::local(&storage, "b", no_events()).unwrap();
        let job = run(
            &a,
            "CREATE TEMP TABLE mine AS SELECT count(*) AS n FROM positions",
            JobOptions::default(),
        );
        assert_eq!(job.state, JobState::Succeeded, "{:?}", job.error);
        assert_eq!(
            run(&a, "SELECT n FROM mine", JobOptions::default()).state,
            JobState::Succeeded
        );
        assert_eq!(
            run(&b, "SELECT n FROM mine", JobOptions::default()).state,
            JobState::Failed
        );
    }

    #[test]
    fn every_state_change_is_an_event() {
        let seen = Arc::new(Mutex::new(Vec::new()));
        let sink = {
            let seen = seen.clone();
            Arc::new(move |j: &JobInfo| seen.lock().unwrap().push((j.job_id.clone(), j.state)))
        };
        let s = Session::spawn(Connection::open_in_memory().unwrap(), "s", sink).unwrap();
        let job = run(&s, "SELECT 1", JobOptions::default());
        let states: Vec<JobState> = seen
            .lock()
            .unwrap()
            .iter()
            .filter(|(id, _)| *id == job.job_id)
            .map(|(_, st)| *st)
            .collect();
        assert_eq!(
            states,
            [JobState::Queued, JobState::Running, JobState::Succeeded]
        );
    }

    /// Hours of work: stopped only by a cancel or a timeout.
    const ENDLESS: &str = "SELECT count(*) FROM range(1000000) a, range(1000000) b \
                           WHERE hash(a.range * 7 + b.range) = 42";

    fn wait_running(s: &Session, job_id: &str) {
        let deadline = Instant::now() + WAIT;
        while s.job(job_id).unwrap().state != JobState::Running {
            assert!(Instant::now() < deadline, "never started");
            std::thread::sleep(Duration::from_millis(5));
        }
    }

    #[test]
    fn the_schema_answers_while_a_job_runs() {
        // For the editor's completion: it must not queue behind the job.
        let s = session();
        let job = s.submit(ENDLESS, JobOptions::default()).unwrap();
        wait_running(&s, &job.job_id);

        let t0 = Instant::now();
        let columns = s.schema().unwrap();
        assert!(t0.elapsed() < Duration::from_secs(2), "{:?}", t0.elapsed());
        let callsign = columns
            .iter()
            .find(|c| c.table == "flights" && c.column == "callsign")
            .expect("flights.callsign");
        assert_eq!(callsign.data_type, "VARCHAR");
        assert!(
            !columns
                .iter()
                .any(|c| c.schema == "information_schema" || c.schema == "pg_catalog"),
            "DuckDB's own catalog is left out"
        );

        s.cancel(&job.job_id).unwrap();
        s.wait(&job.job_id, WAIT).unwrap();
    }

    #[test]
    fn a_closed_session_has_no_schema() {
        // Its catalog connection is a clone of the database's: it must close
        // with the session, or a released database stays open.
        let s = session();
        s.close();
        assert!(matches!(s.schema(), Err(WorkbookError::SessionClosed)));
    }

    #[test]
    fn cancelling_a_running_job_stops_it_and_the_session_goes_on() {
        let s = session();
        let job = s.submit(ENDLESS, JobOptions::default()).unwrap();
        wait_running(&s, &job.job_id);
        let t0 = Instant::now();
        s.cancel(&job.job_id).unwrap();
        let done = s.wait(&job.job_id, WAIT).unwrap();
        assert_eq!(done.state, JobState::Cancelled, "{:?}", done.error);
        assert!(
            t0.elapsed() < Duration::from_secs(5),
            "took {:?}",
            t0.elapsed()
        );
        assert!(done.finished_at_ms.is_some() && done.exec_ms.is_some());
        assert_eq!(
            run(&s, "SELECT 1", JobOptions::default()).state,
            JobState::Succeeded
        );
    }

    #[test]
    fn a_cancel_sent_just_as_the_job_starts_is_not_lost() {
        // The job is marked running just before DuckDB starts the query, and
        // DuckDB drops an interrupt sent before that. The stop is repeated
        // until the job has ended.
        let s = session();
        for round in 0..40 {
            let job = s.submit(ENDLESS, JobOptions::default()).unwrap();
            while s.job(&job.job_id).unwrap().state != JobState::Running {
                std::hint::spin_loop();
            }
            s.cancel(&job.job_id).unwrap();
            let done = s.wait(&job.job_id, Duration::from_secs(10)).unwrap();
            assert_eq!(done.state, JobState::Cancelled, "round {round}");
        }
    }

    #[test]
    fn a_cancelled_queued_job_never_runs() {
        let s = session();
        let long = s.submit(ENDLESS, JobOptions::default()).unwrap();
        let queued = s
            .submit(
                "CREATE TEMP TABLE q AS SELECT 1 AS x",
                JobOptions::default(),
            )
            .unwrap();
        let info = s.cancel(&queued.job_id).unwrap();
        assert_eq!(info.state, JobState::Cancelled, "immediately");
        assert_eq!(info.started_at_ms, None);
        s.cancel(&long.job_id).unwrap();
        assert_eq!(
            s.wait(&long.job_id, WAIT).unwrap().state,
            JobState::Cancelled
        );
        assert_eq!(
            s.job(&queued.job_id).unwrap().started_at_ms,
            None,
            "skipped"
        );
        assert_eq!(
            run(&s, "SELECT * FROM q", JobOptions::default()).state,
            JobState::Failed
        );
    }

    #[test]
    fn a_job_past_its_timeout_is_stopped_as_timed_out() {
        let s = session();
        let options = JobOptions {
            timeout: Some(Duration::from_millis(300)),
            ..JobOptions::default()
        };
        let done = run(&s, ENDLESS, options);
        assert_eq!(done.state, JobState::TimedOut);
        assert!(
            done.error.as_deref().unwrap().contains("timed out"),
            "{:?}",
            done.error
        );
        assert!(done.exec_ms.unwrap() >= 300);
        // A job that finishes in time is not touched by its timeout.
        assert_eq!(run(&s, "SELECT 1", options).state, JobState::Succeeded);
    }

    #[test]
    fn the_default_timeout_is_five_minutes() {
        assert_eq!(
            JobOptions::default().timeout,
            Some(Duration::from_secs(300))
        );
    }

    #[test]
    fn a_query_the_server_cancelled_says_the_server_has_a_limit() {
        // What a desktop receives when the recorder's reaper cancels its
        // query (share_max_query_seconds); it never asked for a stop.
        let shown = explain_error("INTERRUPT Error: Interrupted: query was cancelled".into());
        assert!(shown.starts_with("INTERRUPT Error"), "{shown}");
        assert!(shown.contains("share_max_query_seconds"), "{shown}");
        assert_eq!(
            explain_error("Parser Error: oops".into()),
            "Parser Error: oops"
        );
    }

    #[test]
    fn cancelling_a_finished_job_changes_nothing() {
        let s = session();
        let done = run(&s, "SELECT 1", JobOptions::default());
        assert_eq!(s.cancel(&done.job_id).unwrap(), done);
        assert!(s.cancel("nope").is_none());
    }

    #[test]
    fn a_stop_that_arrives_when_nothing_runs_does_not_hit_the_next_job() {
        // A cancel can lose the race with the end of its job. DuckDB must not
        // keep the interrupt for whatever runs next.
        let s = session();
        s.stopper.interrupt();
        assert_eq!(
            run(&s, "SELECT 1", JobOptions::default()).state,
            JobState::Succeeded
        );
    }

    #[test]
    fn dropping_a_session_stops_its_running_job() {
        let s = session();
        let job = s.submit(ENDLESS, JobOptions::default()).unwrap();
        wait_running(&s, &job.job_id);
        let t0 = Instant::now();
        drop(s);
        assert!(
            t0.elapsed() < Duration::from_secs(5),
            "took {:?}",
            t0.elapsed()
        );
    }

    #[test]
    fn only_the_last_finished_jobs_are_kept() {
        let s = session();
        let jobs: Vec<JobInfo> = (0..KEPT_FINISHED_JOBS + 2)
            .map(|i| run(&s, &format!("SELECT {i}"), JobOptions::default()))
            .collect();
        for gone in &jobs[..2] {
            assert!(s.job(&gone.job_id).is_none(), "evicted");
            assert!(s.result_arrow(&gone.job_id).is_none());
        }
        for kept in &jobs[2..] {
            assert_eq!(s.job(&kept.job_id).unwrap().state, JobState::Succeeded);
        }
        assert_eq!(s.jobs().len(), KEPT_FINISHED_JOBS);
    }

    #[test]
    fn queued_and_running_jobs_are_never_evicted() {
        let s = session();
        let long = s.submit(ENDLESS, JobOptions::default()).unwrap();
        let queued: Vec<JobInfo> = (0..KEPT_FINISHED_JOBS + 1)
            .map(|i| {
                s.submit(&format!("SELECT {i}"), JobOptions::default())
                    .unwrap()
            })
            .collect();
        // Cancelling queued jobs finishes them: only the last five stay.
        for q in &queued {
            s.cancel(&q.job_id);
        }
        assert!(s.job(&long.job_id).is_some(), "the running job stays");
        assert_eq!(s.jobs().len(), KEPT_FINISHED_JOBS + 1);
        s.cancel(&long.job_id);
    }

    #[test]
    fn jobs_are_listed_in_submission_order() {
        let s = session();
        let a = run(&s, "SELECT 1", JobOptions::default());
        let b = run(&s, "SELECT 2", JobOptions::default());
        let ids: Vec<String> = s.jobs().into_iter().map(|j| j.job_id).collect();
        assert_eq!(ids, [a.job_id, b.job_id]);
    }

    #[test]
    fn a_closed_session_refuses_jobs_and_has_closed_its_connection() {
        let s = session();
        let job = s.submit(ENDLESS, JobOptions::default()).unwrap();
        wait_running(&s, &job.job_id);
        s.close();
        assert_eq!(s.job(&job.job_id).unwrap().state, JobState::Cancelled);
        assert!(matches!(
            s.submit("SELECT 1", JobOptions::default()),
            Err(WorkbookError::SessionClosed)
        ));
        s.close(); // idempotent
    }

    #[test]
    fn unknown_jobs_are_none() {
        let s = session();
        assert!(s.job("nope").is_none());
        assert!(s.result_arrow("nope").is_none());
        assert!(s.wait("nope", Duration::from_millis(1)).is_none());
    }
}
