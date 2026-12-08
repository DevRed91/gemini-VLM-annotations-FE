import * as THREE from "three";
import { OBB, validateObb } from "./obb";
import { projectSnapshotPoint, type ViewSnapshot } from "../viewer/ViewSnapshot";

/**
 * Pure geometry for manual OBB editing: face handles, single-face resizing,
 * projecting a draft box into a frozen capture, and classifying the current
 * Gaussian selection against a draft box. No DOM, renderer or viewer state.
 */

export type BoxAxisIndex = 0 | 1 | 2;

export interface BoxFace {
  readonly id: "+x" | "-x" | "+y" | "-y" | "+z" | "-z";
  readonly axis: BoxAxisIndex;
  readonly sign: 1 | -1;
}

/** The six faces of an OBB in its own local axes (x = width, y = height, z = depth). */
export const BOX_FACES: readonly BoxFace[] = Object.freeze([
  { id: "+x", axis: 0, sign: 1 },
  { id: "-x", axis: 0, sign: -1 },
  { id: "+y", axis: 1, sign: 1 },
  { id: "-y", axis: 1, sign: -1 },
  { id: "+z", axis: 2, sign: 1 },
  { id: "-z", axis: 2, sign: -1 },
]);

/** Smallest extent a face drag may leave on any axis, in scene units. */
export const MIN_BOX_EXTENT = 0.05;

const LOCAL_AXES = [new THREE.Vector3(1, 0, 0), new THREE.Vector3(0, 1, 0), new THREE.Vector3(0, 0, 1)] as const;

/** World direction of one of the OBB's local axes. */
export function obbAxis(obb: OBB, axis: BoxAxisIndex): THREE.Vector3 {
  return LOCAL_AXES[axis].clone().applyQuaternion(obb.quaternion);
}

/** Outward world normal of a face. */
export function faceNormal(obb: OBB, face: BoxFace): THREE.Vector3 {
  return obbAxis(obb, face.axis).multiplyScalar(face.sign);
}

/** World centre of a face. */
export function faceCenter(obb: OBB, face: BoxFace): THREE.Vector3 {
  const half = obb.size.getComponent(face.axis) * 0.5;
  return obb.position.clone().addScaledVector(faceNormal(obb, face), half);
}

/**
 * Move one face by `delta` (positive = outward) along its own axis while the
 * opposite face stays fixed. The result never gets thinner than `minExtent`;
 * the input OBB is left untouched.
 */
export function resizeObbFace(obb: OBB, face: BoxFace, delta: number, minExtent = MIN_BOX_EXTENT): OBB {
  if (!Number.isFinite(delta)) throw new RangeError("delta must be finite");
  if (!(minExtent >= 0) || !Number.isFinite(minExtent)) throw new RangeError("minExtent must be a non-negative finite number");
  const current = obb.size.getComponent(face.axis);
  // A box that is already thinner than the minimum may still grow, but never shrink further.
  const floor = Math.min(minExtent, current);
  const next = Math.max(floor, current + delta);
  const applied = next - current;
  const result = new OBB(obb);
  result.size.setComponent(face.axis, next);
  // Centre shifts by half the applied change so the opposite face is fixed.
  result.position.addScaledVector(faceNormal(obb, face), applied * 0.5);
  return result;
}

/**
 * Signed distance, along the face's outward normal, of the point on the face
 * axis line that is closest to `ray`. Used to turn a pointer ray into a drag
 * position: the handle only moves along its own axis.
 * Returns null when the ray is (nearly) parallel to the axis.
 */
export function axisParameterFromRay(
  axisOrigin: THREE.Vector3,
  axisDirection: THREE.Vector3,
  ray: THREE.Ray,
): number | null {
  const d1 = axisDirection.clone().normalize();
  const d2 = ray.direction.clone().normalize();
  const r = axisOrigin.clone().sub(ray.origin);
  const b = d1.dot(d2);
  const denominator = 1 - b * b;
  if (denominator < 1e-6) return null;
  const d = d1.dot(r);
  const e = d2.dot(r);
  // Minimise |(O + s·d1) − (P + t·d2)|; this is the s at the minimum.
  return (b * e - d) / denominator;
}

/** The eight world-space corners of an OBB. */
export function obbCorners(obb: OBB): THREE.Vector3[] {
  const half = obb.halfExtents;
  const corners: THREE.Vector3[] = [];
  for (const x of [-1, 1]) {
    for (const y of [-1, 1]) {
      for (const z of [-1, 1]) {
        corners.push(new THREE.Vector3(x * half.x, y * half.y, z * half.z).applyQuaternion(obb.quaternion).add(obb.position));
      }
    }
  }
  return corners;
}

/** Index pairs of the 12 box edges over the `obbCorners` ordering. */
export const BOX_EDGE_INDICES: readonly (readonly [number, number])[] = Object.freeze([
  [0, 1], [2, 3], [4, 5], [6, 7], // along z
  [0, 2], [1, 3], [4, 6], [5, 7], // along y
  [0, 4], [1, 5], [2, 6], [3, 7], // along x
]);

