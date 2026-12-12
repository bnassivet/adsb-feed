//! Live AIS: lines from the MQTT connection, decoded here and sent to the
//! webview once a second: ships and SAR aircraft as `adsb:ais`, base stations
//! and aids to navigation as `adsb:ais-stations`, new text, binary and
//! link-management messages as `adsb:ais-messages`.
//!
//! Decoding happens in Rust, with the engine's decoder, so the webview never
//! parses NMEA and a bad line never reaches it. The [`VesselBook`] keeps the
//! latest picture of each vessel (position merged with its static data) and
//! remembers which changed since the last batch: a batch carries only those,
//! and `get_ais_vessels` serves the whole book to a tab that mounts between
//! two batches. Recording into the database is separate
//! (`adsb_data_server::ais`), and only in embedded mode.

use adsb_data_engine::ais_parser::{
    AisAidToNavigation, AisAssembler, AisBaseStation, AisMessage, AisPosition, AisSarAircraft,
    AisStatic, AisTypeFilter, msg_type_name,
};
use serde::Serialize;
use std::collections::{HashMap, HashSet, VecDeque};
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

/// Text, binary and link-management messages kept for the Messages view.
pub const MESSAGES_KEPT: usize = 500;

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
    /// SAR aircraft (class `SAR`) only: metres above sea level.
    pub altitude_m: Option<u16>,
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
        // A long-range report (27) does not say: keep the known class.
        if let Some(c) = p.class {
            self.class = Some(c.as_str().to_string());
        }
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

    fn apply_sar(&mut self, s: &AisSarAircraft, receiver: &str, now_ms: i64) {
        self.class = Some(adsb_data_engine::SAR_CLASS.to_string());
        if s.latitude.is_some() && s.longitude.is_some() {
            self.latitude = s.latitude;
            self.longitude = s.longitude;
            self.last_position_ms = Some(now_ms);
        }
        self.sog_kn = s.sog_kn;
        self.cog_deg = s.cog_deg;
        self.altitude_m = s.altitude_m;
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

/// A base station or aid to navigation in the live picture.
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
pub struct StationView {
    pub mmsi: u32,
    /// `base` or `aton`.
    pub kind: String,
    pub name: Option<String>,
    /// 0-31; `aid_type_label` in the webview names it.
    pub aid_type: Option<u8>,
    pub latitude: Option<f64>,
    pub longitude: Option<f64>,
    pub virtual_aid: bool,
    pub off_position: bool,
    pub epfd: Option<u8>,
    pub length_m: Option<u16>,
    pub beam_m: Option<u16>,
    /// The station's own clock at its last report (base stations).
    pub utc_ms: Option<i64>,
    pub receiver: Option<String>,
    pub last_seen_ms: i64,
    pub message_count: u64,
}

impl StationView {
    fn apply_base(&mut self, b: &AisBaseStation) {
        self.kind = "base".into();
        if b.latitude.is_some() && b.longitude.is_some() {
            self.latitude = b.latitude;
            self.longitude = b.longitude;
        }
        self.epfd = b.epfd.or(self.epfd);
        self.utc_ms = b.utc_ms;
    }

    fn apply_aton(&mut self, a: &AisAidToNavigation) {
        let sum = |x: Option<u16>, y: Option<u16>| Some(x? + y?);
        self.kind = "aton".into();
        self.name = a.name.clone().or(self.name.take());
        self.aid_type = Some(a.aid_type);
        if a.latitude.is_some() && a.longitude.is_some() {
            self.latitude = a.latitude;
            self.longitude = a.longitude;
        }
        self.virtual_aid = a.virtual_aid;
        self.off_position = a.off_position;
        self.epfd = a.epfd.or(self.epfd);
        self.length_m = sum(a.to_bow_m, a.to_stern_m).or(self.length_m);
        self.beam_m = sum(a.to_port_m, a.to_starboard_m).or(self.beam_m);
    }
}

/// One text, binary or link-management message, for the Messages view.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct AisMessageView {
    pub received_ms: i64,
    pub receiver: String,
    pub msg_type: u8,
    pub mmsi: u32,
    pub dest_mmsi: Option<u32>,
    pub dac: Option<u16>,
    pub fi: Option<u8>,
    pub text: Option<String>,
    pub payload_hex: Option<String>,
    /// The decoded message, as stored in `ais_messages.details_json`.
    pub details: serde_json::Value,
}

