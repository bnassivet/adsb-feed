//! Probe: fingerprint a DuckDB file READ-ONLY, to compare what two DuckDB
//! versions read from the same file.
//!
//! Prints the file header (storage version and the library that wrote it), the
//! reading library, then a stable, order-independent fingerprint of every
//! table and column (`tests/compat/fingerprint.rs`). Run it with the old and
//! the new `duckdb` pin against the same copy and `diff` the outputs. Opened
//! read-only, so it never rewrites the file it inspects.
//!
//! ```text
//! cargo run --release -p adsb-data-engine --example db_compat_probe -- <file.db>
//! ```

#[path = "../tests/compat/fingerprint.rs"]
mod fingerprint;

use duckdb::{AccessMode, Config, Connection};

fn main() {
    let path = std::env::args()
        .nth(1)
        .expect("usage: db_compat_probe <file.db>");

    let header = fingerprint::read_header(path.as_ref()).expect("read header");
    // Header and reader go to stderr: they differ between runs by design, and
    // stdout must diff clean when the content is read identically.
    eprintln!("header {header:?}");

    let config = Config::default()
        .access_mode(AccessMode::ReadOnly)
        .expect("read-only config");
    let conn = Connection::open_with_flags(&path, config).expect("open read-only");
    let version: String = conn
        .query_row("SELECT library_version FROM pragma_version()", [], |r| {
            r.get(0)
        })
        .expect("version");
    eprintln!("reader {version}");

    let started = std::time::Instant::now();
    for line in fingerprint::print_lines(&conn).expect("fingerprint") {
        println!("{line}");
    }
    eprintln!("fingerprinted in {:?}", started.elapsed());
}
