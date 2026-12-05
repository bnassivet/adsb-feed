//! Probe: open an existing database the way the app does (`StorageHandle::open`
//! runs the schema migrations and bootstraps), query it, then write and
//! checkpoint, as a running recorder would.
//!
//! Used on COPIES during a DuckDB migration: afterwards, read the file with the
//! old version's `db_compat_probe` to learn whether the upgrade is reversible.
//! It writes to the file it is given -- never point it at a live database.
//!
//! ```text
//! cargo run --release -p adsb-data-engine --example engine_open_probe -- <copy.db>
//! ```

use adsb_data_engine::{BboxQuery, StorageConfig, StorageHandle};
use duckdb::Connection;
use std::time::Instant;

fn main() {
    let path = std::env::args()
        .nth(1)
        .expect("usage: engine_open_probe <copy.db>");

    let started = Instant::now();
    let handle = StorageHandle::open(StorageConfig {
        db_path: Some(path.clone().into()),
        source_id: "compat-probe-dev".to_string(),
        gap_threshold_ms: 3_600_000,
        share: None,
        remote: None,
    })
    .expect("engine open");
    println!("opened in {:?}", started.elapsed());

    let stats = handle.get_stats_sync().expect("stats");
    println!(
        "stats: positions={} raw={} flights={} oldest={:?} newest={:?}",
        stats.row_count,
        stats.raw_message_count,
        stats.flight_count,
        stats.oldest_timestamp_ms,
        stats.newest_timestamp_ms
    );
    let rows = handle
        .query_bbox_sync(BboxQuery {
            north: 90.0,
            south: -90.0,
            east: 180.0,
            west: -180.0,
            start_ms: None,
            end_ms: None,
            limit: 1000,
        })
        .expect("bbox");
    println!("bbox: {} rows", rows.len());
    let scenarios = handle.list_scenarios_sync().expect("scenarios");
    println!("scenarios: {}", scenarios.len());
    drop(handle);

    // Write as a recorder would, then checkpoint so the change reaches the
    // main file rather than staying in the WAL.
    let conn = Connection::open(&path).expect("reopen");
    let n = conn
        .execute(
            "INSERT INTO positions SELECT * FROM positions ORDER BY timestamp_ms DESC LIMIT 10",
            [],
        )
        .expect("insert");
    conn.execute_batch("CHECKPOINT").expect("checkpoint");
    let version: String = conn
        .query_row("SELECT library_version FROM pragma_version()", [], |r| {
            r.get(0)
        })
        .unwrap();
    println!("wrote {n} rows and checkpointed with DuckDB {version}");
}
