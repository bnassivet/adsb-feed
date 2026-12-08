import type { Footprint } from "./loadTile";
import type { TileStore } from "./store";

/**
 * What the map needs to know at the moment it loads a tile. Read through a
 * getter on every tile, so a settings or receiver change applies to the next
 * tile without rebuilding the layer (which would reload the whole map).
 * The MapLibre `cached://` protocol reads it (engine-neutral by design).
 */
export interface CacheContext {
  /** A promise so tiles requested before the store has opened still use it. */
  store: Promise<TileStore | null>;
  enabled: boolean;
  footprint: Footprint | null;
  onStored?: () => void;
  onStoreError?: (error: unknown) => void;
}
