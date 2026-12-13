import { describe, it, expect, vi } from "vitest";
import {
  cameraModeReducer,
  focusPoints,
  nearEdge,
  chaseBearing,
  bearingOffset,
  chaseStart,
  cameraModeMenuItems,
  focusedKeys,
  addFocusState,
  focusMembers,
  FOCUS_MAX_ADDED,
  CHASE_PITCH,
  CHASE_ZOOM,
  FOCUS_NEIGHBOURS,
  FOCUS_TRAIL_COUNT,
  type CameraMode,
} from "../camera-mode";
import { ColumnarPositions, type AircraftTrack } from "../types";

function track(over: Partial<AircraftTrack> = {}): AircraftTrack {
  return {
    hex_ident: "ABC123",
    callsign: null,
    altitude: null,
    ground_speed: null,
    track: null,
    latitude: 47,
    longitude: -2,
    vertical_rate: null,
    squawk: null,
    is_on_ground: null,
    timestamp: "",
    positions: [],
    first_seen: 0,
    last_seen: 0,
    message_count: 0,
    ...over,
  };
}

describe("cameraModeReducer", () => {
  const focus: CameraMode = { kind: "focus", key: "A" };

  it("starts a mode, replacing any other", () => {
    expect(cameraModeReducer(null, { type: "start", kind: "focus", key: "A" })).toEqual(focus);
    expect(cameraModeReducer(focus, { type: "start", kind: "follow", key: "B" })).toEqual({ kind: "follow", key: "B" });
  });

  it("toggle stops the same mode on the same track, starts it otherwise", () => {
    expect(cameraModeReducer(focus, { type: "toggle", kind: "focus", key: "A" })).toBeNull();
    expect(cameraModeReducer(focus, { type: "toggle", kind: "follow", key: "A" })).toEqual({ kind: "follow", key: "A" });
    expect(cameraModeReducer(focus, { type: "toggle", kind: "focus", key: "B" })).toEqual({ kind: "focus", key: "B" });
    expect(cameraModeReducer(null, { type: "toggle", kind: "focus", key: "A" })).toEqual(focus);
  });

  it("stop ends the mode", () => {
    expect(cameraModeReducer(focus, { type: "stop" })).toBeNull();
  });

  it("a user drag ends Follow but not Focus, which stops only when asked", () => {
    const withAdded: CameraMode = { kind: "focus", key: "A", added: ["B"] };
    expect(cameraModeReducer(withAdded, { type: "userDrag" })).toBe(withAdded);
    expect(cameraModeReducer({ kind: "follow", key: "A" }, { type: "userDrag" })).toBeNull();
  });

  it("ends the mode when its track is gone, only that track", () => {
    expect(cameraModeReducer(focus, { type: "trackGone", key: "A" })).toBeNull();
    expect(cameraModeReducer(focus, { type: "trackGone", key: "B" })).toBe(focus);
  });

  it("returns the same state when nothing changes", () => {
    expect(cameraModeReducer(null, { type: "stop" })).toBeNull();
    expect(cameraModeReducer(focus, { type: "start", kind: "focus", key: "A" })).toBe(focus);
  });
});

describe("focusPoints", () => {
  it("is null for a track with no position", () => {
    expect(focusPoints(track({ latitude: null }), [], null)).toBeNull();
  });

  it("puts the aircraft first, at its altitude", () => {
    const r = focusPoints(track({ altitude: 1000 }), [], null)!;
    expect(r.points[0]).toEqual({ lat: 47, lng: -2, altM: 304.8 });
    expect(r.antenna).toBe(false);
  });

  it("takes the trail of the last 10 minutes when positions carry times", () => {
    const min = 60_000;
    const t = track({
      positions: [
        [46.0, -2, null],
        [46.5, -2, null],
        [46.9, -2, null],
      ],
      position_times: [0, 15 * min, 20 * min],
    });
    const lats = focusPoints(t, [], null)!.points.map((p) => p.lat);
    expect(lats).toContain(46.5);
    expect(lats).toContain(46.9);
    expect(lats).not.toContain(46.0);
  });

  it("takes the last positions by count without times, columnar too", () => {
    const n = FOCUS_TRAIL_COUNT + 10;
    const lat = Float64Array.from({ length: n }, (_, i) => 40 + i * 0.01);
    const t = track({ positions: new ColumnarPositions(lat, new Float64Array(n).fill(-2), new Float64Array(n).fill(NaN)) });
    const pts = focusPoints(t, [], null)!.points;
    expect(pts).toHaveLength(1 + FOCUS_TRAIL_COUNT);
    expect(pts.map((p) => p.lat)).not.toContain(lat[0]);
    expect(pts.map((p) => p.lat)).toContain(lat[n - 1]);
  });

  it("adds the nearest other tracks within the radius, capped", () => {
    const self = track({ hex_ident: "SELF" });
    const near = Array.from({ length: FOCUS_NEIGHBOURS + 3 }, (_, i) =>
      track({ hex_ident: `N${i}`, latitude: 47 + 0.01 * (i + 1), longitude: -2 }),
    );
    const far = track({ hex_ident: "FAR", latitude: 48, longitude: -2 }); // 60 NM
    const noPos = track({ hex_ident: "NOPOS", latitude: null });
    const pts = focusPoints(self, [self, ...near, far, noPos], null)!.points;
    expect(pts).toHaveLength(1 + FOCUS_NEIGHBOURS);
    expect(pts.map((p) => p.lat)).not.toContain(48);
    // The nearest ones are kept.
    expect(pts.map((p) => p.lat)).toContain(47.01);
    expect(pts.map((p) => p.lat)).not.toContain(47 + 0.01 * (FOCUS_NEIGHBOURS + 3));
  });

  it("frames the antenna only when it is near enough", () => {
    const near = focusPoints(track(), [], { lat: 47.5, lng: -2 })!; // 30 NM
    expect(near.antenna).toBe(true);
    expect(near.points.at(-1)).toEqual({ lat: 47.5, lng: -2, altM: 0 });
    const far = focusPoints(track(), [], { lat: 48.5, lng: -2 })!; // 90 NM
    expect(far.antenna).toBe(false);
    expect(far.points).toHaveLength(1);
  });
});

