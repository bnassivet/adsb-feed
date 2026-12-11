//! Live ships: AIS lines from the MQTT connection, decoded here and sent to the
//! webview as one `adsb:ais` batch a second.
//!
//! Decoding happens in Rust, with the engine's decoder, so the webview never
//! parses NMEA and a bad line never reaches it. The [`VesselBook`] keeps the
//! latest picture of each vessel (position merged with its static data) and
//! remembers which changed since the last batch: a batch carries only those,
//! and `get_ais_vessels` serves the whole book to a tab that mounts between
//! two batches. Recording into the database is separate
//! (`adsb_data_server::ais`), and only in embedded mode.

use adsb_data_engine::ais_parser::{AisAssembler, AisMessage, AisPosition, AisStatic};
use serde::Serialize;
use std::collections::{HashMap, HashSet};
use std::sync::{Arc, RwLock};
use std::time::Duration;
use tauri::{AppHandle, Emitter};
use tokio::sync::{broadcast, watch};
use tracing::{debug, info, warn};

/// How often changed vessels are sent to the webview.
pub const EMIT_INTERVAL: Duration = Duration::from_secs(1);

/// A vessel unheard for this long leaves the live picture. Anchored Class A
/// ships report every 3 minutes, Class B at rest as rarely: 30 minutes keeps
/// both through a few missed reports.
pub const VESSEL_TTL_MS: i64 = 30 * 60 * 1000;

/// What the Live AIS tab and the ships layer show for one vessel.
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
pub struct VesselView {
    pub mmsi: u32,
    /// `A` or `B`.
    pub class: Option<String>,
    pub name: Option<String>,
    pub callsign: Option<String>,
    pub imo: Option<u32>,
    pub ship_type: Option<u8>,
    pub length_m: Option<u16>,
    pub beam_m: Option<u16>,
    pub draught_m: Option<f64>,
    pub destination: Option<String>,
    pub eta: Option<String>,
    pub latitude: Option<f64>,
    pub longitude: Option<f64>,
    pub sog_kn: Option<f64>,
    pub cog_deg: Option<f64>,
    pub heading_deg: Option<u16>,
    pub nav_status: Option<u8>,
    pub rot_deg_min: Option<f64>,
    /// The receiver that heard the last report.
    pub receiver: Option<String>,
    /// When the last position report arrived, epoch ms.
    pub last_position_ms: Option<i64>,
    /// When anything about this vessel last arrived, epoch ms.
    pub last_seen_ms: i64,
    pub message_count: u64,
}

impl VesselView {
    fn apply_position(&mut self, p: &AisPosition, receiver: &str, now_ms: i64) {
        self.class = Some(p.class.as_str().to_string());
        // A report without a fix keeps the last known position.
        if p.latitude.is_some() && p.longitude.is_some() {
            self.latitude = p.latitude;
            self.longitude = p.longitude;
            self.last_position_ms = Some(now_ms);
        }
        self.sog_kn = p.sog_kn;
        self.cog_deg = p.cog_deg;
        self.heading_deg = p.heading_deg;
        if p.nav_status.is_some() {
            self.nav_status = p.nav_status;
        }
        if p.rot_deg_min.is_some() {
            self.rot_deg_min = p.rot_deg_min;
        }
        self.receiver = Some(receiver.to_string());
    }

    /// Known fields overwrite; fields this message does not carry stay.
    fn apply_static(&mut self, s: &AisStatic) {
        macro_rules! keep {
            ($($f:ident),*) => {$( if s.$f.is_some() { self.$f = s.$f.clone(); } )*};
        }
        keep!(name, callsign, imo, ship_type, draught_m, destination, eta);
        if let Some(c) = s.class {
            self.class = Some(c.as_str().to_string());
        }
        if let Some(l) = s.length_m() {
            self.length_m = Some(l);
        }
        if let Some(b) = s.beam_m() {
            self.beam_m = Some(b);
        }
    }
}

/// The live picture of every vessel, and which changed since the last batch.
#[derive(Default)]
pub struct VesselBook {
    vessels: HashMap<u32, VesselView>,
    assembler: AisAssembler,
    dirty: HashSet<u32>,
    pub rejected: u64,
}

