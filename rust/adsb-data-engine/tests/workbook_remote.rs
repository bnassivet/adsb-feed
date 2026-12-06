//! Workbook sessions against a Quack server in the same process: what a
//! remote desktop's SQL tab does against the recorder.
//!
//! The `quack` extension is fetched on first use; without it these tests
//! return early, as in `quack_pushdown.rs`.
//!
//! Teardown order: a session (the Quack client) is dropped before the server,
//! or closing the client blocks (storage.rs,
//! `closing_a_shared_database_lets_attached_clients_close`).

use std::time::Duration;

use adsb_data_engine::types::RemoteConfig;
use adsb_data_engine::workbook::{
    Execution, JobInfo, JobOptions, JobState, Session, WorkbookError, no_events,
};
use arrow::array::{Array, StringArray};
use arrow::ipc::reader::StreamReader;
use duckdb::Connection;

const WAIT: Duration = Duration::from_secs(60);

/// A served database holding `positions` (20,000 rows over 50 aircraft) and
/// `flights` (50 rows). `None` when the extension cannot be loaded.
fn server() -> Option<(Connection, RemoteConfig)> {
    let server = Connection::open_in_memory().unwrap();
    if let Err(e) = server.execute_batch("INSTALL quack; LOAD quack;") {
        let msg = e.to_string().to_lowercase();
        assert!(msg.contains("extension") || msg.contains("quack"), "{e}");
        return None;
    }
    let port = std::net::TcpListener::bind("127.0.0.1:0")
        .unwrap()
        .local_addr()
        .unwrap()
        .port();
    server
        .execute_batch(&format!(
            "CREATE TABLE positions AS
               SELECT 'H' || (i % 50) AS hex_ident, i * 1000 AS timestamp_ms,
                      i % 40000 AS altitude
               FROM range(20000) r(i);
             CREATE TABLE flights AS
               SELECT 'H' || i AS hex_ident, 'CS' || i AS callsign FROM range(50) r(i);
             CALL quack_serve('quack:localhost:{port}', token := 'workbook-test');"
        ))
        .unwrap();
    let config = RemoteConfig {
        uri: format!("quack:localhost:{port}"),
        token: Some("workbook-test".into()),
        disable_ssl: None,
    };
    Some((server, config))
}

const JOIN: &str = "SELECT f.callsign, count(*) AS n \
                    FROM positions p JOIN flights f USING (hex_ident) \
                    GROUP BY ALL ORDER BY n DESC, f.callsign";

fn run(s: &Session, sql: &str, options: JobOptions) -> JobInfo {
    let job = s.submit(sql, options).unwrap();
    let done = s.wait(&job.job_id, WAIT).unwrap();
    assert!(done.state.is_terminal(), "{sql}: still {:?}", done.state);
    done
}

fn on_server() -> JobOptions {
    JobOptions::default()
}

fn on_desktop() -> JobOptions {
    JobOptions {
        execution: Execution::Local,
        ..JobOptions::default()
    }
}

/// Every string in the job's preview, in order.
fn strings(s: &Session, job: &JobInfo) -> Vec<String> {
    let bytes = s.result_arrow(&job.job_id).unwrap();
    let mut out = Vec::new();
    for batch in StreamReader::try_new(&bytes[..], None).unwrap() {
        let batch = batch.unwrap();
        for col in batch.columns() {
            if let Some(a) = col.as_any().downcast_ref::<StringArray>() {
                out.extend((0..a.len()).map(|i| a.value(i).to_string()));
            }
        }
    }
    out
}

