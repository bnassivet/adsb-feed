import { describe, it, expect } from "vitest";
import type { TextLayer } from "@deck.gl/layers";
import { LabelLayouter, labelItems, labelLayers, leaderSprite, LABEL_ATLAS_MAPPING, LABEL_LAYER_PREFIX } from "../labels";
import { track } from "./fixtures";
import type { Camera } from "../../viewport";
import { formatTrackLabel, type LabelPlacement } from "@/lib/label-layout";

const camera: Camera = { width: 800, height: 600, longitude: -73, latitude: 45, zoom: 9, pitch: 0, bearing: 0 };
const A = track("ABC123", [], { callsign: "AFR12", latitude: 45, longitude: -73, altitude: 10_000, track: 90, last_seen: 5 });
const FAR = track("FAR", [], { latitude: 10, longitude: 10 });
const NONE = new Set<string>();

describe("labelItems", () => {
  it("projects each located aircraft to the screen, with its label text", () => {
    const [a] = labelItems([A, track("NOPOS", [])], NONE, camera, 1);
    expect(a.key).toBe("ABC123");
    expect(a.x).toBeCloseTo(400);
    expect(a.y).toBeCloseTo(300);
    expect(a.text).toBe(formatTrackLabel(A));
    expect(a.priority).toBe(5);
  });

  it("gives the layout the heading as seen on screen, unknown stays unknown", () => {
    const [a, b] = labelItems([A, track("B", [], { latitude: 45, longitude: -73, track: null })], NONE, { ...camera, bearing: 90 }, 1);
    expect(a.heading).toBeCloseTo(0);
    expect(b.heading).toBeNull();
  });

  it("lifts the aircraft by its scaled altitude on a tilted map", () => {
    const tilted = { ...camera, pitch: 60 };
    const [low] = labelItems([A], NONE, tilted, 1);
    const [high] = labelItems([A], NONE, tilted, 5);
    expect(high.y).toBeLessThan(low.y);
  });
});

describe("LabelLayouter", () => {
  it("labels an on-screen aircraft, anchored on it at its altitude, shifted to its slot", () => {
    const [d] = new LabelLayouter().layout([A], NONE, camera, 1, "dark");
    expect(d.key).toBe("ABC123");
    expect(d.position).toEqual([-73, 45, expect.closeTo(3048)]);
    expect(d.text).toBe("ABC123/AFR12");
    // Text starts past the 2 px bar and 4 px padding, centred on the 14 px chip.
    expect(d.textOffset).toEqual([d.placement.dx + 6, d.placement.dy + 7]);
    expect(d.barOffset).toEqual([d.placement.dx + 1, d.placement.dy + 7]);
  });

  it("drops aircraft off screen", () => {
    expect(new LabelLayouter().layout([FAR], NONE, camera, 1, "dark")).toEqual([]);
  });

  it("keeps an aircraft's slot from one layout to the next", () => {
    const l = new LabelLayouter();
    const [first] = l.layout([A], NONE, camera, 1, "dark");
    const moved = { ...A, longitude: -72.999 };
    const [next] = l.layout([moved], NONE, camera, 1, "dark");
    expect(next.placement.candidate).toBe(first.placement.candidate);
  });
});

describe("leaderSprite", () => {
  const p = (lx: number, ly: number): LabelPlacement =>
    ({ candidate: 10, left: 0, top: 0, width: 50, height: 14, dx: 0, dy: 0, leader: true, lx, ly });

  it("runs from the icon's edge to the chip: its length, midpoint and angle", () => {
    const s = leaderSprite(p(30, 0), false)!;
    expect(s.length).toBe(18);
    expect(s.offset).toEqual([21, 0]);
    expect(s.angle).toBeCloseTo(0);
  });

  it("starts further out around a selected (bigger) icon", () => {
    expect(leaderSprite(p(30, 0), true)!.length).toBe(12);
  });

  it("turns counter-clockwise for a chip above (screen y grows down)", () => {
    expect(leaderSprite(p(0, -30), false)!.angle).toBeCloseTo(90);
  });

  it("is none on the inner ring", () => {
    expect(leaderSprite({ ...p(30, 0), leader: false }, false)).toBeNull();
  });
});

describe("labelLayers", () => {
  const atlas = { width: 1, height: 1 } as unknown as HTMLCanvasElement;

  it("draws leaders, then chips and text (bold for selected), then colour bars", () => {
    const sel = new Set(["ABC123"]);
    const data = new LabelLayouter().layout([A, track("B", [], { latitude: 45.05, longitude: -73.05 })], sel, camera, 1, "dark");
    const ids = labelLayers(data, atlas).map((l) => l.id);
    expect(ids).toEqual([`${LABEL_LAYER_PREFIX}leaders`, `${LABEL_LAYER_PREFIX}text`, `${LABEL_LAYER_PREFIX}text-selected`, `${LABEL_LAYER_PREFIX}bars`]);
  });

  it("draws text on top of everything, never picked", () => {
    const data = new LabelLayouter().layout([A], NONE, camera, 1, "dark");
    const text = labelLayers(data, atlas).find((l) => l.id === `${LABEL_LAYER_PREFIX}text`) as TextLayer;
    expect(text.props.pickable).toBe(false);
    expect(text.props.billboard).toBe(true);
    expect((text.props.parameters as { depthCompare?: string }).depthCompare).toBe("always");
  });

  it("has a bar and leaders of every length in its atlas", () => {
    expect(LABEL_ATLAS_MAPPING.bar).toMatchObject({ width: 2, height: 14, mask: true });
    expect(LABEL_ATLAS_MAPPING["leader-40"]).toMatchObject({ width: 40, mask: true });
  });
});
