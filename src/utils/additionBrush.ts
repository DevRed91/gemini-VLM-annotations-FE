import type { ClusterLiftResult } from "./clusterLifter";

export interface AdditionBrushCandidates {
  readonly ids: Uint32Array;
  /** World-space centers returned by liftCluster, aligned with ids. */
  readonly worldCenters: Float32Array;
}

/** Keep only unclaimed additions and preserve the lifted world-space coordinates. */
export function filterAdditionBrushCandidates(
  lifted: ClusterLiftResult,
  existingIds: Uint32Array,
  hasAnyClaim: (id: number) => boolean,
): AdditionBrushCandidates {
  if (!lifted.positions || lifted.positions.length !== lifted.indices.length * 3) {
    throw new Error("Addition candidates require aligned world-space centers.");
  }
  const existing = new Set<number>(existingIds);
  const ids: number[] = [];
  const centers: number[] = [];
  for (let i = 0; i < lifted.indices.length; i++) {
    const id = lifted.indices[i];
    if (existing.has(id) || hasAnyClaim(id)) continue;
    const x = lifted.positions[i * 3];
    const y = lifted.positions[i * 3 + 1];
    const z = lifted.positions[i * 3 + 2];
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) continue;
    ids.push(id);
    centers.push(x, y, z);
  }
  return { ids: Uint32Array.from(ids), worldCenters: Float32Array.from(centers) };
}
