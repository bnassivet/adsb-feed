//! `/metrics` for Prometheus: the feed's hand-rolled HTTP/1 responder
//! (`adsb_pulsar_client::metrics_server::classify`) with this connector's
//! series, `ais_feed_*`, rendered by the shared exporter.

use crate::metrics::AisMetrics;
use adsb_pulsar_client::metrics_export::{Exporter, content_type};
use adsb_pulsar_client::metrics_server::{Answer, classify};
use std::net::{IpAddr, SocketAddr};
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::{TcpListener, TcpStream};
use tracing::{info, warn};

pub fn render(version: &str, source_id: &str, m: &AisMetrics) -> String {
    let e = Exporter::new("ais-connector", version, source_id);
    e.counter(
        "ais_feed_sentences_received_total",
        "Valid AIVDM/AIVDO sentences read from the decoder.",
        m.sentences_received(),
    );
    e.counter(
        "ais_feed_sentences_sent_total",
        "Sentences accepted by a forwarder.",
        m.sentences_sent(),
    );
    e.counter(
        "ais_feed_checksum_errors_total",
        "Sentences dropped for a wrong checksum (radio noise reaching the decoder output).",
        m.checksum_errors(),
    );
    e.counter(
        "ais_feed_lines_filtered_total",
        "Valid sentences not forwarded because their message type is in drop_types.",
        m.filtered(),
    );
    e.counter(
        "ais_feed_invalid_lines_total",
        "Lines dropped as not AIS or malformed.",
        m.invalid_sentences(),
    );
    e.counter(
        "ais_feed_errors_total",
        "Socket and forwarder errors.",
        m.errors(),
    );
    e.counter(
        "ais_feed_bytes_received_total",
        "Bytes read from the decoder.",
        m.bytes_received(),
    );
    e.counter(
        "ais_feed_reconnections_total",
        "TCP reconnection attempts to the decoder.",
        m.reconnections(),
    );
    e.int_gauge(
        "ais_feed_retry_queue_messages",
        "Sentences waiting in the forwarder retry queues.",
        i64::try_from(m.retry_queue()).unwrap_or(i64::MAX),
    );
    e.timestamp_seconds(
        "ais_feed_last_sentence_timestamp_seconds",
        "When the last valid sentence arrived. Absent before the first.",
        m.last_sentence_ms(),
    );
    e.timestamp_seconds(
        "ais_feed_start_time_seconds",
        "When this process started.",
        Some(m.start_ms()),
    );
    e.encode()
}

async fn handle(stream: TcpStream, version: &str, source_id: &str, m: &AisMetrics) {
    let mut reader = BufReader::new(stream);
    let mut line = String::new();
    let read = tokio::time::timeout(Duration::from_secs(5), reader.read_line(&mut line)).await;
    if !matches!(read, Ok(Ok(n)) if n > 0) {
        return;
    }
    let (status, ctype, body) = match classify(&line) {
        Answer::Metrics => ("200 OK", content_type(), render(version, source_id, m)),
        Answer::NotFound => ("404 Not Found", "text/plain".into(), "not found\n".into()),
        Answer::MethodNotAllowed => ("405 Method Not Allowed", "text/plain".into(), String::new()),
        Answer::BadRequest => ("400 Bad Request", "text/plain".into(), String::new()),
    };
    let reply = format!(
        "HTTP/1.1 {status}\r\nContent-Type: {ctype}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    let mut stream = reader.into_inner();
    let _ = stream.write_all(reply.as_bytes()).await;
    let _ = stream.flush().await;
}

pub async fn serve_on(listener: TcpListener, m: AisMetrics, version: String, source_id: String) {
    loop {
        let Ok((stream, _)) = listener.accept().await else {
            continue;
        };
        let (m, v, s) = (m.clone(), version.clone(), source_id.clone());
        tokio::spawn(async move { handle(stream, &v, &s, &m).await });
    }
}

/// Binds and serves; a bind failure is logged, never fatal.
pub async fn serve(bind: IpAddr, port: u16, m: AisMetrics, version: String, source_id: String) {
    let addr = SocketAddr::new(bind, port);
    match TcpListener::bind(addr).await {
        Ok(l) => {
            info!("Metrics endpoint listening on http://{addr}/metrics");
            serve_on(l, m, version, source_id).await;
        }
        Err(e) => warn!("Metrics endpoint could not bind {addr} (metrics unavailable): {e}"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::AsyncReadExt;

    #[test]
    fn render_names_the_ais_series_and_the_build_info() {
        let m = AisMetrics::new();
        m.record_sentence();
        let body = render("0.1.0", "pi-dev", &m);
        assert!(
            body.contains("ais_feed_sentences_received_total 1"),
            "{body}"
        );
        assert!(body.contains("ais_feed_last_sentence_timestamp_seconds"));
        assert!(body.contains("ais_feed_lines_filtered_total 0"), "{body}");
        assert!(body.contains("service=\"ais-connector\""));
    }

    #[tokio::test]
    async fn serves_metrics_over_http() {
        let l = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = l.local_addr().unwrap();
        tokio::spawn(serve_on(l, AisMetrics::new(), "0.1.0".into(), "rx".into()));
        let mut s = TcpStream::connect(addr).await.unwrap();
        s.write_all(b"GET /metrics HTTP/1.1\r\n\r\n").await.unwrap();
        let mut out = String::new();
        s.read_to_string(&mut out).await.unwrap();
        assert!(out.starts_with("HTTP/1.1 200 OK"), "{out}");
        assert!(out.contains("ais_feed_sentences_received_total 0"));
    }
}
