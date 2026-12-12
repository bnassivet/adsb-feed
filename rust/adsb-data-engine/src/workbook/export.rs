//! Exports of a workbook query to a file: CSV, Parquet, Arrow IPC or Avro.
//!
//! One path for every format and both modes: the query's result is streamed
//! (`stream_arrow`) and written by Rust writers. `COPY ... TO` would be faster
//! on an embedded database, but it cannot export a join of a remote catalog
//! ("Multiple streaming scans", pinned in tests/quack_pushdown.rs), and one
//! path is one set of tests. In a remote session the query is still pushed to
//! the server; only the result travels.
//!
//! The file is written as `<path>.partial` and renamed once complete, so a
//! cancelled or failed export never leaves a half-written file at `path`.

use std::path::{Path, PathBuf};

use duckdb::Connection;
use serde::{Deserialize, Serialize};

use super::session::ColumnInfo;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ExportFormat {
    Csv,
    Parquet,
    /// Arrow IPC file format (Feather v2).
    Arrow,
    /// Avro object container file, deflate-compressed.
    Avro,
}

impl ExportFormat {
    pub fn as_str(self) -> &'static str {
        match self {
            ExportFormat::Csv => "csv",
            ExportFormat::Parquet => "parquet",
            ExportFormat::Arrow => "arrow",
            ExportFormat::Avro => "avro",
        }
    }

    /// The usual file extension, without the dot.
    pub fn extension(self) -> &'static str {
        match self {
            ExportFormat::Arrow => "arrow",
            other => other.as_str(),
        }
    }
}

/// What an export wrote.
pub(super) struct ExportOutcome {
    pub columns: Vec<ColumnInfo>,
    pub row_count: u64,
    pub bytes: u64,
}

/// Checks the destination before the job is queued: an absolute path in an
/// existing directory.
pub(super) fn check_destination(path: &Path) -> Result<(), String> {
    if !path.is_absolute() {
        return Err(format!("export path must be absolute: {}", path.display()));
    }
    match path.parent() {
        Some(dir) if dir.is_dir() => Ok(()),
        _ => Err(format!("no such directory for {}", path.display())),
    }
}

fn partial_path(path: &Path) -> PathBuf {
    let mut name = path.file_name().unwrap_or_default().to_os_string();
    name.push(".partial");
    path.with_file_name(name)
}

/// Runs `sql` on `conn` and writes every row to `path` in `format`.
pub(super) fn write_export(
    conn: &Connection,
    sql: &str,
    format: ExportFormat,
    path: &Path,
) -> Result<ExportOutcome, String> {
    let partial = partial_path(path);
    let written = write_partial(conn, sql, format, &partial).and_then(|outcome| {
        std::fs::rename(&partial, path).map_err(|e| format!("{}: {e}", path.display()))?;
        Ok(outcome)
    });
    if written.is_err() {
        let _ = std::fs::remove_file(&partial);
    }
    written
}

#[cfg(not(feature = "export"))]
fn write_partial(
    _conn: &Connection,
    _sql: &str,
    _format: ExportFormat,
    _partial: &Path,
) -> Result<ExportOutcome, String> {
    Err("this build of adsb-data-engine has no export writers (feature `export`)".into())
}

#[cfg(feature = "export")]
fn write_partial(
    conn: &Connection,
    sql: &str,
    format: ExportFormat,
    partial: &Path,
) -> Result<ExportOutcome, String> {
    use arrow::record_batch::RecordBatch;

    let err = |e: &dyn std::fmt::Display| e.to_string();
    let mut stmt = conn.prepare(sql).map_err(|e| err(&e))?;
    let stream = stmt.stream_arrow([]).map_err(|e| err(&e))?;
    let schema = stream.get_schema();
    let columns = schema
        .fields()
        .iter()
        .map(|f| ColumnInfo {
            name: f.name().clone(),
            data_type: f.data_type().to_string(),
        })
        .collect();

    let file = std::fs::File::create(partial).map_err(|e| format!("{}: {e}", partial.display()))?;
    let mut writer = writers::open(format, std::io::BufWriter::new(file), &schema)?;
    let mut rows = 0u64;
    for batch in stream {
        let batch = batch.map_err(|e| err(&e))?;
        rows += batch.num_rows() as u64;
        writer.write(&batch)?;
    }
    if rows == 0 {
        // A CSV header is written with the first batch: give it one.
        writer.write(&RecordBatch::new_empty(schema))?;
    }
    writer.finish()?;
    let bytes = std::fs::metadata(partial).map_err(|e| err(&e))?.len();
    Ok(ExportOutcome {
        columns,
        row_count: rows,
        bytes,
    })
}