export interface ProjectedSegment {
  readonly from: { readonly u: number; readonly v: number };
  readonly to: { readonly u: number; readonly v: number };
}

/** Edges whose clip-space w falls below this are cut off, so nothing at or behind the camera plane is drawn. */
const NEAR_W = 0.02;

export interface ProjectedBox {
  /** Normalized image coordinates (0..1) per corner; null when behind the camera. */
  readonly corners: readonly ({ u: number; v: number } | null)[];
  /** One entry per BOX_EDGE_INDICES edge, clipped to the camera's front half-space; null when fully behind it. */
  readonly edges: readonly (ProjectedSegment | null)[];
  /** The non-null `edges`. */
  readonly segments: readonly ProjectedSegment[];
  /** Normalized bounds of the visible corners; null when none are in front of the camera. */
  readonly bounds: { uMin: number; vMin: number; uMax: number; vMax: number } | null;
  /** True when at least one corner is behind the camera, so the outline is partial. */
  readonly partial: boolean;
}

/** Project a box through a frozen capture's camera. Only the snapshot is used. */
export function projectObbToSnapshot(snapshot: ViewSnapshot, obb: OBB): ProjectedBox {
  validateObb(obb);
  const projections = obbCorners(obb).map((corner) => projectSnapshotPoint(snapshot, corner, snapshot.worldGeneration));
  const corners = projections.map((projection) =>
    projection.normalized ? { u: projection.normalized.u, v: projection.normalized.v } : null);

  // Clip each edge against the near half-space in clip space, so a box that
  // wraps around the camera still shows the parts in front of it.
  const toUv = (clip: readonly number[]) => ({
    u: 0.5 + (clip[0] / clip[3]) * 0.5,
    v: 0.5 - (clip[1] / clip[3]) * 0.5,
  });
  const edges = BOX_EDGE_INDICES.map(([a, b]): ProjectedSegment | null => {
    const clipA = projections[a].clip as readonly number[];
    const clipB = projections[b].clip as readonly number[];
    const inA = clipA[3] > NEAR_W;
    const inB = clipB[3] > NEAR_W;
    if (!inA && !inB) return null;
    let start = clipA;
    let end = clipB;
    if (!inA || !inB) {
      const t = (NEAR_W - clipA[3]) / (clipB[3] - clipA[3]);
      const cut = clipA.map((value, i) => value + (clipB[i] - value) * t);
      if (!inA) start = cut; else end = cut;
    }
    return { from: toUv(start), to: toUv(end) };
  });
  const segments = edges.filter((edge): edge is ProjectedSegment => edge !== null);
  const visible = corners.filter((corner): corner is { u: number; v: number } => corner !== null);
  const bounds = visible.length === 0 ? null : {
    uMin: Math.min(...visible.map((c) => c.u)),
    vMin: Math.min(...visible.map((c) => c.v)),
    uMax: Math.max(...visible.map((c) => c.u)),
    vMax: Math.max(...visible.map((c) => c.v)),
  };
  return { corners, edges, segments, bounds, partial: visible.length < corners.length };
}

export interface SelectionCenters {
  /** Ascending, unique storage indices that were found in the splat. */
  readonly indices: Uint32Array;
  /** World-space centres, three floats per entry of `indices`. */
  readonly positions: Float32Array;
}

/**
 * One scan of the splat: world-space centres for exactly the selected indices.
 * Doing this once per edit session keeps every later drag frame to a cheap
 * loop over the selection instead of a rescan of the whole scene.
 */
export function collectSelectionCenters(
  splat: {
    numSplats: number;
    matrixWorld: THREE.Matrix4;
    updateWorldMatrix(updateParents: boolean, updateChildren: boolean): void;
    forEachSplat(cb: (index: number, center: THREE.Vector3) => void): void;
  },
  indices: ArrayLike<number>,
): SelectionCenters {
  const wanted = new Uint8Array(splat.numSplats);
  let wantedCount = 0;
  for (let i = 0; i < indices.length; i++) {
    const id = indices[i];
    if (Number.isSafeInteger(id) && id >= 0 && id < splat.numSplats && !wanted[id]) {
      wanted[id] = 1;
      wantedCount++;
    }
  }
  splat.updateWorldMatrix(true, false);
  const world = new THREE.Vector3();
  const foundIndices: number[] = [];
  const foundPositions = new Float32Array(wantedCount * 3);
  let found = 0;
  splat.forEachSplat((index, center) => {
    if (index < 0 || index >= wanted.length || wanted[index] !== 1) return;
    wanted[index] = 2; // each index is reported at most once
    world.copy(center).applyMatrix4(splat.matrixWorld);
    if (!Number.isFinite(world.x) || !Number.isFinite(world.y) || !Number.isFinite(world.z)) return;
    foundPositions[found * 3] = world.x;
    foundPositions[found * 3 + 1] = world.y;
    foundPositions[found * 3 + 2] = world.z;
    foundIndices.push(index);
    found++;
  });
  // forEachSplat visits ascending indices, but sort defensively to keep the contract.
  const order = foundIndices.map((_, i) => i).sort((a, b) => foundIndices[a] - foundIndices[b]);
  const sortedIndices = new Uint32Array(found);
  const sortedPositions = new Float32Array(found * 3);
  order.forEach((from, to) => {
    sortedIndices[to] = foundIndices[from];
    sortedPositions[to * 3] = foundPositions[from * 3];
    sortedPositions[to * 3 + 1] = foundPositions[from * 3 + 1];
    sortedPositions[to * 3 + 2] = foundPositions[from * 3 + 2];
  });
  return { indices: sortedIndices, positions: sortedPositions };
}

