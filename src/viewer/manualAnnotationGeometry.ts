import { Matrix4, Vector3 } from "three";
import type GeometricContextManager from "../GeometricContextManager/GeometricContextManager.ts";
import { OBB } from "../utils/obb.ts";
import { fitOBB } from "../utils/obbFit.ts";

export interface OutlinePoint {
  readonly x: number;
  readonly y: number;
}

const GRID_RESOLUTION = 18;
const MIN_CLUSTER_POINTS = 6;

export function pointInOutline({ x, y }: OutlinePoint, outline: readonly OutlinePoint[]): boolean {
  let inside = false;
  for (let i = 0, j = outline.length - 1; i < outline.length; j = i++) {
    const a = outline[i];
    const b = outline[j];
    if ((a.y > y) !== (b.y > y) && x < a.x + (b.x - a.x) * (y - a.y) / (b.y - a.y)) {
      inside = !inside;
    }
  }
  return inside;
}

/** Bounded, evenly spaced samples within a normalized screen-space lasso. */
export function outlineSamplePoints(outline: readonly OutlinePoint[], aspect: number): OutlinePoint[] {
  if (outline.length < 3) return [];
  const xs = outline.map((point) => point.x);
  const ys = outline.map((point) => point.y);
  const left = Math.min(...xs);
  const right = Math.max(...xs);
  const top = Math.min(...ys);
  const bottom = Math.max(...ys);
  const width = right - left;
  const height = bottom - top;
  if (width <= 0 || height <= 0) return [];
  const shape = width * aspect / height;
  const columns = Math.max(4, Math.round(GRID_RESOLUTION * Math.min(shape, 1)));
  const rows = Math.max(4, Math.round(GRID_RESOLUTION * Math.min(1 / shape, 1)));
  const samples: OutlinePoint[] = [];
  for (let row = 0; row < rows; row++) {
    for (let col = 0; col < columns; col++) {
      const point = { x: left + width * (col + 0.5) / columns, y: top + height * (row + 0.5) / rows };
      if (pointInOutline(point, outline)) samples.push(point);
    }
  }
  return samples;
}

export function clusterOutlineHits(geometry: GeometricContextManager, hits: readonly Vector3[]): Vector3[][] {
  if (hits.length < MIN_CLUSTER_POINTS) return [];
  // Scale epsilon with world-space sample spacing so a distant outline still
  // connects neighbouring hits. Use the median to limit the effect of gaps.
  const spacing = hits.map((point, index) => {
    let nearest = Infinity;
    for (let i = 0; i < hits.length; i++) {
      if (i === index) continue;
      const distance = point.distanceToSquared(hits[i]);
      if (distance > 1e-10) nearest = Math.min(nearest, distance);
    }
    return Math.sqrt(nearest);
  }).filter(Number.isFinite).sort((a, b) => a - b);
  if (spacing.length === 0) return [];
  const eps = 2.8 * spacing[Math.floor(spacing.length / 2)];
  const { clusters } = geometry.clusterPoints(hits, eps, MIN_CLUSTER_POINTS);
  return clusters.sort((a, b) => b.length - a.length).map((cluster) => cluster.map((index) => hits[index]));
}

export function clusterAtSurface(clusters: readonly Vector3[][], point: Vector3): Vector3[] | undefined {
  let nearest: Vector3[] | undefined;
  let distance = Infinity;
  for (const cluster of clusters) {
    for (const hit of cluster) {
      const candidate = point.distanceToSquared(hit);
      if (candidate >= distance) continue;
      distance = candidate;
      nearest = cluster;
    }
  }
  return nearest;
}

export function fitOutlineBox(points: readonly Vector3[]): OBB | null {
  const fit = fitOBB(points, { minPoints: MIN_CLUSTER_POINTS, margin: 0 });
  if (fit?.method !== "pca") return null;
  const { obb } = fit;
  // Rename PCA axes so height is the axis nearest scene up. Permutation
  // preserves the fitted volume, and the cross product restores handedness.
  const axes = [
    new Vector3(1, 0, 0), new Vector3(0, 1, 0), new Vector3(0, 0, 1),
  ].map((axis, index) => ({
    axis: axis.applyQuaternion(obb.quaternion),
    size: obb.size.getComponent(index),
  })).sort((a, b) => Math.abs(b.axis.y) - Math.abs(a.axis.y));
  const [up, ...horizontal] = axes;
  const [width, depth] = horizontal.sort((a, b) => b.size - a.size);
  if (up.axis.y < 0) up.axis.negate();
  const forward = new Vector3().crossVectors(width.axis, up.axis);
  obb.quaternion.setFromRotationMatrix(new Matrix4().makeBasis(width.axis, up.axis, forward)).normalize();
  const padding = Math.max(width.size, up.size, depth.size) * 0.015;
  obb.size.set(width.size, up.size, depth.size).addScalar(padding * 2);
  return obb;
}

/** Compare against the visible surface hit so foreground geometry occludes the object. */
export function boxContainsSurface(obb: OBB, point: Vector3): boolean {
  const local = point.clone().sub(obb.position).applyQuaternion(obb.quaternion.clone().invert());
  return Math.abs(local.x) <= obb.size.x / 2 &&
    Math.abs(local.y) <= obb.size.y / 2 &&
    Math.abs(local.z) <= obb.size.z / 2;
}

/** Refit in the existing box axes so a locally dense brush stroke cannot rotate the box. */
export function refitSurfaceBox(box: OBB, samples: readonly Vector3[]): OBB | null {
  if (samples.length < MIN_CLUSTER_POINTS) return null;
  const inverse = box.quaternion.clone().invert();
  const min = new Vector3(Infinity, Infinity, Infinity);
  const max = new Vector3(-Infinity, -Infinity, -Infinity);
  const local = new Vector3();
  for (const point of samples) {
    local.copy(point).sub(box.position).applyQuaternion(inverse);
    min.min(local);
    max.max(local);
  }
  const position = min.clone().add(max).multiplyScalar(0.5).applyQuaternion(box.quaternion).add(box.position);
  const size = max.sub(min);
  const padding = Math.max(size.x, size.y, size.z) * 0.015;
  if (padding <= 0) return null;
  return new OBB({ position, quaternion: box.quaternion, size: size.addScalar(padding * 2) });
}