describe("nearEdge", () => {
  it("is false well inside the screen, true in the margin or outside", () => {
    expect(nearEdge(500, 400, 1000, 800)).toBe(false);
    expect(nearEdge(50, 400, 1000, 800)).toBe(true);
    expect(nearEdge(500, 790, 1000, 800)).toBe(true);
    expect(nearEdge(-10, 400, 1000, 800)).toBe(true);
    expect(nearEdge(Number.NaN, 400, 1000, 800)).toBe(true);
  });
});

describe("chaseBearing / bearingOffset", () => {
  it("follows the heading plus the user's offset, wrapped", () => {
    expect(chaseBearing(90, 0, 10)).toBe(90);
    expect(chaseBearing(350, 20, 0)).toBe(10);
    expect(chaseBearing(10, -20, 0)).toBe(-10);
  });

  it("keeps the current bearing without a heading", () => {
    expect(chaseBearing(null, 30, 42)).toBe(42);
  });

  it("measures the offset the short way round", () => {
    expect(bearingOffset(100, 90)).toBe(10);
    expect(bearingOffset(-170, 170)).toBe(20);
    expect(bearingOffset(170, -170)).toBe(-20);
    expect(bearingOffset(0, 180)).toBe(-180);
  });
});

describe("chaseStart", () => {
  it("tilts at least to the chase pitch, never flattens", () => {
    expect(chaseStart({ pitch: 0, zoom: 8 }).pitch).toBe(CHASE_PITCH);
    expect(chaseStart({ pitch: 75, zoom: 8 }).pitch).toBe(75);
  });

  it("starts no closer than the chase zoom: wide enough to see the traffic around", () => {
    expect(CHASE_ZOOM).toBe(9);
    expect(chaseStart({ pitch: 0, zoom: 12 }).zoom).toBe(CHASE_ZOOM);
    expect(chaseStart({ pitch: 0, zoom: 7 }).zoom).toBe(7);
  });
});

describe("cameraModeMenuItems", () => {
  it("offers both modes, reading Stop for the one running on this aircraft", () => {
    const toggle = vi.fn();
    expect(cameraModeMenuItems(null, "A", toggle).map((i) => i.label)).toEqual(["Focus on track", "Follow with camera"]);
    expect(cameraModeMenuItems({ kind: "follow", key: "A" }, "A", toggle).map((i) => i.label)).toEqual(["Focus on track", "Stop following"]);
    expect(cameraModeMenuItems({ kind: "focus", key: "B" }, "A", toggle).map((i) => i.label)).toEqual(["Focus on track", "Follow with camera"]);
    cameraModeMenuItems(null, "A", toggle)[1].onSelect();
    expect(toggle).toHaveBeenCalledWith("follow");
  });
});

