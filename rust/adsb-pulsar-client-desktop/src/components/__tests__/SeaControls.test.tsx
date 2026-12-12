import { describe, it, expect, vi } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { SeaControls, type SeaControlsProps } from "../SeaControls";

function props(over: Partial<SeaControlsProps> = {}): SeaControlsProps {
  return {
    seamarks: false, onToggleSeamarks: vi.fn(), seamarkOpacity: 0.9, onSeamarkOpacityChange: vi.fn(),
    depthColours: false, onToggleDepthColours: vi.fn(), depthContours: false, onToggleDepthContours: vi.fn(),
    depthOpacity: 0.4, onDepthOpacityChange: vi.fn(),
    seamarkHoverInfo: true, onToggleSeamarkHoverInfo: vi.fn(),
    seamarkDetails: { loading: false, count: 0, error: null, zoomedOut: true },
    ...over,
  };
}

describe("SeaControls", () => {
  it("has three switches", async () => {
    const p = props();
    render(<SeaControls {...p} />);
    await userEvent.click(screen.getByRole("checkbox", { name: /seamarks/i }));
    await userEvent.click(screen.getByRole("checkbox", { name: /depth colours/i }));
    await userEvent.click(screen.getByRole("checkbox", { name: /depth contours/i }));
    expect(p.onToggleSeamarks).toHaveBeenCalledOnce();
    expect(p.onToggleDepthColours).toHaveBeenCalledOnce();
    expect(p.onToggleDepthContours).toHaveBeenCalledOnce();
    expect(screen.queryByRole("slider")).toBeNull();
  });

  it("shows the seamark slider and its zoom hint when seamarks are on", () => {
    const p = props({ seamarks: true });
    render(<SeaControls {...p} />);
    fireEvent.change(screen.getByRole("slider", { name: /seamark opacity/i }), { target: { value: "50" } });
    expect(p.onSeamarkOpacityChange).toHaveBeenCalledWith(0.5);
    expect(screen.getByText(/zoom 9/i)).toBeInTheDocument();
  });

  it("has one depth slider for colours and contours", () => {
    const p = props({ depthContours: true });
    render(<SeaControls {...p} />);
    fireEvent.change(screen.getByRole("slider", { name: /depth opacity/i }), { target: { value: "30" } });
    expect(p.onDepthOpacityChange).toHaveBeenCalledWith(0.3);
  });

  it("shows the depth legend only with the colours on", () => {
    const { rerender } = render(<SeaControls {...props({ depthContours: true })} />);
    expect(screen.queryByText(/depth, m/i)).toBeNull();
    rerender(<SeaControls {...props({ depthColours: true })} />);
    expect(screen.getByText(/depth, m/i)).toBeInTheDocument();
    expect(screen.getByText("0")).toBeInTheDocument();
  });

  it("credits both sources", () => {
    render(<SeaControls {...props({ seamarks: true, depthColours: true })} />);
    expect(screen.getByRole("link", { name: /openseamap/i })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /emodnet/i })).toBeInTheDocument();
  });

  describe("seamark details", () => {
    it("has a hover switch under seamarks", async () => {
      const p = props({ seamarks: true });
      render(<SeaControls {...p} />);
      await userEvent.click(screen.getByRole("checkbox", { name: /describe on hover/i }));
      expect(p.onToggleSeamarkHoverInfo).toHaveBeenCalledOnce();
    });

    it("says what the details are doing", () => {
      const { rerender } = render(<SeaControls {...props({ seamarks: true })} />);
      expect(screen.getByText(/zoom in/i)).toBeInTheDocument();
      rerender(<SeaControls {...props({ seamarks: true, seamarkDetails: { loading: true, count: 0, error: null, zoomedOut: false } })} />);
      expect(screen.getByText(/loading/i)).toBeInTheDocument();
      rerender(<SeaControls {...props({ seamarks: true, seamarkDetails: { loading: false, count: 812, error: null, zoomedOut: false } })} />);
      expect(screen.getByText(/812 seamarks described/i)).toBeInTheDocument();
      rerender(<SeaControls {...props({ seamarks: true, seamarkDetails: { loading: false, count: 0, error: "N46W006: HTTP 504", zoomedOut: false } })} />);
      expect(screen.getByText(/HTTP 504/)).toBeInTheDocument();
    });

    it("says nothing about details with the hover off", () => {
      render(<SeaControls {...props({ seamarks: true, seamarkHoverInfo: false })} />);
      expect(screen.queryByText(/zoom in|loading|described/i)).toBeNull();
    });
  });

  it("has a Ships (AIS) switch only when the page offers one, with the ship count", async () => {
    const { unmount } = render(<SeaControls {...props()} />);
    expect(screen.queryByRole("checkbox", { name: /ships \(ais\)/i })).toBeNull();
    unmount();
    const onToggleShips = vi.fn();
    render(<SeaControls {...props({ ships: { show: false, onToggle: onToggleShips, count: 4 } })} />);
    await userEvent.click(screen.getByRole("checkbox", { name: /ships \(ais\)/i }));
    expect(onToggleShips).toHaveBeenCalledOnce();
    expect(screen.getByText(/4 ships heard/)).toBeInTheDocument();
  });

  it("has a Ship names switch beside Ships (AIS) when the page offers labels", async () => {
    const onToggleLabels = vi.fn();
    const { unmount } = render(
      <SeaControls {...props({ ships: { show: true, onToggle: vi.fn(), count: 2 } })} />,
    );
    expect(screen.queryByRole("checkbox", { name: /ship names/i })).toBeNull();
    unmount();
    render(
      <SeaControls
        {...props({ ships: { show: true, onToggle: vi.fn(), count: 2, labels: { show: false, onToggle: onToggleLabels } } })}
      />,
    );
    const sw = screen.getByRole("checkbox", { name: /ship names/i });
    expect(sw).not.toBeChecked();
    await userEvent.click(sw);
    expect(onToggleLabels).toHaveBeenCalledOnce();
  });

  it("has a Sails (3D) switch beside Ships (AIS) when the page offers it", async () => {
    const onToggleSails = vi.fn();
    const { unmount } = render(<SeaControls {...props({ ships: { show: true, onToggle: vi.fn(), count: 2 } })} />);
    expect(screen.queryByRole("checkbox", { name: /sails/i })).toBeNull();
    unmount();
    render(
      <SeaControls
        {...props({ ships: { show: true, onToggle: vi.fn(), count: 2, sails: { show: true, onToggle: onToggleSails } } })}
      />,
    );
    const sw = screen.getByRole("checkbox", { name: /sails \(3d\)/i });
    expect(sw).toBeChecked();
    await userEvent.click(sw);
    expect(onToggleSails).toHaveBeenCalledOnce();
  });

  it("has AIS stations and Aids to navigation switches when the page offers them, with counts", async () => {
    const onBases = vi.fn();
    const onAtons = vi.fn();
    const { unmount } = render(<SeaControls {...props({ ships: { show: true, onToggle: vi.fn(), count: 2 } })} />);
    expect(screen.queryByRole("checkbox", { name: /ais stations/i })).toBeNull();
    unmount();
    render(
      <SeaControls
        {...props({
          ships: {
            show: true,
            onToggle: vi.fn(),
            count: 2,
            bases: { show: true, onToggle: onBases, count: 1 },
            atons: { show: false, onToggle: onAtons, count: 3 },
          },
        })}
      />,
    );
    await userEvent.click(screen.getByRole("checkbox", { name: /ais stations/i }));
    await userEvent.click(screen.getByRole("checkbox", { name: /aids to navigation/i }));
    expect(onBases).toHaveBeenCalledOnce();
    expect(onAtons).toHaveBeenCalledOnce();
    expect(screen.getByText(/1 base station/)).toBeInTheDocument();
    expect(screen.getByText(/3 aids heard/)).toBeInTheDocument();
  });
});
