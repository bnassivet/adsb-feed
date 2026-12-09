import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { DensityResolutionEditor } from "../DensityResolutionEditor";
import { DEFAULT_RESOLUTION_TABLE, H3_APP_ZOOM_MAX, H3_APP_ZOOM_MIN, withResolution } from "@/lib/h3-zoom-resolution";

function renderEditor(over: Partial<Parameters<typeof DensityResolutionEditor>[0]> = {}) {
  const props = {
    table: DEFAULT_RESOLUTION_TABLE,
    onChange: vi.fn(),
    onReset: vi.fn(),
    ...over,
  };
  render(<DensityResolutionEditor {...props} />);
  return props;
}

const selectFor = (zoom: number) => screen.getByLabelText(`H3 resolution at zoom ${zoom}`) as HTMLSelectElement;

describe("DensityResolutionEditor", () => {
  beforeEach(() => localStorage.clear());

  it("lists every zoom level with its resolution", () => {
    renderEditor();
    expect(screen.getAllByRole("combobox")).toHaveLength(H3_APP_ZOOM_MAX - H3_APP_ZOOM_MIN + 1);
    expect(selectFor(10).value).toBe("7");
    expect(selectFor(12).value).toBe("8");
  });

  it("labels each resolution with its cell size", () => {
    renderEditor();
    expect(screen.getAllByRole("option", { name: "7 · 1.4 km" }).length).toBeGreaterThan(0);
  });

  it("reports a change as (zoom, resolution)", async () => {
    const user = userEvent.setup();
    const { onChange } = renderEditor();
    await user.selectOptions(selectFor(10), "9");
    expect(onChange).toHaveBeenCalledWith(10, 9);
  });

  it("highlights the zoom the map is at", () => {
    renderEditor({ currentZoom: 9 });
    expect(selectFor(9).closest("[aria-current]")).toHaveAttribute("aria-current", "true");
    expect(selectFor(10).closest("[aria-current]")).toBeNull();
  });

  it("disables Reset while the table is the default", () => {
    renderEditor();
    expect(screen.getByRole("button", { name: /reset/i })).toBeDisabled();
  });

  it("resets a customised table", async () => {
    const user = userEvent.setup();
    const { onReset } = renderEditor({ table: withResolution(DEFAULT_RESOLUTION_TABLE, 10, 9) });
    await user.click(screen.getByRole("button", { name: /reset/i }));
    expect(onReset).toHaveBeenCalledOnce();
  });

  it("marks the zooms that differ from the default", () => {
    renderEditor({ table: withResolution(DEFAULT_RESOLUTION_TABLE, 10, 9) });
    expect(selectFor(10)).toHaveAttribute("data-custom", "true");
    expect(selectFor(11)).not.toHaveAttribute("data-custom");
  });
});
