import { describe, it, expect } from "vitest";
import type { PolygonLayer, ScatterplotLayer } from "@deck.gl/layers";
import { eventLayers } from "../events";
import { rejectedLayers } from "../rejected";
import type { EventOfInterest, RejectedPosition } from "@/lib/types";
import { REASON_COLORS, rejectedCell } from "@/lib/rejected-positions";
import { rejectedTooltipHtml } from "@/lib/dot-tooltip";
import { cssToRgb } from "@/lib/deck-dots";

const byId = (layers: unknown[], id: string) => (layers as { id: string }[]).find((l) => l.id === id) as never;
const ev = (extra: Partial<EventOfInterest>) =>
  ({ id: "e", title: "<b>Airshow</b>", timestamp_ms: 0, category: null, latitude: null, longitude: null, bbox_north: null, bbox_south: null, bbox_east: null, bbox_west: null, ...extra }) as EventOfInterest;

describe("eventLayers", () => {
  const point = ev({ latitude: 47, longitude: -1.5, category: "show" });
  const area = ev({ bbox_south: 46, bbox_west: -2, bbox_north: 48, bbox_east: -1 });

  it("draws point events as amber dots, areas as dashed rectangles under them", () => {
    const layers = eventLayers([point, area]);
    expect(layers.map((l) => l.id)).toEqual(["event-areas", "events"]);
    const pts = byId(layers, "events") as ScatterplotLayer;
    expect((pts.props.data as { position: number[] }[])[0].position).toEqual([-1.5, 47]);
    const areas = byId(layers, "event-areas") as PolygonLayer;
    expect((areas.props.data as { polygon: number[][] }[])[0].polygon).toEqual([[-2, 46], [-1, 46], [-1, 48], [-2, 48], [-2, 46]]);
    expect(pts.props.pickable).toBe(true);
    expect(areas.props.pickable).toBe(true);
  });

  it("escapes the title in the tooltips, and says which kind of event", () => {
    const [areas, pts] = eventLayers([point, area]) as [PolygonLayer, ScatterplotLayer];
    const pTip = (pts.props.data as { tooltip: string }[])[0].tooltip;
    const aTip = (areas.props.data as { tooltip: string }[])[0].tooltip;
    expect(pTip).toContain("&lt;b&gt;Airshow");
    expect(pTip).toContain("Category: <span");
    expect(pTip).toContain("Event of Interest");
    expect(aTip).toContain("Event Area");
  });

  it("draws nothing for no events", () => {
    expect(eventLayers([])).toEqual([]);
  });
});

describe("rejectedLayers", () => {
  const r = { hex_ident: "A", callsign: null, latitude: 47, longitude: -1.5, altitude: 10_000, reason: "out_of_range", timestamp_ms: 0 } as RejectedPosition;

  it("draws each reject's H3 cell (dashed, on the ground) and its dot at its altitude", () => {
    const layers = rejectedLayers([r, { ...r, latitude: null }], 7);
    const cells = byId(layers, "rejected-cells") as PolygonLayer;
    const cellData = cells.props.data as { polygon: number[][] }[];
    expect(cellData).toHaveLength(1);
    expect(cellData[0].polygon[0]).toEqual([rejectedCell(r, 7)!.boundary[0][1], rejectedCell(r, 7)!.boundary[0][0]]);
    const dots = byId(layers, "rejected") as ScatterplotLayer;
    const d = (dots.props.data as { position: number[]; fill: number[]; tooltip: string }[])[0];
    expect(d.position).toEqual([-1.5, 47, expect.closeTo(3048)]);
    expect(d.fill.slice(0, 3)).toEqual(cssToRgb(REASON_COLORS.out_of_range));
    expect(d.tooltip).toBe(rejectedTooltipHtml(r));
    expect(cells.props.pickable).toBe(false);
    expect(dots.props.pickable).toBe(true);
  });
});
