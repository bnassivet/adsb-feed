import { describe, it, expect } from "vitest";
import type { PolygonLayer } from "@deck.gl/layers";
import { MapPicker, PICKER_LAYER_ID, pickerLayer } from "../picker";

describe("MapPicker", () => {
  it("point mode: one click gives the point", () => {
    const p = new MapPicker("point");
    expect(p.click({ lat: 47, lng: -1.5 })).toEqual({ type: "point", lat: 47, lng: -1.5 });
  });

  it("area mode: the first click sets a corner, the second gives the box, in any order", () => {
    const p = new MapPicker("area");
    expect(p.click({ lat: 47, lng: -1 })).toBeNull();
    expect(p.click({ lat: 46, lng: -2 })).toEqual({ type: "area", north: 47, south: 46, east: -1, west: -2 });
    // And starts over.
    expect(p.click({ lat: 45, lng: 0 })).toBeNull();
  });

  it("the rubber band follows the pointer once a corner is set", () => {
    const p = new MapPicker("area");
    expect(p.band({ lat: 46, lng: -2 })).toBeNull();
    p.click({ lat: 47, lng: -1 });
    expect(p.band({ lat: 46, lng: -2 })).toEqual([[-2, 46], [-1, 46], [-1, 47], [-2, 47], [-2, 46]]);
    expect(new MapPicker("point").band({ lat: 46, lng: -2 })).toBeNull();
  });
});

describe("pickerLayer", () => {
  it("an amber dashed rectangle on the ground, never picked", () => {
    const layer = pickerLayer([[-2, 46], [-1, 46], [-1, 47], [-2, 47], [-2, 46]]) as PolygonLayer;
    expect(layer.id).toBe(PICKER_LAYER_ID);
    expect(layer.props.pickable).toBe(false);
    expect(layer.props.getLineWidth).toBe(2);
    expect((layer.props as unknown as { getDashArray: unknown }).getDashArray).toEqual([3, 2]);
    expect((layer.props.parameters as { depthCompare?: string }).depthCompare).toBe("always");
  });
});
