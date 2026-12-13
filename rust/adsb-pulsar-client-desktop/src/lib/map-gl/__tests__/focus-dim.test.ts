import { describe, it, expect } from "vitest";
import { ScatterplotLayer } from "@deck.gl/layers";
import type { Layer } from "@deck.gl/core";
import {
  dimTrafficLayers,
  isTrafficLayer,
  isHistoryLayer,
  isSelectionLayer,
  asFocusOverlay,
  pickedLayerId,
  focusDotSets,
  FOCUS_DIM,
  FOCUS_DIM_HISTORY,
  FOCUS_OVERLAY_PREFIX,
  FOCUS_DOTS_PREFIX,
  FOCUS_PICK_DIMMED,
} from "../focus-dim";
import { track } from "../layers/__tests__/fixtures";

const layer = (id: string, opacity?: number): Layer =>
  new ScatterplotLayer({ id, data: [], pickable: true, ...(opacity != null && { opacity }) }) as unknown as Layer;

describe("isTrafficLayer", () => {
  it.each([
    "aircraft",
    "aircraft-outline",
    "aircraft-ring",
    "tracks-live",
    "tracks-history",
    "labels-text",
    "labels-bars",
    "live-0",
    "live-selected",
    "history-3",
    "dbHistory-1",
    "imported-2",
    "live-leg-heads",
    "opensky-aircraft",
    "opensky-lines",
    "sim-routes",
  ])("dims %s", (id) => {
    expect(isTrafficLayer(id)).toBe(true);
  });

  it.each([
    "airspaces",
    "metars",
    "density",
    "wind-field",
    "wind-barbs",
    "receivers",
    "ships-icons",
    "stations-icons",
    "range-lines",
    "events",
    "event-areas",
    "rejected",
    "picker",
    "flight-path-legs",
    "opensky-areas",
    "opensky-area-badges",
    `${FOCUS_OVERLAY_PREFIX}aircraft`,
  ])("leaves %s alone", (id) => {
    expect(isTrafficLayer(id)).toBe(false);
  });
});

describe("isHistoryLayer", () => {
  it.each(["history-0", "history-selected", "dbHistory-2", "imported-1", "history-leg-heads", "tracks-history", "tracks-dbHistory", "tracks-imported"])(
    "%s is history",
    (id) => expect(isHistoryLayer(id)).toBe(true),
  );
  it.each(["live-0", "tracks-live", "aircraft", "labels-text", "opensky-lines", "airspaces"])("%s is not", (id) => expect(isHistoryLayer(id)).toBe(false));
});

describe("dimTrafficLayers", () => {
  it("fades the live traffic, history more, and leaves the others as they are", () => {
    expect(FOCUS_DIM).toBe(0.05);
    expect(FOCUS_DIM_HISTORY).toBe(0.001);
    const air = layer("aircraft");
    const dots = layer("live-0", 0.5);
    const hist = layer("history-3");
    const histLine = layer("tracks-history", 0.6);
    const ground = layer("airspaces", 0.8);
    const out = dimTrafficLayers([ground, dots, air, hist, histLine]);
    expect(out[0]).toBe(ground);
    expect(out[1].id).toBe("live-0");
    expect(out[1].props.opacity).toBeCloseTo(0.5 * FOCUS_DIM);
    expect(out[2].props.opacity).toBeCloseTo(FOCUS_DIM);
    expect(out[3].props.opacity).toBeCloseTo(FOCUS_DIM_HISTORY);
    expect(out[4].props.opacity).toBeCloseTo(0.6 * FOCUS_DIM_HISTORY);
  });

  it("by default makes the dimmed traffic deaf to hover and click, the rest untouched", () => {
    expect(FOCUS_PICK_DIMMED).toBe(false);
    const out = dimTrafficLayers([layer("aircraft"), layer("history-0"), layer("airspaces")]);
    expect(out[0].props.pickable).toBe(false);
    expect(out[1].props.pickable).toBe(false);
    expect(out[2].props.pickable).toBe(true);
  });

  it("can keep the dimmed traffic pickable", () => {
    expect(dimTrafficLayers([layer("aircraft")], { pickable: true })[0].props.pickable).toBe(true);
  });

  it("takes other factors", () => {
    const out = dimTrafficLayers([layer("aircraft"), layer("dbHistory-1")], { live: 0.5, history: 0.25 });
    expect(out[0].props.opacity).toBeCloseTo(0.5);
    expect(out[1].props.opacity).toBeCloseTo(0.25);
  });
});

