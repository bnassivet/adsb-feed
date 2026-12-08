/**
 * The map needs hardware WebGL2. With a software renderer MapLibre redraws its
 * whole scene on every gesture frame at about 2 s a frame (MAP_ENGINES.md ->
 * Phase 1 results, "A weaker GPU"). That happens in a VM, over remote desktop
 * or with a blocklisted driver (WebKitGTK on Linux), never on a Mac. Say so
 * rather than leave the map to stutter without explanation.
 */
const SOFTWARE = /swiftshader|llvmpipe|softpipe|software|basic render driver/i;

/** True when the WebGL renderer string names a software rasterizer. */
export function isSoftwareRenderer(renderer: string | null | undefined): boolean {
  return !!renderer && SOFTWARE.test(renderer);
}

/** Status-bar text for a software renderer, or null on a hardware GPU. */
export function softwareRendererWarning(renderer: string | null | undefined): string | null {
  if (!isSoftwareRenderer(renderer)) return null;
  return `Map is drawn without a hardware GPU (${renderer}). It will be slow; it needs hardware WebGL2.`;
}

/**
 * The unmasked renderer of a WebGL context, when the browser exposes it.
 * Glue for the map shell; the decision lives in the pure functions above.
 */
export function webglRenderer(gl: WebGLRenderingContext | WebGL2RenderingContext): string | null {
  const ext = gl.getExtension("WEBGL_debug_renderer_info");
  const r = ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER);
  return typeof r === "string" ? r : null;
}
