//! Generate the storage-compatibility fixture: a small DuckDB file with the
//! engine's full schema, filled with SYNTHETIC data.
//!
//! The committed fixture (`tests/fixtures/compat_v1_5_5.db.gz`, gzipped with
//! `gzip -9 -n`) was produced by this program built against DuckDB 1.5.5,
//! before the 2.0 migration. The
//! `storage_compat` test opens it with whatever DuckDB the crate is pinned to,
//! so it proves that a file written by the old version is still read
//! correctly. Re-running this program after a migration produces a file in the
//! NEW format: only do that deliberately, to start a new fixture.
//!
//! Synthetic on purpose: a sample of real data would put the receiver's
//! surroundings in the repository.
//!
//! The values vary per column (constant, repeated, sequential, noisy) so that
//! DuckDB picks several compression schemes, and some rows of `positions`
//! are deleted and updated before the final
//! checkpoint, as in a file that has lived.
//!
//! ```text
//! cargo run -p adsb-data-engine --example make_compat_fixture -- <out.db>
//! ```

use adsb_data_engine::{StorageConfig, StorageHandle};
use duckdb::Connection;

/// A synthetic value for column `n` of a table, as a SQL expression of `i`.
fn value_expr(n: usize, data_type: &str) -> String {
    let t = data_type.to_ascii_uppercase();
    let int_like = |e: String| match n % 4 {
        0 => "i".to_string(),       // sequential: delta/bitpacking
        1 => "(i % 7)".to_string(), // few values: RLE/dictionary
        2 => "42".to_string(),      // constant
        _ => e,                     // noisy
    };
    match t.as_str() {
        "TINYINT" | "UTINYINT" => "(i % 100)".to_string(),
        "SMALLINT" | "USMALLINT" => "(i % 30000)".to_string(),
        "INTEGER" | "UINTEGER" | "BIGINT" | "UBIGINT" | "HUGEINT" => {
            int_like("((i * 7919) % 1000003)".to_string())
        }
        "DOUBLE" | "FLOAT" | "REAL" => match n % 3 {
            0 => "(45.0 + sin(i / 1000.0))".to_string(), // smooth: ALP
            1 => "round(i * 0.25, 2)".to_string(),       // decimal-like
            _ => "(((i * 2654435761) % 1000003) / 997.0)".to_string(),
        },
        "BOOLEAN" => "(i % 3 = 0)".to_string(),
        "DATE" => "(DATE '2026-01-01' + (i % 300)::INTEGER)".to_string(),
        t if t.starts_with("TIMESTAMP") => {
            "make_timestamp((1767225600000 + i * 1000)::BIGINT * 1000)".to_string()
        }
        // Text: primary keys and ids must be unique, the rest repeat (FSST,
        // dictionary).
        _ => match n % 3 {
            0 => "('id-' || i)".to_string(),
            1 => "(['alpha', 'bravo', 'charlie', 'delta'][(i % 4) + 1])".to_string(),
            _ => {
                "('{\"k\":' || (i % 50) || ',\"note\":\"synthetic row ' || i || '\"}')".to_string()
            }
        },
    }
}

fn main() {
    let out = std::env::args()
        .nth(1)
        .expect("usage: make_compat_fixture <out.db>");
    assert!(
        !std::path::Path::new(&out).exists(),
        "{out} exists; refusing to overwrite a fixture"
    );

    // The engine creates the schema exactly as the app does.
    {
        let handle = StorageHandle::open(StorageConfig {
            db_path: Some(out.clone().into()),
            source_id: "fixture-dev".to_string(),
            gap_threshold_ms: 3_600_000,
            share: None,
            remote: None,
        })
        .expect("open with the engine");
        drop(handle);
    }

    let conn = Connection::open(&out).expect("reopen");
    let version: String = conn
        .query_row("SELECT library_version FROM pragma_version()", [], |r| {
            r.get(0)
        })
        .unwrap();
    eprintln!("writing with DuckDB {version}");

    let tables: Vec<String> = conn
        .prepare(
            "SELECT table_name FROM duckdb_tables() \
             WHERE database_name = current_database() ORDER BY table_name",
        )
        .unwrap()
        .query_map([], |r| r.get(0))
        .unwrap()
        .map(Result::unwrap)
        .collect();

    for table in &tables {
        let columns: Vec<(String, String)> = conn
            .prepare(
                "SELECT column_name, data_type FROM duckdb_columns() \
                 WHERE database_name = current_database() AND table_name = ? \
                 ORDER BY column_index",
            )
            .unwrap()
            .query_map([table], |r| Ok((r.get(0)?, r.get(1)?)))
            .unwrap()
            .map(Result::unwrap)
            .collect();
        // Sized for the repository: the fixture is committed gzipped (~1 MB).
        // Files with many row groups and years of history are covered by the
        // probe on real historical copies, not by this fixture. FIXTURE_ROWS
        // overrides the `positions` count for experiments.
        let rows: u64 = match std::env::var("FIXTURE_ROWS")
            .ok()
            .and_then(|v| v.parse().ok())
        {
            Some(n) if table == "positions" => n,
            _ if table == "positions" => 20_000,
            _ => 300,
        };
        let names: Vec<String> = columns.iter().map(|(c, _)| format!("\"{c}\"")).collect();
        let values: Vec<String> = columns
            .iter()
            .enumerate()
            .map(|(n, (_, t))| value_expr(n, t))
            .collect();
        let sql = format!(
            "INSERT INTO \"{table}\" ({}) SELECT {} FROM range({rows}) r(i)",
            names.join(", "),
            values.join(", ")
        );
        match conn.execute(&sql, []) {
            Ok(n) => eprintln!("{table}: {n} rows"),
            // A constraint the generic values do not satisfy: keep the table
            // empty rather than invent per-table rules; the schema itself is
            // still part of the fixture.
            Err(e) => eprintln!("{table}: left empty ({e})"),
        }
    }

    // A file that has lived: deletions and updates before the checkpoint.
    conn.execute_batch(
        "DELETE FROM positions WHERE rowid % 10 = 3;
         UPDATE positions SET altitude = altitude + 1 WHERE rowid % 17 = 0;
         CHECKPOINT;",
    )
    .expect("delete/update/checkpoint");
    eprintln!("done: {out}");
}
