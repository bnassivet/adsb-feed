//! Client-side guard for workbook statements.
//!
//! A workbook job is ONE statement. It is accepted when it is:
//! - a query DuckDB itself classifies as a SELECT (`json_serialize_sql` does
//!   not report an error): `SELECT`, `WITH`, `FROM`-first, `VALUES`, `TABLE`,
//!   set operations, and `DESCRIBE` / `SHOW` / `SUMMARIZE`, which DuckDB turns
//!   into SELECTs over the inner query;
//! - `EXPLAIN [ANALYZE] <query>`;
//! - `CREATE [OR REPLACE] TEMP|TEMPORARY TABLE|VIEW [IF NOT EXISTS] <name> AS <query>`,
//!   with an unqualified name;
//! - `PRAGMA <name>[(args)]` for a read-only pragma, rewritten to its
//!   `pragma_<name>` table function;
//! - `SET` / `RESET` of a setting whose scope is per-connection (`LOCAL` in
//!   `duckdb_settings()`), to a literal value. Global settings (`threads`,
//!   `memory_limit`, ...) are refused: in embedded mode the session shares its
//!   instance with ingestion.
//!
//! Every query part is then walked for function calls, and a blacklist refuses
//! the ones with side effects (`quack_*`, `query`, `write_*`, checkpoints, ...).
//!
//! The guard runs on the desktop. It is not a security boundary against the
//! recorder: a Quack token is read-write (see DESIGN.md).

use duckdb::Connection;
use thiserror::Error;

