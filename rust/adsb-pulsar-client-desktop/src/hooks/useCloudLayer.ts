"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { capabilitiesUrl, CLOUDS_REFRESH_MS, parseLatestTime, PRODUCT_LAYERS, type CloudLayer, type CloudProduct, type CloudTimes } from "@/lib/clouds";

export interface CloudFrame {
  /** Each layer's frame, as the server names it: goes into the tile URL. */
  times: CloudTimes;
  /** The oldest of them: the image is no newer than this. */
  validTimeMs: number;
}

export interface UseCloudLayer {
  /** The latest frame of every layer the product needs; null while off or until all have answered. */
  frame: CloudFrame | null;
  loading: boolean;
  /** The last check of a layer failed; `frame` keeps that layer's previous time. */
  error: string | null;
  reload: () => void;
}

const LAYER_LABELS: Record<CloudLayer, string> = { clm: "Cloud mask", ir: "Infrared", cth: "Cloud-top height" };

/** `fetch`'s cancel is a DOMException, which is not `instanceof Error` everywhere. */
const isAbort = (e: unknown) => (e as { name?: string } | null)?.name === "AbortError";

type Found = Partial<Record<CloudLayer, { timeIso: string; validTimeMs: number }>>;

/**
 * EUMETSAT's latest frame for each layer the product needs, looked up when
 * switched on, then every `CLOUDS_REFRESH_MS`. Kept by layer, so switching
 * product reuses what is known and asks only for what is not.
 */
export function useCloudLayer(enabled: boolean, product: CloudProduct): UseCloudLayer {
  const [found, setFound] = useState<Found>({});
  const [errors, setErrors] = useState<Partial<Record<CloudLayer, string>>>({});
  // Set synchronously, so StrictMode's second effect run does not send a second request.
  const last = useRef<Partial<Record<CloudLayer, number>>>({});
  const inflight = useRef<Partial<Record<CloudLayer, AbortController>>>({});
  const layers = PRODUCT_LAYERS[product];

  const loadLayer = useCallback((layer: CloudLayer) => {
    // A newer request replaces an unanswered one.
    inflight.current[layer]?.abort();
    const abort = new AbortController();
    inflight.current[layer] = abort;
    last.current[layer] = Date.now();
    fetch(capabilitiesUrl(layer), { signal: abort.signal })
      .then(async (res) => {
        if (!res.ok) throw new Error(`EUMETSAT: HTTP ${res.status}`);
        const frame = parseLatestTime(await res.text());
        if (!frame) throw new Error("EUMETSAT: no frame time in the answer");
        setFound((f) => ({ ...f, [layer]: frame }));
        setErrors((errs) => {
          if (!(layer in errs)) return errs;
          const rest = { ...errs };
          delete rest[layer];
          return rest;
        });
      })
      .catch((e: unknown) => {
        if (isAbort(e)) return;
        setErrors((errs) => ({ ...errs, [layer]: `${LAYER_LABELS[layer]}: ${e instanceof Error ? e.message : String(e)}` }));
      });
  }, []);

  const load = useCallback(
    (force: boolean) => {
      for (const layer of layers) {
        if (force || Date.now() - (last.current[layer] ?? -Infinity) >= CLOUDS_REFRESH_MS) loadLayer(layer);
      }
    },
    [layers, loadLayer],
  );

  useEffect(() => {
    if (!enabled) return;
    load(false);
    const id = setInterval(() => load(true), CLOUDS_REFRESH_MS);
    // No abort here: StrictMode runs this cleanup between its two effect runs,
    // and `last` then skips the second request. Answers are kept by layer,
    // so one that arrives after a product change is simply kept for later.
    return () => clearInterval(id);
  }, [enabled, load]);

  const reload = useCallback(() => load(true), [load]);

  if (!enabled) return { frame: null, loading: false, error: null, reload };
  const error = layers.map((l) => errors[l]).find((e) => e != null) ?? null;
  const known = layers.map((l) => found[l]);
  const frame: CloudFrame | null = known.every((k) => k != null)
    ? {
        times: Object.fromEntries(layers.map((l, i) => [l, known[i]!.timeIso])) as CloudTimes,
        validTimeMs: Math.min(...known.map((k) => k!.validTimeMs)),
      }
    : null;
  return { frame, loading: frame === null && error === null, error, reload };
}
