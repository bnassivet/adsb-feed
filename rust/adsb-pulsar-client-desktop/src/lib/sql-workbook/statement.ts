/**
 * Which statement Cmd/Ctrl+Enter runs: the selection, or the statement under
 * the cursor. The engine runs one statement per job and its guard refuses
 * several (`workbook/guard.rs`), so the editor sends exactly one.
 *
 * The lexer follows the guard's: single-quoted strings ('' escapes, E'...'
 * with backslash escapes), double-quoted identifiers, `--` and nested
 * `/* *\/` comments, and `$tag$` dollar quotes. A `;` inside any of them does
 * not end a statement. Unterminated quoting runs to the end of the text.
 */

export interface StatementSpan {
  /** Trimmed, without its terminating semicolon. */
  sql: string;
  /** Offsets of `sql` in the text. */
  from: number;
  to: number;
}

/** Every statement in `text`, blank ones (whitespace or comments only) left out. */
export function splitStatements(text: string): StatementSpan[] {
  return segments(text)
    .map(([from, to]) => trimmed(text, from, to))
    .filter((s): s is StatementSpan => s !== null && hasCode(s.sql));
}

/**
 * The statement to run: the selection when `selFrom !== selTo`, otherwise the
 * one containing the cursor, or the last one before it when the cursor sits
 * after a semicolon on blank ground. `null` when there is nothing to run.
 */
export function statementAt(text: string, selFrom: number, selTo: number): StatementSpan | null {
  if (selFrom !== selTo) {
    const [from, to] = selFrom < selTo ? [selFrom, selTo] : [selTo, selFrom];
    const selected = text.slice(from, to);
    // The selection may span several statements: the guard says so then.
    const inner = splitStatements(selected);
    if (inner.length === 1) {
      return { sql: inner[0].sql, from: from + inner[0].from, to: from + inner[0].to };
    }
    const whole = trimmed(text, from, to);
    return whole && hasCode(whole.sql) ? whole : null;
  }
  const spans = segments(text);
  let index = spans.findIndex(([from, to]) => selFrom >= from && selFrom <= to);
  if (index < 0) index = spans.length - 1;
  for (let i = index; i >= 0; i--) {
    const found = trimmed(text, spans[i][0], spans[i][1]);
    if (found && hasCode(found.sql)) return found;
  }
  return null;
}

/** [from, to) of each statement, the `;` excluded; the last runs to the end. */
function segments(text: string): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  let start = 0;
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    const next = text[i + 1];
    if (c === ";") {
      out.push([start, i]);
      start = i + 1;
      i += 1;
    } else if (c === "'") {
      const escaped = isEString(text, i);
      i = skipQuoted(text, i + 1, "'", escaped);
    } else if (c === '"') {
      i = skipQuoted(text, i + 1, '"', false);
    } else if (c === "-" && next === "-") {
      const end = text.indexOf("\n", i + 2);
      i = end < 0 ? text.length : end + 1;
    } else if (c === "/" && next === "*") {
      i = skipBlockComment(text, i + 2);
    } else if (c === "$") {
      const tag = dollarTag(text, i);
      if (tag === null) {
        i += 1;
      } else {
        const end = text.indexOf(tag, i + tag.length);
        i = end < 0 ? text.length : end + tag.length;
      }
    } else {
      i += 1;
    }
  }
  out.push([start, text.length]);
  return out;
}

/** An `E'...'` string: the quote follows an E that starts a token. */
function isEString(text: string, quote: number): boolean {
  const e = text[quote - 1];
  if (e !== "E" && e !== "e") return false;
  const before = text[quote - 2];
  return before === undefined || !/[A-Za-z0-9_]/.test(before);
}

/** Index after the closing quote; a doubled quote is an escaped one. */
function skipQuoted(text: string, i: number, quote: string, backslash: boolean): number {
  while (i < text.length) {
    const c = text[i];
    if (backslash && c === "\\") {
      i += 2;
    } else if (c === quote) {
      if (text[i + 1] === quote) i += 2;
      else return i + 1;
    } else {
      i += 1;
    }
  }
  return text.length;
}

/** Index after a nested block comment opened just before `i`. */
function skipBlockComment(text: string, i: number): number {
  let depth = 1;
  while (i < text.length && depth > 0) {
    if (text[i] === "/" && text[i + 1] === "*") {
      depth += 1;
      i += 2;
    } else if (text[i] === "*" && text[i + 1] === "/") {
      depth -= 1;
      i += 2;
    } else {
      i += 1;
    }
  }
  return i;
}

/** `$tag$` or `$$` starting at `i`, or null (a `$1` parameter, say). */
function dollarTag(text: string, i: number): string | null {
  const match = /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/.exec(text.slice(i, i + 64));
  if (!match) return null;
  // Not a dollar quote when the `$` continues an identifier (`a$b$`).
  const before = text[i - 1];
  if (before !== undefined && /[A-Za-z0-9_]/.test(before)) return null;
  return match[0];
}

function trimmed(text: string, from: number, to: number): StatementSpan | null {
  const slice = text.slice(from, to);
  const lead = slice.length - slice.trimStart().length;
  const sql = slice.trim();
  if (sql === "") return null;
  return { sql, from: from + lead, to: from + lead + sql.length };
}

/** Whether a statement holds anything but comments and whitespace. */
function hasCode(sql: string): boolean {
  let i = 0;
  while (i < sql.length) {
    const c = sql[i];
    if (/\s/.test(c)) {
      i += 1;
    } else if (c === "-" && sql[i + 1] === "-") {
      const end = sql.indexOf("\n", i + 2);
      i = end < 0 ? sql.length : end + 1;
    } else if (c === "/" && sql[i + 1] === "*") {
      i = skipBlockComment(sql, i + 2);
    } else {
      return true;
    }
  }
  return false;
}