#[test]
fn a_join_of_unqualified_tables_runs_on_the_server() {
    let Some((server, config)) = server() else {
        return;
    };
    let s = Session::remote(&config, "r1", no_events()).unwrap();

    let job = run(&s, JOIN, on_server());
    assert_eq!(job.state, JobState::Succeeded, "{:?}", job.error);
    assert_eq!(job.row_count, Some(50));

    let explain = run(&s, &format!("EXPLAIN {JOIN}"), on_server());
    assert_eq!(explain.state, JobState::Succeeded, "{:?}", explain.error);
    let plan = strings(&s, &explain).join("\n");
    assert!(
        plan.contains("Quack Query"),
        "one remote query expected:\n{plan}"
    );

    drop(s);
    drop(server);
}

#[test]
fn the_preview_limit_is_applied_to_a_remote_result() {
    let Some((server, config)) = server() else {
        return;
    };
    let s = Session::remote(&config, "r1", no_events()).unwrap();
    let small = JobOptions {
        max_rows: 10,
        ..JobOptions::default()
    };

    let job = run(&s, "SELECT * FROM positions", small);
    assert_eq!(job.state, JobState::Succeeded, "{:?}", job.error);
    assert_eq!((job.row_count, job.truncated), (Some(10), true));
    assert_eq!(
        job.sql, "SELECT * FROM positions",
        "the job shows the statement as written"
    );

    let job = run(&s, "SELECT * FROM flights LIMIT 10", small);
    assert_eq!((job.row_count, job.truncated), (Some(10), false));

    // An ORDER BY survives the wrapping.
    let job = run(
        &s,
        "SELECT callsign FROM flights ORDER BY callsign DESC",
        small,
    );
    assert_eq!(strings(&s, &job)[..2], ["CS9", "CS8"]);

    drop(s);
    drop(server);
}

#[test]
fn local_execution_reads_one_remote_table_and_explains_a_refused_join() {
    let Some((server, config)) = server() else {
        return;
    };
    let s = Session::remote(&config, "r1", no_events()).unwrap();

    let one = run(
        &s,
        "SELECT count(*), max(altitude) FROM positions",
        on_desktop(),
    );
    assert_eq!(one.state, JobState::Succeeded, "{:?}", one.error);

    let join = run(&s, JOIN, on_desktop());
    assert_eq!(join.state, JobState::Failed);
    let error = join.error.unwrap();
    assert!(error.contains("Multiple streaming scans"), "{error}");
    assert!(
        error.contains("CREATE TEMP TABLE"),
        "the error says what to do: {error}"
    );

    // The switch lasts one job.
    let again = run(&s, JOIN, on_server());
    assert_eq!(again.state, JobState::Succeeded, "{:?}", again.error);

    drop(s);
    drop(server);
}

#[test]
fn temp_tables_live_on_the_desktop_and_join_a_remote_table() {
    let Some((server, config)) = server() else {
        return;
    };
    let s = Session::remote(&config, "r1", no_events()).unwrap();

    let create = run(
        &s,
        "CREATE TEMP TABLE watch AS SELECT 'H1' AS hex_ident",
        on_server(),
    );
    assert_eq!(create.state, JobState::Succeeded, "{:?}", create.error);
    let joined = run(
        &s,
        "SELECT count(*) AS n FROM positions JOIN watch USING (hex_ident)",
        on_server(),
    );
    assert_eq!(joined.state, JobState::Succeeded, "{:?}", joined.error);
    assert_eq!(joined.row_count, Some(1));

    // Not visible to another session on the same server.
    let other = Session::remote(&config, "r2", no_events()).unwrap();
    assert_eq!(
        run(&other, "SELECT * FROM watch", on_server()).state,
        JobState::Failed
    );

    drop(other);
    drop(s);
    drop(server);
}

#[test]
fn a_wrong_token_fails_when_the_session_opens() {
    let Some((server, mut config)) = server() else {
        return;
    };
    config.token = Some("not-the-token".into());
    let err = Session::remote(&config, "r1", no_events())
        .err()
        .expect("refused");
    assert!(matches!(err, WorkbookError::Remote(_)), "{err:?}");
    drop(server);
}

