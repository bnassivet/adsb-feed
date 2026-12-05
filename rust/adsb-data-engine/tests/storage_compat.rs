//! Storage compatibility: a database file written by an OLDER DuckDB must be
//! read identically by the version this crate is pinned to, and the engine
//! must open it and answer queries.
//!
//! The fixture `fixtures/compat_v1_5_5.db.gz` is synthetic data written by
//! DuckDB 1.5.5 (`examples/make_compat_fixture.rs`), and
//! `compat_v1_5_5.expected.txt` is its fingerprint as DuckDB 1.5.5 read it
//! (`examples/db_compat_probe.rs`). Neither may be regenerated with a newer
//! DuckDB: that would compare the new version with itself.
//!
//! Real files with years of multi-version history are checked separately, by
//! running the probe on copies (see the migration notes in DESIGN.md).

#[path = "compat/fingerprint.rs"]
mod fingerprint;

use adsb_data_engine::{BboxQuery, StorageConfig, StorageHandle};
use duckdb::{AccessMode, Config, Connection};
use std::io::Read;
use std::path::PathBuf;

const FIXTURE_GZ: &[u8] = include_bytes!("fixtures/compat_v1_5_5.db.gz");
const EXPECTED: &str = include_str!("fixtures/compat_v1_5_5.expected.txt");

/// Rows the generator writes to `positions`, minus those it deletes
/// (`rowid % 10 = 3`).
const FIXTURE_POSITIONS: u64 = 20_000 - 2_000;

/// A private, writable copy of the fixture: tests never touch the committed file.
fn unpack() -> (tempfile::TempDir, PathBuf) {
    let dir = tempfile::tempdir().expect("tempdir");
    let path = dir.path().join("compat.db");
    let mut bytes = Vec::new();
    flate2::read::GzDecoder::new(FIXTURE_GZ)
        .read_to_end(&mut bytes)
        .expect("gunzip fixture");
    std::fs::write(&path, bytes).expect("write fixture copy");
    (dir, path)
}

#[test]
fn fixture_was_written_by_duckdb_1_5_5() {
    let (_dir, path) = unpack();
    let header = fingerprint::read_header(&path).unwrap();
    assert_eq!(header.magic, "DUCK");
    assert_eq!(header.library, "v1.5.5");
}

#[test]
fn old_file_is_read_identically() {
    let (_dir, path) = unpack();
    let config = Config::default().access_mode(AccessMode::ReadOnly).unwrap();
    let conn = Connection::open_with_flags(&path, config).expect("open read-only");

    let actual = fingerprint::print_lines(&conn).expect("fingerprint");
    let expected: Vec<&str> = EXPECTED.lines().collect();
    let diff: Vec<String> = expected
        .iter()
        .zip(actual.iter())
        .filter(|(e, a)| *e != a)
        .map(|(e, a)| format!("- {e}\n+ {a}"))
        .collect();
    assert!(
        diff.is_empty() && expected.len() == actual.len(),
        "content differs from what DuckDB 1.5.5 read ({} vs {} lines):\n{}",
        expected.len(),
        actual.len(),
        diff.join("\n")
    );
}

#[test]
fn engine_opens_old_file_and_answers_queries() {
    let (_dir, path) = unpack();
    let handle = StorageHandle::open(StorageConfig {
        db_path: Some(path),
        source_id: "fixture-dev".to_string(),
        gap_threshold_ms: 3_600_000,
        share: None,
        remote: None,
    })
    .expect("engine opens a 1.5.5 file");

    let stats = handle.get_stats_sync().expect("stats");
    assert_eq!(stats.row_count, FIXTURE_POSITIONS);

    let rows = handle
        .query_bbox_sync(BboxQuery {
            north: 90.0,
            south: -90.0,
            east: 180.0,
            west: -180.0,
            start_ms: None,
            end_ms: None,
            limit: 100,
        })
        .expect("bbox query");
    assert!(
        !rows.is_empty(),
        "positions readable through the query path"
    );

    handle
        .list_scenarios_sync()
        .expect("authored tables readable");
}
