//! What DuckDB's Quack remote pushdown does, pinned for the SQL workbook
//! (docs/plans/2026-12-05-sql-workbook.md, phase 0 spike). Each test states
//! one behaviour the workbook's design relies on, so a DuckDB upgrade that
//! changes it fails here rather than in the UI.
//!
//! Measured on DuckDB 2.0.1. `examples/quack_pushdown_probe.rs` prints the
//! same checks with timings and plans.
//!
//! The `quack` extension is fetched on first use. Without it these tests
//! cannot say anything, so each one checks that the failure is the extension
//! and returns.
//!
//! Servers that ran `quack_query_by_name` for a client are leaked: destroying
//! them trips DuckDB 2.0.1's debug assertion `allocation_count == 0` (see the
//! round-trip test in storage.rs).

use duckdb::Connection;

/// Fields drop in declaration order: the client must close before the
/// server, or it blocks forever trying to detach (see storage.rs,
/// `closing_a_shared_database_lets_attached_clients_close`).
struct Pair {
    client: Connection,
    server: Connection,
}

/// A server holding `positions` and `flights`, and a client that attached it
/// as `edge`. `None` when the extension cannot be loaded.
fn pair() -> Option<Pair> {
    let server = Connection::open_in_memory().unwrap();
    if let Err(e) = server.execute_batch("INSTALL quack; LOAD quack;") {
        let msg = e.to_string().to_lowercase();
        assert!(
            msg.contains("extension") || msg.contains("quack"),
            "unexpected failure loading quack: {e}"
        );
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
             CALL quack_serve('quack:localhost:{port}', token := 'pushdown-test');"
        ))
        .unwrap();

    let client = Connection::open_in_memory().unwrap();
    client
        .execute_batch(&format!(
            "LOAD quack;
             ATTACH 'quack:localhost:{port}' AS edge (TYPE quack, TOKEN 'pushdown-test');"
        ))
        .unwrap();
    Some(Pair { client, server })
}

const JOIN: &str = "SELECT f.callsign, count(*) AS n \
                    FROM edge.positions p JOIN edge.flights f USING (hex_ident) \
                    GROUP BY ALL ORDER BY n DESC, f.callsign";

fn count(conn: &Connection, sql: &str) -> duckdb::Result<usize> {
    let mut stmt = conn.prepare(sql)?;
    let rows = stmt.query_map([], |_| Ok(()))?;
    Ok(rows.count())
}

fn plan(conn: &Connection, sql: &str) -> String {
    let mut stmt = conn.prepare(&format!("EXPLAIN {sql}")).unwrap();
    stmt.query_map([], |r| r.get::<_, String>(1))
        .unwrap()
        .map(Result::unwrap)
        .collect::<Vec<_>>()
        .join("\n")
}

fn is_multiple_scans(e: &duckdb::Error) -> bool {
    e.to_string().contains("Multiple streaming scans")
}

#[test]
fn a_join_of_two_remote_tables_is_pushed_to_the_server() {
    let Some(p) = pair() else { return };
    assert_eq!(count(&p.client, JOIN).unwrap(), 50);
    assert!(
        plan(&p.client, JOIN).contains("Quack Query"),
        "expected one remote query in the plan:\n{}",
        plan(&p.client, JOIN)
    );
}

#[test]
fn use_edge_makes_unqualified_names_remote_and_pushed_down() {
    let Some(p) = pair() else { return };
    p.client.execute_batch("USE edge").unwrap();
    let sql = "SELECT count(*) FROM positions p JOIN flights f USING (hex_ident)";
    assert_eq!(count(&p.client, sql).unwrap(), 1);
    assert!(plan(&p.client, sql).contains("Quack Query"));
}

#[test]
fn a_join_through_local_views_is_not_pushed_down() {
    // Today's remote mode shadows the observed tables with local views. The
    // pushdown does not see through them, so a workbook session must name the
    // remote catalog (`USE edge`) instead of reusing those views.
    let Some(p) = pair() else { return };
    p.client
        .execute_batch(
            "CREATE VIEW positions AS SELECT * FROM edge.positions;
             CREATE VIEW flights AS SELECT * FROM edge.flights;",
        )
        .unwrap();
    let err = count(
        &p.client,
        "SELECT count(*) FROM positions p JOIN flights f USING (hex_ident)",
    )
    .unwrap_err();
    assert!(is_multiple_scans(&err), "{err}");
}

