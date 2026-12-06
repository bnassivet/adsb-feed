//! Probe: what a workbook session and a Quack server do when the other end
//! dies abruptly. One role per process, so either can be killed (`kill -9`)
//! or frozen (`kill -STOP`) by the caller.
//!
//! ```text
//! cargo run -p adsb-data-engine --example workbook_kill_probe -- server <port>
//! cargo run -p adsb-data-engine --example workbook_kill_probe -- client <port> <timeout_s> <probes>
//! cargo run -p adsb-data-engine --example workbook_kill_probe -- rawclient <port> <client_id> <0|1> <sql>
//! cargo run -p adsb-data-engine --example workbook_kill_probe -- functions
//! cargo run -p adsb-data-engine --example workbook_kill_probe -- servercancel
//! ```
//!
//! - `server`: an in-memory database served over Quack; prints the state of
//!   its client connections whenever it changes (`quack_active_connections()`).
//!   `PROBE_RECONNECTS=1` turns on `quack_enable_reconnects`.
//! - `client`: a remote workbook session runs a query that never ends on the
//!   server, with the given timeout, and prints the job's state until it is
//!   final; then runs `SELECT count(*) FROM flights` (on the server) `probes`
//!   times, two seconds apart (does the session work again?); then times
//!   `Session::close`, giving up after 30 s.
//! - `rawclient`: a plain ATTACH with a chosen client id (and reconnects on or
//!   off) runs one statement, timed: can a second process with the same id
//!   get the result the first one asked for?
//! - `functions`: the functions and settings the quack extension adds.
//! - `servercancel`: can a server cancel a client's query? `quack_cancel`
//!   takes an attached catalog, so the server attaches itself and cancels
//!   through that (it can); also prints `quack_active_connections()`'s
//!   columns and clocks (`query_started_at` is UTC).

use std::io::Write;
use std::sync::mpsc;
use std::time::{Duration, Instant};

use adsb_data_engine::types::RemoteConfig;
use adsb_data_engine::workbook::{JobOptions, Session, no_events};
use duckdb::Connection;

const TOKEN: &str = "kill-probe";
const ENDLESS: &str = "SELECT count(*) FROM positions a, positions b, flights c \
                       WHERE hash(a.timestamp_ms * 7 + b.timestamp_ms, c.callsign) = 42";

fn main() {
    let args: Vec<String> = std::env::args().collect();
    match args.get(1).map(String::as_str) {
        Some("server") => server(args[2].parse().unwrap()),
        Some("functions") => functions(),
        Some("servercancel") => server_cancel(),
        // rawclient <port> <client_id> <reconnects 0|1> <sql>
        Some("rawclient") => raw_client(
            args[2].parse().unwrap(),
            &args[3],
            &args[4] == "1",
            &args[5],
        ),
        Some("client") => client(
            args[2].parse().unwrap(),
            args[3].parse().unwrap(),
            args[4].parse().unwrap(),
        ),
        _ => eprintln!("usage: server <port> | client <port> <timeout_s> <probes>"),
    }
}

/** Can the server itself cancel a client's query? Server and client in
 * this process; prints what the server sees and what each attempt does. */
