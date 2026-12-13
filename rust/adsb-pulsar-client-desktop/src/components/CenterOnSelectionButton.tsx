"use client";

interface Props {
  onClick: () => void;
  /** Selected objects on the map with a position; 0 disables the button. */
  count: number;
}

/** Map button beside "Center on antenna": centers on the selection (lib/center-on.ts). */
export function CenterOnSelectionButton({ onClick, count }: Props) {
  const disabled = count === 0;
  const title = disabled
    ? "No selected track on the map"
    : count === 1
      ? "Center map on the selected track (C)"
      : `Center map on the ${count} selected tracks (C)`;
  return (
    <button
      onClick={onClick}
      disabled={disabled}
      title={title}
      aria-label="Center map on selection"
      className="absolute top-11 right-12 z-[1000] w-8 h-8 bg-white rounded shadow-md border border-gray-300 flex items-center justify-center hover:bg-gray-100 transition disabled:opacity-40 disabled:cursor-not-allowed disabled:hover:bg-white"
    >
      {/* Crosshair / target icon */}
      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="#333" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
        <circle cx="12" cy="12" r="6" />
        <circle cx="12" cy="12" r="1.5" fill="#333" stroke="none" />
        <line x1="12" y1="2" x2="12" y2="5" />
        <line x1="12" y1="19" x2="12" y2="22" />
        <line x1="2" y1="12" x2="5" y2="12" />
        <line x1="19" y1="12" x2="22" y2="12" />
      </svg>
    </button>
  );
}
