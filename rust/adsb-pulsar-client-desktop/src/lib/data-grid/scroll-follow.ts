/**
 * Edge-follow scrolling for a DataGrid whose rows stream in (DESIGN.md → Track Table
 * (DataGrid) → Follow mode). Scrolled to the top or the bottom, the grid follows that
 * edge as rows arrive; anywhere else it holds the rows on screen still. Edges, not
 * "newest", so it works whatever the sort.
 */

export type Edge = "top" | "bottom";

/** Pixels from an edge still counted as at it: scroll positions can be fractional. */
const TOLERANCE = 2;

/** Which edge the view is at, or null when between them. Content that fits is at the top. */
export function edgeOf(scrollTop: number, contentHeight: number, clientHeight: number, tol = TOLERANCE): Edge | null {
  if (scrollTop <= tol) return "top";
  if (scrollTop >= contentHeight - clientHeight - tol) return "bottom";
  return null;
}

export interface Anchor {
  key: string;
  /** The row's top minus the scroll position when it was recorded. */
  offset: number;
}

/**
 * The row the view is held on: the first one with a key (not a group header) still
 * showing at `scrollTop`. `tops`/`heights` are in the same coordinates as `scrollTop`.
 */
export function anchorAt(
  keys: readonly (string | null)[],
  tops: readonly number[],
  heights: readonly number[],
  scrollTop: number,
): Anchor | null {
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    if (key !== null && tops[i] + heights[i] > scrollTop) return { key, offset: tops[i] - scrollTop };
  }
  return null;
}

/**
 * Where to scroll after the rows changed. `anchorTop` is the held row's new top, null
 * when it is gone (dropped by a cap, filtered out): the view then stays where it is.
 */
export function restoreScrollTop({
  stuck,
  anchorTop,
  anchorOffset,
  maxScrollTop,
  current,
}: {
  stuck: Edge | null;
  anchorTop: number | null;
  anchorOffset: number;
  maxScrollTop: number;
  current: number;
}): number {
  const max = Math.max(0, maxScrollTop);
  if (stuck === "top") return 0;
  if (stuck === "bottom") return max;
  if (anchorTop === null) return current;
  return Math.min(max, Math.max(0, anchorTop - anchorOffset));
}

/** How many of `order`'s keys were not there when the hold began. */
export function countNew(order: readonly string[], seenAtHold: ReadonlySet<string>): number {
  let n = 0;
  for (const key of order) if (!seenAtHold.has(key)) n++;
  return n;
}
