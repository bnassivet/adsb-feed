//! Probe: how long the DB History *Load* takes, query by query, and whether
//! running its queries on separate connections shortens it.
//!
//! `load_timing_probe <quack-uri> <token> <source-id> <hours>...`
//!
//! *serial* runs every query on one handle, as the desktop does today (one
//! connection behind one lock). *parallel* gives each query its own handle,
//! hence its own connection and attach, and runs them on threads.

use std::time::{Duration, Instant};

use adsb_data_engine::types::{
    DetectionRangeQuery, FlightSummaryQuery, HourlyHeatmapQuery, RemoteConfig,
    TimeDistributionMetric, TimeDistributionQuery,
};
use adsb_data_engine::{StorageConfig, StorageHandle};

const QUERIES: [&str; 9] = [
    "aircraft_summary",
    "flight_summary",
    "time_distribution",
    "detection_range",
    "hourly_heatmap",
    "message_types",
    "range_preview",
    "opensky_states",
    "opensky_tracks",
];

fn open(uri: &str, token: &str, n: usize) -> StorageHandle {
    StorageHandle::open(StorageConfig {
        db_path: Some(std::env::temp_dir().join(format!("adsb_load_probe_{n}.db"))),
        source_id: "desktop-remote".to_string(),
        gap_threshold_ms: 3_600_000,
        share: None,
        remote: Some(RemoteConfig {
            uri: uri.to_string(),
            token: Some(token.to_string()),
            disable_ssl: None,
        }),
    })
    .expect("open in remote mode")
}

fn run(h: &StorageHandle, q: &str, source: &str, start: i64, end: i64) -> usize {
    std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        run_one(h, q, source, start, end)
    }))
    .unwrap_or(0)
}

fn run_one(h: &StorageHandle, q: &str, source: &str, start: i64, end: i64) -> usize {
    let td = TimeDistributionQuery {
        start_ms: start,
        end_ms: end,
        num_buckets: 96,
        metric: TimeDistributionMetric::default(),
    };
    match q {
        "aircraft_summary" => h
            .get_aircraft_summary_arrow_sync(Some(start), Some(end))
            .unwrap()
            .len(),
        "flight_summary" => h
            .get_flight_summary_arrow_sync(&FlightSummaryQuery {
                start_ms: Some(start),
                end_ms: Some(end),
            })
            .unwrap()
            .len(),
        "time_distribution" => h.get_time_distribution_sync(td).unwrap().len(),
        "detection_range" => h
            .get_detection_range_sync(DetectionRangeQuery {
                source_id: Some(source.to_string()),
                // The desktop sends its configured position as the fallback.
                receiver_lat: std::env::var("PROBE_LAT").ok().and_then(|v| v.parse().ok()),
                receiver_lon: std::env::var("PROBE_LON").ok().and_then(|v| v.parse().ok()),
                start_ms: Some(start),
                end_ms: Some(end),
                band_width_nm: Some(10.0),
            })
            .unwrap()
            .len(),
        "hourly_heatmap" => h
            .get_hourly_heatmap_sync(HourlyHeatmapQuery {
                start_ms: start,
                end_ms: end,
            })
            .unwrap()
            .len(),
        "message_types" => h.get_message_type_distribution_sync(td).unwrap().len(),
        "range_preview" => h.get_range_preview_sync(start, end).map(|_| 1).unwrap(),
        "opensky_states" => h
            .query_opensky_states_range_arrow_sync(start, end, 500_000)
            .unwrap()
            .len(),
        "opensky_tracks" => h
            .query_opensky_tracks_range_sync(start, end, 5_000)
            .unwrap()
            .len(),
        _ => unreachable!(),
    }
}

fn ms(d: Duration) -> String {
    format!("{:>7.0} ms", d.as_secs_f64() * 1000.0)
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let (uri, token, source) = (&args[1], &args[2], &args[3]);
    let hours: Vec<i64> = args[4..].iter().map(|s| s.parse().unwrap()).collect();

    let one = open(uri, token, 0);
    let pool: Vec<StorageHandle> = (1..=QUERIES.len()).map(|n| open(uri, token, n)).collect();
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_millis() as i64;

    for h in hours {
        let (start, end) = (now - h * 3_600_000, now);
        // PROBE_DUMP=<dir>: save what the desktop receives, to time its side.
        if let Ok(dir) = std::env::var("PROBE_DUMP") {
            let w = |name: &str, bytes: &[u8]| {
                std::fs::write(format!("{dir}/{h}h_{name}"), bytes).unwrap()
            };
            w(
                "aircraft.arrow",
                &one.get_aircraft_summary_arrow_sync(Some(start), Some(end))
                    .unwrap(),
            );
            w(
                "flights.arrow",
                &one.get_flight_summary_arrow_sync(&FlightSummaryQuery {
                    start_ms: Some(start),
                    end_ms: Some(end),
                })
                .unwrap(),
            );
            w(
                "opensky_states.arrow",
                &one.query_opensky_states_range_arrow_sync(start, end, 500_000)
                    .unwrap(),
            );
            let tracks = one
                .query_opensky_tracks_range_sync(start, end, 5_000)
                .unwrap();
            w(
                "opensky_tracks.json",
                serde_json::to_string(&tracks).unwrap().as_bytes(),
            );
            w(
                "range.json",
                format!("{{\"start\":{start},\"end\":{end}}}").as_bytes(),
            );
        }
        // Warm-up, so the first query doesn't pay the cold cache alone.
        run(&one, "range_preview", source, start, end);

        println!("== last {h} h ==");
        let t = Instant::now();
        for q in QUERIES {
            let s = Instant::now();
            let n = run(&one, q, source, start, end);
            println!("  serial    {q:<18} {}  ({n})", ms(s.elapsed()));
        }
        println!("  SERIAL TOTAL              {}", ms(t.elapsed()));

        let t = Instant::now();
        std::thread::scope(|scope| {
            let hs: Vec<_> = QUERIES
                .iter()
                .zip(&pool)
                .map(|(q, h)| {
                    scope.spawn(move || {
                        let s = Instant::now();
                        run(h, q, source, start, end);
                        (*q, s.elapsed())
                    })
                })
                .collect();
            for j in hs {
                let (q, d) = j.join().unwrap();
                println!("  parallel  {q:<18} {}", ms(d));
            }
        });
        println!("  PARALLEL TOTAL            {}", ms(t.elapsed()));
    }
}
