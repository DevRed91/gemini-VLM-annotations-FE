import { Vector3 } from "three";
import type { SnapshotRay } from "../viewer/ViewSnapshot.ts";

export interface Point2 {
  x: number;
  y: number;
}

export interface WallPlane {
  point: Vector3;
  normal: Vector3;
}

/** Points just outside the quad can hit the wall surrounding an opening. */
export function boundarySamples(marks: readonly Point2[]): Point2[] {
  const points: Point2[] = [];
  for (let i = 0; i < 6; i++) {
    const t = (i + 0.5) / 6;
    for (const [u, v] of [[t, -0.12], [1.12, t], [t, 1.12], [-0.12, t]]) {
      const weights = [(1 - u) * (1 - v), u * (1 - v), u * v, (1 - u) * v];
      const point = marks.reduce((p, mark, j) => ({
        x: p.x + mark.x * weights[j],
        y: p.y + mark.y * weights[j],
      }), { x: 0, y: 0 });
      if (point.x >= 0 && point.x <= 1 && point.y >= 0 && point.y <= 1) points.push(point);
    }
  }
  return points;
}

function planeTolerance(depth: number, footprint: number): number {
  return Math.min(0.04 * footprint, Math.max(0.002 * footprint, 0.0075 * depth));
}

export function planeMatchesSeed(plane: WallPlane, seed: Vector3, depth: number, footprint: number): boolean {
  return Math.abs(plane.normal.dot(seed.clone().sub(plane.point))) <= 2.5 * planeTolerance(depth, footprint);
}

export function isConvexQuad(corners: readonly Point2[]): boolean {
  if (corners.length !== 4) return false;
  const span = Math.max(...corners.map((a, i) =>
    Math.hypot(a.x - corners[(i + 2) % 4].x, a.y - corners[(i + 2) % 4].y)));
  let winding = 0;
  for (let i = 0; i < 4; i++) {
    const a = corners[i], b = corners[(i + 1) % 4], c = corners[(i + 2) % 4];
    if (Math.hypot(b.x - a.x, b.y - a.y) < 0.005 * span) return false;
    const turn = (b.x - a.x) * (c.y - b.y) - (b.y - a.y) * (c.x - b.x);
    if (!(Math.abs(turn) > 1e-4 * span * span)) return false;
    if (winding && Math.sign(turn) !== winding) return false;
    winding = Math.sign(turn);
  }
  return true;
}

interface Hypothesis extends WallPlane {
  inliers: number[];
  error: number;
  seedDistance: number;
}