#[cfg(feature = "export")]
mod writers {
    use std::fs::File;
    use std::io::{BufWriter, Write};

    use arrow::datatypes::SchemaRef;
    use arrow::record_batch::RecordBatch;

    use super::ExportFormat;

    type Sink = BufWriter<File>;

    /// One format's writer: batches in, then `finish` completes the file.
    pub(super) trait BatchWriter {
        fn write(&mut self, batch: &RecordBatch) -> Result<(), String>;
        fn finish(self: Box<Self>) -> Result<(), String>;
    }

    pub(super) fn open(
        format: ExportFormat,
        sink: Sink,
        schema: &SchemaRef,
    ) -> Result<Box<dyn BatchWriter>, String> {
        let err = |e: &dyn std::fmt::Display| format!("{} writer: {e}", format.as_str());
        Ok(match format {
            ExportFormat::Csv => Box::new(Csv(arrow::csv::WriterBuilder::new()
                .with_header(true)
                .build(sink))),
            ExportFormat::Parquet => {
                let props = parquet::file::properties::WriterProperties::builder()
                    .set_compression(parquet::basic::Compression::SNAPPY)
                    // DuckDB names a list's item `l` and a map's entries
                    // `entries`; the Parquet spec says `list.element` and
                    // `key_value`, and strict readers want those.
                    .set_coerce_types(true)
                    .build();
                Box::new(Parquet(
                    parquet::arrow::ArrowWriter::try_new(sink, schema.clone(), Some(props))
                        .map_err(|e| err(&e))?,
                ))
            }
            ExportFormat::Arrow => Box::new(Ipc(arrow::ipc::writer::FileWriter::try_new(
                sink, schema,
            )
            .map_err(|e| err(&e))?)),
            ExportFormat::Avro => Box::new(Avro(
                arrow_avro::writer::WriterBuilder::new(schema.as_ref().clone())
                    .with_compression(Some(arrow_avro::compression::CompressionCodec::Deflate))
                    .build::<_, arrow_avro::writer::format::AvroOcfFormat>(sink)
                    .map_err(|e| err(&e))?,
            )),
        })
    }

    fn flush(mut sink: Sink) -> Result<(), String> {
        sink.flush().map_err(|e| e.to_string())?;
        sink.into_inner()
            .map_err(|e| e.to_string())?
            .sync_all()
            .map_err(|e| e.to_string())
    }

    struct Csv(arrow::csv::Writer<Sink>);
    impl BatchWriter for Csv {
        fn write(&mut self, batch: &RecordBatch) -> Result<(), String> {
            let batch = nested_as_text(batch).map_err(|e| format!("csv writer: {e}"))?;
            self.0.write(&batch).map_err(|e| format!("csv writer: {e}"))
        }
        fn finish(self: Box<Self>) -> Result<(), String> {
            flush(self.0.into_inner())
        }
    }

    /// CSV has no nested values: lists, structs and maps are written as text,
    /// `[a, b]`, `{x: 1}`, `{k: 1}`, as DuckDB's own `COPY ... TO` CSV does.
    /// A NULL stays NULL (an empty cell). A batch with no nested column is
    /// returned unchanged.
    fn nested_as_text(batch: &RecordBatch) -> Result<RecordBatch, arrow::error::ArrowError> {
        use std::sync::Arc;

        use arrow::array::{Array, ArrayRef, StringArray};
        use arrow::datatypes::{DataType, Field, Schema};
        use arrow::util::display::{ArrayFormatter, FormatOptions};

        fn nested(t: &DataType) -> bool {
            match t {
                DataType::Dictionary(_, value) => nested(value),
                t => t.is_nested() || matches!(t, DataType::Union(..)),
            }
        }

        if !batch
            .schema()
            .fields()
            .iter()
            .any(|f| nested(f.data_type()))
        {
            return Ok(batch.clone());
        }
        let options = FormatOptions::default();
        let mut fields = Vec::with_capacity(batch.num_columns());
        let mut columns: Vec<ArrayRef> = Vec::with_capacity(batch.num_columns());
        for (field, column) in batch.schema().fields().iter().zip(batch.columns()) {
            if !nested(field.data_type()) {
                fields.push(field.clone());
                columns.push(column.clone());
                continue;
            }
            let formatter = ArrayFormatter::try_new(column.as_ref(), &options)?;
            let text: StringArray = (0..column.len())
                .map(|i| column.is_valid(i).then(|| formatter.value(i).to_string()))
                .collect();
            fields.push(Arc::new(Field::new(
                field.name(),
                DataType::Utf8,
                field.is_nullable(),
            )));
            columns.push(Arc::new(text));
        }
        RecordBatch::try_new(Arc::new(Schema::new(fields)), columns)
    }

