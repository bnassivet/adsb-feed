/**
 * Every dot set (live, history, DB History, imported) as deck.gl layers, for
 * the map. Engine-free: the map asks it for layers and for what a pick hit.
 *
 * - **Each set is drawn as chunks** (`deck-dot-chunks.ts`): frozen chunks keep
 *   their `data` identity, so deck.gl uploads them once; a flush rebuilds only
 *   the hot chunk of new points.
 * - **Selection** is a small extra layer per set, holding only the selected
 *   tracks, drawn bigger and more opaque above that set. Selecting a track
 *   doesn't touch the big buffers.
 */
import type { Layer, LayerProps } from "@deck.gl/core";
import { ScatterplotLayer } from "@deck.gl/layers";
import type { MapTheme } from "./colors";
import { buildDotBuffers, locateDot, type DotBuffers, type LocatedDot } from "./deck-dots";
import { updateDotChunks, type DotChunks } from "./deck-dot-chunks";
import type { DotSetType } from "./dot-tooltip";
import type { AircraftTrack, AltitudeColorMode } from "./types";

export interface DotSet {
  type: DotSetType;
  tracks: AircraftTrack[];
  colorMode: AltitudeColorMode;
}

export interface LegSetInputs {
  historyTracks: AircraftTrack[];
  dbHistoryTracks: AircraftTrack[];
  importedTracks: AircraftTrack[];
  tracks: AircraftTrack[];
  showPositions: boolean;
  historyColorMode: AltitudeColorMode;
  liveColorMode: AltitudeColorMode;
}

export interface DotSetInputs extends LegSetInputs {
  trajectoryStyle: "line" | "dots";
}

/** The dot sets the map draws, bottom to top. None in line style. */
export function dotSets(i: DotSetInputs): DotSet[] {
  return i.trajectoryStyle === "dots" ? legSets(i) : [];
}

/**
 * The sets a tilted map hangs legs from (`map-gl/layers/legs.ts`): the dot
 * sets, whatever the trajectory style, so line tracks get legs too.
 */
export function legSets(i: LegSetInputs): DotSet[] {
  const sets: DotSet[] = [
    { type: "history", tracks: i.historyTracks, colorMode: i.historyColorMode },
    { type: "dbHistory", tracks: i.dbHistoryTracks, colorMode: "plot" },
    { type: "imported", tracks: i.importedTracks, colorMode: "plot" },
    { type: "live", tracks: i.showPositions ? i.tracks : [], colorMode: i.liveColorMode },
  ];
  return sets.filter((s) => s.tracks.length > 0);
}

/** Radius (px) and opacity per set. */
export const DOT_STYLE: Record<DotSetType, { radius: number; alpha: number }> = {
  history: { radius: 2, alpha: 0.2 },
  imported: { radius: 2.5, alpha: 0.35 },
  dbHistory: { radius: 2.5, alpha: 0.4 },
  live: { radius: 3, alpha: 0.6 },
};
export const SELECTED_ALPHA = 0.9;
export const SELECTED_EXTRA_RADIUS = 2;

type DeckData = {
  length: number;
  attributes: Record<string, { value: Float32Array | Uint8Array; size: number; normalized?: boolean }>;
};

export interface DotBuildOptions {
  /** Applied to every dot layer: the MapLibre map's pitch-dependent altitude scale. */
  modelMatrix?: NonNullable<LayerProps["modelMatrix"]>;
}

export interface DotPick {
  type: DotSetType;
  dot: LocatedDot;
}

const sameKey = (a: readonly unknown[], b: readonly unknown[]) => a.length === b.length && a.every((v, i) => v === b[i]);

export class DotLayerBuilder {
  private readonly withAltitude: boolean;
  private readonly billboard: boolean;
  private readonly chunks = new Map<DotSetType, DotChunks>();
  private readonly selectedCache = new Map<string, { key: readonly unknown[]; buf: DotBuffers }>();
  /** Stable identity per buffer: deck.gl re-uploads attributes only when `data` changes. */
  private readonly data = new WeakMap<DotBuffers, DeckData>();
  /** Layer id -> what it draws, for picking. */
  private readonly pickables = new Map<string, { type: DotSetType; buf: DotBuffers }>();

  constructor({ withAltitude = false, billboard = false }: { withAltitude?: boolean; billboard?: boolean } = {}) {
    this.withAltitude = withAltitude;
    // Facing the camera, a dot stays a disc on a tilted map instead of an
    // ellipse lying on the ground.
    this.billboard = billboard;
  }

  build(sets: readonly DotSet[], selected: ReadonlySet<string>, theme: MapTheme, opts: DotBuildOptions = {}): Layer[] {
    const layers: Layer[] = [];
    const shownTypes = new Set<DotSetType>();
    const liveSelected = new Set<string>();
    this.pickables.clear();

    const add = (id: string, type: DotSetType, buf: DotBuffers, radius: number) => {
      if (buf.length === 0) return;
      this.pickables.set(id, { type, buf });
      layers.push(
        new ScatterplotLayer({
          id,
          data: this.dataFor(buf),
          radiusUnits: "pixels",
          getRadius: radius,
          stroked: false,
          pickable: true,
          billboard: this.billboard,
          ...(opts.modelMatrix && { modelMatrix: opts.modelMatrix }),
        }),
      );
    };
    for (const { type, tracks, colorMode } of sets) {
      const { radius, alpha } = DOT_STYLE[type];
      shownTypes.add(type);
      const chunks = updateDotChunks(this.chunks.get(type) ?? null, tracks, {
        colorMode,
        theme,
        alpha,
        withAltitude: this.withAltitude,
      });
      this.chunks.set(type, chunks);
      const selId = `${type}-selected`;
      liveSelected.add(selId);
      const key = [tracks, colorMode, theme, selected];
      let sel = this.selectedCache.get(selId);
      if (!sel || !sameKey(sel.key, key)) {
        sel = {
          key,
          buf: buildDotBuffers(tracks, {
            colorMode,
            theme,
            alpha: SELECTED_ALPHA,
            only: selected,
            withAltitude: this.withAltitude,
          }),
        };
        this.selectedCache.set(selId, sel);
      }

      chunks.frozen.forEach((buf, i) => add(`${type}-c${i}`, type, buf, radius));
      add(`${type}-hot`, type, chunks.hot, radius);
      add(selId, type, sel.buf, radius + SELECTED_EXTRA_RADIUS);
    }
    // Drop buffers of sets no longer shown, so their memory can go.
    for (const id of this.selectedCache.keys()) if (!liveSelected.has(id)) this.selectedCache.delete(id);
    for (const type of this.chunks.keys()) if (!shownTypes.has(type)) this.chunks.delete(type);
    return layers;
  }

  /** What a deck.gl pick on `layerId` at `index` hit, or null if not a dot layer. */
  pick(layerId: string, index: number): DotPick | null {
    const owner = this.pickables.get(layerId);
    const dot = owner ? locateDot(owner.buf, index) : null;
    return owner && dot ? { type: owner.type, dot } : null;
  }

  private dataFor(buf: DotBuffers): DeckData {
    let d = this.data.get(buf);
    if (!d) {
      d = {
        length: buf.length,
        attributes: {
          getPosition: { value: buf.positions, size: buf.size },
          getFillColor: { value: buf.colors, size: 4, normalized: true },
        },
      };
      this.data.set(buf, d);
    }
    return d;
  }
}
