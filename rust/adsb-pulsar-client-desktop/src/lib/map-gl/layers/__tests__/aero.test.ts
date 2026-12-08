import { describe, it, expect } from "vitest";
import type { PolygonLayer, ScatterplotLayer } from "@deck.gl/layers";
import { airspaceData, airspaceLayer } from "../airspaces";
import { metarData, metarLayer } from "../metars";
import { airspaceStyle, type Airspace } from "@/lib/airspace";
import { metarMarkerStyle, type Metar } from "@/lib/metar";
import { cssToRgb } from "@/lib/deck-dots";

const ring = (w: number, s: number, e: number, n: number): [number, number][] => [[w, s], [e, s], [e, n], [w, n], [w, s]];
const space = (id: string, type: number, icaoClass: number, box: [number, number, number, number]) =>
  ({ id, name: id, type, icaoClass, ring: ring(...box), bbox: box, lowerFt: 0 }) as unknown as Airspace;

const TMA = space("TMA", 7, 3, [-3, 46, 0, 48]);
const CTR = space("CTR", 4, 3, [-1.7, 47.1, -1.5, 47.2]);
const RESTRICTED = space("R", 1, 8, [-2, 46.5, -1.9, 46.6]);
const DANGER = space("D", 8, 8, [-2.5, 46.5, -2.4, 46.6]);

describe("airspaceData", () => {
  it("draws the largest first, so a CTR stays visible over its TMA", () => {
    expect(airspaceData([CTR, TMA], 0.5, "light").map((d) => d.polygon)).toEqual([TMA.ring, CTR.ring]);
  });

  it("styles each as airspaceStyle does, at the opacity and theme", () => {
    const [d] = airspaceData([RESTRICTED], 0.5, "dark");
    const st = airspaceStyle(RESTRICTED, { opacity: 0.5, theme: "dark" });
    const rgb = cssToRgb(st.color);
    expect(d.fill).toEqual([...rgb, Math.round(st.fillOpacity * 255)]);
    expect(d.line).toEqual([...rgb, Math.round(st.opacity * 255)]);
    expect(d.width).toBe(st.weight);
    expect(d.dash).toEqual([0, 0]);
  });

  it("turns a dashed outline into line-width units", () => {
    const [d] = airspaceData([DANGER], 0.5, "light");
    expect(d.dash).toEqual([6 / 1.2, 4 / 1.2]);
  });
});

describe("airspaceLayer", () => {
  it("lies on the ground and is never picked: the hover lists the whole stack instead", () => {
    const layer = airspaceLayer(airspaceData([TMA], 0.5, "light")) as PolygonLayer;
    expect(layer.props.pickable).toBe(false);
    expect((layer.props.parameters as { depthCompare?: string }).depthCompare).toBe("always");
    expect(layer.props.extensions.length).toBe(1);
  });
});

describe("metars", () => {
  const m = { id: "LFRS", lat: 47.15, lng: -1.6, category: "VFR", obsTimeMs: 0 } as Metar;

  it("draws each station as metarMarkerStyle says, at its age", () => {
    const [d] = metarData([m], 0.8, "dark", 60_000);
    const st = metarMarkerStyle(m, { opacity: 0.8, theme: "dark", nowMs: 60_000 });
    const rgb = cssToRgb(st.color);
    expect(d.position).toEqual([-1.6, 47.15]);
    expect(d.radius).toBe(st.radius);
    expect(d.fill).toEqual([...cssToRgb(st.fillColor), Math.round(st.fillOpacity * 255)]);
    expect(d.line).toEqual([...rgb, Math.round(st.opacity * 255)]);
  });

  it("is a camera-facing dot, never picked: the hover finds the nearest station", () => {
    const layer = metarLayer(metarData([m], 0.8, "dark", 0)) as ScatterplotLayer;
    expect(layer.props.billboard).toBe(true);
    expect(layer.props.pickable).toBe(false);
    expect(layer.props.radiusUnits).toBe("pixels");
  });
});
