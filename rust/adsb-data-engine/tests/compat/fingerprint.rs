//! Order-independent fingerprint of a DuckDB file's content, shared by the
//! `storage_compat` test and the `db_compat_probe` example (both include this
//! file with `#[path]`).
//!
//! The point is to compare what two DuckDB versions read from the same file,
//! so nothing here may depend on a version's text formatting or summation
//! order: doubles are summed as scaled integers (a float sum depends on the
//! parallel summation order), strings through `md5_number_lower`, and any other
//! type is only counted.

#![allow(dead_code)]

use duckdb::Connection;
use std::io::Read;

/// Storage header of a DuckDB file: format version and the library that wrote it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Header {
    pub magic: String,
    pub storage_version: u64,
    pub library: String,
    pub git: String,
}

pub fn read_header(path: &std::path::Path) -> std::io::Result<Header> {
    let mut buf = vec![0u8; 4096];
    let n = std::fs::File::open(path)?.read(&mut buf)?;
    buf.truncate(n);
    // Main header: 8-byte checksum, "DUCK", u64 storage version, 4 x u64
    // flags, then two 32-byte strings (library version, git hash).
    let text = |from: usize| {
        String::from_utf8_lossy(&buf[from..from + 32])
            .trim_end_matches('\0')
            .to_string()
    };
    Ok(Header {
        magic: String::from_utf8_lossy(&buf[8..12]).to_string(),
        storage_version: u64::from_le_bytes(buf[12..20].try_into().unwrap()),
        library: text(52),
        git: text(84),
    })
}

fn column_expr(name: &str, data_type: &str) -> String {
    let c = format!("\"{}\"", name.replace('"', "\"\""));
    let t = data_type.to_ascii_uppercase();
    let numeric_int = [
        "TINYINT",
        "SMALLINT",
        "INTEGER",
        "BIGINT",
        "HUGEINT",
        "UTINYINT",
        "USMALLINT",
        "UINTEGER",
        "UBIGINT",
    ];
    let agg = |inner: String| format!("count({c}) || ':' || coalesce(({inner})::VARCHAR, '-')");
    if numeric_int.contains(&t.as_str()) {
        agg(format!("sum({c}::HUGEINT)"))
    } else if t == "DOUBLE" || t == "FLOAT" || t == "REAL" || t.starts_with("DECIMAL") {
        agg(format!("sum(round({c}::DOUBLE * 1e6)::HUGEINT)"))
    } else if t == "BOOLEAN" {
        agg(format!("sum({c}::INTEGER)"))
    } else if t.starts_with("TIMESTAMP") || t == "DATE" {
        agg(format!("sum(epoch_ms({c}::TIMESTAMP)::HUGEINT)"))
    } else if t == "VARCHAR" || t == "UUID" || t == "JSON" {
        agg(format!("sum(md5_number_lower({c}::VARCHAR)::HUGEINT)"))
    } else {
        format!("count({c})::VARCHAR")
    }
}

/// One table's fingerprint: row count, then `name type => count:aggregate`
/// for each column in order.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TablePrint {
    pub name: String,
    pub rows: String,
    pub columns: Vec<(String, String)>,
}

fn strings(conn: &Connection, sql: &str) -> duckdb::Result<Vec<String>> {
    let mut stmt = conn.prepare(sql)?;
    let rows = stmt.query_map([], |r| r.get(0))?;
    rows.collect()
}

/// Tables and views of the current database, in name order.
pub fn tables(conn: &Connection) -> duckdb::Result<Vec<String>> {
    strings(
        conn,
        "SELECT table_name FROM duckdb_tables() \
         WHERE database_name = current_database() AND NOT temporary \
         ORDER BY schema_name, table_name",
    )
}

pub fn views(conn: &Connection) -> duckdb::Result<Vec<String>> {
    strings(
        conn,
        "SELECT view_name FROM duckdb_views() \
         WHERE database_name = current_database() AND NOT internal ORDER BY view_name",
    )
}

pub fn table_print(conn: &Connection, table: &str) -> duckdb::Result<TablePrint> {
    let mut stmt = conn.prepare(
        "SELECT column_name, data_type FROM duckdb_columns() \
         WHERE database_name = current_database() AND table_name = ? \
         ORDER BY column_index",
    )?;
    let columns: Vec<(String, String)> = stmt
        .query_map([table], |r| Ok((r.get(0)?, r.get(1)?)))?
        .collect::<duckdb::Result<_>>()?;
    let exprs: Vec<String> = std::iter::once("count(*)::VARCHAR".to_string())
        .chain(columns.iter().map(|(n, t)| column_expr(n, t)))
        .collect();
    let sql = format!(
        "SELECT {} FROM \"{}\"",
        exprs.join(", "),
        table.replace('"', "\"\"")
    );
    let values: Vec<String> = conn.query_row(&sql, [], |r| {
        (0..exprs.len()).map(|i| r.get::<_, String>(i)).collect()
    })?;
    Ok(TablePrint {
        name: table.to_string(),
        rows: values[0].clone(),
        columns: columns
            .iter()
            .zip(values.iter().skip(1))
            .map(|((n, t), v)| (format!("{n} {t}"), v.clone()))
            .collect(),
    })
}

/// The whole file as stable text lines, suitable for a golden file and `diff`.
pub fn print_lines(conn: &Connection) -> duckdb::Result<Vec<String>> {
    let mut lines = vec![format!("views {:?}", views(conn)?)];
    for table in tables(conn)? {
        let p = table_print(conn, &table)?;
        lines.push(format!("table {} rows={}", p.name, p.rows));
        for (col, v) in p.columns {
            lines.push(format!("  {col} => {v}"));
        }
    }
    Ok(lines)
}
