"use client";
/**
 * Every dot set on the map (live, history, DB History, imported), drawn on the
 * GPU by one deck.gl overlay. Replaces the old `DotsLayer`, which created one
 * `L.CircleMarker` per point and rebuilt them all on every pan or zoom
 * (docs/MAP_BENCH.md: 0.3 s freezes at 200k points, 1.8 s at 1M).
 *
 * - **One `Deck`, one WebGL context**, in its own pane at z-index 450: above
 *   Leaflet's vector canvas (density, range lines, polylines) and below the
 *   aircraft icons (markerPane, 600).
 * - **Each set is drawn as chunks** (`lib/deck-dot-chunks.ts`): frozen chunks
 *   keep their `data` identity, so deck.gl uploads them once; a flush rebuilds
 *   only the hot chunk of new points. Trails only grow at the end, yet the
 *   tracks list is new every flush, so caching on its identity rebuilt and
 *   re-uploaded every trail point twice a second (+39 ms a flush at 2.5M).
 * - **Selection** is a small extra layer per set, holding only the selected
 *   tracks and drawn bigger and more opaque above that set. Selecting a track
 *   doesn't touch the big buffers.
 * - **Hover** runs `pickObject` on the map's own `mousemove`. The deck canvas
 *   has `pointer-events: none`, so dragging, clicks and the context menu stay
 *   Leaflet's.
 */
import { useEffect, useRef } from "react";
import L from "leaflet";
import { useMap } from "react-leaflet";
import type { Layer } from "@deck.gl/core";
import { ScatterplotLayer } from "@deck.gl/layers";
import { DeckLayer } from "@/lib/deck-leaflet/leaflet-layer";
import { buildDotBuffers, locateDot, type DotBuffers } from "@/lib/deck-dots";
import { updateDotChunks, type DotChunks } from "@/lib/deck-dot-chunks";
import { dotTooltipHtml, type DotSetType } from "@/lib/dot-tooltip";
import { isBareMapTarget } from "@/lib/map-hover-target";
import { DotTooltipArbiter } from "@/lib/tooltip-arbiter";
import type { MapTheme } from "@/lib/colors";
import type { AircraftTrack, AltitudeColorMode } from "@/lib/types";

export interface DotSet {
  type: DotSetType;
  tracks: AircraftTrack[];
  colorMode: AltitudeColorMode;
}

/** Radius (px) and opacity per set, unchanged from `DotsLayer`. */
const STYLE: Record<DotSetType, { radius: number; alpha: number }> = {
  history: { radius: 2, alpha: 0.2 },
  imported: { radius: 2.5, alpha: 0.35 },
  dbHistory: { radius: 2.5, alpha: 0.4 },
  live: { radius: 3, alpha: 0.6 },
};
const SELECTED_ALPHA = 0.9;
const SELECTED_EXTRA_RADIUS = 2;
const PANE = "deckDots";
const PICK_RADIUS_PX = 3;

interface Cached {
  key: readonly unknown[];
  buf: DotBuffers;
  /** Stable identity: deck.gl re-uploads attributes only when `data` changes. */
  data: { length: number; attributes: Record<string, { value: Float32Array | Uint8Array; size: number; normalized?: boolean }> };
}

