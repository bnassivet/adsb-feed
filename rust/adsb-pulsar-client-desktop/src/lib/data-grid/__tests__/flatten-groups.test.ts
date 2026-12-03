import { describe, it, expect } from "vitest";
import { flattenGroups, type GroupInfo } from "../flatten-groups";

const groups: GroupInfo[] = [
  { id: "live", total: 3 },
  { id: "history", total: 2 },
  { id: "imported", total: 0 },
];

function entry(groupId: string, key: string) {
  return { groupId, key, item: key };
}

describe("flattenGroups", () => {
  it("puts each group's header before its rows, in group order", () => {
    // Entries arrive sorted across groups; grouping must keep that order within a group.
    const entries = [entry("history", "h2"), entry("live", "b"), entry("live", "a"), entry("history", "h1")];
    const { rows } = flattenGroups(groups, entries, new Set());
    expect(rows.map(r => (r.kind === "group" ? `#${r.id}` : r.key))).toEqual(["#live", "b", "a", "#history", "h2", "h1"]);
  });

  it("drops a group that has no rows at all", () => {
    const { rows } = flattenGroups(groups, [entry("live", "a")], new Set());
    expect(rows.some(r => r.kind === "group" && r.id === "imported")).toBe(false);
  });

  it("keeps the header of a group its filter emptied, with the counts", () => {
    const { rows } = flattenGroups(groups, [entry("live", "a")], new Set());
    const history = rows.find(r => r.kind === "group" && r.id === "history");
    expect(history).toMatchObject({ kind: "group", shown: 0, total: 2 });
  });

  it("hides the rows of a collapsed group but keeps them in the order", () => {
    const entries = [entry("live", "a"), entry("history", "h1")];
    const { rows, order } = flattenGroups(groups, entries, new Set(["live"]));
    expect(rows.map(r => (r.kind === "group" ? `#${r.id}` : r.key))).toEqual(["#live", "#history", "h1"]);
    // Shift-range selection spans collapsed groups too, as it always has.
    expect(order).toEqual(["a", "h1"]);
  });

  it("returns the shown keys in display order", () => {
    const entries = [entry("history", "h1"), entry("live", "a")];
    expect(flattenGroups(groups, entries, new Set()).order).toEqual(["a", "h1"]);
  });
});
