import { describe, it, expect } from "vitest";
import { render, screen } from "@testing-library/react";
import { AltitudeLegend } from "../AltitudeLegend";

describe("AltitudeLegend", () => {
  it("renders altitude labels", () => {
    render(<AltitudeLegend />);
    expect(screen.getByText("50k")).toBeInTheDocument();
    expect(screen.getByText("25k")).toBeInTheDocument();
    expect(screen.getByText("0")).toBeInTheDocument();
  });

  it("renders ft unit label", () => {
    render(<AltitudeLegend />);
    expect(screen.getByText("ft")).toBeInTheDocument();
  });

  describe("light theme", () => {
    it("labels the altitudes where the scale changes hue", () => {
      render(<AltitudeLegend theme="light" />);
      for (const label of ["40k", "20k", "10k", "0"]) expect(screen.getByText(label)).toBeInTheDocument();
    });

    it("uses dark label text, readable on a light map", () => {
      render(<AltitudeLegend theme="light" />);
      expect(screen.getByText("40k").className).not.toMatch(/text-white/);
      expect(screen.getByText("ft").className).not.toMatch(/text-white/);
    });

    it("places gradient stops at their altitude, not evenly", () => {
      const { container } = render(<AltitudeLegend theme="light" />);
      const bar = container.querySelector("[data-testid='altitude-gradient']") as HTMLElement;
      const positions = [...bar.style.background.matchAll(/\)\s+([\d.]+)%/g)].map(m => Number(m[1]));
      // Top = 51,000 ft at 0 %; 11,000 ft is ~78 % of the way down; 0 ft at the bottom.
      expect(positions[0]).toBe(0);
      expect(positions).toContain(78.4);
      expect(positions[positions.length - 1]).toBe(100);
    });

    it("places each label at its altitude", () => {
      render(<AltitudeLegend theme="light" />);
      expect(screen.getByText("10k").style.top).toBe("80.4%");
      expect(screen.getByText("0").style.top).toBe("100%");
    });
  });
});
