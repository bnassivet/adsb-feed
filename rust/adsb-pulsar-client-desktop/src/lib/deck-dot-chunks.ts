/**
 * Chunked dot buffers: trails redrawn without re-uploading them.
 *
 * Live and history trails only grow at the end, and a point never changes once
 * appended. Yet the tracks list is a new array every flush, so a buffer cached
 * on its identity was rebuilt -- every point of every trail, twice a second --
 * and deck.gl re-uploaded all of it: +39 ms a flush at 2.5M points
 * (docs/LOAD_TEST.md, `npm run bench:trails`).
 *
 * Here a set is drawn as frozen chunks plus one hot chunk. A frozen chunk holds,
 * per track, a range of position indices; it is built once and keeps its
 * identity, so deck.gl uploads it once. Each update rebuilds only the hot chunk
 * -- the points since the last freeze -- and freezes it past `freezeAt` points,
 * so the per-flush cost stays bounded whatever the trails hold.
 *
 * What would make a frozen chunk wrong resets the set to one rebuild: a track
 * gone from the list (TTL expiry, a filter), a trail trimmed at its start (the
 * position cap), different colours. All rare next to a flush.
 */
import type { MapTheme } from "./colors";
import { buildDotBuffers, type DotBuffers } from "./deck-dots";
import { isColumnar, type AircraftTrack, type AltitudeColorMode } from "./types";

/** Points a hot chunk may reach before it is frozen. */
export const FREEZE_POINTS = 100_000;

export interface ChunkOptions {
  colorMode: AltitudeColorMode;
  theme: MapTheme;
  alpha: number;
  /** See `DotBufferOptions.withAltitude`. */
  withAltitude?: boolean;
}

export interface DotChunks {
  /** Built once, never modified: their identity is what spares a re-upload. */
  frozen: readonly DotBuffers[];
  /** The points since the last freeze, rebuilt on every update. */
  hot: DotBuffers;
  /** True when this update threw the frozen chunks away and started over. */
  reset: boolean;
  /** Bookkeeping for the next update; not for drawing. */
  readonly state: ChunkState;
}

interface ChunkState {
  opts: ChunkOptions;
  list: readonly AircraftTrack[];
  /** Per track: positions below this index are in frozen chunks. */
  frozenUpTo: Map<AircraftTrack, number>;
  /** Per track: its first point when frozen. A different one means the
   *  trail was trimmed at its start and the frozen indices are stale. */
  head: Map<AircraftTrack, unknown>;
}

/** Identity of a trail's start: the first tuple, or the columnar store itself
 *  (columnar positions are replaced, never mutated). */
const headOf = (t: AircraftTrack): unknown => (isColumnar(t.positions) ? t.positions : t.positions[0]);

const sameOpts = (a: ChunkOptions, b: ChunkOptions) =>
  a.colorMode === b.colorMode && a.theme === b.theme && a.alpha === b.alpha && !!a.withAltitude === !!b.withAltitude;

function stillValid(prev: DotChunks, tracks: readonly AircraftTrack[], opts: ChunkOptions): boolean {
  const { opts: o, frozenUpTo, head } = prev.state;
  if (!sameOpts(o, opts)) return false;
  if (frozenUpTo.size === 0) return true;
  const present = new Set(tracks);
  for (const [t, upTo] of frozenUpTo) {
    if (!present.has(t) || head.get(t) !== headOf(t) || t.positions.length < upTo) return false;
  }
  return true;
}

export function updateDotChunks(
  prev: DotChunks | null,
  tracks: readonly AircraftTrack[],
  opts: ChunkOptions,
  freezeAt: number = FREEZE_POINTS,
): DotChunks {
  if (prev && prev.state.list === tracks && sameOpts(prev.state.opts, opts)) return prev;
  const keep = prev !== null && stillValid(prev, tracks, opts);
  const frozen = keep ? [...prev.frozen] : [];
  const frozenUpTo = keep ? prev.state.frozenUpTo : new Map<AircraftTrack, number>();
  const head = keep ? prev.state.head : new Map<AircraftTrack, unknown>();

  let hot = buildDotBuffers(tracks, { ...opts, from: (t) => frozenUpTo.get(t) ?? 0 });
  if (hot.length >= freezeAt) {
    frozen.push(hot);
    for (const t of hot.tracks) {
      frozenUpTo.set(t, t.positions.length);
      head.set(t, headOf(t));
    }
    hot = buildDotBuffers([], opts);
  }
  return { frozen, hot, reset: prev !== null && !keep, state: { opts, list: tracks, frozenUpTo, head } };
}
