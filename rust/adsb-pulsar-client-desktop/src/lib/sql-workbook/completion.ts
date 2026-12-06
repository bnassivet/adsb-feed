/**
 * The editor's completion schema (`@codemirror/lang-sql`'s `SQLNamespace`)
 * from a session's catalog (`sql_schema`).
 *
 * Every table is offered qualified (`edge.main.positions`). Tables of a `main`
 * schema are also offered by their bare name, which is how they are written:
 * in a remote session `USE edge` makes the recorder's tables the default, and
 * in a local one `main` is the app's database. When two catalogs have a
 * `main` table of one name, the first listed keeps the bare name.
 */
import type { SchemaColumn } from "@/lib/types";

export type CompletionSchema = { [name: string]: CompletionSchema | string[] };

export function completionSchema(columns: readonly SchemaColumn[]): CompletionSchema {
  const out: CompletionSchema = {};
  const bare = new Map<string, string>(); // table -> database that owns the bare name
  for (const c of columns) {
    const database = (out[c.database] ??= {}) as CompletionSchema;
    const schema = (database[c.schema] ??= {}) as CompletionSchema;
    ((schema[c.table] ??= []) as string[]).push(c.column);

    if (c.schema !== "main") continue;
    const owner = bare.get(c.table);
    if (owner === undefined && !(c.table in out)) {
      bare.set(c.table, c.database);
      out[c.table] = [c.column];
    } else if (owner === c.database) {
      (out[c.table] as string[]).push(c.column);
    }
  }
  return out;
}
