//! Probe: what DuckDB's Quack remote pushdown does with the queries a SQL
//! workbook would send. One in-process server and one client; each check
//! prints OK or the error, and EXPLAIN output where it tells us where the
//! query ran.
//!
//! ```text
//! cargo run --release -p adsb-data-engine --example quack_pushdown_probe
//! ```

use duckdb::Connection;
use std::time::{Duration, Instant};

fn run(conn: &Connection, label: &str, sql: &str) -> Option<Vec<String>> {
    let started = Instant::now();
    let result = (|| -> duckdb::Result<Vec<String>> {
        let mut stmt = conn.prepare(sql)?;
        let n = stmt.column_count();
        let rows = stmt.query_map([], |r| {
            let mut cells = Vec::with_capacity(n);
            for i in 0..n {
                let v: duckdb::types::Value = r.get(i)?;
                cells.push(format!("{v:?}"));
            }
            Ok(cells.join(" | "))
        })?;
        rows.collect()
    })();
    match result {
        Ok(rows) => {
            println!(
                "OK   {label} ({} rows, {:?})",
                rows.len(),
                started.elapsed()
            );
            Some(rows)
        }
        Err(e) => {
            let msg = e.to_string();
            println!("ERR  {label}: {}", msg.lines().next().unwrap_or(""));
            None
        }
    }
}

fn plan_mentions(conn: &Connection, label: &str, sql: &str) {
    if let Some(rows) = run(conn, &format!("EXPLAIN {label}"), &format!("EXPLAIN {sql}")) {
        let text = rows.join("\n");
        let remote = text.contains("Quack Query") || text.to_lowercase().contains("quack_query");
        let scans = text.matches("QUACK_SCAN").count() + text.matches("Quack Scan").count();
        println!(
            "     plan: {} | remote scans: {scans}",
            if remote {
                "PUSHED DOWN (one remote query)"
            } else {
                "client-side"
            }
        );
        if std::env::var("SHOW_PLANS").is_ok() {
            println!("{text}");
        }
    }
}

