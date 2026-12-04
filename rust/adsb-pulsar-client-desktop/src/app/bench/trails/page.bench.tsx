"use client";
import dynamic from "next/dynamic";

// Leaflet touches `window` at import: client only.
const TrailsBench = dynamic(() => import("@/bench/TrailsBench"), { ssr: false });

export default function Page() {
  return <TrailsBench />;
}
