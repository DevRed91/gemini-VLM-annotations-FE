import { Vector3, type Matrix4 } from "three";
import type { SplatMesh } from "@sparkjsdev/spark";
import type { GaussianObjectHighlighter } from "../utils/gaussianObjectHighlighter.ts";
import { nonLodSplatRejectionReason } from "../utils/gaussianIndexSupport.ts";
import { cloneObb, type OBB } from "../utils/obb.ts";
import { classifyOwnership } from "./ownershipDiagnostics.ts";

type InvestigationOwner = Pick<GaussianObjectHighlighter,
  "mask" | "getIndexSelection" | "getLabelForObject" | "getLabelsForIndices">;

function unavailable(objectId: string, reason: string) {
  return { status: "unavailable" as const, objectId, reason };
}

function getCommittedSelection(owner: InvestigationOwner | null, objectId: string, key: string) {
  if (!owner || owner.mask.isDisposed) return unavailable(objectId, "no-active-cpu-mask");
  const selection = owner.getIndexSelection(key);
  if (!selection) return unavailable(objectId, "no-committed-exact-index-selection");
  const label = owner.getLabelForObject(key);
  if (label === undefined || !Number.isInteger(label) || label !== selection.labelId || label < 1 || label > 255) {
    return unavailable(objectId, "no-verified-target-label");
  }
  return { status: "available" as const, owner, selection };
}

export interface MembershipInspectionOptions {
  /** Include ascending storage ID arrays, potentially as large as the source. */
  includeIds?: boolean;
}

const DISCREPANCY_SAMPLE_LIMIT = 8;

export function inspectGaussianMembership(
  owner: InvestigationOwner | null,
  objectId: string,
  { includeIds = false }: MembershipInspectionOptions = {},
  selectionKey = `multi-view:${objectId}`,
) {
  const committed = getCommittedSelection(owner, objectId, selectionKey);
  if (committed.status === "unavailable") return committed;
  const { labelId, selectedIds } = committed.selection;
  const { mask } = committed.owner;
  const extraIds = includeIds ? { effective: [] as number[], missing: [] as number[], additional: [] as number[] } : null;
  const sampleIds = { unassignedMembers: [] as number[], otherOwnedMembers: [] as number[], additionalOwnership: [] as number[] };
  const counts = {
    committedMembership: selectedIds.length,
    effectiveOwnership: 0,
    correctlyOwnedMembers: 0,
    missingOwnership: 0,
    additionalOwnership: 0,
    unassignedMembers: 0,
    otherOwnedMembers: 0,
  };
  // getIndexSelection returns sorted, unique storage IDs. Walk that snapshot
  // alongside the whole CPU mask to also detect target labels outside it.
  let memberOffset = 0;
  for (let id = 0; id < mask.numSplats; id++) {
    const member = selectedIds[memberOffset] === id;
    if (member) memberOffset++;
    const effectiveLabel = mask.getLabelAt(id);
    if (effectiveLabel === labelId) {
      counts.effectiveOwnership++;
      extraIds?.effective.push(id);
    } else if (member) {
      counts.missingOwnership++;
      extraIds?.missing.push(id);
    } else {
      continue;
    }
    switch (classifyOwnership("committed", member, effectiveLabel, labelId)) {
      case "included-correctly-owned":
        counts.correctlyOwnedMembers++;
        break;
      case "included-unassigned":
        counts.unassignedMembers++;
        if (sampleIds.unassignedMembers.length < DISCREPANCY_SAMPLE_LIMIT) sampleIds.unassignedMembers.push(id);
        break;
      case "included-owned-by-other":
        counts.otherOwnedMembers++;
        if (sampleIds.otherOwnedMembers.length < DISCREPANCY_SAMPLE_LIMIT) sampleIds.otherOwnedMembers.push(id);
        break;
      case "excluded-owned-by-target":
        counts.additionalOwnership++;
        extraIds?.additional.push(id);
        if (sampleIds.additionalOwnership.length < DISCREPANCY_SAMPLE_LIMIT) sampleIds.additionalOwnership.push(id);
        break;
    }
  }
  const describe = (ids: number[]) => committed.owner.getLabelsForIndices(ids).map(({ splatId, labelId, objectId }) => ({
    splatId, effectiveCpuLabelId: labelId, effectiveObjectId: objectId,
    claimingLabelIds: mask.getClaimingLabels(splatId),
  }));
  return {
    status: "available" as const,
    objectId,
    targetLabelId: labelId,
    sourceCount: mask.numSplats,
    membershipSource: "current-committed-exact-indices" as const,
    counts,
    samples: {
      unassignedMembers: describe(sampleIds.unassignedMembers),
      otherOwnedMembers: describe(sampleIds.otherOwnedMembers),
      additionalOwnership: describe(sampleIds.additionalOwnership),
    },
    ...(extraIds ? { ids: {
      committed: selectedIds,
      effective: Uint32Array.from(extraIds.effective),
      missing: Uint32Array.from(extraIds.missing),
      additional: Uint32Array.from(extraIds.additional),
    } } : {}),
  };
}

export interface GaussianCandidateOptions {
  mode: "unselected" | "selected";
  /** World-space distance added to each face of the box. */
  margin?: number;
  extentMultiplier?: number;
  limit?: number;
}

interface Candidate {
  splatId: number;
  centerWorld: [number, number, number];
  extentWorld: number;
  opacity: number | null;
  color: [number, number, number] | null;
}