impl AisMessageView {
    fn from_message(m: &AisMessage, receiver: &str, now_ms: i64) -> Option<Self> {
        let row = adsb_data_engine::AisMessageRow::from_message(m, now_ms, Some(receiver))?;
        Some(Self {
            received_ms: now_ms,
            receiver: receiver.to_string(),
            msg_type: m.msg_type(),
            mmsi: m.mmsi(),
            dest_mmsi: row.dest_mmsi.map(|d| d as u32),
            dac: row.dac.map(|d| d as u16),
            fi: row.fi.map(|f| f as u8),
            text: row.text,
            payload_hex: row.payload_hex,
            details: serde_json::from_str(&row.details_json).unwrap_or_default(),
        })
    }
}

/// How many messages of each type arrived since start.
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
pub struct AisTypeCount {
    pub msg_type: u8,
    pub name: &'static str,
    pub count: u64,
}

/// What the Types view shows.
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
pub struct AisStats {
    /// Every type 1-27, then 0 for the reserved ones.
    pub by_type: Vec<AisTypeCount>,
    /// Decoded but left out (`ADSB_AIS_IGNORE_TYPES`).
    pub filtered: u64,
    /// Lines that did not decode.
    pub rejected: u64,
    pub ignored_types: Vec<u8>,
}

/// The live AIS picture: vessels (SAR aircraft included), stations, recent
/// messages, and what changed since the last batch.
#[derive(Default)]
pub struct VesselBook {
    vessels: HashMap<u32, VesselView>,
    stations: HashMap<u32, StationView>,
    messages: VecDeque<AisMessageView>,
    /// Messages added since the last [`VesselBook::take_new_messages`].
    new_messages: usize,
    assembler: AisAssembler,
    dirty: HashSet<u32>,
    dirty_stations: HashSet<u32>,
    ignore: AisTypeFilter,
    counts: [u64; 28],
    pub filtered: u64,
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

    /// Leaves these types out of the picture (counted as filtered).
    pub fn set_ignore(&mut self, ignore: AisTypeFilter) {
        self.ignore = ignore;
    }

    fn apply(&mut self, m: &AisMessage, receiver: &str, now_ms: i64) {
        let t = m.msg_type();
        if self.ignore.ignores(t) {
            self.filtered += 1;
            return;
        }
        self.counts[if (1..=27).contains(&t) { t as usize } else { 0 }] += 1;
        let mmsi = m.mmsi();
        match m {
            AisMessage::Position(_) | AisMessage::Static(_) | AisMessage::SarAircraft(_) => {
                let v = self.vessels.entry(mmsi).or_insert_with(|| VesselView {
                    mmsi,
                    ..Default::default()
                });
                match m {
                    AisMessage::Position(p) => v.apply_position(p, receiver, now_ms),
                    AisMessage::Static(s) => v.apply_static(s),
                    AisMessage::SarAircraft(s) => v.apply_sar(s, receiver, now_ms),
                    _ => unreachable!(),
                }
                v.last_seen_ms = now_ms;
                v.message_count += 1;
                self.dirty.insert(mmsi);
            }
            AisMessage::BaseStation(_) | AisMessage::AidToNavigation(_) => {
                let st = self.stations.entry(mmsi).or_insert_with(|| StationView {
                    mmsi,
                    ..Default::default()
                });
                match m {
                    AisMessage::BaseStation(b) => st.apply_base(b),
                    AisMessage::AidToNavigation(a) => st.apply_aton(a),
                    _ => unreachable!(),
                }
                st.receiver = Some(receiver.to_string());
                st.last_seen_ms = now_ms;
                st.message_count += 1;
                self.dirty_stations.insert(mmsi);
            }
            _ => {
                if let Some(view) = AisMessageView::from_message(m, receiver, now_ms) {
                    if self.messages.len() == MESSAGES_KEPT {
                        self.messages.pop_front();
                    }
                    self.messages.push_back(view);
                    self.new_messages = (self.new_messages + 1).min(MESSAGES_KEPT);
                }
            }
        }
    }

    /// Stations changed since the last call, by MMSI.
    pub fn take_dirty_stations(&mut self) -> Vec<StationView> {
        let mut out: Vec<StationView> = self
            .dirty_stations
            .drain()
            .filter_map(|m| self.stations.get(&m).cloned())
            .collect();
        out.sort_by_key(|s| s.mmsi);
        out
    }

    /// Every station, by MMSI.
    pub fn all_stations(&self) -> Vec<StationView> {
        let mut out: Vec<StationView> = self.stations.values().cloned().collect();
        out.sort_by_key(|s| s.mmsi);
        out
    }

