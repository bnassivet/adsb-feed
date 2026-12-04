import { describe, it, expect, beforeEach } from "vitest";
import { tableToIPC, makeTable, vectorFromArray, Float64, Utf8, Bool, Int64 } from "apache-arrow";
import { mockInvokeResponse, clearMockResponses } from "@/test/mocks/tauri";
import { preloadHistory } from "../history-preload";

/** The columns `query_bbox_arrow_sync` selects, in its order. */
function positionsIPC(hex: string, timestampMs: number): ArrayBuffer {
  const table = makeTable({
    hex_ident: vectorFromArray([hex], new Utf8()),
    callsign: vectorFromArray(["LD0001"], new Utf8()),
    latitude: vectorFromArray([47.2], new Float64()),
    longitude: vectorFromArray([-1.5], new Float64()),
    altitude: vectorFromArray([35000], new Float64()),
    ground_speed: vectorFromArray([450], new Float64()),
    track: vectorFromArray([90], new Float64()),
    vertical_rate: vectorFromArray([0], new Float64()),
    squawk: vectorFromArray([null], new Utf8()),
    is_on_ground: vectorFromArray([false], new Bool()),
    timestamp_ms: vectorFromArray([BigInt(timestampMs)], new Int64()),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- makeTable generics don't match Vector types
  } as any);
  const bytes = tableToIPC(table, "stream");
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

/** Each `query_bbox_arrow` call's arguments, in order. */
let calls: unknown[] = [];

/** Answer `query_bbox_arrow` with `answer`, recording each call. */
function answerArrow(answer: () => unknown): void {
  mockInvokeResponse("query_bbox_arrow", (args: unknown) => {
    calls.push(args);
    return answer();
  });
}

describe("preloadHistory", () => {
  beforeEach(() => {
    clearMockResponses();
    calls = [];
  });

  it("loads positions as Arrow, not JSON, from the start of the window to now", async () => {
    // No `query_bbox` mock: a JSON call would throw.
    answerArrow(() => positionsIPC("F00001", 1_000));

    const records = await preloadHistory(500);

    expect(calls).toEqual([{
      query: { north: 90, south: -90, east: 180, west: -180, start_ms: 500, end_ms: null, limit: 1_000_000 },
    }]);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ hex_ident: "F00001", callsign: "LD0001", timestamp_ms: 1_000, altitude: 35000 });
  });

  it("returns no records for an empty answer", async () => {
    answerArrow(() => new ArrayBuffer(0));

    expect(await preloadHistory(0)).toEqual([]);
  });

  it("shares one request between overlapping calls", async () => {
    // StrictMode mounts, unmounts and remounts in dev: the 1M-row query must run once.
    let resolve!: (bytes: ArrayBuffer) => void;
    answerArrow(() => new Promise<ArrayBuffer>((r) => (resolve = r)));

    const first = preloadHistory(0);
    const second = preloadHistory(0);
    resolve(positionsIPC("F00002", 2_000));

    expect(calls).toHaveLength(1);
    expect(await second).toEqual(await first);
  });

  it("asks again once the previous request has settled", async () => {
    answerArrow(() => positionsIPC("F00003", 3_000));
    await preloadHistory(0);

    answerArrow(() => Promise.reject(new Error("Storage not available")));
    await expect(preloadHistory(0)).rejects.toThrow("Storage not available");
    answerArrow(() => positionsIPC("F00004", 4_000));
    const records = await preloadHistory(0);

    expect(calls).toHaveLength(3);
    expect(records[0].hex_ident).toBe("F00004");
  });
});