function maxWorldStretch(matrix: Matrix4): number {
  // The max absolute row sum of A^T A bounds its largest eigenvalue.
  // This also covers non-uniform scale and shear from parent transforms.
  const x = new Vector3().setFromMatrixColumn(matrix, 0);
  const y = new Vector3().setFromMatrixColumn(matrix, 1);
  const z = new Vector3().setFromMatrixColumn(matrix, 2);
  const xy = Math.abs(x.dot(y)), xz = Math.abs(x.dot(z)), yz = Math.abs(y.dot(z));
  return Math.sqrt(Math.max(x.lengthSq() + xy + xz, y.lengthSq() + xy + yz, z.lengthSq() + xz + yz));
}

function storageIdRank(id: number): number {
  // 32-bit integer mix for a stable ordering independent of traversal order.
  let rank = Math.imul(id ^ (id >>> 16), 0x85ebca6b);
  rank = Math.imul(rank ^ (rank >>> 13), 0xc2b2ae35);
  return (rank ^ (rank >>> 16)) >>> 0;
}

export function sampleGaussianCandidates(
  splat: SplatMesh | null,
  owner: InvestigationOwner | null,
  objectId: string,
  worldObb: OBB,
  { mode, margin = 0, extentMultiplier = 3, limit = 32 }: GaussianCandidateOptions,
  selectionKey = `multi-view:${objectId}`,
) {
  if (mode !== "selected" && mode !== "unselected") throw new TypeError("mode must be selected or unselected");
  if (!Number.isFinite(margin) || margin < 0) throw new RangeError("margin must be finite and non-negative");
  if (!Number.isFinite(extentMultiplier) || extentMultiplier < 0) throw new RangeError("extentMultiplier must be finite and non-negative");
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 50) throw new RangeError("limit must be an integer from 1 to 50");
  if (!splat) return unavailable(objectId, "no-active-source");
  const unsupported = nonLodSplatRejectionReason(splat);
  if (unsupported) return unavailable(objectId, `unsupported-source:${unsupported}`);
  const committed = getCommittedSelection(owner, objectId, selectionKey);
  if (committed.status === "unavailable") return committed;
  if (splat.numSplats !== committed.owner.mask.numSplats) return unavailable(objectId, "source-mask-size-mismatch");

  const obb = cloneObb(worldObb, "worldObb");
  const half = obb.halfExtents.addScalar(margin);
  const inverseRotation = obb.quaternion.normalize().invert();
  splat.updateWorldMatrix(true, false);
  const world = splat.matrixWorld;
  const worldExtentMultiplier = maxWorldStretch(world) * extentMultiplier;
  const centerWorld = new Vector3();
  const centerInBox = new Vector3();
  const membership = new Set(committed.selection.selectedIds);
  const selected = mode === "selected";
  const buckets = Array.from({ length: 8 }, () => [] as { rank: number; candidate: Candidate }[]);
  let candidatePoolCount = 0;

  splat.forEachSplat((splatId, center, scales, _quaternion, opacity, color) => {
    if (!Number.isSafeInteger(splatId) || splatId < 0 || splatId >= splat.numSplats) return;
    if (membership.has(splatId) !== selected) return;

    // Spark has already decoded linear, source-local one-sigma scales.
    // The largest axis bounds every orientation at this sigma multiplier.
    const extentWorld = Math.max(Math.abs(scales.x), Math.abs(scales.y), Math.abs(scales.z)) * worldExtentMultiplier;
    centerWorld.copy(center).applyMatrix4(world);
    centerInBox.copy(centerWorld).sub(obb.position).applyQuaternion(inverseRotation);
    const { x, y, z } = centerInBox;
    const distance = Math.hypot(
      Math.max(0, Math.abs(x) - half.x),
      Math.max(0, Math.abs(y) - half.y),
      Math.max(0, Math.abs(z) - half.z),
    );
    if (!Number.isFinite(extentWorld) || !Number.isFinite(distance) || distance > extentWorld) return;
    candidatePoolCount++;

    // Keep only the best hashes per box-local octant and sample round-robin.
    const bucket = buckets[Number(x >= 0) + 2 * Number(y >= 0) + 4 * Number(z >= 0)];
    const rank = storageIdRank(splatId);
    if (bucket.length === limit && rank >= bucket[bucket.length - 1].rank) return;
    const insertion = bucket.findIndex((entry) => rank < entry.rank);
    bucket.splice(insertion === -1 ? bucket.length : insertion, 0, {
      rank,
      candidate: {
        splatId,
        centerWorld: centerWorld.toArray(),
        extentWorld,
        opacity: Number.isFinite(opacity) ? opacity : null,
        color: color && [color.r, color.g, color.b].every(Number.isFinite) ? [color.r, color.g, color.b] : null,
      },
    });
    if (bucket.length > limit) bucket.pop();
  });

  const sampledCount = Math.min(limit, candidatePoolCount);
  const sample: Candidate[] = [];
  for (let depth = 0; sample.length < sampledCount; depth++) {
    for (const bucket of buckets) {
      if (bucket[depth]) sample.push(bucket[depth].candidate);
      if (sample.length === sampledCount) break;
    }
  }
  const labels = committed.owner.getLabelsForIndices(sample.map(({ splatId }) => splatId));
  return {
    status: "available" as const,
    objectId,
    targetLabelId: committed.selection.labelId,
    mode, margin, extentMultiplier, limit, candidatePoolCount, sampledCount,
    candidates: sample.map((candidate, index) => ({
      ...candidate,
      selected,
      effectiveCpuLabelId: labels[index].labelId,
      effectiveObjectId: labels[index].objectId,
    })),
  };
}
