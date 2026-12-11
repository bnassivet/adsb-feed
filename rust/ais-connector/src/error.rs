//! Connector errors.

use thiserror::Error;

#[derive(Debug, Error)]
pub enum ConnectorError {
    #[error("socket error: {0}")]
    Socket(#[from] std::io::Error),
    #[error("forwarder error: {0}")]
    Forwarder(String),
    #[error("configuration error: {0}")]
    Config(String),
    #[error("line buffer overflow: {current} bytes without a newline (limit {limit})")]
    BufferOverflow { current: usize, limit: usize },
    #[error("read timeout: no data for {0} s")]
    ReadTimeout(u64),
    #[error("source closed the connection")]
    Closed,
    #[error("shutdown requested")]
    Shutdown,
}

impl ConnectorError {
    /// Whether the input loop should reconnect rather than stop.
    pub fn is_recoverable(&self) -> bool {
        !matches!(self, ConnectorError::Config(_) | ConnectorError::Shutdown)
    }
}

impl From<adsb_pulsar_client::ClientError> for ConnectorError {
    fn from(e: adsb_pulsar_client::ClientError) -> Self {
        ConnectorError::Forwarder(e.to_string())
    }
}

pub type Result<T> = std::result::Result<T, ConnectorError>;