/// Tens of billions of rows, all on the server: pushed down, and stopped only
/// by a cancel or a timeout.
const ENDLESS: &str = "SELECT count(*) FROM positions a, positions b, flights c \
                       WHERE hash(a.timestamp_ms * 7 + b.timestamp_ms, c.callsign) = 42";

fn wait_running(s: &Session, job_id: &str) {
    let deadline = std::time::Instant::now() + WAIT;
    while s.job(job_id).unwrap().state != JobState::Running {
        assert!(std::time::Instant::now() < deadline, "never started");
        std::thread::sleep(Duration::from_millis(5));
    }
}

/// Connection states the server reports for its Quack clients: `active`
/// while a query runs, then `finished` or `cancelled`.
fn server_states(server: &Connection) -> Vec<String> {
    let mut stmt = server
        .prepare("SELECT state FROM quack_active_connections()")
        .unwrap();
    stmt.query_map([], |r| r.get(0))
        .unwrap()
        .map(Result::unwrap)
        .collect()
}

/// Waits until the server itself runs a query. `Running` only says the
/// session's thread took the job: the query may not have reached the server
/// yet, and freezing the relay then tests nothing (a local interrupt ends a
/// job the server never saw, without any quack_cancel).
fn wait_on_server(server: &Connection) {
    let deadline = std::time::Instant::now() + WAIT;
    while !server_states(server).iter().any(|st| st == "active") {
        assert!(
            std::time::Instant::now() < deadline,
            "the query never reached the server: {:?}",
            server_states(server)
        );
        std::thread::sleep(Duration::from_millis(5));
    }
}

#[test]
fn the_schema_lists_the_server_s_tables_while_a_query_runs_there() {
    // The catalog connection shares the session's Quack connection: a
    // catalog lookup must not wait for, or break, the running query.
    let Some((server, config)) = server() else {
        return;
    };
    let s = Session::remote(&config, "r1", no_events()).unwrap();
    let job = s.submit(ENDLESS, on_server()).unwrap();
    wait_running(&s, &job.job_id);

    let t0 = std::time::Instant::now();
    let columns = s.schema().unwrap();
    assert!(t0.elapsed() < Duration::from_secs(5), "{:?}", t0.elapsed());
    for (table, column) in [("positions", "altitude"), ("flights", "callsign")] {
        assert!(
            columns
                .iter()
                .any(|c| c.database == "edge" && c.table == table && c.column == column),
            "{table}.{column} missing from {columns:?}"
        );
    }

    s.cancel(&job.job_id).unwrap();
    let done = s.wait(&job.job_id, WAIT).unwrap();
    assert_eq!(done.state, JobState::Cancelled, "{:?}", done.error);
    let next = run(&s, JOIN, on_server());
    assert_eq!(next.state, JobState::Succeeded, "{next:?}");

    drop(s);
    drop(server);
}

#[test]
fn cancelling_a_pushed_down_query_stops_it_on_the_server() {
    let Some((server, config)) = server() else {
        return;
    };
    let s = Session::remote(&config, "r1", no_events()).unwrap();
    let job = s.submit(ENDLESS, on_server()).unwrap();
    wait_running(&s, &job.job_id);
    std::thread::sleep(Duration::from_millis(200));
    assert!(
        server_states(&server).iter().any(|st| st == "active"),
        "{:?}",
        server_states(&server)
    );

    let t0 = std::time::Instant::now();
    s.cancel(&job.job_id).unwrap();
    let done = s.wait(&job.job_id, WAIT).unwrap();
    assert_eq!(done.state, JobState::Cancelled, "{:?}", done.error);
    assert!(
        t0.elapsed() < Duration::from_secs(5),
        "took {:?}",
        t0.elapsed()
    );
    assert!(
        !server_states(&server).iter().any(|st| st == "active"),
        "the server stopped too: {:?}",
        server_states(&server)
    );
    let next = run(&s, JOIN, on_server());
    assert_eq!(next.state, JobState::Succeeded, "{next:?}");

    drop(s);
    drop(server);
}

