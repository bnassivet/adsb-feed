//! Probe: serve a throwaway database over Quack for a while, so a client built
//! against ANOTHER DuckDB version (`remote_probe`) can try to attach. Used to
//! learn whether a recorder and a desktop must be upgraded together.
//!
//! ```text
//! cargo run --release -p adsb-data-engine --example quack_serve_probe -- <port> <seconds>
//! ```

use adsb_data_engine::types::ShareConfig;
use adsb_data_engine::{StorageConfig, StorageHandle};

fn main() {
    let mut args = std::env::args().skip(1);
    let port: u16 = args.next().expect("port").parse().expect("port number");
    let seconds: u64 = args.next().map_or(30, |s| s.parse().expect("seconds"));
    let dir = std::env::temp_dir().join(format!("quack-serve-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();

    let handle = StorageHandle::open(StorageConfig {
        db_path: Some(dir.join("served.db")),
        source_id: "serve-probe-dev".to_string(),
        gap_threshold_ms: 3_600_000,
        share: Some(ShareConfig {
            uri: format!("quack:localhost:{port}"),
            token: Some("serve-probe-token".to_string()),
            ..ShareConfig::default()
        }),
        remote: None,
    })
    .expect("open");
    let info = handle.start_sharing_sync().expect("share");
    println!("serving {} token {}", info.listen_uri, info.token);
    std::thread::sleep(std::time::Duration::from_secs(seconds));
    drop(handle);
    let _ = std::fs::remove_dir_all(&dir);
}
