use ais_sim::cli::Cli;
use ais_sim::generator::Generator;
use ais_sim::output::{Outputs, run, serve_tcp, udp_output};
use clap::Parser;
use std::time::Duration;

#[tokio::main]
async fn main() {
    let cli = Cli::parse();
    if let Err(e) = cli.validate() {
        eprintln!("[ais-sim] {e}");
        std::process::exit(2);
    }
    let scenario = match cli.load_scenario() {
        Ok(s) => s,
        Err(e) => {
            eprintln!("[ais-sim] scenario: {e}");
            std::process::exit(2);
        }
    };

    let udp = match cli.udp_target().expect("validated") {
        Some(target) => match udp_output(target).await {
            Ok(u) => Some(u),
            Err(e) => {
                eprintln!("[ais-sim] udp: {e}");
                std::process::exit(1);
            }
        },
        None => None,
    };
    let tcp = match &cli.tcp_listen {
        Some(addr) => match tokio::net::TcpListener::bind(addr.as_str()).await {
            Ok(listener) => {
                let (tx, _) = tokio::sync::broadcast::channel(1024);
                tokio::spawn(serve_tcp(listener, tx.clone()));
                Some(tx)
            }
            Err(e) => {
                eprintln!("[ais-sim] tcp listen {addr}: {e}");
                std::process::exit(1);
            }
        },
        None => None,
    };

    println!(
        "[ais-sim] {} ship(s), time x{}, udp {}, tcp {}",
        scenario.ship.len(),
        cli.time_scale,
        if cli.udp.is_empty() { "off" } else { &cli.udp },
        cli.tcp_listen.as_deref().unwrap_or("off"),
    );
    for s in &scenario.ship {
        println!(
            "[ais-sim]   {} class {:?} {:<20} {:>5.1} kn",
            s.mmsi, s.class, s.name, s.sog_kn
        );
    }

    let now_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0);
    let generator =
        Generator::new(&scenario, cli.centre(), cli.time_scale).with_start_utc_ms(now_ms);
    let task = run(generator, Outputs { udp, tcp });
    match cli.duration_secs {
        Some(s) => {
            let _ = tokio::time::timeout(Duration::from_secs(s), task).await;
            println!("[ais-sim] duration reached, exiting");
        }
        None => task.await,
    }
}