    /// Messages that arrived since the last call, oldest first.
    pub fn take_new_messages(&mut self) -> Vec<AisMessageView> {
        let n = std::mem::take(&mut self.new_messages);
        self.messages
            .iter()
            .skip(self.messages.len() - n)
            .cloned()
            .collect()
    }

    /// The messages kept, oldest first.
    pub fn messages(&self) -> Vec<AisMessageView> {
        self.messages.iter().cloned().collect()
    }

    pub fn stats(&self) -> AisStats {
        let mut by_type: Vec<AisTypeCount> = (1..=27u8)
            .map(|t| AisTypeCount {
                msg_type: t,
                name: msg_type_name(t),
                count: self.counts[t as usize],
            })
            .collect();
        by_type.push(AisTypeCount {
            msg_type: 0,
            name: msg_type_name(0),
            count: self.counts[0],
        });
        AisStats {
            by_type,
            filtered: self.filtered,
            rejected: self.rejected,
            ignored_types: self.ignore.types(),
        }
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
    /// Stations follow the same rule.
    pub fn prune(&mut self, now_ms: i64, ttl_ms: i64) -> usize {
        let before = self.vessels.len();
        self.vessels
            .retain(|_, v| now_ms - v.last_seen_ms <= ttl_ms);
        self.stations
            .retain(|_, s| now_ms - s.last_seen_ms <= ttl_ms);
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
    /// Types left out of the picture (`ADSB_AIS_IGNORE_TYPES`).
    pub ignore: AisTypeFilter,
}

/// Embedded mode records ships into this app's database, unless
/// `ADSB_AIS_RECORD` turns it off; in remote mode the data server does. The
/// same rule as OpenSky's.
pub fn records_ais(mode: &crate::storage_mode::StorageMode, env: Option<&str>) -> bool {
    crate::opensky::records_opensky(mode, env)
}

/// The types `ADSB_AIS_IGNORE_TYPES` (from `[ais] ignore_types`) leaves out
/// of the live picture and of embedded recording. A bad list is logged and
/// ignores nothing: the desktop keeps working rather than refusing to start.
pub fn ignore_filter(env: Option<&str>) -> AisTypeFilter {
    match AisTypeFilter::from_csv(env.unwrap_or("")) {
        Ok(f) => f,
        Err(e) => {
            warn!("ADSB_AIS_IGNORE_TYPES ignored: {e}");
            AisTypeFilter::default()
        }
    }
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
    info!("Showing AIS (receiver '{}')", rx.own_receiver);
    if let Ok(mut b) = book.write() {
        b.set_ignore(rx.ignore);
    }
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
                let (changed, stations, messages) = match book.write() {
                    Ok(mut b) => {
                        b.prune(now_ms(), VESSEL_TTL_MS);
                        (b.take_dirty(), b.take_dirty_stations(), b.take_new_messages())
                    }
                    Err(_) => Default::default(),
                };
                if !changed.is_empty() {
                    let _ = app.emit("adsb:ais", &changed);
                }
                if !stations.is_empty() {
                    let _ = app.emit("adsb:ais-stations", &stations);
                }
                if !messages.is_empty() {
                    let _ = app.emit("adsb:ais-messages", &messages);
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

    const TYPE4: &str = "!AIVDM,1,1,,A,403OviQuMGCqWrRO9>E6fE700@GO,0*4D";
    const TYPE9: &str = "!AIVDM,1,1,,B,91b55wi;hbOS@OdQAC062Ch2089h,0*30";
    const TYPE14: &str = "!AIVDM,1,1,,A,>5?Per18=HB1U:1@E=B0m<L,2*51";
    const TYPE21_1: &str = "!AIVDM,2,1,5,B,E1mg=5J1T4W0h97aRh6ba84<h2d;W:Te=eLvH50```q,0*46";
    const TYPE21_2: &str = "!AIVDM,2,2,5,B,:D44QDlp0C1DU00,2*36";
    const TYPE27: &str = "!AIVDM,1,1,,B,KC5E2b@U19PFdLbMuc5=ROv62<7m,0*16";

    #[test]
    fn a_sar_aircraft_is_a_vessel_with_an_altitude() {
        let mut book = VesselBook::default();
        book.push("rx", TYPE9.as_bytes(), 5);
        let v = &book.all()[0];
        assert_eq!((v.mmsi, v.class.as_deref()), (111_232_511, Some("SAR")));
        assert_eq!((v.altitude_m, v.sog_kn), (Some(303), Some(42.0)));
        assert_eq!(v.last_position_ms, Some(5));
    }

    #[test]
    fn a_long_range_report_keeps_the_known_class() {
        let mut book = VesselBook::default();
        book.push("rx", TYPE27.as_bytes(), 1);
        let mmsi = book.all()[0].mmsi;
        assert_eq!(book.all()[0].class, None);
        // As if a type 18 had made it a known Class B.
        book.vessels.get_mut(&mmsi).unwrap().class = Some("B".into());
        book.push("rx", TYPE27.as_bytes(), 2);
        let v = &book.all()[0];
        assert_eq!(v.class.as_deref(), Some("B"));
        assert!(v.latitude.is_some());
    }

    #[test]
    fn stations_are_kept_apart_from_vessels_and_batched_when_changed() {
        let mut book = VesselBook::default();
        book.push(
            "rx",
            format!("{TYPE4}\n{TYPE21_1}\n{TYPE21_2}").as_bytes(),
            9,
        );
        assert!(book.all().is_empty());
        let st = book.take_dirty_stations();
        let kinds: Vec<(&str, u32)> = st.iter().map(|s| (s.kind.as_str(), s.mmsi)).collect();
        assert_eq!(kinds, vec![("base", 3_669_702), ("aton", 123_456_789)]);
        assert_eq!(
            st[1].name.as_deref(),
            Some("CHINA ROSE MURPHY EXPRESS ALERT")
        );
        assert_eq!((st[1].aid_type, st[1].length_m), (Some(20), Some(10)));
        assert_eq!(st[0].utc_ms, Some(1_179_172_659_000));
        assert!(book.take_dirty_stations().is_empty());
        assert_eq!(book.all_stations().len(), 2);
        assert_eq!(book.prune(9 + VESSEL_TTL_MS + 1, VESSEL_TTL_MS), 0);
        assert!(book.all_stations().is_empty());
    }

    #[test]
    fn messages_are_kept_in_a_capped_ring_and_handed_out_once() {
        let mut book = VesselBook::default();
        book.push("rx", TYPE14.as_bytes(), 1);
        let new = book.take_new_messages();
        assert_eq!(new.len(), 1);
        assert_eq!(
            (new[0].msg_type, new[0].text.as_deref()),
            (14, Some("RCVD YR TEST MSG"))
        );
        assert_eq!(new[0].details["text"], "RCVD YR TEST MSG");
        assert!(book.take_new_messages().is_empty());
        for i in 0..MESSAGES_KEPT + 10 {
            book.push("rx", TYPE14.as_bytes(), 2 + i as i64);
        }
        assert_eq!(book.messages().len(), MESSAGES_KEPT);
        assert_eq!(book.take_new_messages().len(), MESSAGES_KEPT);
        assert_eq!(book.messages()[0].received_ms, 12);
    }

    #[test]
    fn ignored_types_are_counted_not_shown_and_stats_list_every_type() {
        let mut book = VesselBook::default();
        book.set_ignore(AisTypeFilter::from_list(&[4, 14]).unwrap());
        book.push("rx", format!("{TYPE1}\n{TYPE4}\n{TYPE14}").as_bytes(), 1);
        assert_eq!(book.all().len(), 1);
        assert!(book.all_stations().is_empty() && book.messages().is_empty());
        let stats = book.stats();
        assert_eq!(stats.by_type.len(), 28);
        assert_eq!(stats.by_type[0].count, 1);
        assert_eq!(stats.by_type[3].count, 0);
        assert_eq!(
            (stats.filtered, stats.ignored_types.clone()),
            (2, vec![4, 14])
        );
        let json = serde_json::to_value(&stats).unwrap();
        assert_eq!(json["by_type"][0]["name"], "Position report (Class A)");
    }

    #[test]
    fn the_ignore_list_comes_from_the_environment_and_a_bad_one_ignores_nothing() {
        assert_eq!(ignore_filter(Some("4, 21")).types(), vec![4, 21]);
        assert!(ignore_filter(None).is_empty());
        assert!(ignore_filter(Some("4,99")).is_empty());
    }

    #[test]
    fn recording_follows_the_storage_mode_like_opensky() {
        use crate::storage_mode::StorageMode;
        assert!(records_ais(&StorageMode::Embedded, None));
        assert!(!records_ais(&StorageMode::Embedded, Some("off")));
    }
}
