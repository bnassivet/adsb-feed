"use client";
import { useCallback, useState } from "react";
import { selectionHex } from "@/lib/opensky";

export interface OpenSkyFollow {
  /** The aircraft followed through OpenSky, uppercase hex, in the order followed. */
  followed: string[];
  isFollowed: (key: string) => boolean;
  /** Follows, or stops following, the aircraft of a track key (live hex or osky: key).
   *  Stopping also unpins it. `pin` follows it already pinned (an aircraft from
   *  a pinned area); it is ignored when the toggle stops following. */
  toggle: (key: string, opts?: { pin?: boolean }) => void;
  /** The followed aircraft pinned: followed past the default time and distance
   *  limits (computeWatch). Always a subset of `followed`. */
  pinned: string[];
  isPinned: (key: string) => boolean;
  /** Pins (following it too, if it was not) or unpins an aircraft. Unpinning
   *  keeps it followed, within the default limits. */
  togglePin: (key: string) => void;
}

/**
 * The aircraft the user asked OpenSky to follow -- explicitly, from the details
 * panel or the track's context menu, never just by selecting it, so credits are
 * spent only on request. Session state. An aircraft known nowhere any more
 * (neither the receiver's tracks nor OpenSky's) is forgotten, pin included.
 */
export function useOpenSkyFollow(knownHexes: Iterable<string>): OpenSkyFollow {
  const [followed, setFollowed] = useState<string[]>([]);
  const [pinned, setPinned] = useState<string[]>([]);

  // Render-phase adjustment: an aircraft gone everywhere is no longer followed,
  // and a pin never outlives its follow.
  const known = new Set(knownHexes);
  if (followed.some((h) => !known.has(h))) setFollowed(followed.filter((h) => known.has(h)));
  if (pinned.some((h) => !known.has(h) || !followed.includes(h))) {
    setPinned(pinned.filter((h) => known.has(h) && followed.includes(h)));
  }

  const toggle = useCallback(
    (key: string, opts?: { pin?: boolean }) => {
      const hex = selectionHex(key);
      const following = followed.includes(hex);
      setFollowed((current) => (current.includes(hex) ? current.filter((h) => h !== hex) : [...current, hex]));
      if (!following && opts?.pin) setPinned((current) => (current.includes(hex) ? current : [...current, hex]));
    },
    [followed],
  );
  const togglePin = useCallback((key: string) => {
    const hex = selectionHex(key);
    setPinned((current) => (current.includes(hex) ? current.filter((h) => h !== hex) : [...current, hex]));
    setFollowed((current) => (current.includes(hex) ? current : [...current, hex]));
  }, []);
  const isFollowed = useCallback((key: string) => followed.includes(selectionHex(key)), [followed]);
  const isPinned = useCallback((key: string) => pinned.includes(selectionHex(key)), [pinned]);

  return { followed, isFollowed, toggle, pinned, isPinned, togglePin };
}
