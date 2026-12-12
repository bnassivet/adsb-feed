//! Lock-free counters, cloned into every task that updates them.

use std::sync::Arc;
use std::sync::atomic::{AtomicI64, AtomicU64, Ordering};

#[derive(Debug, Default)]
struct Inner {
    sentences_received: AtomicU64,
    sentences_sent: AtomicU64,
    invalid_sentences: AtomicU64,
    checksum_errors: AtomicU64,
    filtered: AtomicU64,
    errors: AtomicU64,
    bytes_received: AtomicU64,
    reconnections: AtomicU64,
    retry_queue: AtomicU64,
    last_sentence_ms: AtomicI64,
    start_ms: AtomicI64,
}

/// Shared handle; `clone()` is cheap and counts into the same totals.
#[derive(Debug, Clone, Default)]
pub struct AisMetrics(Arc<Inner>);

pub fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

macro_rules! counter {
    ($inc:ident, $get:ident, $field:ident) => {
        pub fn $inc(&self) {
            self.0.$field.fetch_add(1, Ordering::Relaxed);
        }
        pub fn $get(&self) -> u64 {
            self.0.$field.load(Ordering::Relaxed)
        }
    };
}

impl AisMetrics {
    pub fn new() -> Self {
        let m = Self::default();
        m.0.start_ms.store(now_ms(), Ordering::Relaxed);
        m
    }

    counter!(inc_sentences_sent, sentences_sent, sentences_sent);
    counter!(inc_invalid, invalid_sentences, invalid_sentences);
    counter!(inc_checksum_errors, checksum_errors, checksum_errors);
    counter!(inc_filtered, filtered, filtered);
    counter!(inc_errors, errors, errors);
    counter!(inc_reconnections, reconnections, reconnections);

    /// A valid sentence was read from the decoder.
    pub fn record_sentence(&self) {
        self.0.sentences_received.fetch_add(1, Ordering::Relaxed);
        self.0.last_sentence_ms.store(now_ms(), Ordering::Relaxed);
    }

    pub fn sentences_received(&self) -> u64 {
        self.0.sentences_received.load(Ordering::Relaxed)
    }

    pub fn add_bytes_received(&self, n: usize) {
        self.0.bytes_received.fetch_add(n as u64, Ordering::Relaxed);
    }

    pub fn bytes_received(&self) -> u64 {
        self.0.bytes_received.load(Ordering::Relaxed)
    }

    pub fn set_retry_queue(&self, n: usize) {
        self.0.retry_queue.store(n as u64, Ordering::Relaxed);
    }

    pub fn retry_queue(&self) -> u64 {
        self.0.retry_queue.load(Ordering::Relaxed)
    }

    /// Epoch ms of the last valid sentence; `None` before the first.
    pub fn last_sentence_ms(&self) -> Option<i64> {
        Some(self.0.last_sentence_ms.load(Ordering::Relaxed)).filter(|&v| v > 0)
    }

    pub fn start_ms(&self) -> i64 {
        self.0.start_ms.load(Ordering::Relaxed)
    }

    pub fn summary(&self) -> String {
        format!(
            "received={} sent={} filtered={} invalid={} checksum_errors={} errors={} reconnections={}",
            self.sentences_received(),
            self.sentences_sent(),
            self.filtered(),
            self.invalid_sentences(),
            self.checksum_errors(),
            self.errors(),
            self.reconnections()
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn clones_share_counters_and_last_sentence_is_unset_until_one() {
        let m = AisMetrics::new();
        assert_eq!(m.last_sentence_ms(), None);
        let c = m.clone();
        c.record_sentence();
        c.inc_checksum_errors();
        assert_eq!(m.sentences_received(), 1);
        assert_eq!(m.checksum_errors(), 1);
        assert!(m.last_sentence_ms().is_some());
        assert!(m.summary().contains("received=1"));
    }
}