impl VesselBook {
    /// Feeds one MQTT payload heard by `receiver`. Returns messages decoded.
    pub fn push(&mut self, receiver: &str, payload: &[u8], now_ms: i64) -> usize {
        let text = String::from_utf8_lossy(payload);
        let mut n = 0;
        for line in text.split('\n').filter(|l| !l.trim().is_empty()) {
            match self.assembler.push(receiver, line, now_ms) {
                Ok(messages) => {
                    for m in messages {
                        n += 1;
                        self.apply(&m, receiver, now_ms);
                    }
                }
                Err(e) => {
                    self.rejected += 1;
                    debug!("AIS line not decoded ({e}): {}", line.trim());
                }
            }
        }
        n
    }

    fn apply(&mut self, m: &AisMessage, receiver: &str, now_ms: i64) {
        if matches!(m, AisMessage::Other { .. }) {
            return;
        }
        let mmsi = m.mmsi();
        let v = self.vessels.entry(mmsi).or_insert_with(|| VesselView {
            mmsi,
            ..Default::default()
        });
        match m {
            AisMessage::Position(p) => v.apply_position(p, receiver, now_ms),
            AisMessage::Static(s) => v.apply_static(s),
            AisMessage::Other { .. } => {}
        }
        v.last_seen_ms = now_ms;
        v.message_count += 1;
        self.dirty.insert(mmsi);
    }

    /// Vessels changed since the last call, by MMSI.
    pub fn take_dirty(&mut self) -> Vec<VesselView> {
        let mut out: Vec<VesselView> = self
            .dirty
            .drain()
            .filter_map(|m| self.vessels.get(&m).cloned())
            .collect();
        out.sort_by_key(|v| v.mmsi);
        out
    }

    /// Every vessel, by MMSI.
    pub fn all(&self) -> Vec<VesselView> {
        let mut out: Vec<VesselView> = self.vessels.values().cloned().collect();
        out.sort_by_key(|v| v.mmsi);
        out
    }

    /// Drops vessels unheard since `now_ms - ttl_ms`; returns how many.
    pub fn prune(&mut self, now_ms: i64, ttl_ms: i64) -> usize {
        let before = self.vessels.len();
        self.vessels
            .retain(|_, v| now_ms - v.last_seen_ms <= ttl_ms);
        before - self.vessels.len()
    }
}

/// Outlives a feed restart, like the weather and OpenSky state.
pub type SharedVesselBook = Arc<RwLock<VesselBook>>;

/// The two line streams the bridge hands the relay.
pub struct AisReceivers {
    pub base: broadcast::Receiver<Vec<u8>>,
    pub keyed: broadcast::Receiver<(String, Vec<u8>)>,
    /// Receiver id for lines on the base topic.
    pub own_receiver: String,
}

