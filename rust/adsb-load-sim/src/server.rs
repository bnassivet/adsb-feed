//! The TCP face: dump1090's port 30003, one independent stream per client.

use crate::generator::{Generator, GeneratorConfig};
use crate::sbs::SbsTime;
use crate::schedule::{TICK_MS, TICKS_PER_SECOND};
use std::time::{Duration, Instant};
use tokio::io::AsyncWriteExt;
use tokio::net::{TcpListener, TcpStream};
use tokio::time::MissedTickBehavior;

/// Accept clients forever. Each gets its own [`Generator`] (same seed, so the
/// same traffic) and its own once-a-second log line.
pub async fn serve(listener: TcpListener, cfg: GeneratorConfig) {
    loop {
        match listener.accept().await {
            Ok((stream, peer)) => {
                println!("[load-sim] client connected: {peer}");
                let cfg = cfg.clone();
                tokio::spawn(async move {
                    let reason = stream_to(stream, cfg).await;
                    println!("[load-sim] client {peer} gone: {reason}");
                });
            }
            Err(e) => {
                eprintln!("[load-sim] accept failed: {e}");
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
        }
    }
}

/// Write ticks to one client until it goes away; returns why.
async fn stream_to(mut stream: TcpStream, cfg: GeneratorConfig) -> std::io::Error {
    let mut generator = Generator::new(cfg);
    let mut interval = tokio::time::interval(Duration::from_millis(TICK_MS));
    // Delay, not Burst: when the reader cannot keep up, the rate visibly drops
    // and `blocked` climbs, instead of a catch-up burst hiding the stall.
    interval.set_missed_tick_behavior(MissedTickBehavior::Delay);
    let mut out = String::with_capacity(256 * 1024);
    let (mut sent, mut blocked, mut ticks) = (0usize, Duration::ZERO, 0u64);
    loop {
        interval.tick().await;
        out.clear();
        sent += generator.tick(&SbsTime::now(), &mut out);
        let started = Instant::now();
        if let Err(e) = stream.write_all(out.as_bytes()).await {
            return e;
        }
        blocked += started.elapsed();
        ticks += 1;
        if ticks % TICKS_PER_SECOND == 0 {
            // One line a second: what the reader is actually taking. `blocked`
            // rising toward 1000 ms means the feed, not this process, is slow.
            let now_ms = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_millis())
                .unwrap_or(0);
            println!(
                "{}",
                status_line(
                    now_ms,
                    generator.elapsed_s(),
                    generator.aircraft_count(),
                    sent,
                    blocked
                )
            );
            (sent, blocked) = (0, Duration::ZERO);
        }
    }
}

/// The once-a-second log line. `ts_ms` lets `scripts/load-report.py` line it
/// up with the desktop's perf samples; the rest is what a person reads.
pub fn status_line(
    ts_ms: u128,
    elapsed_s: f64,
    aircraft: usize,
    lines: usize,
    blocked: Duration,
) -> String {
    format!(
        "[load-sim] ts_ms={ts_ms} t={elapsed_s:.0}s aircraft={aircraft} lines/s={lines} blocked_ms={}",
        blocked.as_millis()
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn status_line_is_greppable_key_value() {
        assert_eq!(
            status_line(
                1_764_770_000_123,
                12.0,
                2000,
                11_602,
                Duration::from_millis(3)
            ),
            "[load-sim] ts_ms=1764770000123 t=12s aircraft=2000 lines/s=11602 blocked_ms=3"
        );
    }
}