export interface SelectionClassification {
  /** 1 where the centre lies inside the box, else 0; parallel to the input entries. */
  readonly inside: Uint8Array;
  readonly keptCount: number;
  readonly droppedCount: number;
}

/** Which selected centres lie inside `obb` (inclusive, with a tiny tolerance for boundary splats). */
export function classifyCentersAgainstObb(
  positions: Float32Array,
  obb: OBB,
  tolerance = 1e-5,
): SelectionClassification {
  validateObb(obb);
  const count = Math.floor(positions.length / 3);
  const inside = new Uint8Array(count);
  const inverse = obb.quaternion.clone().invert();
  const half = obb.halfExtents;
  const local = new THREE.Vector3();
  let kept = 0;
  for (let i = 0; i < count; i++) {
    local.set(
      positions[i * 3] - obb.position.x,
      positions[i * 3 + 1] - obb.position.y,
      positions[i * 3 + 2] - obb.position.z,
    ).applyQuaternion(inverse);
    if (
      Math.abs(local.x) <= half.x + tolerance &&
      Math.abs(local.y) <= half.y + tolerance &&
      Math.abs(local.z) <= half.z + tolerance
    ) {
      inside[i] = 1;
      kept++;
    }
  }
  return { inside, keptCount: kept, droppedCount: count - kept };
}

/** The selected indices whose centres lie inside the box, ascending. */
export function keepIndicesInsideBox(centers: SelectionCenters, classification: SelectionClassification): Uint32Array {
  const kept = new Uint32Array(classification.keptCount);
  let next = 0;
  for (let i = 0; i < centers.indices.length; i++) {
    if (classification.inside[i]) kept[next++] = centers.indices[i];
  }
  return kept;
}

/** True when at least one part of `draft` lies beyond the starting OBB. */
export function obbAddsVolume(start: OBB, draft: OBB, tolerance = 1e-5): boolean {
  validateObb(start);
  validateObb(draft);
  const inverse = start.quaternion.clone().invert();
  const half = start.halfExtents;
  return obbCorners(draft).some((corner) => {
    const local = corner.sub(start.position).applyQuaternion(inverse);
    return Math.abs(local.x) > half.x + tolerance ||
      Math.abs(local.y) > half.y + tolerance ||
      Math.abs(local.z) > half.z + tolerance;
  });
}

export interface BoxMembershipPreview {
  readonly selectedIndices: Uint32Array;
  readonly addedIndices: Uint32Array;
  readonly removedIndices: Uint32Array;
}

/** Compose the exact membership that Apply will commit from a trim choice and local addition rejections. */
export function composeBoxMembershipPreview(
  currentIndices: Uint32Array,
  currentCenters: SelectionCenters,
  candidateIndices: Uint32Array,
  rejectedAdditions: ReadonlySet<number>,
  draft: OBB,
  trimToDraft: boolean,
): BoxMembershipPreview {
  if (currentIndices.length !== currentCenters.indices.length) {
    throw new RangeError("currentIndices and currentCenters must describe the same selection");
  }
  const classification = classifyCentersAgainstObb(currentCenters.positions, draft);
  const current = new Set<number>(currentIndices);
  const keptCurrent: number[] = [];
  const removed: number[] = [];
  for (let i = 0; i < currentCenters.indices.length; i++) {
    const id = currentCenters.indices[i];
    if (!trimToDraft || classification.inside[i]) keptCurrent.push(id);
    else removed.push(id);
  }

  const additions: number[] = [];
  const seenAdditions = new Set<number>();
  for (const id of candidateIndices) {
    if (!current.has(id) && !rejectedAdditions.has(id) && !seenAdditions.has(id)) {
      additions.push(id);
      seenAdditions.add(id);
    }
  }
  const selected = [...new Set([...keptCurrent, ...additions])].sort((a, b) => a - b);
  additions.sort((a, b) => a - b);
  removed.sort((a, b) => a - b);
  return {
    selectedIndices: Uint32Array.from(selected),
    addedIndices: Uint32Array.from(additions),
    removedIndices: Uint32Array.from(removed),
  };
}