/// Why a statement was refused.
#[derive(Debug, Clone, PartialEq, Eq, Error)]
pub enum GuardError {
    #[error("nothing to run")]
    Empty,
    #[error("one statement at a time ({0} found); select the one to run")]
    MultipleStatements(usize),
    #[error("unterminated {0}")]
    Unterminated(&'static str),
    #[error("only queries are allowed here: {0}")]
    NotAQuery(String),
    #[error("function `{0}` is not allowed in the workbook")]
    ForbiddenFunction(String),
    #[error("only TEMP tables and views can be created")]
    CreateMustBeTemp,
    #[error("a TEMP object takes an unqualified name, not `{0}`")]
    QualifiedTempName(String),
    #[error("PRAGMA `{0}` is not allowed; read-only pragmas only")]
    PragmaNotAllowed(String),
    #[error("setting `{0}` is global to the database; only per-session settings can be changed")]
    GlobalSetting(String),
    #[error("unknown setting `{0}`")]
    UnknownSetting(String),
    #[error("a setting takes a literal value")]
    SetValueNotLiteral,
    #[error("{0}")]
    Malformed(String),
    #[error("guard failed: {0}")]
    Internal(String),
}

/// What an accepted statement is.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum StatementKind {
    /// A query whose rows are the result. The executor may wrap it in a
    /// `LIMIT` for the preview.
    Query,
    /// `DESCRIBE`, `SHOW`, `SUMMARIZE`: a small result about the data.
    Inspect,
    Explain {
        analyze: bool,
    },
    CreateTemp {
        object: TempObject,
        name: String,
    },
    Set {
        name: String,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TempObject {
    Table,
    View,
}

/// A statement the workbook may run, as it should be run.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Validated {
    pub kind: StatementKind,
    /// The statement to execute: trimmed, without its `;`, and rewritten for
    /// a `PRAGMA`.
    pub sql: String,
}

impl Validated {
    /// Whether the executor may wrap the statement in `SELECT * FROM (..) LIMIT n`.
    pub fn previewable(&self) -> bool {
        self.kind == StatementKind::Query
    }
}

/// Validates one workbook statement against `conn`, which only parses it
/// (`json_serialize_sql`) and reads `duckdb_settings()`; nothing is executed.
pub fn validate(conn: &Connection, sql: &str) -> Result<Validated, GuardError> {
    let tokens = tokenize(sql)?;
    let statements: Vec<&[Token]> = tokens
        .split(|t| t.kind == Tok::Semi)
        .filter(|s| !s.is_empty())
        .collect();
    let toks = match statements.as_slice() {
        [] => return Err(GuardError::Empty),
        [one] => *one,
        many => return Err(GuardError::MultipleStatements(many.len())),
    };
    let stmt = Stmt { sql, toks };
    let text = stmt.from(0).to_string();

    match stmt.word(0).as_deref() {
        Some("explain") => {
            let analyze = stmt.word(1).as_deref() == Some("analyze");
            let at = if analyze { 2 } else { 1 };
            if at >= toks.len() {
                return Err(GuardError::Malformed("EXPLAIN needs a query".into()));
            }
            check_query(conn, stmt.from(at))?;
            Ok(Validated {
                kind: StatementKind::Explain { analyze },
                sql: text,
            })
        }
        Some("create") => validate_create_temp(conn, &stmt, text),
        Some("pragma") => validate_pragma(conn, &stmt),
        Some(w @ ("set" | "reset")) => validate_set(conn, &stmt, w == "set", text),
        Some("describe" | "desc" | "show" | "summarize") => {
            check_query(conn, &text)?;
            Ok(Validated {
                kind: StatementKind::Inspect,
                sql: text,
            })
        }
        _ => {
            check_query(conn, &text)?;
            Ok(Validated {
                kind: StatementKind::Query,
                sql: text,
            })
        }
    }
}

/// Read-only pragmas, each run as its `pragma_<name>` table function.
const READ_ONLY_PRAGMAS: &[&str] = &[
    "collations",
    "database_size",
    "metadata_info",
    "platform",
    "show",
    "storage_info",
    "table_info",
    "user_agent",
    "version",
];

/// Functions a workbook query may not call: they write, run SQL given as a
/// string (which the guard cannot see), talk to a Quack server, or expose
/// secrets.
fn is_forbidden_function(name: &str) -> bool {
    name.starts_with("quack_")
        || name.starts_with("write_")
        || matches!(
            name,
            "query"
                | "query_table"
                | "checkpoint"
                | "force_checkpoint"
                | "setval"
                | "duckdb_secrets"
                | "which_secret"
                | "enable_logging"
                | "disable_logging"
                | "truncate_duckdb_logs"
                | "enable_profiling"
                | "disable_profiling"
                | "add_grammar_extension"
                | "remove_grammar_extension"
                | "create_external_resource"
                | "register_external_resource"
                | "register_external_resource_type"
                | "deregister_external_resource"
                | "destroy_external_resource"
                | "scan_data_from_quack_client"
        )
}

/// Checks that `sql` is one SELECT (as DuckDB's own parser sees it) that calls
/// no forbidden function. Parses only; nothing is bound or executed.
fn check_query(conn: &Connection, sql: &str) -> Result<(), GuardError> {
    let json: String = conn
        .query_row("SELECT json_serialize_sql(?)", [sql], |r| r.get(0))
        .map_err(|e| GuardError::Internal(e.to_string()))?;
    let ast: serde_json::Value =
        serde_json::from_str(&json).map_err(|e| GuardError::Internal(e.to_string()))?;
    if ast["error"].as_bool() == Some(true) {
        let message = ast["error_message"]
            .as_str()
            .unwrap_or("not a query")
            .to_string();
        return Err(match ast["error_type"].as_str() {
            Some("not implemented") => GuardError::NotAQuery(message),
            _ => GuardError::Malformed(message),
        });
    }
    match ast["statements"].as_array().map(Vec::len) {
        Some(1) => {}
        Some(0) | None => return Err(GuardError::Empty),
        Some(n) => return Err(GuardError::MultipleStatements(n)),
    }
    find_forbidden_function(&ast["statements"])
        .map_or(Ok(()), |f| Err(GuardError::ForbiddenFunction(f)))
}

/// Every function call in DuckDB's JSON AST, scalar or table, carries a
/// `function_name`, wherever it sits (CTE, subquery, SHOW_REF, ...).
fn find_forbidden_function(node: &serde_json::Value) -> Option<String> {
    match node {
        serde_json::Value::Object(map) => {
            if let Some(name) = map.get("function_name").and_then(|v| v.as_str()) {
                let name = name.to_ascii_lowercase();
                if is_forbidden_function(&name) {
                    return Some(name);
                }
            }
            map.values().find_map(find_forbidden_function)
        }
        serde_json::Value::Array(items) => items.iter().find_map(find_forbidden_function),
        _ => None,
    }
}

fn validate_create_temp(
    conn: &Connection,
    stmt: &Stmt,
    text: String,
) -> Result<Validated, GuardError> {
    let mut i = 1;
    if stmt.word(i).as_deref() == Some("or") {
        if stmt.word(i + 1).as_deref() != Some("replace") {
            return Err(GuardError::Malformed("expected CREATE OR REPLACE".into()));
        }
        i += 2;
    }
    if !matches!(stmt.word(i).as_deref(), Some("temp" | "temporary")) {
        return Err(GuardError::CreateMustBeTemp);
    }
    i += 1;
    let object = match stmt.word(i).as_deref() {
        Some("table") => TempObject::Table,
        Some("view") => TempObject::View,
        _ => {
            return Err(GuardError::Malformed(
                "only a TEMP TABLE or VIEW can be created".into(),
            ));
        }
    };
    i += 1;
    if stmt.word(i).as_deref() == Some("if") {
        if stmt.word(i + 1).as_deref() != Some("not")
            || stmt.word(i + 2).as_deref() != Some("exists")
        {
            return Err(GuardError::Malformed("expected IF NOT EXISTS".into()));
        }
        i += 3;
    }
    let name_at = i;
    let name = stmt
        .identifier(name_at)
        .ok_or_else(|| GuardError::Malformed("expected a name for the TEMP object".into()))?;
    i += 1;
    if stmt.punct(i) == Some('.') {
        let mut end = i;
        while stmt.punct(end) == Some('.') && stmt.identifier(end + 1).is_some() {
            end += 2;
        }
        return Err(GuardError::QualifiedTempName(
            stmt.span(name_at, end - 1).to_string(),
        ));
    }
    if stmt.word(i).as_deref() != Some("as") || i + 1 >= stmt.toks.len() {
        return Err(GuardError::Malformed(
            "a TEMP object is created AS <query>".into(),
        ));
    }
    check_query(conn, stmt.from(i + 1))?;
    Ok(Validated {
        kind: StatementKind::CreateTemp { object, name },
        sql: text,
    })
}

fn validate_pragma(conn: &Connection, stmt: &Stmt) -> Result<Validated, GuardError> {
    let name = stmt
        .word(1)
        .ok_or_else(|| GuardError::Malformed("PRAGMA needs a name".into()))?;
    if !READ_ONLY_PRAGMAS.contains(&name.as_str()) {
        return Err(GuardError::PragmaNotAllowed(name));
    }
    let args = match stmt.toks.get(2) {
        None => "()",
        Some(t) if t.kind == Tok::Punct('(') => stmt.from(2),
        Some(_) => {
            return Err(GuardError::Malformed(format!(
                "write PRAGMA {name}(...) with its arguments in parentheses"
            )));
        }
    };
    let sql = format!("SELECT * FROM pragma_{name}{args}");
    check_query(conn, &sql)?;
    Ok(Validated {
        kind: StatementKind::Query,
        sql,
    })
}

fn validate_set(
    conn: &Connection,
    stmt: &Stmt,
    is_set: bool,
    text: String,
) -> Result<Validated, GuardError> {
    let mut i = 1;
    match stmt.word(i).as_deref() {
        Some("session" | "local") => i += 1,
        Some("global") => {
            let name = stmt.word(i + 1).unwrap_or_default();
            return Err(GuardError::GlobalSetting(name));
        }
        Some("variable") => {
            return Err(GuardError::NotAQuery(
                "SET VARIABLE is not supported".into(),
            ));
        }
        _ => {}
    }
    let name = stmt
        .word(i)
        .ok_or_else(|| GuardError::Malformed("expected a setting name".into()))?;
    i += 1;

    let scope: Option<String> = conn
        .query_row(
            "SELECT scope FROM duckdb_settings() WHERE name = ?",
            [&name],
            |r| r.get(0),
        )
        .map(Some)
        .or_else(|e| match e {
            duckdb::Error::QueryReturnedNoRows => Ok(None),
            e => Err(GuardError::Internal(e.to_string())),
        })?;
    match scope.as_deref() {
        None => return Err(GuardError::UnknownSetting(name)),
        Some("LOCAL") => {}
        Some(_) => return Err(GuardError::GlobalSetting(name)),
    }

    if is_set {
        let assigns = stmt.punct(i) == Some('=') || stmt.word(i).as_deref() == Some("to");
        let value = stmt.toks.get(i + 1..).unwrap_or_default();
        if !assigns || value.is_empty() {
            return Err(GuardError::Malformed(format!(
                "expected SET {name} = <value>"
            )));
        }
        let literal = value.iter().all(|t| {
            matches!(
                t.kind,
                Tok::Word | Tok::Quoted | Tok::Str | Tok::Number | Tok::Punct(',' | '-' | '.')
            )
        });
        if !literal {
            return Err(GuardError::SetValueNotLiteral);
        }
    } else if i < stmt.toks.len() {
        return Err(GuardError::Malformed(format!("expected RESET {name}")));
    }
    Ok(Validated {
        kind: StatementKind::Set { name },
        sql: text,
    })
}

// --- Lexer -----------------------------------------------------------------
//
// Only finds token boundaries, so that a `;`, a keyword or a parenthesis inside
// a string, a quoted identifier or a comment is never mistaken for SQL. DuckDB
// does the real parsing.

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Tok {
    Word,
    Quoted,
    Str,
    Number,
    Param,
    Punct(char),
    Semi,
}

#[derive(Debug, Clone, Copy)]
struct Token {
    kind: Tok,
    start: usize,
    end: usize,
}

fn tokenize(sql: &str) -> Result<Vec<Token>, GuardError> {
    let bytes = sql.as_bytes();
    let mut out = Vec::new();
    let mut i = 0;
    let is_word = |c: char| c.is_alphanumeric() || c == '_';
    let char_at = |i: usize| sql[i..].chars().next().unwrap_or('\0');

    while i < sql.len() {
        let c = char_at(i);
        let start = i;
        match c {
            c if c.is_whitespace() => i += c.len_utf8(),
            '-' if bytes.get(i + 1) == Some(&b'-') => {
                i = sql[i..].find('\n').map_or(sql.len(), |n| i + n + 1);
            }
            '/' if bytes.get(i + 1) == Some(&b'*') => {
                let mut depth = 0usize;
                loop {
                    if i + 1 >= sql.len() {
                        return Err(GuardError::Unterminated("comment"));
                    }
                    match (bytes[i], bytes[i + 1]) {
                        (b'/', b'*') => {
                            depth += 1;
                            i += 2;
                        }
                        (b'*', b'/') => {
                            depth -= 1;
                            i += 2;
                            if depth == 0 {
                                break;
                            }
                        }
                        _ => i += 1,
                    }
                }
            }
            '\'' => {
                i = end_of_quoted(sql, i, b'\'', false)
                    .ok_or(GuardError::Unterminated("string"))?;
                out.push(Token {
                    kind: Tok::Str,
                    start,
                    end: i,
                });
            }
            'e' | 'E' if bytes.get(i + 1) == Some(&b'\'') => {
                i = end_of_quoted(sql, i + 1, b'\'', true)
                    .ok_or(GuardError::Unterminated("string"))?;
                out.push(Token {
                    kind: Tok::Str,
                    start,
                    end: i,
                });
            }
            '"' => {
                i = end_of_quoted(sql, i, b'"', false)
                    .ok_or(GuardError::Unterminated("quoted identifier"))?;
                out.push(Token {
                    kind: Tok::Quoted,
                    start,
                    end: i,
                });
            }
            '$' => {
                // `$tag$ ... $tag$` (tag empty or an identifier), else a parameter.
                let tag_end = sql[i + 1..]
                    .char_indices()
                    .find(|&(_, ch)| !is_word(ch))
                    .map_or(sql.len(), |(n, _)| i + 1 + n);
                let tag = &sql[i..tag_end];
                let starts_like_tag = tag.len() == 1
                    || tag[1..].starts_with(|ch: char| ch.is_alphabetic() || ch == '_');
                if bytes.get(tag_end) == Some(&b'$') && starts_like_tag {
                    let delim = &sql[i..=tag_end];
                    let body = tag_end + 1;
                    let close = sql[body..]
                        .find(delim)
                        .ok_or(GuardError::Unterminated("dollar-quoted string"))?;
                    i = body + close + delim.len();
                    out.push(Token {
                        kind: Tok::Str,
                        start,
                        end: i,
                    });
                } else {
                    i = tag_end.max(i + 1);
                    out.push(Token {
                        kind: Tok::Param,
                        start,
                        end: i,
                    });
                }
            }
            ';' => {
                i += 1;
                out.push(Token {
                    kind: Tok::Semi,
                    start,
                    end: i,
                });
            }
            c if c.is_ascii_digit() => {
                while i < sql.len() && (is_word(char_at(i)) || bytes[i] == b'.') {
                    i += char_at(i).len_utf8();
                }
                out.push(Token {
                    kind: Tok::Number,
                    start,
                    end: i,
                });
            }
            c if is_word(c) => {
                while i < sql.len() && is_word(char_at(i)) {
                    i += char_at(i).len_utf8();
                }
                out.push(Token {
                    kind: Tok::Word,
                    start,
                    end: i,
                });
            }
            c => {
                i += c.len_utf8();
                out.push(Token {
                    kind: Tok::Punct(c),
                    start,
                    end: i,
                });
            }
        }
    }
    Ok(out)
}

/// Index just past the closing `quote` of a literal opening at `open`. A
/// doubled quote is an escaped one; with `backslash`, so is `\<char>`.
fn end_of_quoted(sql: &str, open: usize, quote: u8, backslash: bool) -> Option<usize> {
    let bytes = sql.as_bytes();
    let mut i = open + 1;
    while i < bytes.len() {
        match bytes[i] {
            b'\\' if backslash => i += 2,
            b if b == quote && bytes.get(i + 1) == Some(&quote) => i += 2,
            b if b == quote => return Some(i + 1),
            _ => i += 1,
        }
    }
    None
}

/// One statement's tokens over the original text.
struct Stmt<'a> {
    sql: &'a str,
    toks: &'a [Token],
}

