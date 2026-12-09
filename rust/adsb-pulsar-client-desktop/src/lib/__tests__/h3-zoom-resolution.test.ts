import { describe, expect, it } from "vitest";
import {
  DEFAULT_RESOLUTION_TABLE,
  H3_APP_ZOOM_MAX,
  H3_APP_ZOOM_MIN,
  formatH3EdgeLength,
  isDefaultResolutionTable,
  normalizeResolutionTable,
  resolutionForZoom,
  withResolution,
} from "../h3-zoom-resolution";
import { zoomToH3Resolution } from "../types";

describe("DEFAULT_RESOLUTION_TABLE", () => {
  it("has one entry per app zoom level", () => {
    expect(DEFAULT_RESOLUTION_TABLE).toHaveLength(H3_APP_ZOOM_MAX - H3_APP_ZOOM_MIN + 1);
  });

  it("reproduces the built-in rule at every zoom", () => {
    for (let z = H3_APP_ZOOM_MIN; z <= H3_APP_ZOOM_MAX; z++) {
      expect(resolutionForZoom(DEFAULT_RESOLUTION_TABLE, z)).toBe(zoomToH3Resolution(z));
    }
  });
});

describe("resolutionForZoom", () => {
  const table = DEFAULT_RESOLUTION_TABLE.map((_, i) => i % 16);

  it("reads the entry of the rounded zoom", () => {
    expect(resolutionForZoom(table, 4)).toBe(3);
    expect(resolutionForZoom(table, 4.4)).toBe(3);
    expect(resolutionForZoom(table, 4.6)).toBe(4);
  });

  it("clamps zooms outside the table to its ends", () => {
    expect(resolutionForZoom(table, -3)).toBe(table[0]);
    expect(resolutionForZoom(table, 99)).toBe(table[table.length - 1]);
  });
});

describe("normalizeResolutionTable", () => {
  it("turns anything that is not an array into the defaults", () => {
    expect(normalizeResolutionTable(null)).toEqual(DEFAULT_RESOLUTION_TABLE);
    expect(normalizeResolutionTable("7")).toEqual(DEFAULT_RESOLUTION_TABLE);
    expect(normalizeResolutionTable({ 3: 5 })).toEqual(DEFAULT_RESOLUTION_TABLE);
  });

  it("replaces invalid entries with their default, and keeps valid ones", () => {
    const raw: unknown[] = [...DEFAULT_RESOLUTION_TABLE];
    raw[0] = "x";
    raw[1] = null;
    raw[2] = 9;
    const t = normalizeResolutionTable(raw);
    expect(t[0]).toBe(DEFAULT_RESOLUTION_TABLE[0]);
    expect(t[1]).toBe(DEFAULT_RESOLUTION_TABLE[1]);
    expect(t[2]).toBe(9);
  });

  it("rounds and clamps resolutions to H3's 0-15", () => {
    const t = normalizeResolutionTable([-2, 22, 6.6]);
    expect(t.slice(0, 3)).toEqual([0, 15, 7]);
  });

  it("pads a short table with defaults and drops extra entries", () => {
    const t = normalizeResolutionTable([5]);
    expect(t).toHaveLength(DEFAULT_RESOLUTION_TABLE.length);
    expect(t[0]).toBe(5);
    expect(t.slice(1)).toEqual(DEFAULT_RESOLUTION_TABLE.slice(1));
    expect(normalizeResolutionTable([...DEFAULT_RESOLUTION_TABLE, 4, 4])).toHaveLength(DEFAULT_RESOLUTION_TABLE.length);
  });
});

describe("withResolution", () => {
  it("returns a new table with one zoom changed", () => {
    const t = withResolution(DEFAULT_RESOLUTION_TABLE, 10, 9);
    expect(resolutionForZoom(t, 10)).toBe(9);
    expect(resolutionForZoom(DEFAULT_RESOLUTION_TABLE, 10)).toBe(7);
    expect(t.filter((r, i) => r !== DEFAULT_RESOLUTION_TABLE[i])).toHaveLength(1);
  });

  it("ignores zooms outside the table and clamps the resolution", () => {
    expect(withResolution(DEFAULT_RESOLUTION_TABLE, 0, 9)).toEqual(DEFAULT_RESOLUTION_TABLE);
    expect(resolutionForZoom(withResolution(DEFAULT_RESOLUTION_TABLE, 10, 40), 10)).toBe(15);
  });
});

describe("isDefaultResolutionTable", () => {
  it("tells a customised table from the defaults", () => {
    expect(isDefaultResolutionTable([...DEFAULT_RESOLUTION_TABLE])).toBe(true);
    expect(isDefaultResolutionTable(withResolution(DEFAULT_RESOLUTION_TABLE, 10, 9))).toBe(false);
  });
});

describe("formatH3EdgeLength", () => {
  it("shows kilometres for large cells and metres for small ones", () => {
    expect(formatH3EdgeLength(7)).toBe("1.4 km");
    expect(formatH3EdgeLength(3)).toBe("69 km");
    expect(formatH3EdgeLength(8)).toBe("531 m");
    expect(formatH3EdgeLength(15)).toBe("0.6 m");
  });
});
