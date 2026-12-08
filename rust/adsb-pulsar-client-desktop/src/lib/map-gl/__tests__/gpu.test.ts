import { describe, it, expect } from "vitest";
import { isSoftwareRenderer, softwareRendererWarning } from "../gpu";

describe("isSoftwareRenderer", () => {
  it.each([
    "Google SwiftShader",
    "ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero) (0x0000C0DE)), SwiftShader driver)",
    "llvmpipe (LLVM 15.0.7, 256 bits)",
    "Software Rasterizer",
    "Microsoft Basic Render Driver",
  ])("flags %s", (r) => {
    expect(isSoftwareRenderer(r)).toBe(true);
  });

  it.each(["Apple M4 Max", "ANGLE (Intel, Intel(R) UHD Graphics 620, OpenGL 4.6)", "Mali-G52", "AMD Radeon Pro 5500M"])(
    "accepts %s",
    (r) => {
      expect(isSoftwareRenderer(r)).toBe(false);
    },
  );

  it("does not flag an unknown renderer (the debug extension can be missing)", () => {
    expect(isSoftwareRenderer(null)).toBe(false);
    expect(isSoftwareRenderer("")).toBe(false);
  });
});

describe("softwareRendererWarning", () => {
  it("names the renderer and the consequence", () => {
    const w = softwareRendererWarning("llvmpipe (LLVM 15.0.7, 256 bits)");
    expect(w).toContain("llvmpipe");
    expect(w).toMatch(/hardware/i);
  });

  it("is null on a hardware GPU", () => {
    expect(softwareRendererWarning("Apple M4 Max")).toBeNull();
  });
});
