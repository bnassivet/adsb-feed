//! `perf.jsonl`: the perf overlay's samples, one JSON object per line, for
//! `make load-report`. Written only while the overlay is on.

use std::path::{Path, PathBuf};

/// Environment variable naming the file. `stack.sh` sets it to the stack's
/// `.run/<stack>/logs/perf.jsonl`, beside the other processes' logs.
pub const PERF_LOG_ENV: &str = "ADSB_PERF_LOG";

/// Where samples go: the env path when set, else `<stack data dir>/perf.jsonl`.
pub fn perf_log_path(env: Option<&str>, stack_data_dir: &Path) -> PathBuf {
    match env.map(str::trim) {
        Some(p) if !p.is_empty() => PathBuf::from(p),
        _ => stack_data_dir.join("perf.jsonl"),
    }
}

/// Append one sample as a line. Only JSON objects are accepted: anything else
/// is a caller bug, and a report reader would choke on it.
pub fn append_sample(path: &Path, sample: &serde_json::Value) -> Result<(), String> {
    use std::io::Write;
    if !sample.is_object() {
        return Err("a perf sample must be a JSON object".into());
    }
    let mut line = serde_json::to_string(sample).map_err(|e| e.to_string())?;
    line.push('\n');
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir).map_err(|e| format!("{}: {e}", dir.display()))?;
    }
    std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(path)
        .and_then(|mut f| f.write_all(line.as_bytes()))
        .map_err(|e| format!("{}: {e}", path.display()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn the_env_path_wins_and_blank_means_unset() {
        let dir = Path::new("/data/load");
        assert_eq!(
            perf_log_path(Some("/repo/.run/load/logs/perf.jsonl"), dir),
            PathBuf::from("/repo/.run/load/logs/perf.jsonl")
        );
        assert_eq!(perf_log_path(None, dir), dir.join("perf.jsonl"));
        assert_eq!(perf_log_path(Some("  "), dir), dir.join("perf.jsonl"));
    }

    #[test]
    fn samples_append_one_per_line_creating_the_directory() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("logs/perf.jsonl");
        append_sample(&path, &json!({"fps": 58.5, "stack": "load"})).unwrap();
        append_sample(&path, &json!({"fps": null})).unwrap();
        let text = std::fs::read_to_string(&path).unwrap();
        let lines: Vec<&str> = text.lines().collect();
        assert_eq!(lines.len(), 2);
        assert_eq!(
            serde_json::from_str::<serde_json::Value>(lines[0]).unwrap()["fps"],
            58.5
        );
        assert!(text.ends_with('\n'));
    }

    #[test]
    fn a_non_object_is_refused_and_nothing_is_written() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("perf.jsonl");
        assert!(append_sample(&path, &json!([1, 2])).is_err());
        assert!(!path.exists());
    }
}