#[test]
fn a_remote_job_past_its_timeout_is_stopped_on_the_server() {
    let Some((server, config)) = server() else {
        return;
    };
    let s = Session::remote(&config, "r1", no_events()).unwrap();
    let options = JobOptions {
        timeout: Some(Duration::from_millis(500)),
        ..on_server()
    };
    let done = run(&s, ENDLESS, options);
    assert_eq!(done.state, JobState::TimedOut, "{:?}", done.error);
    assert!(!server_states(&server).iter().any(|st| st == "active"));
    drop(s);
    drop(server);
}

#[test]
fn dropping_a_remote_session_stops_its_pushed_down_query() {
    // The local interrupt alone does not reach the server, and the drop
    // would wait for the query forever.
    let Some((server, config)) = server() else {
        return;
    };
    let s = Session::remote(&config, "r1", no_events()).unwrap();
    let job = s.submit(ENDLESS, on_server()).unwrap();
    wait_running(&s, &job.job_id);
    let t0 = std::time::Instant::now();
    drop(s);
    assert!(
        t0.elapsed() < Duration::from_secs(5),
        "took {:?}",
        t0.elapsed()
    );
    drop(server);
}

#[cfg(feature = "export")]
#[test]
fn a_join_of_remote_tables_is_exported_whole() {
    // `COPY (remote join) TO` fails ("Multiple streaming scans"), which is why
    // exports stream the result into Rust writers.
    let Some((server, config)) = server() else {
        return;
    };
    let dir = tempfile::tempdir().unwrap();
    let s = Session::remote(&config, "r1", no_events()).unwrap();
    let path = dir.path().join("per_flight.parquet");
    let small = JobOptions {
        max_rows: 10,
        ..on_server()
    };
    let job = s
        .export(
            JOIN,
            adsb_data_engine::workbook::ExportFormat::Parquet,
            path.clone(),
            small,
        )
        .unwrap();
    let done = s.wait(&job.job_id, WAIT).unwrap();
    assert_eq!(done.state, JobState::Succeeded, "{:?}", done.error);
    assert_eq!(done.row_count, Some(50), "all rows, not the preview's 10");

    let local = Connection::open_in_memory().unwrap();
    let (rows, total): (i64, i64) = local
        .query_row(
            &format!(
                "SELECT count(*), sum(n)::BIGINT FROM read_parquet('{}')",
                path.display()
            ),
            [],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .unwrap();
    assert_eq!((rows, total), (50, 20000));

    drop(s);
    drop(server);
}

#[test]
fn a_query_past_the_server_s_memory_limit_fails_and_the_server_keeps_serving() {
    // Phase 2: the recorder applies `share_memory_limit` before serving
    // (`share::start`), so a query that needs more fails as a job instead of
    // the recorder being OOM-killed. Spilling is turned off here so the window
    // must fail; a file-backed recorder would spill it to `<db>.tmp` instead.
    //
    // Not `list()` or `string_agg()`: a Quack server that has served one of
    // those pushed down leaks at shutdown (DuckDB 2.0.1, plain ATTACH client
    // too), and the debug build aborts the whole test binary on it.
    let Some((server, config)) = server() else {
        return;
    };
    server
        .execute_batch("SET GLOBAL memory_limit = '64MB'; SET GLOBAL temp_directory = ''")
        .unwrap();
    let s = Session::remote(&config, "r1", no_events()).unwrap();

    let greedy = run(
        &s,
        "SELECT max(r) FROM (SELECT row_number() OVER (ORDER BY repeat(hex_ident, 4000)) AS r \
         FROM positions)",
        on_server(),
    );
    assert_eq!(greedy.state, JobState::Failed, "{:?}", greedy.error);
    let error = greedy.error.unwrap();
    assert!(error.contains("Out of Memory"), "{error}");

    let after = run(&s, JOIN, on_server());
    assert_eq!(after.state, JobState::Succeeded, "{:?}", after.error);

    drop(s);
    drop(server);
}

/// A TCP relay between a session and its server that can be frozen: it then
/// stops relaying, in both directions and for new connections, without
/// closing anything, as a server that hangs or a link that drops packets
/// does (`kill -STOP` of the server in `examples/workbook_kill_probe.rs`).
/// It can also play a server restart: cut every connection and relay to
/// another server from then on.
struct FreezableRelay {
    port: u16,
    upstream: std::sync::Arc<std::sync::atomic::AtomicU16>,
    frozen: std::sync::Arc<std::sync::atomic::AtomicBool>,
    open: std::sync::Arc<std::sync::Mutex<Vec<std::net::TcpStream>>>,
}

fn port_of(config: &RemoteConfig) -> u16 {
    config.uri.rsplit(':').next().unwrap().parse().unwrap()
}

impl FreezableRelay {
    fn to(upstream: &RemoteConfig) -> Self {
        use std::io::{Read, Write};
        use std::net::{TcpListener, TcpStream};
        use std::sync::atomic::Ordering;

        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let relay = FreezableRelay {
            port,
            upstream: std::sync::Arc::new(port_of(upstream).into()),
            frozen: std::sync::Arc::new(false.into()),
            open: std::sync::Arc::default(),
        };
        let wait_while_frozen = {
            let frozen = relay.frozen.clone();
            move || {
                while frozen.load(Ordering::SeqCst) {
                    std::thread::sleep(Duration::from_millis(20));
                }
            }
        };
        let (upstream, open) = (relay.upstream.clone(), relay.open.clone());
        std::thread::spawn(move || {
            for client in listener.incoming() {
                let Ok(client) = client else { return };
                let (wait, upstream, open) =
                    (wait_while_frozen.clone(), upstream.clone(), open.clone());
                std::thread::spawn(move || {
                    wait();
                    let to = upstream.load(Ordering::SeqCst);
                    let Ok(server) = TcpStream::connect(("localhost", to)) else {
                        return;
                    };
                    if let Ok(mut open) = open.lock() {
                        open.push(client.try_clone().unwrap());
                        open.push(server.try_clone().unwrap());
                    }
                    for (mut from, mut to) in [
                        (client.try_clone().unwrap(), server.try_clone().unwrap()),
                        (server, client),
                    ] {
                        let wait = wait.clone();
                        std::thread::spawn(move || {
                            let mut buf = [0u8; 16 * 1024];
                            loop {
                                wait();
                                let n = match from.read(&mut buf) {
                                    Ok(0) | Err(_) => return,
                                    Ok(n) => n,
                                };
                                // Held, not dropped, if frozen meanwhile.
                                wait();
                                if to.write_all(&buf[..n]).is_err() {
                                    return;
                                }
                            }
                        });
                    }
                });
            }
        });
        relay
    }

    fn config(&self, upstream: &RemoteConfig) -> RemoteConfig {
        RemoteConfig {
            uri: format!("quack:localhost:{}", self.port),
            ..upstream.clone()
        }
    }

    fn freeze(&self) {
        self.frozen.store(true, std::sync::atomic::Ordering::SeqCst);
    }

    /// Relays again what it held, as a server waking up.
    fn thaw(&self) {
        self.frozen
            .store(false, std::sync::atomic::Ordering::SeqCst);
    }

    /// As a server killed and started again: open connections are cut, new
    /// ones reach `next`, which knows nothing of the old ones.
    fn restart_to(&self, next: &RemoteConfig) {
        self.upstream
            .store(port_of(next), std::sync::atomic::Ordering::SeqCst);
        if let Ok(mut open) = self.open.lock() {
            for stream in open.drain(..) {
                let _ = stream.shutdown(std::net::Shutdown::Both);
            }
        }
    }
}

/// The last handle on a session shared with `within` threads: waits until
/// those threads have dropped theirs, so the session closes here, before
/// the server does.
fn last(s: std::sync::Arc<Session>) -> Session {
    let deadline = std::time::Instant::now() + WAIT;
    let mut s = s;
    loop {
        match std::sync::Arc::try_unwrap(s) {
            Ok(session) => return session,
            Err(shared) => {
                assert!(std::time::Instant::now() < deadline, "session still shared");
                s = shared;
                std::thread::sleep(Duration::from_millis(10));
            }
        }
    }
}

/// Runs `f` on its own thread and fails the test if it takes longer than
/// `limit`: a hang is the bug these tests look for, and must not hang them.
fn within<T: Send + 'static>(
    limit: Duration,
    what: &str,
    f: impl FnOnce() -> T + Send + 'static,
) -> T {
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let _ = tx.send(f());
    });
    rx.recv_timeout(limit)
        .unwrap_or_else(|_| panic!("{what}: still blocked after {limit:?}"))
}

