import * as THREE from "three";
import type { SplatMesh } from "@sparkjsdev/spark";
import { generateSnapshotRay } from "../viewer/ViewSnapshot.ts";
import type { ViewObservation } from "./multiViewGaussianLifter.ts";
import type { OBB } from "../utils/obb.ts";

export const DEFAULT_DEPTH_SEEDS_PER_VIEW = 8;
export const MAX_DEPTH_SEEDS_PER_VIEW = 16;
export const DEPTH_SEED_BATCH_SIZE = 4;

export interface DepthSeed {
  readonly viewId: string;
  readonly view: string;
  readonly u: number;
  readonly v: number;
  readonly confidence: "mask" | "bbox-low";
  readonly localPosition: THREE.Vector3;
  readonly ray: { origin: THREE.Vector3; direction: THREE.Vector3 };
}
export interface DepthSeedViewStats {
  readonly view: string;
  readonly confidence: "mask" | "bbox-low";
  readonly sampled: number;
  accepted: number;
  missed: number;
  rejected: number;
}
export interface DepthSeedResult { seeds: DepthSeed[]; views: DepthSeedViewStats[]; }
export interface DepthSeedOptions { perView?: number; paddingRatio?: number; batchSize?: number; isCurrent?: () => boolean; }

function deterministicSamples(view: ViewObservation, count: number): { u: number; v: number }[] {
  const mask = view.mask;
  const box = view.bboxNormalized;
  const minX = mask ? 0 : Math.max(0, box?.[1] ?? 0);
  const minY = mask ? 0 : Math.max(0, box?.[0] ?? 0);
  const maxX = mask ? 1 : Math.min(1, box?.[3] ?? 1);
  const maxY = mask ? 1 : Math.min(1, box?.[2] ?? 1);
  const candidates: { u: number; v: number; key: number }[] = [];
  const grid = Math.max(8, count * 8);
  for (let y = 0; y < grid; y++) for (let x = 0; x < grid; x++) {
    const u = minX + (x + 0.5) / grid * (maxX - minX);
    const v = minY + (y + 0.5) / grid * (maxY - minY);
    if (mask) {
      const px = Math.min(mask.width - 1, Math.floor(u * mask.width));
      const py = Math.min(mask.height - 1, Math.floor(v * mask.height));
      if (!mask.data[py * mask.width + px]) continue;
    }
    // Stable spatial hash gives a repeatable, well-spread ordering without randomness.
    const h = Math.imul(x + 1, 0x45d9f3b) ^ Math.imul(y + 1, 0x119de1f3);
    candidates.push({ u, v, key: h >>> 0 });
  }
  candidates.sort((a, b) => a.key - b.key || a.v - b.v || a.u - b.u);
  if (candidates.length <= count) return candidates.map(({ u, v }) => ({ u, v }));
  return Array.from({ length: count }, (_, i) => {
    const index = Math.floor((i + 0.5) * candidates.length / count);
    return { u: candidates[index].u, v: candidates[index].v };
  });
}

function insidePaddedObb(worldPoint: THREE.Vector3, obb: OBB, paddingRatio: number): boolean {
  const local = worldPoint.clone().sub(obb.position).applyQuaternion(obb.quaternion.clone().invert());
  const half = obb.size.clone().multiplyScalar(0.5 * (1 + 2 * paddingRatio));
  return Math.abs(local.x) <= half.x && Math.abs(local.y) <= half.y && Math.abs(local.z) <= half.z;
}

/** Cast only the nearest full-scene splat hit. A rejected nearest hit is never replaced by a farther hit. */
export async function generateDepthSeeds(
  splat: SplatMesh,
  observations: readonly ViewObservation[],
  obb: OBB,
  worldGeneration: number,
  options: DepthSeedOptions = {},
): Promise<DepthSeedResult> {
  const perView = Math.max(1, Math.min(MAX_DEPTH_SEEDS_PER_VIEW, Math.floor(options.perView ?? DEFAULT_DEPTH_SEEDS_PER_VIEW)));
  const batchSize = Math.max(1, Math.floor(options.batchSize ?? DEPTH_SEED_BATCH_SIZE));
  const padding = options.paddingRatio ?? 0.12;
  const inverse = splat.matrixWorld.clone().invert();
  const raycaster = new THREE.Raycaster();
  const result: DepthSeedResult = { seeds: [], views: [] };
  let batchCount = 0;
  for (const observation of observations) {
    if (!observation.visible || (!observation.mask && !observation.bboxNormalized)) continue;
    const confidence = observation.mask ? "mask" : "bbox-low";
    const samples = deterministicSamples(observation, perView);
    const stats: DepthSeedViewStats = { view: observation.view, confidence, sampled: samples.length, accepted: 0, missed: 0, rejected: 0 };
    result.views.push(stats);
    for (const { u, v } of samples) {
      if (options.isCurrent && !options.isCurrent()) return { seeds: [], views: [] };
      const ray = generateSnapshotRay(observation.snapshot, u, v, worldGeneration);
      raycaster.ray.origin.set(ray.origin.x, ray.origin.y, ray.origin.z);
      raycaster.ray.direction.set(ray.direction.x, ray.direction.y, ray.direction.z);
      const hit = raycaster.intersectObject(splat, false)[0];
      if (!hit) stats.missed++;
      else if (!insidePaddedObb(hit.point, obb, padding)) stats.rejected++;
      else {
        stats.accepted++;
        result.seeds.push({
          viewId: observation.snapshot.id, view: observation.view, u, v, confidence,
          localPosition: hit.point.clone().applyMatrix4(inverse),
          ray: { origin: new THREE.Vector3(ray.origin.x, ray.origin.y, ray.origin.z), direction: new THREE.Vector3(ray.direction.x, ray.direction.y, ray.direction.z) },
        });
      }
      if (++batchCount % batchSize === 0) {
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
      }
    }
  }
  return options.isCurrent && !options.isCurrent() ? { seeds: [], views: [] } : result;
}
