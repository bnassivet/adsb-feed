//! The generator behind a real socket, read the way the feed reads dump1090.

use adsb_load_sim::fleet::GeoPoint;
use adsb_load_sim::generator::GeneratorConfig;
use adsb_load_sim::profile::Profile;
use adsb_load_sim::server::serve;
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::net::{TcpListener, TcpStream};

fn cfg(n: usize) -> GeneratorConfig {
    GeneratorConfig {
        aircraft: n,
        profile: Profile::Steady,
        seed: 1,
        center: GeoPoint {
            lat: 46.7,
            lon: -2.3,
        },
        radius_nm: 150.0,
        rate_scale: 1.0,
    }
}

/// Lines a fresh client receives in `window`.
async fn lines_in(addr: std::net::SocketAddr, window: Duration) -> Vec<String> {
    let mut reader = BufReader::new(TcpStream::connect(addr).await.unwrap()).lines();
    let mut lines = Vec::new();
    let _ = tokio::time::timeout(window, async {
        while let Ok(Some(l)) = reader.next_line().await {
            lines.push(l);
        }
    })
    .await;
    lines
}

#[tokio::test]
async fn a_client_receives_the_fleet_at_the_scheduled_rate() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(serve(listener, cfg(200)));

    let lines = lines_in(addr, Duration::from_secs(1)).await;
    // 200 x 5.8 lines/s; wide bounds because a loaded CI box ticks late.
    assert!(
        (700..=1500).contains(&lines.len()),
        "{} lines in 1 s",
        lines.len()
    );
    assert!(lines.iter().all(|l| l.starts_with("MSG,")));
    let hexes: std::collections::HashSet<&str> =
        lines.iter().map(|l| l.split(',').nth(4).unwrap()).collect();
    assert!(hexes.len() > 150, "{} distinct aircraft", hexes.len());
}

#[tokio::test]
async fn every_client_gets_its_own_stream_and_a_disconnect_harms_no_one() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(serve(listener, cfg(50)));

    drop(TcpStream::connect(addr).await.unwrap());
    let (a, b) = tokio::join!(
        lines_in(addr, Duration::from_millis(500)),
        lines_in(addr, Duration::from_millis(500))
    );
    assert!(!a.is_empty() && !b.is_empty());
}