#[test]
fn a_frozen_server_leaves_the_session_s_jobs_readable_and_cancellable() {
    // At its timeout the job is stopped with quack_cancel, which waits on the
    // frozen server; that wait must not hold what every other call needs.
    let Some((server, config)) = server() else {
        return;
    };
    let relay = FreezableRelay::to(&config);
    let s =
        std::sync::Arc::new(Session::remote(&relay.config(&config), "r1", no_events()).unwrap());
    let options = JobOptions {
        timeout: Some(Duration::from_millis(300)),
        ..on_server()
    };
    let job = s.submit(ENDLESS, options).unwrap();
    wait_running(&s, &job.job_id);
    wait_on_server(&server);
    relay.freeze();
    std::thread::sleep(Duration::from_secs(1)); // past the timeout: the stop is under way

    let (s1, id) = (s.clone(), job.job_id.clone());
    let seen = within(Duration::from_secs(2), "reading the job", move || {
        s1.job(&id)
    });
    assert!(seen.is_some());
    let s2 = s.clone();
    within(Duration::from_secs(2), "listing the jobs", move || {
        s2.jobs()
    });
    let (s3, id) = (s.clone(), job.job_id.clone());
    within(Duration::from_secs(2), "cancelling the job", move || {
        s3.cancel(&id)
    });

    // Woken up, the server gets the cancel, and everything closes in order
    // (DuckDB threads left running at exit crash the test process).
    relay.thaw();
    let ended = s.wait(&job.job_id, WAIT).unwrap();
    assert_eq!(ended.state, JobState::TimedOut, "{ended:?}");
    drop(last(s));
    drop(server);
}

