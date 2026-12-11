//! The generator behind real sockets, read the way the connector reads them.

use ais_sim::fleet::GeoPoint;
use ais_sim::generator::Generator;
use ais_sim::output::{Outputs, run, serve_tcp, udp_output};
use ais_sim::scenario::Scenario;
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::net::{TcpListener, TcpStream, UdpSocket};

const C: GeoPoint = GeoPoint {
    lat: 46.0,
    lon: -3.0,
};

#[tokio::test]
async fn udp_receiver_gets_one_valid_sentence_per_datagram() {
    let rx = UdpSocket::bind("127.0.0.1:0").await.unwrap();
    let target = rx.local_addr().unwrap();
    let outputs = Outputs {
        udp: Some(udp_output(target).await.unwrap()),
        tcp: None,
    };
    tokio::spawn(run(Generator::new(&Scenario::demo(), C, 1.0), outputs));

    let mut buf = [0u8; 512];
    let mut got = Vec::new();
    while got.len() < 5 {
        let n = tokio::time::timeout(Duration::from_secs(2), rx.recv(&mut buf))
            .await
            .expect("datagram in time")
            .unwrap();
        got.push(String::from_utf8_lossy(&buf[..n]).to_string());
    }
    for d in &got {
        assert_eq!(d.matches("!AIVDM").count(), 1, "{d:?}");
        assert!(d.ends_with("\r\n"));
        adsb_data_engine::ais_parser::validate_sentence(d).unwrap();
    }
}

#[tokio::test]
async fn tcp_clients_get_newline_terminated_sentences() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let (tx, _) = tokio::sync::broadcast::channel(1024);
    tokio::spawn(serve_tcp(listener, tx.clone()));
    let mut lines = BufReader::new(TcpStream::connect(addr).await.unwrap()).lines();
    // Give the server a moment to subscribe the client before the first tick.
    tokio::time::sleep(Duration::from_millis(100)).await;
    tokio::spawn(run(
        Generator::new(&Scenario::demo(), C, 1.0),
        Outputs {
            udp: None,
            tcp: Some(tx),
        },
    ));

    let mut assembler = adsb_data_engine::ais_parser::AisAssembler::default();
    let mut mmsis = std::collections::HashSet::new();
    let _ = tokio::time::timeout(Duration::from_secs(2), async {
        while let Ok(Some(l)) = lines.next_line().await {
            for m in assembler.push("t", &l, 0).unwrap() {
                mmsis.insert(m.mmsi());
            }
            if mmsis.len() == 5 {
                break;
            }
        }
    })
    .await;
    assert_eq!(mmsis.len(), 5, "{mmsis:?}");
}