fn main() {
    let port = std::net::TcpListener::bind("127.0.0.1:0")
        .unwrap()
        .local_addr()
        .unwrap()
        .port();

    // Server: a database with the two tables a workbook would join.
    let server = Connection::open_in_memory().unwrap();
    server
        .execute_batch(
            "INSTALL quack; LOAD quack;
             CREATE TABLE positions AS
               SELECT 'H' || (i % 50) AS hex_ident, i * 1000 AS timestamp_ms,
                      45 + (i % 100) / 100.0 AS latitude, i % 40000 AS altitude
               FROM range(200000) r(i);
             CREATE TABLE flights AS
               SELECT 'H' || i AS hex_ident, 'F' || i AS flight_id, 'CS' || i AS callsign
               FROM range(50) r(i);",
        )
        .unwrap();
    let token: String = server
        .query_row(
            &format!("SELECT auth_token FROM quack_serve('quack:localhost:{port}', token := 'probe-token')"),
            [],
            |r| r.get(0),
        )
        .unwrap_or_else(|_| "probe-token".into());
    println!("server on port {port}");

    let client = Connection::open_in_memory().unwrap();
    client.execute_batch("INSTALL quack; LOAD quack;").unwrap();
    client
        .execute_batch(&format!(
            "ATTACH 'quack:localhost:{port}' AS edge (TYPE quack, TOKEN '{token}')"
        ))
        .unwrap();
    println!(
        "client: DuckDB {}",
        client
            .query_row("SELECT library_version FROM pragma_version()", [], |r| {
                r.get::<_, String>(0)
            })
            .unwrap()
    );

    let join = "SELECT f.callsign, count(*) AS n, max(p.altitude) AS top \
                FROM edge.positions p JOIN edge.flights f USING (hex_ident) \
                GROUP BY ALL ORDER BY n DESC LIMIT 5";

    println!("\n-- 1. join of two remote tables, qualified");
    run(&client, "join qualified", join);
    plan_mentions(&client, "join qualified", join);

    println!("\n-- 2. USE edge, unqualified names");
    run(&client, "USE edge", "USE edge");
    let unq = "SELECT f.callsign, count(*) FROM positions p JOIN flights f USING (hex_ident) GROUP BY ALL LIMIT 5";
    run(&client, "join unqualified after USE", unq);
    plan_mentions(&client, "join unqualified", unq);
    run(&client, "USE memory", "USE memory");

    println!("\n-- 3. through local views (what remote mode does today)");
    client
        .execute_batch(
            "CREATE VIEW positions AS SELECT * FROM edge.positions;
             CREATE VIEW flights AS SELECT * FROM edge.flights;",
        )
        .unwrap();
    let via_views = "SELECT f.callsign, count(*) FROM positions p JOIN flights f USING (hex_ident) GROUP BY ALL LIMIT 5";
    run(&client, "join through local views", via_views);
    plan_mentions(&client, "join through local views", via_views);

    println!("\n-- 4. mixed local and remote");
    client
        .execute_batch("CREATE TEMP TABLE watch AS SELECT 'H1' AS hex_ident")
        .unwrap();
    run(
        &client,
        "remote join local temp",
        "SELECT count(*) FROM edge.positions p JOIN watch w USING (hex_ident)",
    );
    run(
        &client,
        "single remote scan + local temp",
        "SELECT count(*) FROM edge.positions WHERE hex_ident IN (SELECT hex_ident FROM watch)",
    );

    println!("\n-- 5. pushdown disabled");
    run(
        &client,
        "disable",
        "SET disabled_optimizers = 'remote_pushdown'",
    );
    run(&client, "join with pushdown off", join);
    run(
        &client,
        "single-table aggregate with pushdown off",
        "SELECT count(*), max(altitude) FROM edge.positions",
    );
    run(&client, "re-enable", "RESET disabled_optimizers");

    println!("\n-- 6. LIMIT wrapping for a preview");
    let wrapped = format!("SELECT * FROM ({join}) LIMIT 3");
    run(&client, "wrapped LIMIT", &wrapped);
    plan_mentions(&client, "wrapped LIMIT", &wrapped);

    println!("\n-- 7. server-side state across calls");
    run(
        &client,
        "create temp on server",
        "SELECT * FROM quack_query_by_name('edge', 'CREATE TEMP TABLE srv_t AS SELECT 42 AS x')",
    );
    run(
        &client,
        "read it in a later call",
        "SELECT * FROM quack_query_by_name('edge', 'SELECT x FROM srv_t')",
    );

    println!("\n-- 8. cancel a long remote query");
    let id = run(
        &client,
        "quack_connection_id",
        "SELECT quack_connection_id('edge')",
    );
    println!("     connection id: {id:?}");
    let interrupt = client.interrupt_handle();
    let long = "SELECT count(*) FROM edge.positions a JOIN edge.positions b USING (hex_ident)";
    let t = std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(500));
        interrupt.interrupt();
    });
    let started = Instant::now();
    run(&client, "long query interrupted locally", long);
    println!("     returned after {:?}", started.elapsed());
    t.join().unwrap();
    run(
        &server,
        "server: active connections",
        "SELECT * FROM quack_active_connections()",
    );

    println!("\n-- 9. json_serialize_sql (guard)");
    for (label, sql) in [
        ("select", "SELECT 1"),
        ("delete", "DELETE FROM t"),
        ("create temp", "CREATE TEMP TABLE t AS SELECT 1"),
        (
            "quack_query_by_name in select",
            "SELECT * FROM quack_query_by_name('edge', 'DELETE FROM t')",
        ),
    ] {
        if let Some(rows) = run(
            &client,
            &format!("serialize {label}"),
            &format!("SELECT json_serialize_sql('{}')", sql.replace('\'', "''")),
        ) {
            let j = rows.join("");
            println!(
                "     error flag: {} | mentions quack_query_by_name: {}",
                j.contains("\\\"error\\\":true") || j.contains("\"error\":true"),
                j.contains("quack_query_by_name")
            );
        }
    }

    println!("\n-- 10. COPY remote join to a local file");
    let out = std::env::temp_dir().join(format!("pushdown-probe-{port}.parquet"));
    run(
        &client,
        "COPY join TO parquet",
        &format!("COPY ({join}) TO '{}' (FORMAT parquet)", out.display()),
    );
    run(
        &client,
        "COPY single table TO csv",
        &format!(
            "COPY (SELECT * FROM edge.flights) TO '{}' (FORMAT csv)",
            out.with_extension("csv").display()
        ),
    );
    run(
        &client,
        "read back parquet",
        &format!("SELECT count(*) FROM '{}'", out.display()),
    );

    // The server ran quack_query_by_name for this client: destroying it would
    // trip the debug assertion described in storage.rs; this is a release
    // probe, but leak it anyway so the probe exits the same way everywhere.
    drop(client);
    std::mem::forget(server);
}
