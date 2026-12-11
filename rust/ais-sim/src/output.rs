//! The I/O shell: run the generator in real time and send what it emits.
//!
//! Two outputs, either or both, matching AIS-catcher:
//! - UDP: one sentence per datagram to `host:port` (AIS-catcher `-u`).
//! - TCP: a listener; every client gets the same lines, newline-terminated
//!   (AIS-catcher `-S`). A client that connects late joins the live stream.

use crate::generator::Generator;
use std::net::SocketAddr;
use std::time::{Duration, Instant};
use tokio::io::AsyncWriteExt;
use tokio::net::{TcpListener, UdpSocket};
use tokio::sync::broadcast;
use tokio::time::MissedTickBehavior;

/// Generator tick. Ships move slowly; 100 ms keeps reports on time.
pub const TICK_MS: u64 = 100;

/// Where the sentences go.
pub struct Outputs {
    pub udp: Option<(UdpSocket, SocketAddr)>,
    pub tcp: Option<broadcast::Sender<String>>,
}

impl Outputs {
    async fn send(&self, line: &str) {
        if let Some((sock, target)) = &self.udp {
            // A missing receiver is normal (ECONNREFUSED on loopback): keep going.
            let _ = sock.send_to(format!("{line}\r\n").as_bytes(), target).await;
        }
        if let Some(tx) = &self.tcp {
            let _ = tx.send(line.to_string());
        }
    }
}

/// Opens a UDP socket aimed at `target`.
pub async fn udp_output(target: SocketAddr) -> std::io::Result<(UdpSocket, SocketAddr)> {
    let bind: SocketAddr = if target.is_ipv4() {
        "0.0.0.0:0".parse().expect("literal")
    } else {
        "[::]:0".parse().expect("literal")
    };
    Ok((UdpSocket::bind(bind).await?, target))
}

/// Serves the broadcast stream to every TCP client, forever.
pub async fn serve_tcp(listener: TcpListener, tx: broadcast::Sender<String>) {
    loop {
        match listener.accept().await {
            Ok((mut stream, peer)) => {
                println!("[ais-sim] tcp client connected: {peer}");
                let mut rx = tx.subscribe();
                tokio::spawn(async move {
                    loop {
                        match rx.recv().await {
                            Ok(line) => {
                                if stream
                                    .write_all(format!("{line}\r\n").as_bytes())
                                    .await
                                    .is_err()
                                {
                                    break;
                                }
                            }
                            Err(broadcast::error::RecvError::Lagged(_)) => continue,
                            Err(broadcast::error::RecvError::Closed) => break,
                        }
                    }
                    println!("[ais-sim] tcp client {peer} gone");
                });
            }
            Err(e) => {
                eprintln!("[ais-sim] accept failed: {e}");
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
        }
    }
}

fn utc_second() -> u8 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| (d.as_secs() % 60) as u8)
        .unwrap_or(0)
}

/// Runs the generator in real time, forever, sending to `outputs`. Prints a
/// line per sentence batch so the log shows what was sent.
pub async fn run(mut generator: Generator, outputs: Outputs) {
    let mut interval = tokio::time::interval(Duration::from_millis(TICK_MS));
    interval.set_missed_tick_behavior(MissedTickBehavior::Delay);
    let mut last = Instant::now();
    let mut first = true;
    loop {
        interval.tick().await;
        let now = Instant::now();
        let dt = if first {
            0.0
        } else {
            (now - last).as_secs_f64()
        };
        first = false;
        last = now;
        let lines = generator.advance(dt, utc_second());
        if !lines.is_empty() {
            println!(
                "[ais-sim] t={:.0}s sent {} sentence(s)",
                generator.sim_time_s(),
                lines.len()
            );
        }
        for line in &lines {
            outputs.send(line).await;
        }
    }
}
