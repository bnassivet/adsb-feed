"use client";
/**
 * The SQL panel's frame: docked on the right of the map (resizable,
 * collapsible) or floating. Its third place, a tab beside Live and Analysis,
 * is drawn by the page in the table's area; `SqlTabControls` are that tab's
 * buttons. Same behaviour as DBHistoryPanel, kept separate by choice; wider,
 * and its body does not scroll as a whole (the grid and lists scroll
 * themselves).
 */
import { useCallback, type ReactNode } from "react";

const MIN_DOCKED_WIDTH = 320;
const MAX_DOCKED_WIDTH = 1000;
const COLLAPSED_WIDTH = 32;
const MIN_FLOAT_WIDTH = 420;
const MIN_FLOAT_HEIGHT = 320;

/** Where a docked panel sits: right of the map, or a tab in the table's area. */
export type SqlDock = "right" | "bottom";

const DOCK_TITLE: Record<SqlDock, string> = {
  right: "Dock on the right side",
  bottom: "Dock as a tab beside Live and Analysis",
};

interface Props {
  isOpen: boolean;
  onToggle: () => void;
  /** Docked mode: expanded width */
  width: number;
  onWidthChange: (w: number) => void;
  /** Docked expanded vs collapsed */
  dockedExpanded: boolean;
  onDockedExpandedChange: (v: boolean) => void;
  /** Where it docks back to from floating; "bottom" is drawn by the page, not here. */
  dock: SqlDock;
  onDockChange: (dock: SqlDock) => void;
  /** Floating mode */
  floating: boolean;
  onFloatingChange: (v: boolean) => void;
  /** Floating position/size */
  floatX: number;
  floatY: number;
  floatW: number;
  floatH: number;
  onFloatPosChange: (x: number, y: number) => void;
  onFloatSizeChange: (w: number, h: number) => void;
  children?: ReactNode;
}

export function SqlWorkbookPanel({
  isOpen,
  onToggle,
  width,
  onWidthChange,
  dockedExpanded,
  onDockedExpandedChange,
  floating,
  onFloatingChange,
  dock,
  onDockChange,
  floatX,
  floatY,
  floatW,
  floatH,
  onFloatPosChange,
  onFloatSizeChange,
  children,
}: Props) {
  if (!isOpen) return null;

  if (floating) {
    return (
      <FloatingPanel
        x={floatX}
        y={floatY}
        w={floatW}
        h={floatH}
        onPosChange={onFloatPosChange}
        onSizeChange={onFloatSizeChange}
        onClose={onToggle}
        onPin={() => onFloatingChange(false)}
        pinTitle={DOCK_TITLE[dock]}
        pinIcon={dock === "bottom" ? <BottomDockIcon /> : <RightDockIcon />}
      >
        {children}
      </FloatingPanel>
    );
  }

  if (!dockedExpanded) {
    return (
      <div
        data-testid="sql-panel-docked"
        className="flex flex-col items-center justify-center bg-slate-900 border-l border-slate-700 flex-shrink-0"
        style={{ width: COLLAPSED_WIDTH }}
      >
        <button
          onClick={() => onDockedExpandedChange(true)}
          title="Expand SQL"
          className="p-1 text-cyan-400 hover:text-cyan-200 hover:bg-slate-700 rounded transition text-xs font-mono"
        >
          {"<<"}
        </button>
      </div>
    );
  }

  return (
    <DockedPanel
      onMoveToTab={() => onDockChange("bottom")}
      width={width}
      onWidthChange={onWidthChange}
      onCollapse={() => onDockedExpandedChange(false)}
      onUnpin={() => onFloatingChange(true)}
    >
      {children}
    </DockedPanel>
  );
}

