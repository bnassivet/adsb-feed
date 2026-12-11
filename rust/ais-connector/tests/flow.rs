//! End-to-end message flow through real sockets.

mod common;

use ais_connector::AisConnector;
use ais_connector::connector::build_forwarders;
use common::*;
use std::time::Duration;
use tokio::net::UdpSocket;
use tokio::sync::broadcast;

fn connector(cfg: ais_connector::Config) -> AisConnector {
    let fw = build_forwarders(&cfg).unwrap();
    AisConnector::new(cfg, fw).unwrap()
}

async fn collect(rx: &mut broadcast::Receiver<String>, n: usize) -> Vec<String> {
    let mut got = Vec::new();
    let _ = tokio::time::timeout(Duration::from_secs(3), async {
        while got.len() < n {
            match rx.recv().await {
                Ok(s) => got.push(s),
                Err(_) => break,
            }
        }
    })
    .await;
    got
}

#[tokio::test]
async fn tcp_sentences_are_forwarded_in_order_and_bad_ones_dropped() {
    let mock = MockAisTcp::new().await;
    let port = mock.port();
    let data = format!(
        "{TYPE1}\r\n{BAD_CHECKSUM}\r\n{TYPE5_1}\r\n$GPGGA,x*00\r\n{TYPE5_2}\r\n{TYPE18}\r\n"
    );
    tokio::spawn(mock.serve_once(data.into_bytes()));

    let mut c = connector(test_config_for_tcp(port));
    let mut tap = c.with_message_tap(32);
    let metrics = c.metrics();
    let stop = c.shutdown_handle();
    let task = tokio::spawn(async move { c.run().await });

    let got = collect(&mut tap, 4).await;
    assert_eq!(got, vec![TYPE1, TYPE5_1, TYPE5_2, TYPE18]);
    assert_eq!(metrics.checksum_errors(), 1);
    assert_eq!(metrics.invalid_sentences(), 1);
    stop.shutdown();
    task.await.unwrap().unwrap();
}

#[tokio::test]
async fn tcp_lines_split_across_reads_are_reassembled() {
    let mock = MockAisTcp::new().await;
    let port = mock.port();
    let (a, b) = TYPE1.split_at(20);
    tokio::spawn(async move {
        let (mut s, _) = mock.listener.accept().await.unwrap();
        use tokio::io::AsyncWriteExt;
        s.write_all(a.as_bytes()).await.unwrap();
        s.flush().await.unwrap();
        tokio::time::sleep(Duration::from_millis(50)).await;
        s.write_all(format!("{b}\n").as_bytes()).await.unwrap();
        tokio::time::sleep(Duration::from_millis(100)).await;
    });
    let mut c = connector(test_config_for_tcp(port));
    let mut tap = c.with_message_tap(8);
    let stop = c.shutdown_handle();
    let task = tokio::spawn(async move { c.run().await });
    assert_eq!(collect(&mut tap, 1).await, vec![TYPE1]);
    stop.shutdown();
    task.await.unwrap().unwrap();
}

#[tokio::test]
async fn tcp_reconnects_after_the_decoder_goes_away() {
    // Two sessions on the same port: the connector must come back for the second.
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    tokio::spawn(async move {
        for line in [TYPE1, TYPE18] {
            let (mut s, _) = listener.accept().await.unwrap();
            use tokio::io::AsyncWriteExt;
            s.write_all(format!("{line}\n").as_bytes()).await.unwrap();
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    });
    let mut c = connector(test_config_for_tcp(port));
    let mut tap = c.with_message_tap(8);
    let metrics = c.metrics();
    let stop = c.shutdown_handle();
    let task = tokio::spawn(async move { c.run().await });
    assert_eq!(collect(&mut tap, 2).await, vec![TYPE1, TYPE18]);
    assert!(metrics.reconnections() >= 1);
    stop.shutdown();
    task.await.unwrap().unwrap();
}

#[tokio::test]
async fn udp_datagrams_with_one_or_several_sentences_are_forwarded() {
    let socket = UdpSocket::bind("127.0.0.1:0").await.unwrap();
    let port = socket.local_addr().unwrap().port();
    let mut c = connector(ais_connector::Config {
        test_mode: true,
        ..ais_connector::Config::default()
    });
    let mut tap = c.with_message_tap(16);
    let metrics = c.metrics();
    let stop = c.shutdown_handle();
    let task = tokio::spawn(async move { c.run_udp_on(socket).await });

    send_udp(
        port,
        &[
            format!("{TYPE1}\r\n"),
            format!("{TYPE5_1}\r\n{TYPE5_2}\r\n"),
            TYPE18.to_string(), // no newline at all
            format!("{BAD_CHECKSUM}\r\n"),
        ],
    )
    .await;
    assert_eq!(
        collect(&mut tap, 4).await,
        vec![TYPE1, TYPE5_1, TYPE5_2, TYPE18]
    );
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert_eq!(metrics.checksum_errors(), 1);
    assert_eq!(metrics.sentences_sent(), 4);
    stop.shutdown();
    task.await.unwrap().unwrap();
}

#[tokio::test]
async fn shutdown_stops_an_idle_udp_connector() {
    let socket = UdpSocket::bind("127.0.0.1:0").await.unwrap();
    let mut c = connector(ais_connector::Config {
        test_mode: true,
        ..ais_connector::Config::default()
    });
    let stop = c.shutdown_handle();
    let task = tokio::spawn(async move { c.run_udp_on(socket).await });
    stop.shutdown();
    tokio::time::timeout(Duration::from_secs(1), task)
        .await
        .expect("stops promptly")
        .unwrap()
        .unwrap();
}
