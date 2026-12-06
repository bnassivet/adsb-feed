import { describe, it, expect } from "vitest";
import { completionSchema } from "../completion";
import type { SchemaColumn } from "@/lib/types";

const col = (database: string, schema: string, table: string, column: string): SchemaColumn => ({
  database,
  schema,
  table,
  column,
  data_type: "VARCHAR",
});

describe("completionSchema", () => {
  it("offers the tables of a main schema unqualified, and every table qualified", () => {
    const schema = completionSchema([
      col("edge", "main", "positions", "hex_ident"),
      col("edge", "main", "positions", "altitude"),
      col("edge", "main", "flights", "callsign"),
      col("memory", "main", "notes", "text"),
      col("edge", "archive", "positions_2025", "hex_ident"),
    ]);
    expect(schema.positions).toEqual(["hex_ident", "altitude"]);
    expect(schema.flights).toEqual(["callsign"]);
    expect(schema.notes).toEqual(["text"]);
    expect(schema).not.toHaveProperty("positions_2025");
    expect(schema.edge).toEqual({
      main: { positions: ["hex_ident", "altitude"], flights: ["callsign"] },
      archive: { positions_2025: ["hex_ident"] },
    });
  });

  it("gives the first catalog the unqualified name when two share one", () => {
    const schema = completionSchema([
      col("edge", "main", "positions", "a"),
      col("memory", "main", "positions", "b"),
    ]);
    expect(schema.positions).toEqual(["a"]);
  });

  it("is empty without columns", () => {
    expect(completionSchema([])).toEqual({});
  });
});
