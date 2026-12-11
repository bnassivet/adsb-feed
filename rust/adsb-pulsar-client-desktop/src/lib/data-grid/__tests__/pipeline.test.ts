import { describe, it, expect } from "vitest";
import { applyPipeline, type PipelineColumn } from "../pipeline";

interface Row {
  id: string;
  name: string | null;
  n: number | null;
}

const columns: PipelineColumn<Row>[] = [
  { id: "name", value: r => r.name, filter: "text", searchable: true },
  { id: "n", value: r => r.n, filter: "range" },
  { id: "id", value: r => r.id, filter: "select" },
];

const rows: Row[] = [
  { id: "a", name: "Bravo", n: 2 },
  { id: "b", name: null, n: 1 },
  { id: "c", name: "alpha", n: null },
  { id: "d", name: "Charlie", n: 3 },
];

const ids = (out: Row[]) => out.map(r => r.id);
const run = (opts: Partial<Parameters<typeof applyPipeline<Row>>[2]> = {}) =>
  applyPipeline(rows, columns, { sorting: [], columnFilters: [], globalFilter: "", ...opts });

describe("applyPipeline", () => {
  it("filters a select column to the chosen values", () => {
    expect(ids(run({ columnFilters: [{ id: "id", value: ["a", "d"] }] }))).toEqual(["a", "d"]);
  });

  it("returns the input order with nothing to apply", () => {
    expect(ids(run())).toEqual(["a", "b", "c", "d"]);
  });

  it("sorts text with localeCompare, missing values last", () => {
    expect(ids(run({ sorting: [{ id: "name", desc: false }] }))).toEqual(["c", "a", "d", "b"]);
  });

  it("keeps missing values last when sorting descending", () => {
    expect(ids(run({ sorting: [{ id: "name", desc: true }] }))).toEqual(["d", "a", "c", "b"]);
    expect(ids(run({ sorting: [{ id: "n", desc: true }] }))).toEqual(["d", "a", "b", "c"]);
  });

  it("sorts stably, so equal values keep their order", () => {
    const same = [{ id: "x", name: "A", n: 1 }, { id: "y", name: "A", n: 1 }, { id: "z", name: "A", n: 1 }];
    expect(ids(applyPipeline(same, columns, { sorting: [{ id: "name", desc: true }], columnFilters: [], globalFilter: "" }))).toEqual(["x", "y", "z"]);
  });

  it("searches only the searchable columns", () => {
    expect(ids(run({ globalFilter: "ALP" }))).toEqual(["c"]);
    // "a" is an id, and ids are not searchable.
    expect(ids(run({ globalFilter: "d" }))).toEqual([]);
  });

  it("applies text and range column filters together", () => {
    const out = run({ columnFilters: [{ id: "name", value: "a" }, { id: "n", value: [2, undefined] }] });
    expect(ids(out)).toEqual(["a", "d"]);
  });

  it("ignores filters on unknown columns", () => {
    expect(ids(run({ columnFilters: [{ id: "nope", value: "x" }] }))).toHaveLength(4);
  });

  it("does not mutate its input", () => {
    const copy = [...rows];
    run({ sorting: [{ id: "n", desc: false }] });
    expect(rows).toEqual(copy);
  });
});
