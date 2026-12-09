/**
 * Depth settings for things drawn flat on the ground under a tilted map:
 * always visible, and never hiding what is drawn after them (z-fighting with
 * the basemap at z = 0 otherwise flickers them in and out).
 */
export const GROUND_PARAMETERS = { depthCompare: "always" as const, depthWriteEnabled: false };
