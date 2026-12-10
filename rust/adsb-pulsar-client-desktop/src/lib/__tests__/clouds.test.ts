import { describe, expect, it } from "vitest";
import {
  capabilitiesUrl,
  CLOUD_PROTOCOL,
  CLOUDS_WMS_URL,
  cloudTileUrl,
  layerName,
  parseCloudTileUrl,
  parseLatestTime,
  PRODUCT_LAYERS,
  wmsGetMapUrl,
} from "../clouds";

/** Trimmed from a real layer-scoped GetCapabilities answer (2026-12-10). */
const CAPS = `<?xml version="1.0" encoding="UTF-8"?>
<WMS_Capabilities version="1.3.0">
  <Capability>
    <Layer>
      <Layer queryable="1" opaque="0">
        <Name>clm</Name>
        <Title>Cloud Mask - MSG - 0 degree</Title>
        <Dimension name="time" default="2026-12-10T20:15:00Z" units="ISO8601" nearestValue="1">2020-09-01T00:00:00.000Z/2026-12-10T20:15:00.000Z/PT15M</Dimension>
      </Layer>
    </Layer>
  </Capability>
</WMS_Capabilities>`;

const T_CLM = "2026-12-10T20:15:00Z";
const T_IR = "2026-12-10T20:20:00Z";

describe("layers", () => {
  it("cloud cover needs the MSG mask and MTG infrared; cloud tops need CTH", () => {
    expect(PRODUCT_LAYERS.mask).toEqual(["clm", "ir"]);
    expect(PRODUCT_LAYERS.top).toEqual(["cth"]);
    expect(layerName("clm")).toBe("msg_fes:clm");
    expect(layerName("ir")).toBe("mtg_fd:ir105_hrfi");
    expect(layerName("cth")).toBe("msg_fes:cth");
  });
});

describe("capabilitiesUrl", () => {
  it("asks the layer-scoped service, a few KB instead of the whole server's 280 KB", () => {
    expect(capabilitiesUrl("clm")).toBe(
      "https://view.eumetsat.int/geoserver/msg_fes/clm/ows?service=WMS&version=1.3.0&request=GetCapabilities",
    );
    expect(capabilitiesUrl("ir")).toContain("/geoserver/mtg_fd/ir105_hrfi/ows?");
  });
});

describe("parseLatestTime", () => {
  it("reads the time dimension's default, the latest frame", () => {
    expect(parseLatestTime(CAPS)).toEqual({ timeIso: T_CLM, validTimeMs: Date.UTC(2026, 11, 10, 20, 15) });
  });

  it("returns null without a time dimension or with an unreadable date", () => {
    expect(parseLatestTime("<WMS_Capabilities/>")).toBeNull();
    expect(parseLatestTime('<Dimension name="time" default="soon">')).toBeNull();
  });

  it("ignores other dimensions", () => {
    expect(parseLatestTime('<Dimension name="elevation" default="2026-01-01T00:00:00Z">')).toBeNull();
  });
});

describe("cloudTileUrl / parseCloudTileUrl: the URL MapLibre asks our protocol for", () => {
  it("names the product, the theme and each layer's frame, and leaves the bbox to MapLibre", () => {
    const url = cloudTileUrl("mask", "dark", { clm: T_CLM, ir: T_IR });
    expect(url.startsWith(`${CLOUD_PROTOCOL}://mask/dark?`)).toBe(true);
    expect(url.endsWith("&bbox={bbox-epsg-3857}")).toBe(true);
  });

  it("changes with a frame or the theme, so no cache shows an old or wrongly coloured tile", () => {
    const a = cloudTileUrl("top", "dark", { cth: T_CLM });
    expect(a).not.toBe(cloudTileUrl("top", "dark", { cth: "2026-12-10T20:30:00Z" }));
    expect(a).not.toBe(cloudTileUrl("top", "light", { cth: T_CLM }));
  });

  it("round-trips once MapLibre has filled in the bbox", () => {
    const filled = cloudTileUrl("mask", "light", { clm: T_CLM, ir: T_IR }).replace("{bbox-epsg-3857}", "-1.5,2,3,4");
    expect(parseCloudTileUrl(filled)).toEqual({
      product: "mask",
      theme: "light",
      times: { clm: T_CLM, ir: T_IR },
      bbox: [-1.5, 2, 3, 4],
    });
  });

  it("refuses anything else, and a tile missing a layer's frame", () => {
    expect(() => parseCloudTileUrl("https://example.com/x")).toThrow();
    expect(() => parseCloudTileUrl("clouds://mask/dark?clm=x&bbox=0,0,1,1")).toThrow(/ir/);
    expect(() => parseCloudTileUrl("clouds://top/dark?cth=x&bbox=0,0,1")).toThrow(/bbox/);
    expect(() => parseCloudTileUrl("clouds://haze/dark?bbox=0,0,1,1")).toThrow();
  });
});

describe("wmsGetMapUrl: the real EUMETSAT request", () => {
  it("asks one layer at its frame, for a square image of the given bbox", () => {
    const url = wmsGetMapUrl("ir", T_IR, [-10, -20, 30, 40], 608);
    expect(url.startsWith(`${CLOUDS_WMS_URL}?`)).toBe(true);
    const p = new URL(url).searchParams;
    expect(p.get("request")).toBe("GetMap");
    expect(p.get("layers")).toBe("mtg_fd:ir105_hrfi");
    expect(p.get("time")).toBe(T_IR);
    expect(p.get("crs")).toBe("EPSG:3857");
    expect(p.get("bbox")).toBe("-10,-20,30,40");
    expect(p.get("width")).toBe("608");
    expect(p.get("height")).toBe("608");
    expect(p.get("format")).toBe("image/png");
  });
});