fn server_cancel() {
    let t0 = Instant::now();
    let port = std::net::TcpListener::bind("127.0.0.1:0")
        .unwrap()
        .local_addr()
        .unwrap()
        .port();
    let db = Connection::open_in_memory().unwrap();
    db.execute_batch(&format!(
        "INSTALL quack; LOAD quack;
         CREATE TABLE positions AS
           SELECT 'H' || (i % 50) AS hex_ident, i * 1000 AS timestamp_ms, i % 40000 AS altitude
           FROM range(20000) r(i);
         CREATE TABLE flights AS
           SELECT 'H' || i AS hex_ident, 'CS' || i AS callsign FROM range(50) r(i);
         CALL quack_serve('quack:localhost:{port}', token := '{TOKEN}');"
    ))
    .unwrap();
    let config = RemoteConfig {
        uri: format!("quack:localhost:{port}"),
        token: Some(TOKEN.into()),
        disable_ssl: None,
    };
    let session = Session::remote(&config, "probe", no_events()).unwrap();
    let job = session.submit(ENDLESS, JobOptions::default()).unwrap();
    std::thread::sleep(Duration::from_secs(2));
    say(
        t0,
        format!("client job: {:?}", session.job(&job.job_id).unwrap().state),
    );

    let mut stmt = db
        .prepare("DESCRIBE SELECT * FROM quack_active_connections()")
        .unwrap();
    let cols: Vec<String> = stmt
        .query_map([], |r| {
            Ok(format!(
                "{} {}",
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?
            ))
        })
        .unwrap()
        .map(Result::unwrap)
        .collect();
    say(t0, format!("quack_active_connections columns: {cols:?}"));
    let mut stmt = db
        .prepare(
            "SELECT parameters::VARCHAR FROM duckdb_functions() WHERE function_name = 'quack_cancel'",
        )
        .unwrap();
    for row in stmt.query_map([], |r| r.get::<_, String>(0)).unwrap() {
        say(t0, format!("quack_cancel parameters: {}", row.unwrap()));
    }

    let (uri, id): (String, String) = db
        .query_row(
            "SELECT * EXCLUDE (query) FROM quack_active_connections() WHERE state = 'active'",
            [],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .unwrap();
    say(t0, format!("active: uri {uri} id {id}"));
    let clocks: (String, String, String, String) = db
        .query_row(
            "SELECT query_started_at::VARCHAR, now()::VARCHAR, current_localtimestamp()::VARCHAR,
                    (now() AT TIME ZONE 'UTC')::VARCHAR
             FROM quack_active_connections() WHERE state = 'active'",
            [],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
        )
        .unwrap();
    say(
        t0,
        format!("query_started_at / now() / local / utc: {clocks:?}"),
    );
    // The server attaches itself as a client, and cancels through that.
    let reaper = Connection::open_in_memory().unwrap();
    reaper
        .execute_batch(&format!(
            "INSTALL quack; LOAD quack;
             ATTACH 'quack:localhost:{port}' AS self_server (TYPE quack, TOKEN '{TOKEN}');"
        ))
        .unwrap();
    let result = reaper
        .prepare("SELECT * FROM quack_cancel('self_server', ?)")
        .and_then(|mut st| {
            st.query_map([id.as_str()], |_| Ok(()))
                .map(|rows| rows.count())
        });
    say(
        t0,
        format!("quack_cancel through the server's own attach: {result:?}"),
    );
    std::thread::sleep(Duration::from_secs(1));
    let after = session.job(&job.job_id).unwrap();
    say(
        t0,
        format!("client job now: {:?} {:?}", after.state, after.error),
    );
    session.cancel(&job.job_id);
    let _ = session.wait(&job.job_id, Duration::from_secs(10));
    drop(session);
    drop(reaper);
    db.execute_batch(&format!("CALL quack_stop('quack:localhost:{port}')"))
        .unwrap();
}

/** A plain ATTACH with a chosen client id, running one statement, timed. */
fn raw_client(port: u16, client_id: &str, reconnects: bool, sql: &str) {
    let t0 = Instant::now();
    let db = Connection::open_in_memory().unwrap();
    db.execute_batch(&format!(
        "INSTALL quack; LOAD quack;
         SET quack_default_client_id = '{client_id}';
         SET quack_enable_reconnects = {reconnects};
         ATTACH 'quack:localhost:{port}' AS edge (TYPE quack, TOKEN '{TOKEN}');
         USE edge;"
    ))
    .unwrap();
    say(
        t0,
        format!(
            "attached as {client_id}, reconnects {reconnects}, pid {}",
            std::process::id()
        ),
    );
    let mut stmt = db.prepare(sql).unwrap();
    let rows: Vec<String> = match stmt.query_map([], |r| r.get::<_, duckdb::types::Value>(0)) {
        Ok(rows) => rows.map(|v| format!("{:?}", v.unwrap())).collect(),
        Err(e) => vec![format!("ERROR {e}")],
    };
    say(t0, format!("result {rows:?}"));
}

/** Every function and setting the quack extension adds. */
fn functions() {
    let db = Connection::open_in_memory().unwrap();
    db.execute_batch("INSTALL quack; LOAD quack;").unwrap();
    for sql in [
        "SELECT DISTINCT function_name || ' (' || function_type || ')' FROM duckdb_functions() WHERE function_name ILIKE '%quack%' ORDER BY 1",
        "SELECT name || ' = ' || value || '  -- ' || description FROM duckdb_settings() WHERE name ILIKE '%quack%' ORDER BY 1",
    ] {
        let mut stmt = db.prepare(sql).unwrap();
        for row in stmt.query_map([], |r| r.get::<_, String>(0)).unwrap() {
            println!("{}", row.unwrap());
        }
        println!("--");
    }
}

fn say(t0: Instant, what: impl AsRef<str>) {
    println!("[{:6.1}s] {}", t0.elapsed().as_secs_f64(), what.as_ref());
    let _ = std::io::stdout().flush();
}

fn server(port: u16) {
    let t0 = Instant::now();
    let db = Connection::open_in_memory().unwrap();
    if std::env::var("PROBE_RECONNECTS").as_deref() == Ok("1") {
        db.execute_batch("INSTALL quack; LOAD quack; SET GLOBAL quack_enable_reconnects = true;")
            .unwrap();
    }
    db.execute_batch(&format!(
        "INSTALL quack; LOAD quack;
         CREATE TABLE positions AS
           SELECT 'H' || (i % 50) AS hex_ident, i * 1000 AS timestamp_ms, i % 40000 AS altitude
           FROM range(20000) r(i);
         CREATE TABLE flights AS
           SELECT 'H' || i AS hex_ident, 'CS' || i AS callsign FROM range(50) r(i);
         CALL quack_serve('quack:localhost:{port}', token := '{TOKEN}');"
    ))
    .unwrap();
    say(t0, format!("serving on {port}, pid {}", std::process::id()));
    let mut last = String::new();
    loop {
        let mut stmt = db
            .prepare("SELECT * FROM quack_active_connections()")
            .unwrap();
        let rows: Vec<String> = stmt
            .query_map([], |r| {
                let mut cells = Vec::new();
                for i in 0..r.as_ref().column_count() {
                    let v: duckdb::types::Value = r.get(i)?;
                    cells.push(format!("{v:?}"));
                }
                Ok(cells.join(" "))
            })
            .unwrap()
            .map(Result::unwrap)
            .collect();
        let now = format!("{} connection(s) {:?}", rows.len(), rows);
        if now != last {
            say(t0, &now);
            last = now;
        }
        std::thread::sleep(Duration::from_millis(500));
    }
}

fn client(port: u16, timeout_s: u64, probes: u32) {
    let t0 = Instant::now();
    let config = RemoteConfig {
        uri: format!("quack:localhost:{port}"),
        token: Some(TOKEN.into()),
        disable_ssl: None,
    };
    let session = Session::remote(&config, "probe", no_events()).unwrap();
    say(t0, format!("session open, pid {}", std::process::id()));

    let options = JobOptions {
        timeout: Some(Duration::from_secs(timeout_s)),
        ..JobOptions::default()
    };
    let job = session.submit(ENDLESS, options).unwrap();
    let mut last = None;
    let deadline = Instant::now() + Duration::from_secs(timeout_s + 20);
    loop {
        let info = session.job(&job.job_id).unwrap();
        if last != Some(info.state) {
            say(
                t0,
                format!("endless job: {:?} {:?}", info.state, info.error),
            );
            last = Some(info.state);
        }
        if info.state.is_terminal() {
            break;
        }
        if Instant::now() > deadline {
            say(t0, "endless job: STILL NOT FINAL, giving up waiting");
            break;
        }
        std::thread::sleep(Duration::from_millis(250));
    }

    for i in 0..probes {
        std::thread::sleep(Duration::from_secs(2));
        let probe = JobOptions {
            timeout: Some(Duration::from_secs(5)),
            ..JobOptions::default()
        };
        match session.submit("SELECT count(*) FROM flights", probe) {
            Err(e) => say(t0, format!("probe {i}: refused {e}")),
            Ok(job) => match session.wait(&job.job_id, Duration::from_secs(10)) {
                Some(info) => say(t0, format!("probe {i}: {:?} {:?}", info.state, info.error)),
                None => say(t0, format!("probe {i}: no answer in 10 s")),
            },
        }
    }

    say(t0, "closing the session");
    let (done, wait) = mpsc::channel();
    let closing = Instant::now();
    std::thread::spawn(move || {
        session.close();
        let _ = done.send(());
    });
    match wait.recv_timeout(Duration::from_secs(30)) {
        Ok(()) => say(
            t0,
            format!("closed in {:.1} s", closing.elapsed().as_secs_f64()),
        ),
        Err(_) => say(t0, "close: STILL BLOCKED after 30 s"),
    }
    std::process::exit(0);
}
