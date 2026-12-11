/**
 * Ships as small 3D models, for a tilted map: a hull extruded to its freeboard
 * and a taller, lighter superstructure where that kind of ship carries it. Lit
 * walls give the shape in perspective, where a flat icon standing up to face
 * the camera gives none.
 *
 * Geometry is built in local metres (y toward the bow, x to starboard), then
 * turned to the ship's true heading and placed in lon/lat: it lies on the
 * water, so unlike the icon it needs no screen rotation.
 *
 * Sailing ships (type 36) also carry a mast and two sails, a mainsail and a
 * jib: triangles, which an extruded footprint cannot make, so they are a
 * mesh (`SimpleMeshLayer`) built once and turned and scaled per ship.
 *
 * Size: the ship's real length and beam when known, never smaller on screen
 * than its class's icon (`SHIP_SIZE`), so Class A and Class B stay distinct at
 * any zoom, even before the static data says how big the ship is.
 */
import type { Rgba } from "./tracks";
import type { ShipCategory, Vessel } from "@/lib/ais";
// A cycle with ./ships, safe: SHIP_SIZE is only read when a function runs.
import { SHIP_SIZE, type ShipDatum } from "./ships";

type Pt = [number, number];

const M_PER_DEG_LAT = 111_320;
const RAD = Math.PI / 180;

/** Length and beam assumed until a static report gives them. */
const DEFAULT_DIMENSIONS = { A: { length: 90, beam: 15 }, B: { length: 12, beam: 4 } } as const;

/** MapLibre zoom (512 px tiles) → metres per pixel at the equator. */
export function metresPerPixelAtEquator(zoom: number): number {
  return 40_075_016.686 / (512 * 2 ** zoom);
}

/** Pointed bow, straight sides, a transom slightly narrower than the beam. */
export function hullOutline(lengthM: number, beamM: number): Pt[] {
  const l = lengthM / 2;
  const b = beamM / 2;
  return [
    [0, l],
    [b, l - 0.25 * lengthM],
    [b, -l + 0.1 * lengthM],
    [0.8 * b, -l],
    [-0.8 * b, -l],
    [-b, -l + 0.1 * lengthM],
    [-b, l - 0.25 * lengthM],
  ];
}

type Layout = "aft" | "long" | "cabin";

function layoutOf(category: ShipCategory, cls: "A" | "B"): Layout {
  switch (category) {
    case "cargo":
    case "tanker":
      return "aft";
    case "passenger":
      return "long";
    case "sailing":
    case "pleasure":
    case "fishing":
    case "high-speed":
    case "service":
      return "cabin";
    default:
      return cls === "B" ? "cabin" : "aft";
  }
}

/**
 * The superstructure's footprint: the bridge aft on cargo ships and tankers, a
 * long deckhouse on passenger ships, a small cabin amidships on small craft.
 */
export function superstructureOutline(lengthM: number, beamM: number, category: ShipCategory, cls: "A" | "B" = "A"): Pt[] {
  const rect = (y0: number, y1: number, halfWidth: number): Pt[] => [
    [halfWidth, y1 * lengthM],
    [halfWidth, y0 * lengthM],
    [-halfWidth, y0 * lengthM],
    [-halfWidth, y1 * lengthM],
  ];
  switch (layoutOf(category, cls)) {
    case "aft":
      return rect(-0.44, -0.28, 0.42 * beamM);
    case "long":
      return rect(-0.35, 0.2, 0.4 * beamM);
    case "cabin":
      return rect(-0.2, 0.15, 0.3 * beamM);
  }
}

/** Local metres → [lon, lat], the bow turned to `headingDeg` (clockwise from north). */
export function toLonLat(centre: Pt, headingDeg: number, [x, y]: Pt): Pt {
  const h = headingDeg * RAD;
  const east = x * Math.cos(h) + y * Math.sin(h);
  const north = -x * Math.sin(h) + y * Math.cos(h);
  return [centre[0] + east / (M_PER_DEG_LAT * Math.cos(centre[1] * RAD)), centre[1] + north / M_PER_DEG_LAT];
}

/** Model length and beam in metres: real when known, scaled up to the class's icon size. */
export function modelDimensions(
  v: Pick<Vessel, "class" | "length_m" | "beam_m">,
  metresPerPixel: number,
  /** Grows the on-screen floor with the zoom (`shipZoomScale`). */
  pxScale = 1,
): { lengthM: number; beamM: number } {
  const cls = v.class === "B" ? "B" : "A";
  const length = v.length_m ?? DEFAULT_DIMENSIONS[cls].length;
  const beam = v.beam_m ?? (v.length_m != null ? v.length_m / 6 : DEFAULT_DIMENSIONS[cls].beam);
  const scale = Math.max(1, (SHIP_SIZE[cls] * pxScale * metresPerPixel) / length);
  return { lengthM: length * scale, beamM: beam * scale };
}

export interface ShipModelPart {
  mmsi: number;
  part: "hull" | "superstructure" | "puck" | "mast";
  polygon: Pt[];
  elevation: number;
  color: Rgba;
  tooltip: string;
}

/** Halfway to white: the superstructure reads apart from the hull, whatever the hull's colour. */
function lighter([r, g, b, a]: Rgba): Rgba {
  return [Math.round((r + 255) / 2), Math.round((g + 255) / 2), Math.round((b + 255) / 2), a];
}

