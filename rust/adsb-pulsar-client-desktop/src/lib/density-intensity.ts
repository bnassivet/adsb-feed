/**
 * The H3 density layer's intensity: a factor on its cells' opacity, 1 being the
 * unscaled look. Kept apart from the layer builder so the Filters panel can read
 * it without importing deck.gl, which only the dynamically loaded map pulls in.
 */
export const DENSITY_INTENSITY_MIN = 0.25;
export const DENSITY_INTENSITY_MAX = 4;
export const DEFAULT_DENSITY_INTENSITY = 1;