#[test]
fn closing_a_session_whose_server_froze_returns_and_ends_its_job() {
    // Teardown (a database release, a storage swap) closes every session
    // under the storage write lock: it must not wait on a frozen server.
    let Some((server, config)) = server() else {
        return;
    };
    let relay = FreezableRelay::to(&config);
    let s =
        std::sync::Arc::new(Session::remote(&relay.config(&config), "r1", no_events()).unwrap());
    let job = s.submit(ENDLESS, on_server()).unwrap();
    wait_running(&s, &job.job_id);
    wait_on_server(&server);
    relay.freeze();

    let s1 = s.clone();
    within(
        adsb_data_engine::workbook::CLOSE_GRACE + Duration::from_secs(3),
        "closing the session",
        move || s1.close(),
    );
    let ended = s.job(&job.job_id).unwrap();
    assert_eq!(ended.state, JobState::Cancelled, "{ended:?}");
    assert!(
        ended
            .error
            .as_deref()
            .is_some_and(|e| e.contains("server did not answer")),
        "{:?}",
        ended.error
    );
    assert!(matches!(
        s.submit("SELECT 1", on_server()),
        Err(WorkbookError::SessionClosed)
    ));

    // Woken up, the server gets the cancel and the abandoned thread ends;
    // its end does not change the job's.
    relay.thaw();
    assert!(s.wait_abandoned(WAIT), "the abandoned thread never ended");
    assert_eq!(s.job(&job.job_id).unwrap().state, JobState::Cancelled);
    drop(last(s));
    drop(server);
}