    struct Parquet(parquet::arrow::ArrowWriter<Sink>);
    impl BatchWriter for Parquet {
        fn write(&mut self, batch: &RecordBatch) -> Result<(), String> {
            self.0
                .write(batch)
                .map_err(|e| format!("parquet writer: {e}"))
        }
        fn finish(self: Box<Self>) -> Result<(), String> {
            let sink = self
                .0
                .into_inner()
                .map_err(|e| format!("parquet writer: {e}"))?;
            flush(sink)
        }
    }

    struct Ipc(arrow::ipc::writer::FileWriter<Sink>);
    impl BatchWriter for Ipc {
        fn write(&mut self, batch: &RecordBatch) -> Result<(), String> {
            self.0
                .write(batch)
                .map_err(|e| format!("arrow writer: {e}"))
        }
        fn finish(mut self: Box<Self>) -> Result<(), String> {
            self.0.finish().map_err(|e| format!("arrow writer: {e}"))?;
            flush(
                self.0
                    .into_inner()
                    .map_err(|e| format!("arrow writer: {e}"))?,
            )
        }
    }

    struct Avro(arrow_avro::writer::AvroWriter<Sink>);
    impl BatchWriter for Avro {
        fn write(&mut self, batch: &RecordBatch) -> Result<(), String> {
            self.0.write(batch).map_err(|e| format!("avro writer: {e}"))
        }
        fn finish(mut self: Box<Self>) -> Result<(), String> {
            self.0.finish().map_err(|e| format!("avro writer: {e}"))?;
            flush(self.0.into_inner())
        }
    }
}

#[cfg(all(test, feature = "export"))]
mod tests {
    use super::*;
    use crate::workbook::{JobKind, JobOptions, JobState, Session, WorkbookError, no_events};
    use std::time::{Duration, Instant};

    const WAIT: Duration = Duration::from_secs(60);

    /// 5000 rows, more than the preview keeps with `max_rows: 100`, and the
    /// types a recorded table holds.
    const SAMPLE: &str = "SELECT range AS id, 'H' || range AS hex_ident, range * 1.5 AS altitude, \
                          TIMESTAMP '2026-12-05 12:00:00' + to_seconds(range) AS seen_at, \
                          range % 2 = 0 AS even, CASE WHEN range % 7 = 0 THEN NULL ELSE range END AS maybe \
                          FROM range(5000)";

    fn session() -> Session {
        Session::spawn(Connection::open_in_memory().unwrap(), "s", no_events()).unwrap()
    }

    fn small() -> JobOptions {
        JobOptions {
            max_rows: 100,
            ..JobOptions::default()
        }
    }

    fn export(
        s: &Session,
        sql: &str,
        format: ExportFormat,
        path: &Path,
    ) -> crate::workbook::JobInfo {
        let job = s.export(sql, format, path.to_path_buf(), small()).unwrap();
        s.wait(&job.job_id, WAIT).unwrap()
    }

