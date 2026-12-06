//! SQL workbook: free-form SQL over DuckDB, one stateful session per tab.
//!
//! - [`guard`]: what a workbook statement may be, checked before it runs.
//! - [`session`]: a connection with its own state, run by a dedicated
//!   thread that executes jobs in submission order.
//! - [`export`]: a query's rows written to CSV, Parquet, Arrow or Avro.
//! - [`manager`]: the open sessions (at most four) and job lookup by id.
//!
//! Plan: `adsb-pulsar-client-desktop/docs/plans/2026-12-05-sql-workbook.md`.

pub mod export;
pub mod guard;
pub mod manager;
pub mod session;

use thiserror::Error;

pub use export::ExportFormat;
pub use guard::{GuardError, StatementKind, TempObject, Validated, validate};
pub use manager::{MAX_SESSIONS, SessionInfo, SessionSource, WorkbookManager};
pub use session::{
    CLOSE_GRACE, ColumnInfo, DEFAULT_MAX_ROWS, DEFAULT_TIMEOUT, Execution, JobEventSink, JobInfo,
    JobKind, JobOptions, JobState, KEPT_FINISHED_JOBS, STOP_GRACE, SchemaColumn, Session,
    no_events,
};

#[derive(Debug, Error)]
pub enum WorkbookError {
    /// The statement was refused before running.
    #[error(transparent)]
    Guard(#[from] GuardError),
    /// The remote session could not attach the server.
    #[error("cannot reach the server: {0}")]
    Remote(String),
    #[error("storage unavailable: {0}")]
    Storage(String),
    #[error("the session is closed")]
    SessionClosed,
    /// The remote session's connection is gone (see `JobInfo::session_lost`).
    #[error("the connection to the server was lost ({0}); open a new session")]
    SessionLost(String),
    /// Only a statement that returns rows can be exported.
    #[error("cannot export this statement: {0}")]
    NotExportable(String),
    #[error("{0}")]
    InvalidPath(String),
    #[error("no session `{0}`")]
    UnknownSession(String),
    #[error("{0} SQL sessions are already open; close one first")]
    TooManySessions(usize),
    /// The workbook was shut down (database released or swapped).
    #[error("the SQL workbook is closed")]
    ShutDown,
    #[error("workbook failure: {0}")]
    Internal(String),
}
