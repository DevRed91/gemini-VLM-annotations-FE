import * as THREE from "three";

export interface SupportLayerOptions {
  /** Half-thickness of the horizontal layer, in scene units. Default 0.05. */
  layerTolerance?: number;
  /** The layer must hold at least this fraction of the points to count as the support surface. Default 0.4. */
  minLayerFraction?: number;
  /** Fewer points than this are never trimmed. Default 24. */
  minPoints?: number;
  /** Smallest connected layer patch that may stand in for the object. Default 8 points. */
  minPatchPoints?: number;
  /** Lower / upper clamp on the in-layer link distance. Defaults 0.1 / 0.3. */
  minLink?: number;
  maxLink?: number;
  /** Link distance as a multiple of the median in-layer nearest-neighbour spacing. Default 2.5. */
  linkFactor?: number;
  /** Slack around the patch's footprint hull when keeping objects resting on it. Default 0.05. */
  hullMargin?: number;
  /** Trimming that would remove less than this fraction of the points is skipped. Default 0.1. */
  minRemovedFraction?: number;
}

export interface SupportLayerResult {
  points: THREE.Vector3[];
  trimmed: boolean;
  /** Median height of the support layer, when one was found. */
  layerY: number | null;
  removed: number;
}

const DEFAULTS: Required<SupportLayerOptions> = {
  layerTolerance: 0.05,
  minLayerFraction: 0.4,
  minPoints: 24,
  minPatchPoints: 8,
  minLink: 0.1,
  maxLink: 0.3,
  linkFactor: 2.5,
  hullMargin: 0.05,
  minRemovedFraction: 0.1,
};

const unchanged = (points: readonly THREE.Vector3[], layerY: number | null = null): SupportLayerResult => ({
  points: points.slice(),
  trimmed: false,
  layerY,
  removed: 0,
});

/** Andrew's monotone chain over (x, z); returns the hull counter-clockwise. */
function convexHullXZ(points: readonly THREE.Vector3[]): Array<[number, number]> {
  const pts = points
    .map((p): [number, number] => [p.x, p.z])
    .sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  if (pts.length < 3) return pts;
  const cross = (o: [number, number], a: [number, number], b: [number, number]) =>
    (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const lower: Array<[number, number]> = [];
  for (const p of pts) {
    while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], p) <= 0) lower.pop();
    lower.push(p);
  }
  const upper: Array<[number, number]> = [];
  for (let i = pts.length - 1; i >= 0; i--) {
    const p = pts[i];
    while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], p) <= 0) upper.pop();
    upper.push(p);
  }
  lower.pop();
  upper.pop();
  return lower.concat(upper);
}

/** True when (x, z) lies inside the CCW hull, allowing `margin` of slack outside each edge. */
function insideHull(hull: ReadonlyArray<[number, number]>, x: number, z: number, margin: number): boolean {
  if (hull.length < 3) return false;
  for (let i = 0; i < hull.length; i++) {
    const [ax, az] = hull[i];
    const [bx, bz] = hull[(i + 1) % hull.length];
    const ex = bx - ax;
    const ez = bz - az;
    const length = Math.hypot(ex, ez);
    if (length < 1e-12) continue;
    // Signed distance to the edge's left side; negative is outside.
    if ((ex * (z - az) - ez * (x - ax)) / length < -margin) return false;
  }
  return true;
}

function median(values: number[]): number {
  const sorted = values.slice().sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/**
 * Keep only a cluster's dominant horizontal support surface (a table top, desk, counter or bed)
 * plus anything resting on it. Surface rays hit nearby objects such as chairs, and DBSCAN chains them
 * into the same cluster; their seats and backrests sit below or beside the surface, so they fall
 * outside the layer's connected patch and its footprint. Clusters with no dominant horizontal layer
 * (vertical or compact objects) are returned untouched.
 */
export function trimToSupportLayer(
  points: readonly THREE.Vector3[],
  options: SupportLayerOptions = {},
): SupportLayerResult {
  const o = { ...DEFAULTS, ...options };
  const count = points.length;
  if (count < o.minPoints) return unchanged(points);

  // Densest horizontal window: slide a 2*tolerance window over the sorted heights.
  const ys = points.map((p) => p.y).sort((a, b) => a - b);
  let bestStart = 0;
  let bestCount = 0;
  for (let lo = 0, hi = 0; lo < count; lo++) {
    if (hi < lo) hi = lo;
    while (hi < count && ys[hi] - ys[lo] <= o.layerTolerance * 2) hi++;
    if (hi - lo > bestCount) {
      bestCount = hi - lo;
      bestStart = lo;
    }
  }
  if (bestCount < count * o.minLayerFraction) return unchanged(points);
  const layerY = median(ys.slice(bestStart, bestStart + bestCount));
  const layerMask = points.map((p) => Math.abs(p.y - layerY) <= o.layerTolerance);
  const layer = points.filter((_, i) => layerMask[i]);
  if (layer.length < o.minPatchPoints) return unchanged(points, layerY);

  // Link distance follows the layer's own sampling density so sparse tables still connect.
  const nearest = layer.map((p, i) => {
    let best = Infinity;
    for (let j = 0; j < layer.length; j++) {
      if (j !== i) best = Math.min(best, Math.hypot(p.x - layer[j].x, p.z - layer[j].z));
    }
    return best;
  });
  const link = Math.min(o.maxLink, Math.max(o.minLink, o.linkFactor * median(nearest)));

  // Largest connected patch of the layer (single link in the horizontal plane).
  const patchOf = new Int32Array(layer.length).fill(-1);
  const sizes: number[] = [];
  for (let seed = 0; seed < layer.length; seed++) {
    if (patchOf[seed] >= 0) continue;
    const id = sizes.length;
    const stack = [seed];
    patchOf[seed] = id;
    let size = 0;
    while (stack.length > 0) {
      const a = stack.pop()!;
      size++;
      for (let b = 0; b < layer.length; b++) {
        if (patchOf[b] >= 0) continue;
        if (Math.hypot(layer[a].x - layer[b].x, layer[a].z - layer[b].z) <= link) {
          patchOf[b] = id;
          stack.push(b);
        }
      }
    }
    sizes.push(size);
  }
  let patchId = 0;
  for (let i = 1; i < sizes.length; i++) if (sizes[i] > sizes[patchId]) patchId = i;
  if (sizes[patchId] < o.minPatchPoints) return unchanged(points, layerY);
  const patch = layer.filter((_, i) => patchOf[i] === patchId);
  const hull = convexHullXZ(patch);
  const patchTop = layerY + o.layerTolerance;

  const kept = points.filter((p) => {
    if (Math.abs(p.y - layerY) <= o.layerTolerance) return patch.includes(p);
    // Above the surface and inside its footprint: an item resting on it. Below it or beside it: not the object.
    return p.y > patchTop && insideHull(hull, p.x, p.z, o.hullMargin);
  });
  const removed = count - kept.length;
  if (removed < count * o.minRemovedFraction || kept.length < o.minPatchPoints) return unchanged(points, layerY);
  return { points: kept, trimmed: true, layerY, removed };
}
