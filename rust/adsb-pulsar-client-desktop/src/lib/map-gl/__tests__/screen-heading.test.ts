import { describe, it, expect } from "vitest";
import { screenHeading } from "../screen-heading";

// The direction an aircraft points on screen (degrees clockwise from screen
// up), given its true heading and the camera: needed to draw an icon that
// faces the camera yet points where the aircraft goes.
/** Same direction: equal modulo 360. */
const mod360 = (a: number) => ((a % 360) + 360) % 360;

describe("screenHeading", () => {
  it("is the heading itself on a flat, north-up map", () => {
    for (const h of [0, 45, 90, 180, 270]) expect(mod360(screenHeading(h, 0, 0))).toBeCloseTo(h);
  });

  it("subtracts the map's bearing", () => {
    expect(screenHeading(90, 90, 0)).toBeCloseTo(0);
    expect(mod360(screenHeading(0, 90, 0))).toBeCloseTo(270);
  });

  it("foreshortens the along-view component when tilted", () => {
    // At 60°, north-south on screen is halved: 45° reads as atan(1/0.5).
    expect(screenHeading(45, 0, 60)).toBeCloseTo((Math.atan2(1, 0.5) * 180) / Math.PI);
    // East-west is untouched, north stays north.
    expect(screenHeading(90, 0, 60)).toBeCloseTo(90);
    expect(screenHeading(0, 0, 60)).toBeCloseTo(0);
    expect(Math.abs(screenHeading(180, 0, 60))).toBeCloseTo(180);
  });
});
