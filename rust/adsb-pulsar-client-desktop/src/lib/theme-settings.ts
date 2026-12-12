import type { MapTheme } from "@/lib/colors";

/**
 * A setting kept per map theme: a layer that suits the dark map may need
 * another strength, or not be wanted at all, on the light one.
 */
export type ThemeSetting<T> = Record<MapTheme, T>;
/** One opacity per map theme, 0 to 1. */
export type ThemeOpacity = ThemeSetting<number>;

const otherTheme = (theme: MapTheme): MapTheme => (theme === "dark" ? "light" : "dark");

/**
 * The value stored for `theme`, from a value read back from local storage.
 * A bare value is the format before settings were per theme, and applies to
 * both; anything `accept` refuses falls back to the theme's default.
 */
function settingFor<T>(stored: unknown, theme: MapTheme, defaults: ThemeSetting<T>, accept: (v: unknown) => v is T): T {
  if (accept(stored)) return stored;
  if (stored && typeof stored === "object") {
    const v = (stored as Record<string, unknown>)[theme];
    if (accept(v)) return v;
  }
  return defaults[theme];
}

/** `stored` with `theme`'s value set, the other theme's kept as it reads now. */
function withSetting<T>(
  stored: unknown,
  theme: MapTheme,
  value: T,
  defaults: ThemeSetting<T>,
  accept: (v: unknown) => v is T,
): ThemeSetting<T> {
  const other = otherTheme(theme);
  return { [theme]: value, [other]: settingFor(stored, other, defaults, accept) } as ThemeSetting<T>;
}

const isOpacity = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const clamp = (v: number) => Math.min(1, Math.max(0, v));

export function opacityFor(stored: unknown, theme: MapTheme, defaults: ThemeOpacity): number {
  return clamp(settingFor(stored, theme, defaults, isOpacity));
}

export function withOpacity(stored: unknown, theme: MapTheme, value: number, defaults: ThemeOpacity): ThemeOpacity {
  const next = withSetting(stored, theme, clamp(value), defaults, isOpacity);
  return { dark: clamp(next.dark), light: clamp(next.light) };
}

const isFlag = (v: unknown): v is boolean => typeof v === "boolean";

/** Whether a layer is switched on for `theme`. */
export function flagFor(stored: unknown, theme: MapTheme, defaults: ThemeSetting<boolean>): boolean {
  return settingFor(stored, theme, defaults, isFlag);
}

export function withFlag(stored: unknown, theme: MapTheme, value: boolean, defaults: ThemeSetting<boolean>): ThemeSetting<boolean> {
  return withSetting(stored, theme, value, defaults, isFlag);
}