function sameKey(a: readonly unknown[], b: readonly unknown[]) {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

type DeckData = Cached["data"];

/** deck.gl's input for a buffer, made once per buffer so its identity is stable. */
function dataFor(memo: WeakMap<DotBuffers, DeckData>, buf: DotBuffers): DeckData {
  let d = memo.get(buf);
  if (!d) {
    d = {
      length: buf.length,
      attributes: {
        getPosition: { value: buf.positions, size: 2 },
        getFillColor: { value: buf.colors, size: 4, normalized: true },
      },
    };
    memo.set(buf, d);
  }
  return d;
}

function cached(cache: Map<string, Cached>, id: string, key: readonly unknown[], build: () => DotBuffers): Cached {
  const hit = cache.get(id);
  if (hit && sameKey(hit.key, key)) return hit;
  const buf = build();
  const entry: Cached = {
    key,
    buf,
    data: {
      length: buf.length,
      attributes: {
        getPosition: { value: buf.positions, size: 2 },
        getFillColor: { value: buf.colors, size: 4, normalized: true },
      },
    },
  };
  cache.set(id, entry);
  return entry;
}

export function DeckDotsOverlay({ sets, selected, theme }: { sets: DotSet[]; selected: Set<string>; theme: MapTheme }) {
  const map = useMap();
  const deckRef = useRef<DeckLayer | null>(null);
  const cacheRef = useRef(new Map<string, Cached>());
  const chunksRef = useRef(new Map<DotSetType, DotChunks>());
  const dataRef = useRef(new WeakMap<DotBuffers, DeckData>());
  /** Layer id → what it draws, for hover lookup. */
  const pickables = useRef(new Map<string, { type: DotSetType; buf: DotBuffers }>());

  // The overlay, its pane, and hover picking: once per map.
  useEffect(() => {
    const pane = map.getPane(PANE) ?? map.createPane(PANE);
    pane.style.zIndex = "450";
    pane.style.pointerEvents = "none";
    const deck = new DeckLayer({ layers: [], style: { pointerEvents: "none" } }, { pane: PANE });
    map.addLayer(deck);
    deckRef.current = deck;

    const tooltip = L.tooltip({ direction: "auto", opacity: 0.9 });
    let shown: string | null = null;
    let moving = false;
    let frame = 0;
    let last: L.Point | null = null;
    // A hovered dot outranks a density hex or line tooltip underneath, as on the old shared canvas.
    const arbiter = new DotTooltipArbiter(map);

    /** `cursor`: where a displaced path tooltip may come back; omitted when the pointer left the surface. */
    const hide = (cursor?: L.LatLng) => {
      if (shown !== null) {
        tooltip.remove();
        arbiter.setDotActive(false, cursor);
      }
      shown = null;
      map.getContainer().style.cursor = "";
    };
    const pick = () => {
      frame = 0;
      if (!last || moving) return;
      const info = deck.pickObject({ x: last.x, y: last.y, radius: PICK_RADIUS_PX });
      const owner = info?.layer ? pickables.current.get(info.layer.id) : undefined;
      const dot = owner && info ? locateDot(owner.buf, info.index) : null;
      if (!owner || !dot) return hide(map.containerPointToLatLng(last));
      const id = `${info!.layer!.id}:${info!.index}`;
      map.getContainer().style.cursor = "pointer";
      if (id === shown) return;
      tooltip
        .setLatLng([dot.lat, dot.lng])
        .setContent(dotTooltipHtml(owner.type, dot.track, dot.alt, dot.isLast, dot.time));
      if (shown === null) {
        tooltip.addTo(map);
        arbiter.setDotActive(true);
      }
      shown = id;
    };
    const onMove = (e: L.LeafletMouseEvent) => {
      // Over an aircraft icon (or a tooltip, popup, control) that element owns the hover.
      if (!isBareMapTarget(e.originalEvent.target, map.getContainer())) {
        last = null;
        return hide();
      }
      last = e.containerPoint;
      if (!frame) frame = requestAnimationFrame(pick);
    };
    const onStart = () => {
      moving = true;
      hide();
    };
    const onEnd = () => {
      moving = false;
    };
    const onOut = () => {
      last = null;
      hide();
    };
    map.on("mousemove", onMove);
    map.on("mouseout", onOut);
    map.on("movestart zoomstart", onStart);
    map.on("moveend zoomend", onEnd);

    return () => {
      if (frame) cancelAnimationFrame(frame);
      arbiter.dispose();
      map.off("mousemove", onMove);
      map.off("mouseout", onOut);
      map.off("movestart zoomstart", onStart);
      map.off("moveend zoomend", onEnd);
      hide();
      map.removeLayer(deck);
      deckRef.current = null;
    };
  }, [map]);

  // Layers: rebuilt every render, but from cached buffers.
  useEffect(() => {
    const deck = deckRef.current;
    if (!deck) return;
    const cache = cacheRef.current;
    const layers: Layer[] = [];
    const live = new Set<string>();
    pickables.current.clear();

    const chunkSets = chunksRef.current;
    const shownTypes = new Set<DotSetType>();
    const addLayer = (id: string, type: DotSetType, buf: DotBuffers, data: DeckData, r: number) => {
      if (buf.length === 0) return;
      pickables.current.set(id, { type, buf });
      layers.push(
        new ScatterplotLayer({ id, data, radiusUnits: "pixels", getRadius: r, stroked: false, pickable: true }),
      );
    };

    for (const { type, tracks, colorMode } of sets) {
      const { radius, alpha } = STYLE[type];
      shownTypes.add(type);
      const chunks = updateDotChunks(chunkSets.get(type) ?? null, tracks, { colorMode, theme, alpha });
      chunkSets.set(type, chunks);
      chunks.frozen.forEach((buf, i) => addLayer(`${type}-c${i}`, type, buf, dataFor(dataRef.current, buf), radius));
      addLayer(`${type}-hot`, type, chunks.hot, dataFor(dataRef.current, chunks.hot), radius);

      // The selected overlay holds only the selected tracks: small, rebuilt as before.
      const selId = `${type}-selected`;
      live.add(selId);
      const sel = cached(cache, selId, [tracks, colorMode, theme, selected], () =>
        buildDotBuffers(tracks, { colorMode, theme, alpha: SELECTED_ALPHA, only: selected }),
      );
      addLayer(selId, type, sel.buf, sel.data, radius + SELECTED_EXTRA_RADIUS);
    }
    // Drop buffers of sets no longer shown, so their memory can go.
    for (const id of cache.keys()) if (!live.has(id)) cache.delete(id);
    for (const type of chunkSets.keys()) if (!shownTypes.has(type)) chunkSets.delete(type);
    deck.setProps({ layers });
  }, [sets, selected, theme]);

  return null;
}
