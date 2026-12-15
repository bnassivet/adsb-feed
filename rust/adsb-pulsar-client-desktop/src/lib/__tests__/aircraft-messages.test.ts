import { describe, expect, it } from "vitest";
import {
  formatMessageTime,
  fromOpenSkyRow,
  fromOpenSkyState,
  countBySource,
  mergeMessages,
  messageKey,
  toMessageRow,
  type SbsMessageRow,
} from "@/lib/aircraft-messages";
import type { OpenSkyStateRow, RawSbsRecord } from "@/lib/types";
import type { OpenSkyState } from "@/lib/opensky";

const MSG3 = "MSG,3,1,1,A1B2C3,1,2024/01/15,10:30:00.000,2024/01/15,10:30:00.000,,35000,,,45.5017,-73.5673,,,0,0,0,0";
const MSG4 = "MSG,4,1,1,A1B2C3,1,2024/01/15,10:30:00.400,2024/01/15,10:30:00.400,,,451,87.5,,,-640,,,,,0";
const MSG1 = "MSG,1,1,1,A1B2C3,1,2024/01/15,10:30:01.000,2024/01/15,10:30:01.000,AFR123  ,,,,,,,,,,,0";
const MSG6 = "MSG,6,1,1,A1B2C3,1,2024/01/15,10:30:02.000,2024/01/15,10:30:02.000,,34975,,,,,,7700,-1,-1,0,-1";

function rec(raw: string, timestamp_ms: number, transmission_type: number | null = null): RawSbsRecord {
  return { hex_ident: "A1B2C3", msg_type: "MSG", transmission_type, timestamp: "", timestamp_ms, raw_message: raw, source_id: "s" };
}

describe("toMessageRow", () => {
  it("reads an airborne position", () => {
    const row = toMessageRow(rec(MSG3, 1000, 3));
    expect(row).toMatchObject({
      timeMs: 1000,
      transmissionType: 3,
      altitude: 35000,
      lat: 45.5017,
      lon: -73.5673,
      groundSpeed: null,
      callsign: null,
      onGround: false,
      raw: MSG3,
    });
  });

  it("reads a velocity message, vertical rate included", () => {
    expect(toMessageRow(rec(MSG4, 1, 4))).toMatchObject({ groundSpeed: 451, track: 87.5, verticalRate: -640, altitude: null });
  });

  it("trims the callsign", () => {
    expect(toMessageRow(rec(MSG1, 1, 1)).callsign).toBe("AFR123");
  });

  it("reads squawk and the -1 flags as true", () => {
    expect(toMessageRow(rec(MSG6, 1, 6))).toMatchObject({ squawk: "7700", alert: true, emergency: true, spi: false, onGround: true });
  });

  it("takes the transmission type from the line when the record has none", () => {
    expect(toMessageRow(rec(MSG4, 1, null)).transmissionType).toBe(4);
  });

  it("survives a short or foreign line", () => {
    const row = toMessageRow(rec("STA,,5,179,400AE7,10103,2008/11/28,14:58:51.153", 7));
    expect(row).toMatchObject({ timeMs: 7, transmissionType: null, altitude: null, lat: null, raw: "STA,,5,179,400AE7,10103,2008/11/28,14:58:51.153" });
  });
});

describe("messageKey", () => {
  it("is the time and the line, so a repeat of the same line is the same row", () => {
    expect(messageKey(toMessageRow(rec(MSG3, 5)))).toBe(messageKey(toMessageRow(rec(MSG3, 5))));
    expect(messageKey(toMessageRow(rec(MSG3, 5)))).not.toBe(messageKey(toMessageRow(rec(MSG3, 6))));
  });
});