/** Every ship's parts; `mppEquator` from the map's zoom. `rig: false` leaves sailing ships' masts out. */
export function shipModelParts(data: readonly ShipDatum[], mppEquator: number, pxScale = 1, rig = true): ShipModelPart[] {
  const out: ShipModelPart[] = [];
  for (const d of data) {
    const centre: Pt = [d.position[0], d.position[1]];
    const mpp = mppEquator * Math.cos(centre[1] * RAD);
    const { lengthM, beamM } = modelDimensions({ class: d.cls, length_m: d.lengthM, beam_m: d.beamM }, mpp, pxScale);
    const hullH = 0.05 * lengthM;
    const common = { mmsi: d.mmsi, tooltip: d.tooltip };
    if (!d.hasHeading) {
      // No direction at all: a round puck, as the flat icon's round marker.
      const r = 0.25 * lengthM;
      const ring: Pt[] = Array.from({ length: 12 }, (_, i) => [r * Math.sin((i * 30) * RAD), r * Math.cos((i * 30) * RAD)]);
      out.push({ ...common, part: "puck", polygon: ring.map((p) => toLonLat(centre, 0, p)), elevation: hullH, color: d.color });
      continue;
    }
    const place = (pts: Pt[]) => pts.map((p) => toLonLat(centre, d.heading, p));
    out.push({ ...common, part: "hull", polygon: place(hullOutline(lengthM, beamM)), elevation: hullH, color: d.color });
    const tall = layoutOf(d.category, d.cls) === "aft" ? 0.13 : 0.09;
    out.push({
      ...common,
      part: "superstructure",
      polygon: place(superstructureOutline(lengthM, beamM, d.category, d.cls)),
      // From the water up, under the hull's deck: what shows is the part above it.
      elevation: hullH + tall * lengthM,
      color: lighter(d.color),
    });
    if (rig && d.category === "sailing") {
      // A thin square spar at the foot of both sails.
      const w = Math.max(0.012 * lengthM, 0.15);
      const [mx, my] = MAST_STEP;
      const spar: Pt[] = [
        [mx + w, my * lengthM + w],
        [mx + w, my * lengthM - w],
        [mx - w, my * lengthM - w],
        [mx - w, my * lengthM + w],
      ];
      out.push({ ...common, part: "mast", polygon: place(spar), elevation: MAST_HEIGHT * lengthM, color: MAST_COLOR });
    }
  }
  return out;
}

/** Masthead height, in hull lengths: a tall sloop rig. */
export const MAST_HEIGHT = 1.25;
/** Where the mast stands, in hull lengths from amidships ([x, y]; y toward the bow). */
const MAST_STEP: Pt = [0, 0.08];
const MAST_COLOR: Rgba = [205, 208, 214, 255];
/** Sailcloth: off-white, slightly see-through so the hull shows behind it. */
export const SAIL_COLOR: Rgba = [246, 244, 236, 235];

type P3 = [number, number, number];

/**
 * The two sails of a unit-length ship (bow at y = +0.5, deck at z = 0.05),
 * x to starboard, z up. Both clews are eased a little to starboard, so the
 * sails are not in one plane and never fight for the same pixels.
 */
export function sailTriangles(): [P3, P3, P3][] {
  const [, my] = MAST_STEP;
  return [
    // Mainsail: luff up the mast, foot along the boom to the clew aft.
    [
      [0, my - 0.02, 0.07],
      [0, my - 0.02, MAST_HEIGHT - 0.05],
      [0.1, -0.38, 0.1],
    ],
    // Jib: tack at the bow, head on the forestay, clew just aft of the mast.
    [
      [0, 0.46, 0.07],
      [0, my + 0.02, 0.8 * MAST_HEIGHT],
      [0.09, -0.02, 0.08],
    ],
  ];
}

/** deck.gl's mesh yaw turns counter-clockwise from east; a heading clockwise from north. */
export function sailYaw(headingDeg: number): number {
  return headingDeg === 0 ? 0 : -headingDeg;
}

/** The sails mesh, in metres for a 1 m ship: scaled per ship by its model length. */
export const SAIL_MESH = { positions: { value: new Float32Array(sailTriangles().flat(2)), size: 3 } };

export interface ShipSailDatum {
  mmsi: number;
  tooltip: string;
  position: [number, number, number];
  /** deck.gl yaw, degrees. */
  yaw: number;
  /** Model length in metres: the mesh's scale. */
  size: number;
}

/** One rig per sailing ship whose heading is known, sized like its hull. */
export function shipSailData(data: readonly ShipDatum[], mppEquator: number, pxScale = 1): ShipSailDatum[] {
  const out: ShipSailDatum[] = [];
  for (const d of data) {
    if (d.category !== "sailing" || !d.hasHeading) continue;
    const mpp = mppEquator * Math.cos(d.position[1] * RAD);
    const { lengthM } = modelDimensions({ class: d.cls, length_m: d.lengthM, beam_m: d.beamM }, mpp, pxScale);
    out.push({ mmsi: d.mmsi, tooltip: d.tooltip, position: [d.position[0], d.position[1], 0], yaw: sailYaw(d.heading), size: lengthM });
  }
  return out;
}
