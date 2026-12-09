import { describe, expect, it } from "vitest";
import { render, screen } from "@testing-library/react";
import { WindSpeedLegend } from "../WindSpeedLegend";
import { PARTICLE_COLORS } from "@/lib/wind-particles";
import { FIELD_RAMP_KT, WIND_SPEED_RAMP } from "@/lib/wind-field-raster";

describe("WindSpeedLegend", () => {
  it("lists every speed range, fastest at the top", () => {
    render(<WindSpeedLegend theme="dark" />);

    const labels = screen.getAllByTestId("wind-speed-label").map((el) => el.textContent);
    expect(labels).toEqual(["≥100", "80–100", "60–80", "40–60", "20–40", "<20"]);
  });

  it("names the unit", () => {
    render(<WindSpeedLegend theme="dark" />);

    expect(screen.getByText("kt")).toBeInTheDocument();
  });

  it("uses the particle layer's colours for the theme", () => {
    const { unmount } = render(<WindSpeedLegend theme="dark" />);
    let swatches = screen.getAllByTestId("wind-speed-swatch");
    expect(swatches[0]).toHaveStyle({ backgroundColor: PARTICLE_COLORS.dark[5] });
    expect(swatches[5]).toHaveStyle({ backgroundColor: PARTICLE_COLORS.dark[0] });
    unmount();

    render(<WindSpeedLegend theme="light" />);
    swatches = screen.getAllByTestId("wind-speed-swatch");
    expect(swatches[2]).toHaveStyle({ backgroundColor: PARTICLE_COLORS.light[3] });
  });

  it("shows no gradient while only particles are drawn", () => {
    render(<WindSpeedLegend theme="dark" />);

    expect(screen.queryByTestId("wind-speed-gradient")).not.toBeInTheDocument();
  });

  describe("with the speed field drawn", () => {
    it("is one continuous bar built from the field's ramp, fastest at the top", () => {
      render(<WindSpeedLegend theme="dark" field />);

      const bar = screen.getByTestId("wind-speed-gradient");
      const css = bar.style.backgroundImage;
      expect(css).toContain("linear-gradient(to top");
      const [first] = WIND_SPEED_RAMP;
      expect(css).toContain(`rgb(${first.rgb.join(", ")}) 0%`);
      expect(screen.queryAllByTestId("wind-speed-swatch")).toHaveLength(0);
    });

    it("labels the ramp's stops, fastest at the top", () => {
      render(<WindSpeedLegend theme="dark" field />);

      const labels = screen.getAllByTestId("wind-speed-label").map((el) => el.textContent);
      expect(labels).toEqual([...FIELD_RAMP_KT].reverse().map((kt, i) => (i === 0 ? `≥${kt}` : `${kt}`)));
    });
  });
});
