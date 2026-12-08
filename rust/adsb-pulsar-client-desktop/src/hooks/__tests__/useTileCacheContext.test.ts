import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_TILE_CACHE_SETTINGS, TILE_CACHE_SETTINGS_KEY } from "@/lib/tile-cache/settings";

const fakeStore = { pruneOutside: vi.fn(async () => 0), evictTo: vi.fn(async () => 0) };
vi.mock("@/lib/tile-cache/shared", () => ({ sharedTileStore: () => Promise.resolve(fakeStore) }));

import { useTileCacheContext, EVICT_DEBOUNCE_MS } from "../useTileCacheContext";

const RX = { lat: 47.2, lng: -1.5, alt: null };

beforeEach(() => {
  localStorage.clear();
  fakeStore.pruneOutside.mockClear();
  fakeStore.evictTo.mockClear();
});
afterEach(() => vi.useRealTimers());

describe("useTileCacheContext", () => {
  it("returns a stable getter holding the settings and the receiver footprint", () => {
    const { result, rerender } = renderHook(() => useTileCacheContext(RX));
    const get = result.current;
    rerender();
    expect(result.current).toBe(get);
    expect(get().enabled).toBe(DEFAULT_TILE_CACHE_SETTINGS.enabled);
    expect(get().footprint).toEqual({ lat: 47.2, lon: -1.5, radiusNm: DEFAULT_TILE_CACHE_SETTINGS.radiusNm });
  });

  it("has no footprint without a receiver", () => {
    const { result } = renderHook(() => useTileCacheContext(undefined));
    expect(result.current().footprint).toBeNull();
  });

  it("prunes outside the footprint and evicts to the cap on mount", async () => {
    localStorage.setItem(TILE_CACHE_SETTINGS_KEY, JSON.stringify({ ...DEFAULT_TILE_CACHE_SETTINGS, maxSizeMb: 10 }));
    renderHook(() => useTileCacheContext(RX));
    await vi.waitFor(() => expect(fakeStore.evictTo).toHaveBeenCalledWith(10 * 1024 * 1024));
    expect(fakeStore.pruneOutside).toHaveBeenCalledWith(47.2, -1.5, DEFAULT_TILE_CACHE_SETTINGS.radiusNm);
  });

  it("debounces eviction after stored tiles: one pass per burst", async () => {
    const { result } = renderHook(() => useTileCacheContext(RX));
    await vi.waitFor(() => expect(fakeStore.evictTo).toHaveBeenCalledTimes(1));
    vi.useFakeTimers();
    act(() => {
      for (let i = 0; i < 20; i++) result.current().onStored?.();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(EVICT_DEBOUNCE_MS);
    });
    expect(fakeStore.evictTo).toHaveBeenCalledTimes(2);
  });
});
