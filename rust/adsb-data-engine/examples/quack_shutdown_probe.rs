//! Probe: how long does closing a sharing database take while a Quack client
//! is attached? Run one scenario per process, so a hang cannot leak into the
//! next one, and give up after `TIMEOUT`.
//!
//! Scenarios (what the client does before the daemon is closed):
//! - `idle`      : client attached, nothing else
//! - `read`      : client read through its views
//! - `write`     : client wrote with `quack_query_by_name` (receiver edit)
//! - `stop-idle` : like `idle`, but the daemon calls `stop_sharing` first
//! - `client-first`: the client is closed before the daemon (control)
//!
//! ```text
//! cargo run --release -p adsb-data-engine --example quack_shutdown_probe -- <scenario>
//! ```

use adsb_data_engine::receiver_history::{
    ChangeStamp, LocationChange, LocationOrigin, ReceiverPosition,
};
use adsb_data_engine::types::{RemoteConfig, ShareConfig};
use adsb_data_engine::{StorageConfig, StorageHandle};
use std::sync::mpsc;
use std::time::{Duration, Instant};

const TIMEOUT: Duration = Duration::from_secs(20);

fn config(dir: &std::path::Path, name: &str) -> StorageConfig {
    StorageConfig {
        db_path: Some(dir.join(name)),
        source_id: format!("{name}-dev"),
        gap_threshold_ms: 3_600_000,
        share: None,
        remote: None,
    }
}

fn main() {
    let scenario = std::env::args()
        .nth(1)
        .expect("usage: quack_shutdown_probe <idle|read|write|stop-idle|client-first>");
    let dir = std::env::temp_dir().join(format!("quack-shutdown-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();

    let port = std::net::TcpListener::bind("127.0.0.1:0")
        .unwrap()
        .local_addr()
        .unwrap()
        .port();
    let daemon = StorageHandle::open(StorageConfig {
        share: Some(ShareConfig {
            uri: format!("quack:localhost:{port}"),
            ..ShareConfig::default()
        }),
        ..config(&dir, "daemon.db")
    })
    .expect("daemon");
    let info = daemon.start_sharing_sync().expect("share");
    let client = StorageHandle::open(StorageConfig {
        remote: Some(RemoteConfig {
            uri: format!("quack:localhost:{port}"),
            token: Some(info.token),
            disable_ssl: None,
        }),
        ..config(&dir, "client.db")
    })
    .expect("client");

    match scenario.as_str() {
        "read" => {
            client.receiver_locations_sync("pi-a").expect("remote read");
        }
        "write" => {
            let stamp = ChangeStamp {
                origin: LocationOrigin::Desktop,
                recorded_at_ms: 9_000,
                note: None,
            };
            client
                .apply_receiver_change_sync(
                    "pi-a",
                    &LocationChange::Observe {
                        position: ReceiverPosition::new(46.7, -2.3, None),
                        at_ms: 1_000,
                    },
                    &stamp,
                )
                .expect("remote write");
        }
        _ => {}
    }

    if scenario == "client-first" {
        timed("client close", move || drop(client));
        close_daemon(daemon, false);
        report_port(port);
    } else {
        close_daemon(daemon, scenario == "stop-idle");
        report_port(port);
        timed("client close", move || drop(client));
    }
    let _ = std::fs::remove_dir_all(&dir);
    println!("main returning (process exit next)");
}

/// Whether the Quack server still accepts connections: if it does after the
/// daemon handle is gone, something keeps the instance alive.
fn report_port(port: u16) {
    let up = std::net::TcpStream::connect_timeout(
        &([127, 0, 0, 1], port).into(),
        Duration::from_millis(500),
    )
    .is_ok();
    println!(
        "quack port after daemon close: {}",
        if up { "STILL LISTENING" } else { "closed" }
    );
}

fn timed(label: &str, f: impl FnOnce() + Send + 'static) {
    let (tx, rx) = mpsc::channel();
    let started = Instant::now();
    std::thread::spawn(move || {
        f();
        let _ = tx.send(());
    });
    match rx.recv_timeout(TIMEOUT) {
        Ok(()) => println!("{label} in {:?}", started.elapsed()),
        Err(_) => {
            println!("HANG: {label} still running after {TIMEOUT:?}");
            std::process::exit(2);
        }
    }
}

fn close_daemon(daemon: StorageHandle, stop_first: bool) {
    let (tx, rx) = mpsc::channel();
    let started = Instant::now();
    std::thread::spawn(move || {
        if stop_first {
            let t = Instant::now();
            daemon.stop_sharing_sync().expect("stop sharing");
            eprintln!("stop_sharing took {:?}", t.elapsed());
        }
        drop(daemon);
        let _ = tx.send(());
    });
    match rx.recv_timeout(TIMEOUT) {
        Ok(()) => println!("daemon closed in {:?}", started.elapsed()),
        Err(_) => {
            println!("HANG: daemon still closing after {TIMEOUT:?}");
            std::process::exit(2);
        }
    }
}
