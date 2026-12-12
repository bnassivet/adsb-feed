import { describe, expect, it } from "vitest";
import { flagFor, opacityFor, withFlag, withOpacity, type ThemeOpacity, type ThemeSetting } from "../theme-settings";

const DEFAULTS: ThemeOpacity = { dark: 1, light: 0.6 };

describe("opacityFor", () => {
  it("reads the value of the given theme", () => {
    const stored: ThemeOpacity = { dark: 0.3, light: 0.8 };
    expect(opacityFor(stored, "dark", DEFAULTS)).toBe(0.3);
    expect(opacityFor(stored, "light", DEFAULTS)).toBe(0.8);
  });

  it("falls back to the theme's default when nothing usable is stored for it", () => {
    expect(opacityFor({ dark: 0.3 } as unknown as ThemeOpacity, "light", DEFAULTS)).toBe(0.6);
    expect(opacityFor(null, "dark", DEFAULTS)).toBe(1);
    expect(opacityFor("x", "dark", DEFAULTS)).toBe(1);
    expect(opacityFor({ dark: "0.3", light: Number.NaN }, "dark", DEFAULTS)).toBe(1);
    expect(opacityFor({ dark: 0.3, light: Number.NaN }, "light", DEFAULTS)).toBe(0.6);
  });

  it("reads a single stored number as the value of both themes", () => {
    // The first version of the sliders stored one number for both maps.
    expect(opacityFor(0.4, "dark", DEFAULTS)).toBe(0.4);
    expect(opacityFor(0.4, "light", DEFAULTS)).toBe(0.4);
  });

  it("clamps to 0..1", () => {
    expect(opacityFor({ dark: 1.5, light: -1 }, "dark", DEFAULTS)).toBe(1);
    expect(opacityFor({ dark: 1.5, light: -1 }, "light", DEFAULTS)).toBe(0);
  });
});

describe("withOpacity", () => {
  it("changes only the given theme", () => {
    expect(withOpacity({ dark: 0.3, light: 0.8 }, "light", 0.5, DEFAULTS)).toEqual({ dark: 0.3, light: 0.5 });
  });

  it("keeps the other theme's default when nothing was stored", () => {
    expect(withOpacity(null, "dark", 0.2, DEFAULTS)).toEqual({ dark: 0.2, light: 0.6 });
  });

  it("keeps a single stored number for the other theme", () => {
    expect(withOpacity(0.4, "dark", 0.9, DEFAULTS)).toEqual({ dark: 0.9, light: 0.4 });
  });
});

const OFF: ThemeSetting<boolean> = { dark: false, light: false };

describe("flagFor", () => {
  it("reads the switch of the given theme", () => {
    expect(flagFor({ dark: true, light: false }, "dark", OFF)).toBe(true);
    expect(flagFor({ dark: true, light: false }, "light", OFF)).toBe(false);
  });

  it("reads a single stored boolean as the switch of both themes", () => {
    // Before switches were per theme, one boolean served both maps.
    expect(flagFor(true, "dark", OFF)).toBe(true);
    expect(flagFor(true, "light", OFF)).toBe(true);
  });

  it("falls back to the theme's default for anything not a boolean", () => {
    expect(flagFor(null, "light", { dark: false, light: true })).toBe(true);
    expect(flagFor({ dark: "yes" }, "dark", OFF)).toBe(false);
    expect(flagFor(1, "dark", OFF)).toBe(false);
  });
});

describe("withFlag", () => {
  it("switches only the given theme", () => {
    expect(withFlag({ dark: true, light: false }, "light", true, OFF)).toEqual({ dark: true, light: true });
  });

  it("keeps a single stored boolean for the other theme", () => {
    expect(withFlag(true, "dark", false, OFF)).toEqual({ dark: false, light: true });
  });
});
