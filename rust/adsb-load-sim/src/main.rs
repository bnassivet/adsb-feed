use adsb_load_sim::cli::Cli;
use adsb_load_sim::server::serve;
use clap::Parser;
use std::time::Duration;

#[tokio::main]
async fn main() -> std::io::Result<()> {
    let cli = Cli::parse();
    let cfg = cli.generator_config();
    let listener = tokio::net::TcpListener::bind((cli.host.as_str(), cli.port)).await?;
    println!(
        "[load-sim] listening on {}:{} -- {} aircraft, {:?}, seed {}, rate x{}",
        cli.host, cli.port, cfg.aircraft, cfg.profile, cfg.seed, cfg.rate_scale
    );
    match cli.duration_secs {
        Some(s) => {
            let _ = tokio::time::timeout(Duration::from_secs(s), serve(listener, cfg)).await;
            println!("[load-sim] duration reached, exiting");
        }
        None => serve(listener, cfg).await,
    }
    Ok(())
}
