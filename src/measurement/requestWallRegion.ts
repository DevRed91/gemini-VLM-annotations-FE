import type { ViewSnapshot } from "../viewer/ViewSnapshot.ts";
import type { Point2 } from "./geometry.ts";
import type { WallRegion } from "./proposeWall.ts";

export type WallDetector = (snapshot: ViewSnapshot, seed: Point2, signal: AbortSignal) => Promise<WallRegion>;

/** The existing Gemini annotate endpoint returns normalized [top, left, bottom, right] boxes. */
export function makeWallDetector(endpoint: string, bypassTunnelReminder: boolean): WallDetector {
  return async (snapshot, seed, signal) => {
    let payload: unknown;
    try {
      const response = await fetch(endpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(bypassTunnelReminder ? { "bypass-tunnel-reminder": "true" } : {}),
        },
        body: JSON.stringify({ image: snapshot.image.dataUrl, clickX: seed.x, clickY: seed.y }),
        signal: AbortSignal.any([signal, AbortSignal.timeout(65_000)]),
      });
      if (!response.ok) throw new Error(`Annotation request failed with status ${response.status}`);
      payload = await response.json();
    } catch {
      throw new Error("Gemini is unavailable for this proposal. Retry or mark the corners manually.");
    }

    const wrapped = (payload as { objects?: unknown } | null)?.objects;
    const detections: unknown[] = Array.isArray(payload) ? payload : Array.isArray(wrapped) ? wrapped : [];
    let best: WallRegion | undefined;
    let smallestArea = Infinity;
    for (const detection of detections) {
      const candidate = detection as { label?: unknown; box?: unknown } | null;
      if (typeof candidate?.label !== "string") continue;
      const subject = candidate.label.trim().split(/\s+(?:against|behind|beside|with|next to|on|at|in|of)\s+/i, 1)[0];
      if (!/\bwall[.!]?$/i.test(subject)) continue;
      const box = candidate.box;
      if (!Array.isArray(box) || box.length !== 4 || !box.every((value) =>
        typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1)) continue;
      const [top, left, bottom, right] = box as number[];
      if (!(left < right && top < bottom && left <= seed.x && seed.x <= right && top <= seed.y && seed.y <= bottom)) continue;
      const area = (right - left) * (bottom - top);
      if (area < smallestArea) {
        smallestArea = area;
        best = { left, top, right, bottom };
      }
    }
    if (!best) throw new Error("Gemini did not identify a wall at the click. Try an exposed part of the wall or mark the corners manually.");
    return best;
  };
}
