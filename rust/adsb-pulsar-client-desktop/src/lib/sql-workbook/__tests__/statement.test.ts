import { describe, it, expect } from "vitest";
import { statementAt, splitStatements } from "../statement";

/** The statement statementAt picks with the cursor at the `|` in `text`. */
function at(textWithCursor: string): string | null {
  const cursor = textWithCursor.indexOf("|");
  const text = textWithCursor.replace("|", "");
  return statementAt(text, cursor, cursor)?.sql ?? null;
}

describe("statementAt", () => {
  it("takes the whole text when it is one statement", () => {
    expect(at("SELECT 1|")).toBe("SELECT 1");
    expect(at("  SELECT |1  \n")).toBe("SELECT 1");
  });

  it("takes the statement under the cursor", () => {
    const text = "SELECT 1;\nSELECT |2;\nSELECT 3;";
    expect(at(text)).toBe("SELECT 2");
    expect(at("SELECT 1;\nSELECT 2;\nSELECT| 3")).toBe("SELECT 3");
  });

  it("takes the statement just finished when the cursor is after its semicolon", () => {
    expect(at("SELECT 1;|")).toBe("SELECT 1");
    expect(at("SELECT 1;\nSELECT 2;\n\n|")).toBe("SELECT 2");
  });

  it("does not split on semicolons inside strings, identifiers or comments", () => {
    const cases = [
      "SELECT 'a;b' AS x",
      'SELECT 1 AS "a;b"',
      "SELECT 1 -- a;b\n+ 1",
      "SELECT /* a; /* nested; */ still; */ 1",
      "SELECT $$a;b$$ AS x",
      "SELECT $tag$a;$$;b$tag$ AS x",
      "SELECT E'it\\'s;here' AS x",
      "SELECT 'it''s;here' AS x",
    ];
    for (const sql of cases) {
      expect(splitStatements(`${sql};SELECT 2`).map((s) => s.sql)).toEqual([sql, "SELECT 2"]);
    }
  });

  it("runs the selection when there is one, without its semicolon", () => {
    const text = "SELECT 1; SELECT 2;";
    const from = text.indexOf("SELECT 2");
    expect(statementAt(text, from, text.length)?.sql).toBe("SELECT 2");
  });

  it("finds nothing to run in blank text or comments only", () => {
    expect(at("|")).toBeNull();
    expect(at("  \n|  ")).toBeNull();
    expect(at("-- just a note|")).toBeNull();
    expect(at("/* a */ |")).toBeNull();
  });

  it("reports where the statement is, for marking it in the editor", () => {
    const text = "SELECT 1;\n  SELECT 2  ;";
    const found = statementAt(text, text.indexOf("2"), text.indexOf("2"));
    expect(found).toEqual({ sql: "SELECT 2", from: text.indexOf("SELECT 2"), to: text.indexOf("2") + 1 });
  });

  it("keeps an unterminated string to the end rather than splitting it", () => {
    expect(splitStatements("SELECT 'a;b").map((s) => s.sql)).toEqual(["SELECT 'a;b"]);
  });
});
