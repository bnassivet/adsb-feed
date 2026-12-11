//! A stand-in for AIS-catcher: a TCP server that writes sentences, and a UDP
//! sender. Reference sentences shared with the engine decoder's tests.
#![allow(dead_code)]

use ais_connector::Config;
use std::time::Duration;
use tokio::io::AsyncWriteExt;
use tokio::net::{TcpListener, UdpSocket};

pub const TYPE1: &str = "!AIVDM,1,1,,B,177KQJ5000G?tO`K>RA1wUbN0TKH,0*5C";
pub const TYPE5_1: &str =
    "!AIVDM,2,1,1,A,55?MbV02;H;s<HtKR20EHE:0@T4@Dn2222222216L961O5Gf0NSQEp6ClRp8,0*1C";
pub const TYPE5_2: &str = "!AIVDM,2,2,1,A,88888888880,2*25";
pub const TYPE18: &str = "!AIVDM,1,1,,A,B52K>;h00Fc>jpUlNV@ikwpUoP06,0*4C";
pub const BAD_CHECKSUM: &str = "!AIVDM,1,1,,B,177KQJ5000G?tO`K>RA1wUbN0TKH,0*00";

pub struct MockAisTcp {
    pub listener: TcpListener,
}

impl MockAisTcp {
    pub async fn new() -> Self {
        Self {
            listener: TcpListener::bind("127.0.0.1:0").await.unwrap(),
        }
    }

    pub fn port(&self) -> u16 {
        self.listener.local_addr().unwrap().port()
    }

    /// Accepts one client, writes `data` raw, then closes.
    pub async fn serve_once(self, data: Vec<u8>) {
        let (mut s, _) = self.listener.accept().await.unwrap();
        s.write_all(&data).await.unwrap();
        tokio::time::sleep(Duration::from_millis(50)).await;
        let _ = s.shutdown().await;
    }
}

/// Sends each payload as one datagram to `port` on loopback.
pub async fn send_udp(port: u16, datagrams: &[String]) {
    let s = UdpSocket::bind("127.0.0.1:0").await.unwrap();
    for d in datagrams {
        s.send_to(d.as_bytes(), ("127.0.0.1", port)).await.unwrap();
    }
}

pub fn test_config_for_tcp(port: u16) -> Config {
    Config {
        test_mode: true,
        input: ais_connector::InputKind::Tcp,
        tcp_host: "127.0.0.1".into(),
        tcp_port: port,
        read_timeout_secs: 2,
        connect_timeout_secs: 2,
        initial_retry_secs: 0,
        max_retry_secs: 1,
        ..Config::default()
    }
}