describe("mergeMessages", () => {
  const row = (raw: string, t: number): SbsMessageRow => toMessageRow(rec(raw, t));

  it("appends newer rows in time order", () => {
    const merged = mergeMessages([row(MSG3, 1)], [row(MSG4, 2), row(MSG1, 3)]);
    expect(merged.map((r) => r.timeMs)).toEqual([1, 2, 3]);
  });

  it("drops rows already held (backfill and live overlap at the seam)", () => {
    const merged = mergeMessages([row(MSG3, 1), row(MSG4, 2)], [row(MSG4, 2), row(MSG1, 3)]);
    expect(merged.map((r) => r.timeMs)).toEqual([1, 2, 3]);
  });

  it("orders a backfill that arrives after live rows", () => {
    const merged = mergeMessages([row(MSG1, 30)], [row(MSG3, 10), row(MSG4, 20)]);
    expect(merged.map((r) => r.timeMs)).toEqual([10, 20, 30]);
  });

  it("keeps every row of a long flight: no cap drops the oldest", () => {
    const backfill = Array.from({ length: 12_000 }, (_, i) => row(MSG3, i));
    const merged = mergeMessages(backfill.slice(0, 8_000), backfill.slice(8_000));
    expect(merged).toHaveLength(12_000);
    expect(merged[0].timeMs).toBe(0);
    expect(merged[merged.length - 1].timeMs).toBe(11_999);
  });

  it("returns the same array when nothing is new", () => {
    const existing = [row(MSG3, 1)];
    expect(mergeMessages(existing, [])).toBe(existing);
    expect(mergeMessages(existing, [row(MSG3, 1)])).toBe(existing);
  });
});

describe("formatMessageTime", () => {
  it("shows milliseconds, which tell apart the several messages of one second", () => {
    // 2024-01-15 10:30:00.045 UTC
    expect(formatMessageTime(1_705_314_600_045, "UTC")).toBe("10:30:00.045");
  });
});

const storedState: OpenSkyStateRow = {
  icao24: "a1b2c3",
  time_position_s: 1_705_314_600,
  fetched_ms: 1_705_314_605_000,
  data_time_s: 1_705_314_604,
  callsign: "AFR123  ",
  latitude: 45.5,
  longitude: -73.5,
  altitude_ft: 35000,
  ground_speed_kt: 451,
  track_deg: 87.5,
  vertical_rate_fpm: -640,
  on_ground: false,
  matched: "icao24",
};

describe("OpenSky rows", () => {
  it("marks receiver lines as from the receiver", () => {
    expect(toMessageRow(rec(MSG3, 1, 3)).source).toBe("receiver");
  });

  it("reads a stored OpenSky state at its position time", () => {
    expect(fromOpenSkyRow(storedState)).toMatchObject({
      source: "opensky",
      timeMs: 1_705_314_600_000,
      transmissionType: null,
      callsign: "AFR123",
      altitude: 35000,
      groundSpeed: 451,
      track: 87.5,
      lat: 45.5,
      lon: -73.5,
      verticalRate: -640,
      squawk: null,
      onGround: false,
    });
  });

  it("reads a live OpenSky state, squawk included", () => {
    const live: OpenSkyState = {
      icao24: "a1b2c3",
      time_position: 1_705_314_600,
      latitude: 45.5,
      longitude: -73.5,
      altitude_ft: 35000,
      on_ground: false,
      squawk: "7700",
    };
    expect(fromOpenSkyState(live)).toMatchObject({ source: "opensky", timeMs: 1_705_314_600_000, squawk: "7700", altitude: 35000 });
  });

  it("skips a live state without a position time", () => {
    expect(fromOpenSkyState({ icao24: "a1b2c3", on_ground: false })).toBeNull();
  });

  it("is the same row live and stored: OpenSky repeats a frozen position across polls", () => {
    const live = fromOpenSkyState({ icao24: "a1b2c3", time_position: 1_705_314_600, on_ground: false })!;
    expect(messageKey(live)).toBe(messageKey(fromOpenSkyRow(storedState)));
    expect(mergeMessages([fromOpenSkyRow(storedState)], [live])).toHaveLength(1);
  });

  it("never merges a receiver line with an OpenSky state of the same time", () => {
    const receiver = toMessageRow(rec(MSG3, 1_705_314_600_000, 3));
    expect(mergeMessages([receiver], [fromOpenSkyRow(storedState)])).toHaveLength(2);
  });
});

describe("countBySource", () => {
  it("counts receiver lines and OpenSky states apart", () => {
    const rows = [toMessageRow(rec(MSG3, 1, 3)), toMessageRow(rec(MSG4, 2, 4)), fromOpenSkyRow(storedState)];
    expect(countBySource(rows)).toEqual({ receiver: 2, opensky: 1 });
  });
});
