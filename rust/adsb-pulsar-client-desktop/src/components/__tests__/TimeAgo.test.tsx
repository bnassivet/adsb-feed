import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, act } from "@testing-library/react";
import { TimeAgo } from "../TimeAgo";

afterEach(() => {
  vi.useRealTimers();
});

describe("TimeAgo", () => {
  it("renders the age and keeps it current on its own", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-03T12:00:00Z"));
    render(<TimeAgo ms={Date.now() - 5_000} />);
    expect(screen.getByText("5s ago")).toBeInTheDocument();

    act(() => {
      vi.advanceTimersByTime(3_000);
    });
    expect(screen.getByText("8s ago")).toBeInTheDocument();
  });
});
