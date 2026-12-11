import { describe, it, expect } from "vitest";
import { compareValues, inRange, inSelection, matchesSearch, parseBound, textContains } from "../filter-fns";

describe("textContains", () => {
  it("matches a case-insensitive substring", () => {
    expect(textContains("AFR123", "fr1")).toBe(true);
    expect(textContains("AFR123", "BAW")).toBe(false);
  });

  it("matches everything on an empty or blank query", () => {
    expect(textContains("AFR123", "")).toBe(true);
    expect(textContains(null, "  ")).toBe(true);
  });

  it("never matches a missing value once there is a query", () => {
    expect(textContains(null, "a")).toBe(false);
    expect(textContains(undefined, "a")).toBe(false);
  });

  it("matches numbers by their text", () => {
    expect(textContains(7700, "77")).toBe(true);
  });
});

describe("inRange", () => {
  it("is inclusive at both ends", () => {
    expect(inRange(1000, [1000, 2000])).toBe(true);
    expect(inRange(2000, [1000, 2000])).toBe(true);
    expect(inRange(2001, [1000, 2000])).toBe(false);
  });

  it("treats a missing bound as open", () => {
    expect(inRange(-500, [undefined, 0])).toBe(true);
    expect(inRange(45000, [30000, undefined])).toBe(true);
    expect(inRange(10000, [30000, undefined])).toBe(false);
  });

  it("matches everything with no bounds, missing values included", () => {
    expect(inRange(null, [undefined, undefined])).toBe(true);
    expect(inRange(undefined, undefined)).toBe(true);
  });

  it("excludes a missing value once a bound is set", () => {
    expect(inRange(null, [0, undefined])).toBe(false);
  });
});

describe("parseBound", () => {
  it("reads a number, or undefined for blank or junk", () => {
    expect(parseBound("1500")).toBe(1500);
    expect(parseBound(" -2.5 ")).toBe(-2.5);
    expect(parseBound("")).toBeUndefined();
    expect(parseBound("abc")).toBeUndefined();
  });
});

describe("matchesSearch", () => {
  it("matches when any value contains the query", () => {
    expect(matchesSearch(["AFR123", "39AC45", "1000"], "39ac")).toBe(true);
    expect(matchesSearch(["AFR123", null], "BAW")).toBe(false);
  });

  it("matches everything on an empty query", () => {
    expect(matchesSearch([null], "")).toBe(true);
  });
});

describe("compareValues", () => {
  it("compares strings with localeCompare and numbers numerically", () => {
    expect(compareValues("AAA", "BBB")).toBeLessThan(0);
    expect(compareValues(10, 9)).toBeGreaterThan(0);
    expect(compareValues(5, 5)).toBe(0);
  });
});

describe("inSelection", () => {
  it("matches everything without a selection (every choice ticked)", () => {
    expect(inSelection(3, undefined)).toBe(true);
    expect(inSelection(null, undefined)).toBe(true);
  });

  it("keeps only the selected values", () => {
    expect(inSelection(3, [3, 4])).toBe(true);
    expect(inSelection(1, [3, 4])).toBe(false);
    expect(inSelection(null, [3])).toBe(false);
    expect(inSelection("x", ["x"])).toBe(true);
  });

  it("matches nothing once every choice is unticked", () => {
    expect(inSelection(3, [])).toBe(false);
    expect(inSelection(null, [])).toBe(false);
  });
});