impl Stmt<'_> {
    /// Token `i` as a lowercase keyword, if it is a bare word.
    fn word(&self, i: usize) -> Option<String> {
        self.toks
            .get(i)
            .filter(|t| t.kind == Tok::Word)
            .map(|t| self.sql[t.start..t.end].to_ascii_lowercase())
    }

    fn punct(&self, i: usize) -> Option<char> {
        match self.toks.get(i)?.kind {
            Tok::Punct(c) => Some(c),
            _ => None,
        }
    }

    /// Token `i` as an identifier: a bare word as written, or a quoted one unquoted.
    fn identifier(&self, i: usize) -> Option<String> {
        let t = self.toks.get(i)?;
        let raw = &self.sql[t.start..t.end];
        match t.kind {
            Tok::Word => Some(raw.to_string()),
            Tok::Quoted => Some(raw[1..raw.len() - 1].replace("\"\"", "\"")),
            _ => None,
        }
    }

    /// Text from token `first` to token `last`, inclusive.
    fn span(&self, first: usize, last: usize) -> &str {
        &self.sql[self.toks[first].start..self.toks[last].end]
    }

    /// Text from token `first` to the end of the statement.
    fn from(&self, first: usize) -> &str {
        self.span(first, self.toks.len() - 1)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn conn() -> Connection {
        let c = Connection::open_in_memory().unwrap();
        c.execute_batch("CREATE TABLE positions(hex_ident VARCHAR, altitude INTEGER);")
            .unwrap();
        c
    }

    #[test]
    fn queries_are_accepted_as_written() {
        let c = conn();
        for sql in [
            "SELECT * FROM positions",
            "  select hex_ident from positions where altitude > 1000 ;  ",
            "WITH a AS (SELECT 1 AS x) SELECT * FROM a",
            "FROM positions",
            "VALUES (1), (2)",
            "TABLE positions",
            "SELECT 1 UNION ALL SELECT 2",
            "(SELECT 1)",
            "SELECT * FROM read_csv('/tmp/x.csv')",
            "SELECT * FROM duckdb_tables()",
            "SELECT current_setting('threads')",
            "SELECT ';' AS semicolon, 'DELETE FROM positions' AS text",
            "SELECT 1 -- ; DELETE FROM positions",
            "/* ; DROP TABLE positions; */ SELECT 1",
            "SELECT $$ ; $$ AS dollar, $tag$ ; $tag$ AS tagged",
            "SELECT \"hex_ident\" AS \"a;b\" FROM positions",
            "SELECT E'it\\'s ; fine'",
        ] {
            let v = validate(&c, sql).unwrap_or_else(|e| panic!("{sql}: {e}"));
            assert_eq!(v.kind, StatementKind::Query, "{sql}");
            assert!(v.previewable(), "{sql}");
            assert!(!v.sql.ends_with(';'), "{sql}: {}", v.sql);
            assert_eq!(v.sql, v.sql.trim(), "{sql}");
        }
    }

    #[test]
    fn inspection_statements_are_accepted_and_not_previewable() {
        let c = conn();
        for sql in [
            "DESCRIBE positions",
            "DESCRIBE SELECT 1",
            "SHOW TABLES",
            "SHOW ALL TABLES",
            "show positions",
            "SUMMARIZE positions",
            "SUMMARIZE SELECT altitude FROM positions",
        ] {
            let v = validate(&c, sql).unwrap_or_else(|e| panic!("{sql}: {e}"));
            assert_eq!(v.kind, StatementKind::Inspect, "{sql}");
            assert!(!v.previewable(), "{sql}");
        }
    }

    #[test]
    fn explain_wraps_a_checked_query() {
        let c = conn();
        let v = validate(&c, "EXPLAIN SELECT * FROM positions").unwrap();
        assert_eq!(v.kind, StatementKind::Explain { analyze: false });
        assert_eq!(v.sql, "EXPLAIN SELECT * FROM positions");
        let v = validate(&c, "explain analyze FROM positions").unwrap();
        assert_eq!(v.kind, StatementKind::Explain { analyze: true });

        assert_eq!(
            validate(&c, "EXPLAIN DELETE FROM positions").unwrap_err(),
            GuardError::NotAQuery("Only SELECT statements can be serialized to json!".into())
        );
        assert_eq!(
            validate(
                &c,
                "EXPLAIN ANALYZE SELECT * FROM query('DELETE FROM positions')"
            )
            .unwrap_err(),
            GuardError::ForbiddenFunction("query".into())
        );
    }

    #[test]
    fn temp_tables_and_views_are_accepted() {
        let c = conn();
        let cases = [
            (
                "CREATE TEMP TABLE hi AS SELECT * FROM positions",
                TempObject::Table,
                "hi",
            ),
            (
                "create temporary view v1 as select 1",
                TempObject::View,
                "v1",
            ),
            (
                "CREATE OR REPLACE TEMP TABLE \"My Table\" AS FROM positions",
                TempObject::Table,
                "My Table",
            ),
            (
                "CREATE TEMP TABLE IF NOT EXISTS t2 AS SELECT 1",
                TempObject::Table,
                "t2",
            ),
        ];
        for (sql, object, name) in cases {
            let v = validate(&c, sql).unwrap_or_else(|e| panic!("{sql}: {e}"));
            assert_eq!(
                v.kind,
                StatementKind::CreateTemp {
                    object,
                    name: name.into()
                },
                "{sql}"
            );
            assert!(!v.previewable());
        }
    }

    #[test]
    fn temp_creation_checks_its_query_and_its_name() {
        let c = conn();
        assert_eq!(
            validate(&c, "CREATE TEMP TABLE x AS SELECT * FROM quack_query_by_name('edge', 'DELETE FROM positions')")
                .unwrap_err(),
            GuardError::ForbiddenFunction("quack_query_by_name".into())
        );
        assert_eq!(
            validate(&c, "CREATE TEMP TABLE main.x AS SELECT 1").unwrap_err(),
            GuardError::QualifiedTempName("main.x".into())
        );
        for sql in [
            "CREATE TABLE x AS SELECT 1",
            "CREATE VIEW x AS SELECT 1",
            "CREATE OR REPLACE TABLE positions AS SELECT 1",
        ] {
            assert_eq!(
                validate(&c, sql).unwrap_err(),
                GuardError::CreateMustBeTemp,
                "{sql}"
            );
        }
        assert!(matches!(
            validate(&c, "CREATE TEMP TABLE x (a INTEGER)").unwrap_err(),
            GuardError::Malformed(_)
        ));
    }

    #[test]
    fn read_only_pragmas_are_rewritten_to_table_functions() {
        let c = conn();
        let v = validate(&c, "PRAGMA table_info('positions')").unwrap();
        assert_eq!(v.kind, StatementKind::Query);
        assert_eq!(v.sql, "SELECT * FROM pragma_table_info('positions')");
        let v = validate(&c, "pragma database_size;").unwrap();
        assert_eq!(v.sql, "SELECT * FROM pragma_database_size()");
        // The rewritten query is executable.
        c.prepare(&v.sql).unwrap();

        for sql in [
            "PRAGMA enable_profiling",
            "PRAGMA force_checkpoint",
            "PRAGMA import_database('/tmp/x')",
            "PRAGMA memory_limit='1GB'",
        ] {
            assert!(
                matches!(
                    validate(&c, sql).unwrap_err(),
                    GuardError::PragmaNotAllowed(_)
                ),
                "{sql}"
            );
        }
        assert_eq!(
            validate(&c, "PRAGMA table_info(query('DELETE FROM positions'))").unwrap_err(),
            GuardError::ForbiddenFunction("query".into())
        );
    }

    #[test]
    fn session_settings_can_be_changed_global_ones_cannot() {
        let c = conn();
        for (sql, name) in [
            ("SET search_path = 'main'", "search_path"),
            ("SET SESSION schema TO main", "schema"),
            ("set enable_profiling = 'json'", "enable_profiling"),
            ("RESET search_path", "search_path"),
            ("SET LOCAL search_path = 'main,temp'", "search_path"),
        ] {
            let v = validate(&c, sql).unwrap_or_else(|e| panic!("{sql}: {e}"));
            assert_eq!(v.kind, StatementKind::Set { name: name.into() }, "{sql}");
        }
        for (sql, err) in [
            (
                "SET threads = 1",
                GuardError::GlobalSetting("threads".into()),
            ),
            (
                "SET memory_limit = '1GB'",
                GuardError::GlobalSetting("memory_limit".into()),
            ),
            (
                "RESET disabled_optimizers",
                GuardError::GlobalSetting("disabled_optimizers".into()),
            ),
            (
                "SET GLOBAL search_path = 'main'",
                GuardError::GlobalSetting("search_path".into()),
            ),
            (
                "SET no_such_thing = 1",
                GuardError::UnknownSetting("no_such_thing".into()),
            ),
            (
                "SET search_path = (SELECT 'main')",
                GuardError::SetValueNotLiteral,
            ),
        ] {
            assert_eq!(validate(&c, sql).unwrap_err(), err, "{sql}");
        }
        assert!(matches!(
            validate(&c, "SET VARIABLE v = (SELECT * FROM quack_query('a', 'b'))").unwrap_err(),
            GuardError::NotAQuery(_)
        ));
    }

    #[test]
    fn statements_that_change_anything_are_refused() {
        let c = conn();
        for sql in [
            "DELETE FROM positions",
            "UPDATE positions SET altitude = 0",
            "INSERT INTO positions VALUES ('a', 1)",
            "DROP TABLE positions",
            "ATTACH 'quack:localhost:1' AS edge (TYPE quack)",
            "DETACH edge",
            "COPY positions TO '/tmp/x.csv'",
            "INSTALL httpfs",
            "LOAD quack",
            "CHECKPOINT",
            "USE edge",
            "CALL quack_stop('quack:localhost:1')",
            "ALTER TABLE positions ADD COLUMN x INT",
            "CREATE MACRO m() AS 1",
            "PIVOT positions ON hex_ident",
            "EXPORT DATABASE '/tmp/x'",
            "DELETE /* SELECT */ FROM positions",
        ] {
            let err = validate(&c, sql).unwrap_err();
            assert!(
                matches!(err, GuardError::NotAQuery(_) | GuardError::CreateMustBeTemp),
                "{sql}: {err:?}"
            );
        }
    }

    #[test]
    fn functions_with_side_effects_are_refused_wherever_they_hide() {
        let c = conn();
        for (sql, f) in [
            (
                "SELECT * FROM quack_query_by_name('edge', 'DELETE FROM positions')",
                "quack_query_by_name",
            ),
            (
                "SELECT * FROM QUACK_QUERY('quack:x', 'SELECT 1')",
                "quack_query",
            ),
            ("SELECT quack_connection_id('edge')", "quack_connection_id"),
            ("SELECT * FROM quack_cancel('edge', 1)", "quack_cancel"),
            ("SELECT * FROM query('DELETE FROM positions')", "query"),
            ("SELECT * FROM query_table('positions')", "query_table"),
            ("SELECT write_log('x')", "write_log"),
            ("SELECT * FROM checkpoint()", "checkpoint"),
            ("SELECT * FROM force_checkpoint()", "force_checkpoint"),
            ("SELECT nextval('s'), setval('s', 1)", "setval"),
            ("SELECT * FROM duckdb_secrets()", "duckdb_secrets"),
            ("SELECT * FROM enable_logging()", "enable_logging"),
            (
                "SELECT * FROM truncate_duckdb_logs()",
                "truncate_duckdb_logs",
            ),
            (
                "WITH a AS (SELECT * FROM query('SELECT 1')) SELECT * FROM a",
                "query",
            ),
            (
                "SELECT (SELECT max(x) FROM quack_query('q', 's'))",
                "quack_query",
            ),
            (
                "SELECT * FROM positions WHERE hex_ident IN (SELECT * FROM query_table('t'))",
                "query_table",
            ),
            (
                "DESCRIBE SELECT * FROM quack_query('quack:x', 'SELECT 1')",
                "quack_query",
            ),
            ("SUMMARIZE SELECT * FROM query('SELECT 1')", "query"),
            (
                "SELECT * FROM edge.main.quack_query_by_name('edge', 'x')",
                "quack_query_by_name",
            ),
        ] {
            assert_eq!(
                validate(&c, sql).unwrap_err(),
                GuardError::ForbiddenFunction(f.into()),
                "{sql}"
            );
        }
    }

    #[test]
    fn exactly_one_statement_per_job() {
        let c = conn();
        assert_eq!(
            validate(&c, "SELECT 1; SELECT 2").unwrap_err(),
            GuardError::MultipleStatements(2)
        );
        assert_eq!(
            validate(&c, "SELECT 1; DELETE FROM positions;").unwrap_err(),
            GuardError::MultipleStatements(2)
        );
        for sql in [
            "",
            "   ",
            ";",
            " ; ; ",
            "-- only a comment",
            "/* nothing */",
        ] {
            assert_eq!(validate(&c, sql).unwrap_err(), GuardError::Empty, "{sql:?}");
        }
        // Trailing empty statements and comments do not count.
        assert!(validate(&c, "SELECT 1; ; -- done").is_ok());
    }

    #[test]
    fn unterminated_strings_and_comments_are_refused() {
        let c = conn();
        for (sql, what) in [
            ("SELECT 'abc", "string"),
            ("SELECT \"abc", "quoted identifier"),
            ("SELECT 1 /* abc", "comment"),
            ("SELECT $$ abc", "dollar-quoted string"),
        ] {
            assert_eq!(
                validate(&c, sql).unwrap_err(),
                GuardError::Unterminated(what),
                "{sql}"
            );
        }
    }

    #[test]
    fn nested_block_comments_hide_their_content() {
        let c = conn();
        assert!(validate(&c, "/* outer /* inner ; */ still comment ; */ SELECT 1").is_ok());
    }
}