    /// (rows, sum of id, nulls in maybe) read back by an independent reader.
    fn read_back(format: ExportFormat, path: &Path) -> (i64, i64, i64) {
        let c = Connection::open_in_memory().unwrap();
        let p = path.display().to_string().replace('\'', "''");
        let table = match format {
            ExportFormat::Csv => format!("read_csv('{p}')"),
            ExportFormat::Parquet => format!("read_parquet('{p}')"),
            ExportFormat::Arrow | ExportFormat::Avro => {
                let batches = read_with_arrow(format, path);
                let (mut rows, mut sum, mut nulls) = (0i64, 0i64, 0i64);
                for b in batches {
                    rows += b.num_rows() as i64;
                    let id = arrow::compute::cast(b.column(0), &arrow::datatypes::DataType::Int64)
                        .unwrap();
                    let id = id
                        .as_any()
                        .downcast_ref::<arrow::array::Int64Array>()
                        .unwrap();
                    sum += id.iter().flatten().sum::<i64>();
                    nulls += b.column(5).null_count() as i64;
                }
                return (rows, sum, nulls);
            }
        };
        c.query_row(
            &format!("SELECT count(*), sum(id)::BIGINT, count(*) - count(maybe) FROM {table}"),
            [],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .unwrap()
    }

    fn read_with_arrow(format: ExportFormat, path: &Path) -> Vec<arrow::record_batch::RecordBatch> {
        let file = std::fs::File::open(path).unwrap();
        match format {
            ExportFormat::Arrow => arrow::ipc::reader::FileReader::try_new(file, None)
                .unwrap()
                .map(Result::unwrap)
                .collect(),
            ExportFormat::Avro => arrow_avro::reader::ReaderBuilder::new()
                .build(std::io::BufReader::new(file))
                .unwrap()
                .map(Result::unwrap)
                .collect(),
            _ => unreachable!(),
        }
    }

    use arrow::array::Array;

    #[test]
    fn every_format_writes_every_row_whatever_the_preview_limit() {
        let dir = tempfile::tempdir().unwrap();
        let s = session();
        let expected = (
            5000,
            (0..5000).sum::<i64>(),
            (0..5000).filter(|i| i % 7 == 0).count() as i64,
        );
        for format in [
            ExportFormat::Csv,
            ExportFormat::Parquet,
            ExportFormat::Arrow,
            ExportFormat::Avro,
        ] {
            let path = dir.path().join(format!("sample.{}", format.extension()));
            let job = export(&s, SAMPLE, format, &path);
            assert_eq!(
                job.state,
                JobState::Succeeded,
                "{format:?}: {:?}",
                job.error
            );
            assert_eq!(
                job.kind,
                JobKind::Export {
                    format,
                    path: path.clone()
                }
            );
            assert_eq!(
                (job.row_count, job.truncated),
                (Some(5000), false),
                "{format:?}"
            );
            assert_eq!(job.columns.len(), 6);
            assert_eq!(
                job.output_bytes,
                Some(std::fs::metadata(&path).unwrap().len())
            );
            assert!(
                s.result_arrow(&job.job_id).is_none(),
                "an export has no preview"
            );
            assert_eq!(read_back(format, &path), expected, "{format:?}");
            assert!(!partial_path(&path).exists());
        }
    }

    #[test]
    fn an_empty_result_still_writes_its_columns() {
        let dir = tempfile::tempdir().unwrap();
        let s = session();
        let path = dir.path().join("empty.csv");
        let job = export(
            &s,
            &format!("{SAMPLE} WHERE false"),
            ExportFormat::Csv,
            &path,
        );
        assert_eq!((job.state, job.row_count), (JobState::Succeeded, Some(0)));
        let text = std::fs::read_to_string(&path).unwrap();
        assert!(
            text.starts_with("id,hex_ident,altitude,seen_at,even,maybe"),
            "{text:?}"
        );
    }

    #[test]
    fn an_existing_file_is_replaced() {
        let dir = tempfile::tempdir().unwrap();
        let s = session();
        let path = dir.path().join("out.csv");
        std::fs::write(
            &path,
            "old content that is longer than the new export\n".repeat(100),
        )
        .unwrap();
        let job = export(&s, "SELECT 1 AS x", ExportFormat::Csv, &path);
        assert_eq!(job.state, JobState::Succeeded, "{:?}", job.error);
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "x\n1\n");
    }