#[test]
fn a_restarted_server_leaves_the_session_lost_and_says_so() {
    // A server killed and started again knows nothing of the session's
    // connection: every query then fails ("Invalid connection id") until
    // the session is opened again.
    let Some((first, config)) = server() else {
        return;
    };
    let (second, next) = server().unwrap();
    let relay = FreezableRelay::to(&config);
    let s = Session::remote(&relay.config(&config), "r1", no_events()).unwrap();
    assert_eq!(run(&s, JOIN, on_server()).state, JobState::Succeeded);

    relay.restart_to(&next);
    let failed = run(&s, JOIN, on_server());
    assert_eq!(failed.state, JobState::Failed, "{failed:?}");
    assert!(failed.session_lost, "{failed:?}");
    match s.submit("SELECT 1", on_server()) {
        Err(WorkbookError::SessionLost(why)) => assert!(!why.is_empty()),
        other => panic!("expected SessionLost, got {other:?}"),
    }

    drop(s);
    drop(second);
    drop(first);
}

#[test]
fn a_stop_the_frozen_server_never_answers_gives_up_on_the_job_and_the_session() {
    let Some((server, config)) = server() else {
        return;
    };
    let relay = FreezableRelay::to(&config);
    let s = Session::remote(&relay.config(&config), "r1", no_events()).unwrap();
    let job = s.submit(ENDLESS, on_server()).unwrap();
    wait_running(&s, &job.job_id);
    wait_on_server(&server);
    relay.freeze();
    s.cancel(&job.job_id).unwrap();

    let ended = s
        .wait(
            &job.job_id,
            adsb_data_engine::workbook::STOP_GRACE + Duration::from_secs(3),
        )
        .unwrap();
    assert_eq!(ended.state, JobState::Cancelled, "{ended:?}");
    assert!(ended.session_lost, "{ended:?}");
    assert!(
        ended
            .error
            .as_deref()
            .is_some_and(|e| e.contains("server did not answer")),
        "{:?}",
        ended.error
    );
    assert!(matches!(
        s.submit("SELECT 1", on_server()),
        Err(WorkbookError::SessionLost(_))
    ));

    // Woken up, the server gets the cancel the session kept sending: the
    // thread lets go of the job, and the session closes without waiting.
    relay.thaw();
    let t0 = std::time::Instant::now();
    drop(s);
    assert!(
        t0.elapsed() < adsb_data_engine::workbook::CLOSE_GRACE,
        "{:?}",
        t0.elapsed()
    );
    drop(server);
}

#[test]
fn the_job_after_a_stop_always_runs_whenever_the_stop_lands() {
    // A stop can land anywhere in a job's life: before the query reaches the
    // server, while it runs there, as it ends. Wherever it lands, the
    // session's next job must run (seen in CI: "Current transaction is
    // aborted (please ROLLBACK)" on the job after a cancel: the server's
    // session was left in an aborted transaction). Red under load only, as
    // in CI: about one run in three with two copies of this suite at once.
    let Some((server, config)) = server() else {
        return;
    };
    let s = Session::remote(&config, "r1", no_events()).unwrap();
    for i in 0..24u64 {
        let job = s.submit(ENDLESS, on_server()).unwrap();
        std::thread::sleep(Duration::from_millis(i % 12 * 25));
        s.cancel(&job.job_id);
        s.wait(&job.job_id, WAIT).unwrap();
        let next = run(&s, "SELECT count(*) FROM flights", on_server());
        assert_eq!(next.state, JobState::Succeeded, "stop #{i}: {next:?}");
    }
    drop(s);
    drop(server);
}