function DockedPanel({
  onMoveToTab,
  width,
  onWidthChange,
  onCollapse,
  onUnpin,
  children,
}: {
  onMoveToTab: () => void;
  width: number;
  onWidthChange: (w: number) => void;
  onCollapse: () => void;
  onUnpin: () => void;
  children?: ReactNode;
}) {
  // Self-contained drag: listeners created on mousedown capture the start width/x and are removed
  // on mouseup. Avoids render-time ref writes and handler self-reference. Right-docked, so moving
  // left expands (delta = startX - clientX).
  const handleMouseDown = useCallback(
    (e: React.MouseEvent) => {
      e.preventDefault();
      const startX = e.clientX;
      const startWidth = width;

      function onMove(ev: MouseEvent) {
        const delta = startX - ev.clientX;
        onWidthChange(Math.max(MIN_DOCKED_WIDTH, Math.min(MAX_DOCKED_WIDTH, startWidth + delta)));
      }
      function onUp() {
        document.body.style.userSelect = "";
        document.body.style.cursor = "";
        document.removeEventListener("mousemove", onMove);
        document.removeEventListener("mouseup", onUp);
      }

      document.body.style.userSelect = "none";
      document.body.style.cursor = "col-resize";
      document.addEventListener("mousemove", onMove);
      document.addEventListener("mouseup", onUp);
    },
    [width, onWidthChange],
  );

  return (
    <div
      data-testid="sql-panel-docked"
      className="flex flex-row bg-slate-900 border-l border-slate-700 flex-shrink-0 overflow-hidden"
      style={{ width }}
    >
      {/* Left edge: draggable resize strip */}
      <div
        role="separator"
        aria-orientation="vertical"
        aria-label="Resize SQL panel"
        onMouseDown={handleMouseDown}
        className="w-1 cursor-col-resize bg-slate-700 hover:bg-cyan-500 transition-colors flex-shrink-0"
      />

      {/* Panel content */}
      <div className="flex-1 overflow-hidden flex flex-col min-w-0 min-h-0">
        {/* Header */}
        <div className="flex items-center justify-between px-3 py-2 border-b border-slate-700 flex-shrink-0">
          <span className="text-xs font-semibold text-cyan-400 uppercase tracking-wide">
            SQL
          </span>
          <div className="flex items-center gap-1">
            <button
              onClick={onMoveToTab}
              title={DOCK_TITLE.bottom}
              className="p-1 text-slate-400 hover:text-cyan-300 hover:bg-slate-700 rounded transition"
            >
              <BottomDockIcon />
            </button>
            <button
              onClick={onUnpin}
              title="Undock to floating window"
              className="p-1 text-slate-400 hover:text-cyan-300 hover:bg-slate-700 rounded transition"
            >
              <svg width="14" height="14" viewBox="0 0 14 14" fill="none">
                <rect x="1" y="1" width="12" height="12" rx="2" stroke="currentColor" strokeWidth="1.5" fill="none" strokeDasharray="3 2" />
              </svg>
            </button>
            <button
              onClick={onCollapse}
              title="Collapse panel"
              className="p-1 text-slate-400 hover:text-slate-200 hover:bg-slate-700 rounded transition text-xs font-mono"
            >
              {">>"}
            </button>
          </div>
        </div>

        {/* Body */}
        <div className="flex-1 min-h-0 flex flex-col">{children}</div>
      </div>
    </div>
  );
}