    #[test]
    fn only_statements_that_return_rows_can_be_exported() {
        let dir = tempfile::tempdir().unwrap();
        let s = session();
        let path = dir.path().join("x.csv");
        for sql in [
            "SET search_path = 'main'",
            "CREATE TEMP TABLE t AS SELECT 1",
            "EXPLAIN SELECT 1",
        ] {
            assert!(
                matches!(
                    s.export(sql, ExportFormat::Csv, path.clone(), small()),
                    Err(WorkbookError::NotExportable(_))
                ),
                "{sql}"
            );
        }
        assert!(matches!(
            s.export("DELETE FROM t", ExportFormat::Csv, path.clone(), small()),
            Err(WorkbookError::Guard(_))
        ));
        assert!(
            s.export("DESCRIBE SELECT 1 AS x", ExportFormat::Csv, path, small())
                .is_ok()
        );
    }

    #[test]
    fn the_destination_is_checked_before_the_job_is_queued() {
        let dir = tempfile::tempdir().unwrap();
        let s = session();
        for path in [
            PathBuf::from("relative.csv"),
            dir.path().join("no/such/dir/x.csv"),
        ] {
            assert!(
                matches!(
                    s.export("SELECT 1", ExportFormat::Csv, path.clone(), small()),
                    Err(WorkbookError::InvalidPath(_))
                ),
                "{}",
                path.display()
            );
        }
        assert!(s.jobs().is_empty());
    }

    #[test]
    fn a_failed_or_cancelled_export_leaves_no_file() {
        let dir = tempfile::tempdir().unwrap();
        let s = session();

        let failed = dir.path().join("failed.parquet");
        let job = export(
            &s,
            "SELECT error('boom') FROM range(10)",
            ExportFormat::Parquet,
            &failed,
        );
        assert_eq!(job.state, JobState::Failed);
        assert!(!failed.exists() && !partial_path(&failed).exists());

        let cancelled = dir.path().join("cancelled.csv");
        // Rows flow before the cancel, so the partial file exists meanwhile.
        let endless = "SELECT a.range, b.range FROM range(1000000) a, range(1000000) b";
        let job = s
            .export(endless, ExportFormat::Csv, cancelled.clone(), small())
            .unwrap();
        let deadline = Instant::now() + WAIT;
        while !partial_path(&cancelled).exists() {
            assert!(
                Instant::now() < deadline,
                "the export never started writing"
            );
            std::thread::sleep(Duration::from_millis(5));
        }
        s.cancel(&job.job_id).unwrap();
        assert_eq!(
            s.wait(&job.job_id, WAIT).unwrap().state,
            JobState::Cancelled
        );
        assert!(!cancelled.exists() && !partial_path(&cancelled).exists());
    }

    /// Lists, a struct, a map, a NULL list and a flat column: what `SHOW ALL
    /// TABLES` and `list()` / `struct_pack()` queries return.
    const NESTED: &str = "SELECT [1, 2] AS ints, ['a', 'b'] AS strs, {'x': 1, 'y': 'z'} AS st, \
                          MAP {'k': 1} AS m, NULL::INT[] AS none, 7 AS flat";

    #[test]
    fn csv_writes_nested_cells_as_duckdb_text() {
        let dir = tempfile::tempdir().unwrap();
        let s = session();
        let path = dir.path().join("nested.csv");
        let job = export(&s, NESTED, ExportFormat::Csv, &path);
        assert_eq!(job.state, JobState::Succeeded, "{:?}", job.error);
        assert_eq!(job.row_count, Some(1));
        // The job describes the query, not the file's text columns.
        assert!(
            job.columns[0].data_type.starts_with("List"),
            "{:?}",
            job.columns
        );

        let c = Connection::open_in_memory().unwrap();
        let p = path.display().to_string().replace('\'', "''");
        let row: [Option<String>; 6] = c
            .query_row(
                &format!("SELECT * FROM read_csv('{p}', all_varchar = true, header = true)"),
                [],
                |r| {
                    Ok([
                        r.get(0)?,
                        r.get(1)?,
                        r.get(2)?,
                        r.get(3)?,
                        r.get(4)?,
                        r.get(5)?,
                    ])
                },
            )
            .unwrap();
        assert_eq!(
            row,
            [
                Some("[1, 2]".into()),
                Some("[a, b]".into()),
                Some("{x: 1, y: z}".into()),
                Some("{k: 1}".into()),
                None,
                Some("7".into()),
            ]
        );
    }

