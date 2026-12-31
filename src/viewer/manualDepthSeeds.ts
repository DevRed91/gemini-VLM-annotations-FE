import * as THREE from "three";
import { obbCorners } from "../utils/boxEdit.ts";
import type { OBB } from "../utils/obb.ts";
import { boxContainsSurface } from "./manualAnnotationGeometry.ts";

const GRID_SIZE = 8;
const RAYS_PER_BATCH = 4;

export async function sampleManualDepthSeeds(
  box: OBB,
  camera: THREE.Camera,
  nearestHit: (u: number, v: number) => THREE.Vector3 | null,
  isCurrent: () => boolean,
) {
  const corners = obbCorners(box).map((point) => point.project(camera));
  // A box crossing a depth clipping plane may project outside its visible bounds.
  const useFullFrame = corners.some(({ z }) => z < -1 || z > 1 || !Number.isFinite(z));
  const clamp = (value: number) => THREE.MathUtils.clamp(value, 0, 1);
  const left = useFullFrame ? 0 : clamp(Math.min(...corners.map(({ x }) => (1 + x) / 2)));
  const right = useFullFrame ? 1 : clamp(Math.max(...corners.map(({ x }) => (1 + x) / 2)));
  const top = useFullFrame ? 0 : clamp(Math.min(...corners.map(({ y }) => (1 - y) / 2)));
  const bottom = useFullFrame ? 1 : clamp(Math.max(...corners.map(({ y }) => (1 - y) / 2)));
  const result = { points: [] as THREE.Vector3[], sampled: 0, missed: 0, rejected: 0 };
  if (right <= left || bottom <= top) return result;

  for (let y = 0; y < GRID_SIZE; y++) {
    for (let x = 0; x < GRID_SIZE; x++) {
      if (!isCurrent()) return null;
      const u = left + (right - left) * (x + 0.5) / GRID_SIZE;
      const v = top + (bottom - top) * (y + 0.5) / GRID_SIZE;
      const point = nearestHit(u, v);
      if (!point) result.missed++;
      else if (!boxContainsSurface(box, point)) result.rejected++;
      else result.points.push(point);
      if (++result.sampled % RAYS_PER_BATCH === 0) {
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
      }
    }
  }
  return isCurrent() ? result : null;
}
