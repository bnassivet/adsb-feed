use ais_connector::config::Config;
use ais_connector::connector::{AisConnector, build_forwarders};
use ais_connector::metrics_server;
use tracing::{error, info};

fn init_tracing(level: &str) {
    let filter = tracing_subscriber::EnvFilter::try_from_default_env()
        .unwrap_or_else(|_| tracing_subscriber::EnvFilter::new(level));
    tracing_subscriber::fmt().with_env_filter(filter).init();
}

async fn shutdown_signal() {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{SignalKind, signal};
        let mut term = signal(SignalKind::terminate()).expect("SIGTERM handler");
        tokio::select! {
            _ = tokio::signal::ctrl_c() => {}
            _ = term.recv() => {}
        }
    }
    #[cfg(not(unix))]
    let _ = tokio::signal::ctrl_c().await;
}

#[tokio::main]
async fn main() {
    let config = match Config::load() {
        Ok(c) => c,
        Err(e) => {
            eprintln!("{e}");
            std::process::exit(2);
        }
    };
    if config.print_config {
        print!(
            "{}",
            toml::to_string_pretty(&config).expect("config serialises")
        );
        return;
    }
    init_tracing(&config.log_level);
    if let Err(e) = config.validate() {
        error!("{e}");
        std::process::exit(2);
    }
    info!(
        "ais-connector {} -- source {}, input {}, publishing to {}",
        env!("CARGO_PKG_VERSION"),
        config.source_id,
        config.input,
        config.publish_topic()
    );

    let forwarders = match build_forwarders(&config) {
        Ok(f) => f,
        Err(e) => {
            error!("{e}");
            std::process::exit(2);
        }
    };
    let mut connector = match AisConnector::new(config.clone(), forwarders) {
        Ok(c) => c,
        Err(e) => {
            error!("{e}");
            std::process::exit(2);
        }
    };
    if config.metrics_port > 0 {
        tokio::spawn(metrics_server::serve(
            config.metrics_bind,
            config.metrics_port,
            connector.metrics(),
            env!("CARGO_PKG_VERSION").to_string(),
            config.source_id.clone(),
        ));
    }

    let handle = connector.shutdown_handle();
    let metrics = connector.metrics();
    tokio::spawn(async move {
        shutdown_signal().await;
        info!("Shutting down");
        handle.shutdown();
    });
    let result = connector.run().await;
    info!("Final: {}", metrics.summary());
    if let Err(e) = result {
        error!("{e}");
        std::process::exit(1);
    }
}