describe("Add to focus", () => {
  const focus: CameraMode = { kind: "focus", key: "A" };

  it("adds other aircraft to a running focus, up to the limit", () => {
    expect(FOCUS_MAX_ADDED).toBe(4);
    let m: CameraMode = focus;
    for (const k of ["B", "C", "D", "E", "F"]) m = cameraModeReducer(m, { type: "addFocus", key: k });
    expect(focusedKeys(m)).toEqual(["A", "B", "C", "D", "E"]);
  });

  it("ignores the focused aircraft itself, a duplicate, and any mode but focus", () => {
    const m = cameraModeReducer(focus, { type: "addFocus", key: "B" });
    expect(cameraModeReducer(m, { type: "addFocus", key: "A" })).toBe(m);
    expect(cameraModeReducer(m, { type: "addFocus", key: "B" })).toBe(m);
    const follow: CameraMode = { kind: "follow", key: "A" };
    expect(cameraModeReducer(follow, { type: "addFocus", key: "B" })).toBe(follow);
    expect(cameraModeReducer(null, { type: "addFocus", key: "B" })).toBeNull();
  });

  it("removes an added aircraft; one that leaves the map drops out, the mode stays", () => {
    let m = cameraModeReducer(focus, { type: "addFocus", key: "B" });
    m = cameraModeReducer(m, { type: "addFocus", key: "C" });
    expect(focusedKeys(cameraModeReducer(m, { type: "removeFocus", key: "B" }))).toEqual(["A", "C"]);
    expect(focusedKeys(cameraModeReducer(m, { type: "trackGone", key: "C" }))).toEqual(["A", "B"]);
    expect(cameraModeReducer(m, { type: "trackGone", key: "A" })).toBeNull();
  });

  it("starts afresh on another aircraft", () => {
    const m = cameraModeReducer(focus, { type: "addFocus", key: "B" });
    expect(focusedKeys(cameraModeReducer(m, { type: "start", kind: "focus", key: "C" }))).toEqual(["C"]);
  });

  it("focusedKeys is empty for no mode and for follow", () => {
    expect(focusedKeys(null)).toEqual([]);
    expect(focusedKeys({ kind: "follow", key: "A" })).toEqual([]);
  });

  it("the menu offers Add to focus on another aircraft, Remove once added, disabled at the limit", () => {
    const toggle = vi.fn();
    const add = vi.fn();
    const remove = vi.fn();
    const labels = (m: CameraMode, key: string) => cameraModeMenuItems(m, key, toggle, { add, remove }).map((i) => [i.label, !!i.disabled]);
    expect(labels(focus, "B")).toContainEqual(["Add to focus", false]);
    expect(labels(focus, "A").map(([l]) => l)).not.toContain("Add to focus");
    expect(labels(null, "B").map(([l]) => l)).not.toContain("Add to focus");
    const withB = cameraModeReducer(focus, { type: "addFocus", key: "B" });
    expect(labels(withB, "B")).toContainEqual(["Remove from focus", false]);
    let full: CameraMode = focus;
    for (const k of ["B", "C", "D", "E"]) full = cameraModeReducer(full, { type: "addFocus", key: k });
    expect(labels(full, "X")).toContainEqual([`Add to focus (max ${FOCUS_MAX_ADDED})`, true]);
    cameraModeMenuItems(focus, "B", toggle, { add, remove }).find((i) => i.label === "Add to focus")!.onSelect();
    expect(add).toHaveBeenCalledTimes(1);
  });
});

describe("addFocusState", () => {
  const focus: CameraMode = { kind: "focus", key: "A" };
  it("is null with no focus, under follow, or on the focused aircraft itself", () => {
    expect(addFocusState(null, "B")).toBeNull();
    expect(addFocusState({ kind: "follow", key: "A" }, "B")).toBeNull();
    expect(addFocusState(focus, "A")).toBeNull();
  });
  it("says add, remove once added, full at the limit", () => {
    expect(addFocusState(focus, "B")).toBe("add");
    const withB = cameraModeReducer(focus, { type: "addFocus", key: "B" });
    expect(addFocusState(withB, "B")).toBe("remove");
    let full: CameraMode = focus;
    for (const k of ["B", "C", "D", "E"]) full = cameraModeReducer(full, { type: "addFocus", key: k });
    expect(addFocusState(full, "X")).toBe("full");
    expect(addFocusState(full, "B")).toBe("remove");
  });
});

describe("focusMembers", () => {
  const tracks = new Map<string, AircraftTrack>([
    ["A", track({ hex_ident: "AAAAAA", callsign: " AFR1 ", altitude: 12000 })],
    ["B", track({ hex_ident: "BBBBBB", callsign: null, altitude: null })],
  ]);

  it("lists the focused aircraft first, then those added, with their names and selection", () => {
    const mode: CameraMode = { kind: "focus", key: "A", added: ["B"] };
    expect(focusMembers(mode, tracks, new Set(["B"]))).toEqual([
      { key: "A", name: "AFR1", hex: "AAAAAA", altitude: 12000, focused: true, selected: false },
      { key: "B", name: "BBBBBB", hex: "BBBBBB", altitude: null, focused: false, selected: true },
    ]);
  });

  it("skips an aircraft no longer on the map", () => {
    const mode: CameraMode = { kind: "focus", key: "A", added: ["GONE"] };
    expect(focusMembers(mode, tracks, new Set()).map((m) => m.key)).toEqual(["A"]);
  });

  it("is empty without a running Focus", () => {
    expect(focusMembers(null, tracks, new Set())).toEqual([]);
    expect(focusMembers({ kind: "follow", key: "A" }, tracks, new Set())).toEqual([]);
  });
});
