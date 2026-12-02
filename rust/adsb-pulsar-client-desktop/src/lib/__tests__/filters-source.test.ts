import { describe, expect, it } from "vitest";
import { clearFilters, DEFAULT_FILTERS, hasActiveFilters } from "../types";

describe("source filter in clearFilters / hasActiveFilters", () => {
  it("defaults to All with filters applied to OpenSky", () => {
    expect(DEFAULT_FILTERS.source).toBe("all");
    expect(DEFAULT_FILTERS.includeOpenSkyInFilter).toBe(true);
  });

  it("a source other than All is an active filter, and clearing resets it", () => {
    const f = { ...DEFAULT_FILTERS, source: "opensky" as const };
    expect(hasActiveFilters(f)).toBe(true);
    expect(clearFilters(f).source).toBe("all");
  });

  it("'apply filters to OpenSky' is a preference: kept by clearing, not a filter", () => {
    const f = { ...DEFAULT_FILTERS, includeOpenSkyInFilter: false };
    expect(hasActiveFilters(f)).toBe(false);
    expect(clearFilters(f).includeOpenSkyInFilter).toBe(false);
  });
});
