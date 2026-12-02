import { describe, expect, it } from "vitest";
import { act, renderHook } from "@testing-library/react";
import { useOpenSkyFollow } from "../useOpenSkyFollow";

describe("useOpenSkyFollow", () => {
  it("follows and stops following an aircraft by its hex, whatever the key it is asked by", () => {
    const { result } = renderHook(() => useOpenSkyFollow(["3C6444", "39DE4F"]));
    expect(result.current.followed).toEqual([]);
    act(() => result.current.toggle("osky:3c6444"));
    expect(result.current.followed).toEqual(["3C6444"]);
    expect(result.current.isFollowed("3C6444")).toBe(true);
    act(() => result.current.toggle("3C6444"));
    expect(result.current.followed).toEqual([]);
  });

  it("forgets an aircraft that is no longer known anywhere", () => {
    const { result, rerender } = renderHook(({ known }) => useOpenSkyFollow(known), {
      initialProps: { known: ["3C6444"] },
    });
    act(() => result.current.toggle("3C6444"));
    rerender({ known: [] });
    expect(result.current.followed).toEqual([]);
  });

  it("pins an aircraft, following it too, and stopping following unpins it", () => {
    const { result } = renderHook(() => useOpenSkyFollow(["3C6444"]));
    act(() => result.current.togglePin("osky:3c6444"));
    expect(result.current.pinned).toEqual(["3C6444"]);
    expect(result.current.isPinned("3C6444")).toBe(true);
    expect(result.current.followed).toEqual(["3C6444"]);
    // Unpinning keeps it followed, within the default limits.
    act(() => result.current.togglePin("3C6444"));
    expect(result.current.pinned).toEqual([]);
    expect(result.current.followed).toEqual(["3C6444"]);
    act(() => result.current.togglePin("3C6444"));
    act(() => result.current.toggle("3C6444"));
    expect(result.current.followed).toEqual([]);
    expect(result.current.pinned).toEqual([]);
  });

  it("forgets a pin along with an aircraft no longer known anywhere", () => {
    const { result, rerender } = renderHook(({ known }) => useOpenSkyFollow(known), {
      initialProps: { known: ["3C6444"] },
    });
    act(() => result.current.togglePin("3C6444"));
    rerender({ known: [] });
    expect(result.current.pinned).toEqual([]);
  });

  it("follows already pinned when asked to, and unfollowing ignores the request", () => {
    const { result } = renderHook(() => useOpenSkyFollow(["3C6444"]));
    act(() => result.current.toggle("osky:3c6444", { pin: true }));
    expect(result.current.followed).toEqual(["3C6444"]);
    expect(result.current.pinned).toEqual(["3C6444"]);
    act(() => result.current.toggle("3C6444", { pin: true }));
    expect(result.current.followed).toEqual([]);
    expect(result.current.pinned).toEqual([]);
  });
});