/// Embedded mode records ships into this app's database, unless
/// `ADSB_AIS_RECORD` turns it off; in remote mode the data server does. The
/// same rule as OpenSky's.
pub fn records_ais(mode: &crate::storage_mode::StorageMode, env: Option<&str>) -> bool {
    crate::opensky::records_opensky(mode, env)
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// Decodes lines into the book and emits `adsb:ais` once a second with the
/// vessels that changed, until the feed stops.
pub async fn relay(
    app: AppHandle,
    mut rx: AisReceivers,
    book: SharedVesselBook,
    mut alive_rx: watch::Receiver<bool>,
) {
    info!("Showing AIS ships (receiver '{}')", rx.own_receiver);
    let mut tick = tokio::time::interval(EMIT_INTERVAL);
    let (mut base_open, mut keyed_open) = (true, true);
    while base_open || keyed_open {
        tokio::select! {
            r = rx.base.recv(), if base_open => match r {
                Ok(p) => { if let Ok(mut b) = book.write() { b.push(&rx.own_receiver, &p, now_ms()); } }
                Err(broadcast::error::RecvError::Lagged(n)) => warn!("AIS display fell behind: {n} payload(s) skipped"),
                Err(broadcast::error::RecvError::Closed) => base_open = false,
            },
            r = rx.keyed.recv(), if keyed_open => match r {
                Ok((receiver, p)) => { if let Ok(mut b) = book.write() { b.push(&receiver, &p, now_ms()); } }
                Err(broadcast::error::RecvError::Lagged(n)) => warn!("AIS display fell behind: {n} payload(s) skipped"),
                Err(broadcast::error::RecvError::Closed) => keyed_open = false,
            },
            _ = tick.tick() => {
                let changed = match book.write() {
                    Ok(mut b) => {
                        b.prune(now_ms(), VESSEL_TTL_MS);
                        b.take_dirty()
                    }
                    Err(_) => Vec::new(),
                };
                if !changed.is_empty() {
                    let _ = app.emit("adsb:ais", &changed);
                }
            }
            _ = alive_rx.changed() => break,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const TYPE1: &str = "!AIVDM,1,1,,B,177KQJ5000G?tO`K>RA1wUbN0TKH,0*5C";
    const TYPE5_1: &str =
        "!AIVDM,2,1,1,A,55?MbV02;H;s<HtKR20EHE:0@T4@Dn2222222216L961O5Gf0NSQEp6ClRp8,0*1C";
    const TYPE5_2: &str = "!AIVDM,2,2,1,A,88888888880,2*25";
    const TYPE24A: &str = "!AIVDM,1,1,,A,H42O55i18tMET00000000000000,2*6D";
    const TYPE24B: &str = "!AIVDM,1,1,,A,H42O55lti4hhhilD3nink000?050,0*40";

    #[test]
    fn position_and_static_merge_into_one_vessel() {
        let mut book = VesselBook::default();
        book.push("rx", TYPE24A.as_bytes(), 1_000);
        book.push("rx", TYPE24B.as_bytes(), 2_000);
        let v = &book.all()[0];
        assert_eq!(v.mmsi, 271_041_815);
        // Part B did not erase the name part A gave.
        assert_eq!(v.name.as_deref(), Some("PROGUY"));
        assert_eq!(v.callsign.as_deref(), Some("TC6163"));
        assert_eq!(v.ship_type, Some(60));
        assert_eq!(v.class.as_deref(), Some("B"));
        assert_eq!(v.message_count, 2);
        assert_eq!(v.last_seen_ms, 2_000);
        assert_eq!(v.latitude, None);
    }

    #[test]
    fn class_a_position_then_voyage_data() {
        let mut book = VesselBook::default();
        book.push("pi-a", TYPE1.as_bytes(), 10);
        let v = &book.all()[0];
        assert_eq!(v.nav_status, Some(5));
        assert_eq!(v.receiver.as_deref(), Some("pi-a"));
        assert_eq!(v.last_position_ms, Some(10));
        assert!(v.latitude.is_some());

        book.push("pi-a", format!("{TYPE5_1}\n{TYPE5_2}\n").as_bytes(), 20);
        let ever = book
            .all()
            .into_iter()
            .find(|v| v.mmsi == 351_759_000)
            .unwrap();
        assert_eq!(ever.name.as_deref(), Some("EVER DIADEM"));
        assert_eq!(ever.length_m, Some(295));
        assert_eq!(ever.destination.as_deref(), Some("NEW YORK"));
    }

    #[test]
    fn dirty_holds_only_what_changed_since_the_last_batch() {
        let mut book = VesselBook::default();
        book.push("rx", TYPE1.as_bytes(), 1);
        book.push("rx", TYPE24A.as_bytes(), 1);
        assert_eq!(book.take_dirty().len(), 2);
        assert!(book.take_dirty().is_empty());
        book.push("rx", TYPE1.as_bytes(), 2);
        let d = book.take_dirty();
        assert_eq!(d.len(), 1);
        assert_eq!(d[0].mmsi, 477_553_000);
        assert_eq!(book.all().len(), 2);
    }

    #[test]
    fn unheard_vessels_are_pruned_and_bad_lines_counted() {
        let mut book = VesselBook::default();
        book.push("rx", TYPE1.as_bytes(), 0);
        book.push("rx", TYPE24A.as_bytes(), 50_000);
        book.push("rx", b"!AIVDM,1,1,,A,xx,0*00", 50_000);
        assert_eq!(book.rejected, 1);
        assert_eq!(book.prune(60_000, 30_000), 1);
        assert_eq!(book.all()[0].mmsi, 271_041_815);
    }

    #[test]
    fn recording_follows_the_storage_mode_like_opensky() {
        use crate::storage_mode::StorageMode;
        assert!(records_ais(&StorageMode::Embedded, None));
        assert!(!records_ais(&StorageMode::Embedded, Some("off")));
    }
}