#[test]
fn local_execution_handles_one_remote_table_but_not_a_join() {
    // The workbook's "Local" switch disables the pushdown: fine for a single
    // remote table, impossible for a join.
    let Some(p) = pair() else { return };
    p.client
        .execute_batch("SET disabled_optimizers = 'remote_pushdown'")
        .unwrap();
    assert_eq!(
        count(
            &p.client,
            "SELECT count(*), max(altitude) FROM edge.positions"
        )
        .unwrap(),
        1
    );
    assert!(is_multiple_scans(&count(&p.client, JOIN).unwrap_err()));
}

#[test]
fn a_remote_table_joins_a_local_temp_table() {
    let Some(p) = pair() else { return };
    p.client
        .execute_batch("CREATE TEMP TABLE watch AS SELECT 'H1' AS hex_ident")
        .unwrap();
    assert_eq!(
        count(
            &p.client,
            "SELECT count(*) FROM edge.positions JOIN watch USING (hex_ident)"
        )
        .unwrap(),
        1
    );
}

#[test]
fn a_preview_limit_wrapped_around_a_join_is_pushed_down() {
    let Some(p) = pair() else { return };
    let wrapped = format!("SELECT * FROM ({JOIN}) LIMIT 3");
    assert_eq!(count(&p.client, &wrapped).unwrap(), 3);
    assert!(plan(&p.client, &wrapped).contains("Quack Query"));
}

#[test]
fn copying_a_remote_join_to_a_file_is_not_supported() {
    // So the workbook exports a join by streaming Arrow batches into Rust
    // writers; COPY works for a single remote table.
    let Some(p) = pair() else { return };
    let dir = tempfile::tempdir().unwrap();
    let joined = dir.path().join("join.parquet");
    let err = p
        .client
        .execute_batch(&format!(
            "COPY ({JOIN}) TO '{}' (FORMAT parquet)",
            joined.display()
        ))
        .unwrap_err();
    assert!(is_multiple_scans(&err), "{err}");

    let single = dir.path().join("flights.csv");
    p.client
        .execute_batch(&format!(
            "COPY (SELECT * FROM edge.flights) TO '{}' (FORMAT csv)",
            single.display()
        ))
        .unwrap();
    assert!(single.exists());
}

#[test]
fn server_side_temp_tables_persist_across_quack_query_by_name_calls() {
    let Some(p) = pair() else { return };
    count(
        &p.client,
        "SELECT * FROM quack_query_by_name('edge', 'CREATE TEMP TABLE srv_t AS SELECT 42 AS x')",
    )
    .unwrap();
    let x: i32 = p
        .client
        .query_row(
            "SELECT x FROM quack_query_by_name('edge', 'SELECT x FROM srv_t')",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(x, 42);
    drop(p.client);
    std::mem::forget(p.server);
}

#[test]
fn json_serialize_sql_separates_selects_and_exposes_called_functions() {
    // The workbook guard: a non-SELECT comes back as an error, and a SELECT
    // that calls quack_query_by_name names it in the AST, so a deny list of
    // functions can catch writes hidden inside a SELECT.
    let conn = Connection::open_in_memory().unwrap();
    let serialize = |sql: &str| -> String {
        conn.query_row("SELECT json_serialize_sql(?)", [sql], |r| r.get(0))
            .unwrap()
    };
    let is_error = |json: &str| json.contains("\"error\":true");

    assert!(!is_error(&serialize("SELECT 1")));
    assert!(is_error(&serialize("DELETE FROM t")));
    assert!(is_error(&serialize("CREATE TEMP TABLE t AS SELECT 1")));
    let hidden = serialize("SELECT * FROM quack_query_by_name('edge', 'DELETE FROM t')");
    assert!(!is_error(&hidden));
    assert!(hidden.contains("quack_query_by_name"));
}