    #[test]
    fn an_empty_nested_result_still_writes_its_csv_header() {
        let dir = tempfile::tempdir().unwrap();
        let s = session();
        let path = dir.path().join("empty-nested.csv");
        let job = export(
            &s,
            &format!("SELECT * FROM ({NESTED}) WHERE false"),
            ExportFormat::Csv,
            &path,
        );
        assert_eq!(job.state, JobState::Succeeded, "{:?}", job.error);
        assert_eq!(
            std::fs::read_to_string(&path).unwrap(),
            "ints,strs,st,m,none,flat\n"
        );
    }

    #[test]
    fn show_all_tables_exports_in_every_format() {
        let dir = tempfile::tempdir().unwrap();
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch("CREATE TABLE t (hex_ident VARCHAR, found BOOLEAN)")
            .unwrap();
        let s = Session::spawn(conn, "s", no_events()).unwrap();
        for format in [
            ExportFormat::Csv,
            ExportFormat::Parquet,
            ExportFormat::Arrow,
            ExportFormat::Avro,
        ] {
            let path = dir.path().join(format!("tables.{}", format.extension()));
            let job = export(&s, "SHOW ALL TABLES", format, &path);
            assert_eq!(
                job.state,
                JobState::Succeeded,
                "{format:?}: {:?}",
                job.error
            );
            assert_eq!(job.row_count, Some(1), "{format:?}");
        }

        let c = Connection::open_in_memory().unwrap();
        let read = |sql: String| -> String { c.query_row(&sql, [], |r| r.get(0)).unwrap() };
        let p = |ext: &str| {
            dir.path()
                .join(format!("tables.{ext}"))
                .display()
                .to_string()
        };
        assert_eq!(
            read(format!(
                "SELECT column_names FROM read_csv('{}', all_varchar = true)",
                p("csv")
            )),
            "[hex_ident, found]"
        );
        assert_eq!(
            read(format!(
                "SELECT array_to_string(column_names, ',') FROM read_parquet('{}')",
                p("parquet")
            )),
            "hex_ident,found"
        );
        for format in [ExportFormat::Arrow, ExportFormat::Avro] {
            let batches = read_with_arrow(
                format,
                &dir.path().join(format!("tables.{}", format.extension())),
            );
            let names = batches[0]
                .column_by_name("column_names")
                .unwrap_or_else(|| panic!("{format:?}: no column_names"));
            let names = names
                .as_any()
                .downcast_ref::<arrow::array::ListArray>()
                .unwrap_or_else(|| panic!("{format:?}: {:?}", names.data_type()))
                .value(0);
            let names = names
                .as_any()
                .downcast_ref::<arrow::array::StringArray>()
                .unwrap();
            assert_eq!(
                names.iter().flatten().collect::<Vec<_>>(),
                ["hex_ident", "found"],
                "{format:?}"
            );
        }
    }

    #[test]
    fn parquet_lists_use_the_standard_element_name() {
        use parquet::file::reader::{FileReader, SerializedFileReader};

        let dir = tempfile::tempdir().unwrap();
        let s = session();
        let path = dir.path().join("nested.parquet");
        let job = export(&s, NESTED, ExportFormat::Parquet, &path);
        assert_eq!(job.state, JobState::Succeeded, "{:?}", job.error);

        let reader = SerializedFileReader::new(std::fs::File::open(&path).unwrap()).unwrap();
        let leaves: Vec<String> = reader
            .metadata()
            .file_metadata()
            .schema_descr()
            .columns()
            .iter()
            .map(|c| c.path().string())
            .collect();
        assert!(
            leaves.contains(&"ints.list.element".to_string()),
            "{leaves:?}"
        );
        assert!(
            leaves.contains(&"m.key_value.key".to_string()),
            "{leaves:?}"
        );

        let c = Connection::open_in_memory().unwrap();
        let p = path.display().to_string().replace('\'', "''");
        let back: String = c
            .query_row(
                &format!("SELECT ints::VARCHAR || ' ' || m['k']::VARCHAR FROM read_parquet('{p}')"),
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(back, "[1, 2] 1");
    }

    #[test]
    fn a_query_job_says_it_is_a_query() {
        let s = session();
        let job = s.submit("SELECT 1", JobOptions::default()).unwrap();
        assert_eq!(job.kind, JobKind::Query);
        assert_eq!(job.output_bytes, None);
    }
}