export function fitWallPlane(
  samples: readonly Vector3[],
  seed: Vector3 | null,
  eye: Vector3,
  depth: number,
  footprint: number,
): WallPlane {
  // Bound the depth-relative tolerance by the size of the marked region.
  if (!(Number.isFinite(depth) && Number.isFinite(footprint) && depth > 0 && footprint > 0)) {
    throw new Error("The sampled wall region has no usable depth or extent.");
  }
  const tolerance = planeTolerance(depth, footprint);
  const minSupport = Math.max(8, Math.ceil(samples.length * 0.45));
  const minSpan = 0.12 * footprint;
  const hypotheses: Hypothesis[] = [];
  const ab = new Vector3(), ac = new Vector3(), normal = new Vector3(), offset = new Vector3();

  for (let i = 0; i < samples.length - 2; i++) {
    const a = samples[i];
    for (let j = i + 1; j < samples.length - 1; j++) {
      ab.subVectors(samples[j], a);
      for (let k = j + 1; k < samples.length; k++) {
        ac.subVectors(samples[k], a);
        normal.crossVectors(ab, ac);
        const magnitude = normal.length();
        if (!(magnitude > minSpan * minSpan && magnitude > 0.02 * ab.length() * ac.length())) continue;
        normal.divideScalar(magnitude);
        const inliers: number[] = [];
        let error = 0;
        for (let p = 0; p < samples.length; p++) {
          const distance = Math.abs(normal.dot(offset.subVectors(samples[p], a)));
          if (distance <= tolerance) {
            inliers.push(p);
            error += distance * distance;
          }
        }
        if (inliers.length < minSupport) continue;
        // Demand support along and across a long in-plane baseline. Project
        // out the normal so depth scatter cannot count as cross-wall support.
        let farthest = a;
        for (const p of inliers) {
          if (a.distanceToSquared(samples[p]) > a.distanceToSquared(farthest)) farthest = samples[p];
        }
        const baseline = offset.subVectors(farthest, a).addScaledVector(normal, -offset.dot(normal));
        if (baseline.length() < 2 * minSpan) continue;
        const across = new Vector3().crossVectors(normal, baseline).normalize();
        let low = 0, high = 0;
        for (const p of inliers) {
          const distance = across.dot(offset.subVectors(samples[p], a));
          low = Math.min(low, distance);
          high = Math.max(high, distance);
        }
        if (high - low < minSpan) continue;
        hypotheses.push({
          point: a,
          normal: normal.clone(),
          inliers,
          error: error / inliers.length,
          seedDistance: seed ? Math.abs(normal.dot(offset.subVectors(seed, a))) : Infinity,
        });
      }
    }
  }

  hypotheses.sort((a, b) => b.inliers.length - a.inliers.length || a.error - b.error);
  const strongest = hypotheses[0];
  if (!strongest) throw new Error("Too little wall support. Mark a larger, more exposed region.");
  const competitive = hypotheses.filter((h) =>
    h.inliers.length >= strongest.inliers.length - Math.max(2, Math.floor(strongest.inliers.length * 0.2)));
  const winner = competitive.find((h) => h.seedDistance <= 2.5 * tolerance) ?? strongest;
  const support = new Set(winner.inliers);
  const ambiguous = competitive.some((h) => {
    const overlap = h.inliers.filter((p) => support.has(p)).length;
    if (overlap >= 0.7 * Math.min(h.inliers.length, support.size)) return false;
    return !(winner.seedDistance <= 2.5 * tolerance && h.seedDistance - winner.seedDistance > 2 * tolerance);
  });
  if (ambiguous) throw new Error("Multiple surfaces have similar support. Try a clearer view of the wall.");

  const facing = winner.normal.dot(offset.subVectors(eye, winner.point));
  return { point: winner.point.clone(), normal: winner.normal.multiplyScalar(facing < 0 ? -1 : 1) };
}

export function intersectWall(
  ray: SnapshotRay,
  plane: WallPlane,
  maxDistance: number,
  minIncidence = 0.05,
): Vector3 | null {
  const origin = new Vector3().copy(ray.origin);
  const direction = new Vector3().copy(ray.direction).normalize();
  const denominator = plane.normal.dot(direction);
  if (Math.abs(denominator) < minIncidence) return null;
  const distance = plane.normal.dot(plane.point.clone().sub(origin)) / denominator;
  if (!(distance > 0 && distance <= maxDistance)) return null;
  return origin.addScaledVector(direction, distance);
}

export function measureWall(corners: readonly Vector3[], plane: WallPlane) {
  const horizontal = new Vector3().crossVectors(new Vector3(0, 1, 0), plane.normal);
  if (horizontal.lengthSq() < 1e-4) throw new Error("The surface is too close to horizontal to measure as a wall.");
  horizontal.normalize();
  const vertical = new Vector3().crossVectors(plane.normal, horizontal).normalize();
  const points = corners.map((corner) => {
    const delta = corner.clone().sub(corners[0]);
    return { x: delta.dot(horizontal), y: delta.dot(vertical) };
  });
  if (!isConvexQuad(points)) throw new Error("Mark four separate corners in order around a convex wall region.");

  let twiceArea = 0;
  for (let i = 0; i < 4; i++) {
    const a = points[i], b = points[(i + 1) % 4];
    twiceArea += a.x * b.y - a.y * b.x;
  }
  const xs = points.map((p) => p.x), ys = points.map((p) => p.y);
  return {
    width: Math.max(...xs) - Math.min(...xs),
    height: Math.max(...ys) - Math.min(...ys),
    area: Math.abs(twiceArea) / 2,
  };
}