describe("asFocusOverlay", () => {
  it("renames the layers; they take the picks the dimmed copy no longer does", () => {
    const [o] = asFocusOverlay([layer("aircraft")]);
    expect(o.id).toBe(`${FOCUS_OVERLAY_PREFIX}aircraft`);
    expect(o.props.pickable).toBe(true);
  });

  it("stays unpickable when the dimmed copy is the pickable one", () => {
    const [o] = asFocusOverlay([layer("aircraft")], { pickable: false });
    expect(o.props.pickable).toBe(false);
    expect(o.props.opacity).toBe(1);
  });
});

describe("pickedLayerId", () => {
  it("maps an overlay layer back to the id the pick code knows", () => {
    expect(pickedLayerId(`${FOCUS_OVERLAY_PREFIX}aircraft`)).toBe("aircraft");
    expect(pickedLayerId(`${FOCUS_OVERLAY_PREFIX}live-selected`)).toBe("live-selected");
    expect(pickedLayerId("tracks-live")).toBe("tracks-live");
    expect(pickedLayerId(`${FOCUS_DOTS_PREFIX}live-0`)).toBe("live-0");
    expect(pickedLayerId(undefined)).toBeUndefined();
  });
});

describe("dimTrafficLayers depth", () => {
  it("faded layers stop writing depth, so in 3D they never hide the tracks of interest drawn over them", () => {
    const withParams = new ScatterplotLayer({ id: "live-c0", data: [], parameters: { depthCompare: "less-equal" } }) as unknown as Layer;
    const [a, b] = dimTrafficLayers([layer("history-c0"), withParams], { live: 0.2, history: 0.01 });
    expect(a.props.parameters).toMatchObject({ depthWriteEnabled: false });
    // Their own depth test (against the ground) is kept.
    expect(b.props.parameters).toEqual({ depthCompare: "less-equal", depthWriteEnabled: false });
  });

  it("an unfaded layer keeps writing depth: occlusion stays real", () => {
    const [a] = dimTrafficLayers([layer("live-c0")], { live: 1, history: 1 });
    expect(a.props.parameters?.depthWriteEnabled).not.toBe(false);
  });
});

describe("asFocusOverlay opacity", () => {
  it("multiplies each layer's own opacity, for the On focus / Selected intensity", () => {
    const [a, b] = asFocusOverlay([layer("aircraft"), layer("tracks-live", 0.5)], { opacity: 0.4 });
    expect(a.props.opacity).toBeCloseTo(0.4, 9);
    expect(b.props.opacity).toBeCloseTo(0.2, 9);
  });
});

describe("isSelectionLayer", () => {
  it.each(["live-selected", "history-selected", "dbHistory-selected", "imported-selected", "live-leg-selected", "live-leg-marker-selected", "history-leg-ground-track"])(
    "%s holds selected tracks only",
    (id) => expect(isSelectionLayer(id)).toBe(true),
  );
  it.each(["live-c0", "live-hot", "live-leg-heads", "live-leg-marker-heads", "tracks-live", "aircraft", "labels-text", "opensky-aircraft", "focus-live-selected"])(
    "%s does not",
    (id) => expect(isSelectionLayer(id)).toBe(false),
  );
});

describe("asFocusOverlay prefix", () => {
  it("takes another prefix, for the focused aircraft's own dots", () => {
    expect(asFocusOverlay([layer("live-0")], { prefix: FOCUS_DOTS_PREFIX })[0].id).toBe(`${FOCUS_DOTS_PREFIX}live-0`);
    expect(isTrafficLayer(`${FOCUS_DOTS_PREFIX}live-0`)).toBe(false);
  });
});

describe("focusDotSets", () => {
  it("keeps only the focused aircraft in each dot set, dropping emptied sets", () => {
    const a = track("A", []);
    const b = track("B", []);
    const c = track("C", []);
    const sets = [
      { type: "live" as const, tracks: [a, b], colorMode: "plot" as const },
      { type: "history" as const, tracks: [c], colorMode: "plot" as const },
    ];
    const out = focusDotSets(sets, new Set(["B"]));
    expect(out).toHaveLength(1);
    expect(out[0].type).toBe("live");
    expect(out[0].tracks).toEqual([b]);
    expect(focusDotSets(sets, new Set())).toEqual([]);
  });
});
