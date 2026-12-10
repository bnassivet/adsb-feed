import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CLOUDS_REFRESH_MS, type CloudProduct } from "@/lib/clouds";
import { useCloudLayer } from "../useCloudLayer";

const caps = (time: string) => `<Dimension name="time" default="${time}" units="ISO8601">x</Dimension>`;
const T_CLM = "2026-12-10T20:15:00Z";
const T_IR = "2026-12-10T20:20:00Z";
const T_CTH = "2026-12-10T20:15:00Z";
const T_NEXT = "2026-12-10T20:30:00Z";

/** Answers by layer, as the layer-scoped capabilities would. */
let answers: Record<string, () => Promise<Response>>;
let fetchMock: ReturnType<typeof vi.fn>;
const layerOf = (url: string) => (url.includes("/clm/") ? "clm" : url.includes("/ir105_hrfi/") ? "ir" : "cth");
const calls = (layer: string) => fetchMock.mock.calls.filter(([u]) => layerOf(String(u)) === layer).length;

beforeEach(() => {
  answers = {
    clm: async () => new Response(caps(T_CLM)),
    ir: async () => new Response(caps(T_IR)),
    cth: async () => new Response(caps(T_CTH)),
  };
  fetchMock = vi.fn((url: string) => answers[layerOf(url)]());
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("useCloudLayer", () => {
  it("asks nothing while the layer is off", () => {
    const { result } = renderHook(() => useCloudLayer(false, "mask"));
    expect(fetchMock).not.toHaveBeenCalled();
    expect(result.current.frame).toBeNull();
    expect(result.current.loading).toBe(false);
  });

  it("cloud cover: finds the latest mask and infrared frames; its age is the older one's", async () => {
    const { result } = renderHook(() => useCloudLayer(true, "mask"));
    expect(result.current.loading).toBe(true);
    await waitFor(() => expect(result.current.frame).not.toBeNull());
    expect(result.current.frame).toEqual({ times: { clm: T_CLM, ir: T_IR }, validTimeMs: Date.parse(T_CLM) });
    expect(calls("clm")).toBe(1);
    expect(calls("ir")).toBe(1);
    expect(calls("cth")).toBe(0);
  });

  it("is not ready until every layer has answered", async () => {
    let release: (r: Response) => void = () => {};
    answers.ir = () => new Promise<Response>((r) => (release = r));
    const { result } = renderHook(() => useCloudLayer(true, "mask"));
    await waitFor(() => expect(calls("clm")).toBe(1));
    expect(result.current.frame).toBeNull();
    await act(async () => release(new Response(caps(T_IR))));
    await waitFor(() => expect(result.current.frame?.times.ir).toBe(T_IR));
  });

  it("cloud tops: one layer", async () => {
    const { result } = renderHook(() => useCloudLayer(true, "top"));
    await waitFor(() => expect(result.current.frame).toEqual({ times: { cth: T_CTH }, validTimeMs: Date.parse(T_CTH) }));
  });

  it("checks again every CLOUDS_REFRESH_MS and moves to the new frame", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { result } = renderHook(() => useCloudLayer(true, "top"));
    await waitFor(() => expect(result.current.frame?.times.cth).toBe(T_CTH));
    answers.cth = async () => new Response(caps(T_NEXT));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(CLOUDS_REFRESH_MS);
    });
    await waitFor(() => expect(result.current.frame?.times.cth).toBe(T_NEXT));
  });

  it("keeps the last frame when a check fails, and names the layer", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { result } = renderHook(() => useCloudLayer(true, "mask"));
    await waitFor(() => expect(result.current.frame).not.toBeNull());
    answers.ir = async () => {
      throw new TypeError("Load failed");
    };
    await act(async () => {
      await vi.advanceTimersByTimeAsync(CLOUDS_REFRESH_MS);
    });
    await waitFor(() => expect(result.current.error).toMatch(/infrared.*Load failed/i));
    expect(result.current.frame?.times).toEqual({ clm: T_CLM, ir: T_IR });
  });

  it("reports an answer without a time dimension, or an HTTP error", async () => {
    answers.cth = async () => new Response("<ServiceExceptionReport/>");
    const { result, unmount } = renderHook(() => useCloudLayer(true, "top"));
    await waitFor(() => expect(result.current.error).toMatch(/no frame time/i));
    expect(result.current.loading).toBe(false);
    unmount();
    answers.clm = async () => new Response("down", { status: 502 });
    const second = renderHook(() => useCloudLayer(true, "mask"));
    await waitFor(() => expect(second.result.current.error).toMatch(/502/));
  });

  it("switching product asks only for layers it lacks, and never shows the other product's frame", async () => {
    const { result, rerender } = renderHook(({ p }: { p: CloudProduct }) => useCloudLayer(true, p), { initialProps: { p: "mask" } });
    await waitFor(() => expect(result.current.frame).not.toBeNull());
    let release: (r: Response) => void = () => {};
    answers.cth = () => new Promise<Response>((r) => (release = r));
    rerender({ p: "top" });
    expect(result.current.frame).toBeNull();
    await act(async () => release(new Response(caps(T_NEXT))));
    await waitFor(() => expect(result.current.frame?.times).toEqual({ cth: T_NEXT }));
    rerender({ p: "mask" });
    expect(result.current.frame?.times).toEqual({ clm: T_CLM, ir: T_IR });
    expect(calls("clm")).toBe(1);
  });

  it("shows the frame it has at once when switched back on within the refresh interval", async () => {
    const { result, rerender } = renderHook(({ on }: { on: boolean }) => useCloudLayer(on, "top"), { initialProps: { on: true } });
    await waitFor(() => expect(result.current.frame).not.toBeNull());
    rerender({ on: false });
    expect(result.current.frame).toBeNull();
    rerender({ on: true });
    expect(result.current.frame?.times.cth).toBe(T_CTH);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("reload asks every layer again", async () => {
    const { result } = renderHook(() => useCloudLayer(true, "mask"));
    await waitFor(() => expect(result.current.frame).not.toBeNull());
    act(() => result.current.reload());
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(4));
  });
});