function FloatingPanel({
  x,
  y,
  w,
  h,
  onPosChange,
  onSizeChange,
  onClose,
  onPin,
  pinTitle,
  pinIcon,
  children,
}: {
  x: number;
  y: number;
  w: number;
  h: number;
  onPosChange: (x: number, y: number) => void;
  onSizeChange: (w: number, h: number) => void;
  onClose: () => void;
  onPin: () => void;
  pinTitle: string;
  pinIcon: ReactNode;
  children?: ReactNode;
}) {
  // Self-contained drag/resize: each mousedown captures the start mouse/position/size in the
  // closure and attaches move/up listeners removed on mouseup. Avoids ref-backed drag state and
  // handler self-reference (Rules of React / React Compiler safe).
  const handleDragDown = useCallback(
    (e: React.MouseEvent) => {
      e.preventDefault();
      const mx = e.clientX;
      const my = e.clientY;
      const startX = x;
      const startY = y;

      function onMove(ev: MouseEvent) {
        onPosChange(startX + (ev.clientX - mx), startY + (ev.clientY - my));
      }
      function onUp() {
        document.body.style.userSelect = "";
        document.body.style.cursor = "";
        document.removeEventListener("mousemove", onMove);
        document.removeEventListener("mouseup", onUp);
      }

      document.body.style.userSelect = "none";
      document.body.style.cursor = "move";
      document.addEventListener("mousemove", onMove);
      document.addEventListener("mouseup", onUp);
    },
    [x, y, onPosChange],
  );

  const handleResizeDown = useCallback(
    (e: React.MouseEvent) => {
      e.preventDefault();
      const mx = e.clientX;
      const my = e.clientY;
      const startW = w;
      const startH = h;

      function onMove(ev: MouseEvent) {
        onSizeChange(
          Math.max(MIN_FLOAT_WIDTH, startW + (ev.clientX - mx)),
          Math.max(MIN_FLOAT_HEIGHT, startH + (ev.clientY - my)),
        );
      }
      function onUp() {
        document.body.style.userSelect = "";
        document.body.style.cursor = "";
        document.removeEventListener("mousemove", onMove);
        document.removeEventListener("mouseup", onUp);
      }

      document.body.style.userSelect = "none";
      document.body.style.cursor = "nwse-resize";
      document.addEventListener("mousemove", onMove);
      document.addEventListener("mouseup", onUp);
    },
    [w, h, onSizeChange],
  );

  return (
    <div
      data-testid="sql-panel-floating"
      className="fixed z-[1100] flex flex-col bg-slate-900 border border-slate-600 rounded-lg shadow-2xl overflow-hidden"
      style={{ left: x, top: y, width: w, height: h }}
    >
      {/* Title bar — draggable */}
      <div
        onMouseDown={handleDragDown}
        className="flex items-center justify-between px-3 py-2 bg-slate-800 border-b border-slate-700 cursor-move flex-shrink-0"
      >
        <span className="text-xs font-semibold text-cyan-400 uppercase tracking-wide">
          SQL
        </span>
        <div className="flex items-center gap-1">
          <button
            onClick={onPin}
            title={pinTitle}
            className="p-1 text-slate-400 hover:text-cyan-300 hover:bg-slate-700 rounded transition"
          >
            {pinIcon}
          </button>
          <button
            onClick={onClose}
            title="Close"
            className="p-1 text-slate-400 hover:text-red-400 hover:bg-slate-700 rounded transition text-xs font-mono"
          >
            ×
          </button>
        </div>
      </div>

      {/* Body */}
      <div className="flex-1 min-h-0 flex flex-col overflow-hidden">{children}</div>

      {/* Bottom-right resize corner */}
      <div
        onMouseDown={handleResizeDown}
        className="absolute bottom-0 right-0 w-4 h-4 cursor-nwse-resize"
        style={{ touchAction: "none" }}
      >
        <svg width="16" height="16" viewBox="0 0 16 16" className="text-slate-600">
          <path d="M14 2L2 14M14 6L6 14M14 10L10 14" stroke="currentColor" strokeWidth="1" />
        </svg>
      </div>
    </div>
  );
}

/** The buttons of the SQL tab beside Live and Analysis. */
export function SqlTabControls({
  onDockRight,
  onFloat,
  onClose,
}: {
  onDockRight: () => void;
  onFloat: () => void;
  onClose: () => void;
}) {
  const button = "p-1 text-slate-400 hover:text-cyan-300 hover:bg-slate-700 rounded transition";
  return (
    <>
      <button onClick={onDockRight} title={DOCK_TITLE.right} className={button}>
        <RightDockIcon />
      </button>
      <button onClick={onFloat} title="Undock to floating window" className={button}>
        <svg width="14" height="14" viewBox="0 0 14 14" fill="none">
          <rect x="1" y="1" width="12" height="12" rx="2" stroke="currentColor" strokeWidth="1.5" fill="none" strokeDasharray="3 2" />
        </svg>
      </button>
      <button onClick={onClose} title="Close SQL panel" className={`${button} hover:text-red-400 text-xs font-mono`}>
        ×
      </button>
    </>
  );
}

function BottomDockIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 14 14" fill="none">
      <rect x="1" y="1" width="12" height="12" rx="2" stroke="currentColor" strokeWidth="1.5" fill="none" />
      <line x1="1" y1="9" x2="13" y2="9" stroke="currentColor" strokeWidth="1.5" />
    </svg>
  );
}

function RightDockIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 14 14" fill="none">
      <rect x="1" y="1" width="12" height="12" rx="2" stroke="currentColor" strokeWidth="1.5" fill="none" />
      <line x1="9" y1="1" x2="9" y2="13" stroke="currentColor" strokeWidth="1.5" />
    </svg>
  );
}
