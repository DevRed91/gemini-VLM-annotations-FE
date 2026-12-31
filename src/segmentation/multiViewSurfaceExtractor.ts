import * as THREE from "three";
import type { SplatMesh } from "@sparkjsdev/spark";

import { projectSnapshotPoint } from "../viewer/ViewSnapshot.ts";
import { assertCaptureCurrent } from "./geometry.ts";
import { assertNonLodSplat } from "../utils/gaussianIndexSupport.ts";
import { obbWorldToLocal } from "../utils/obbFit.ts";
import type { OBB } from "../utils/obb.ts";
import type { LiftView, ViewObservation } from "./multiViewGaussianLifter.ts";

/**
 * Opt-in dev companion to the multi-view lifter: turn the lifter's selected
 * Gaussian storage IDs into a surface mesh preview. The extraction math runs
 * in the splat's LOCAL frame — exactly the values `SplatMesh.forEachSplat`
 * yields — so the preview mesh can be added as a child of the splat and
 * inherit the scene's existing transform. Nothing converts the mesh into
 * world coordinates; the world OBB is converted into the local frame instead.
 *
 * Surface model: every selected Gaussian is splatted into a shared voxel field
 * as an opacity-weighted ellipsoid bump with compact support at
 * `levelSet`·sigma. A separable smoothing pass removes voxel aliasing, and a
 * surface-nets (dual contouring) pass produces triangles on the accumulated
 * level set with normals from the field gradient. When an OBB is given, the
 * grid is built in its frame (plus one `levelSet` of slop), so the fitted — or
 * later hand-edited — annotation box bounds and crops the extraction. Where
 * the visible shell has gaps the field may not close; the preview then shows
 * that honestly instead of papering over it with an interior fill.
 */
export const DEFAULT_LEVEL_SET = 1.4;
export const DEFAULT_THRESHOLD_FRACTION = 0.5;
export const DEFAULT_MIN_OPACITY = 0.05;
/** Upper bound on voxels per grid axis (keeps the field below ~2M nodes). */
export const DEFAULT_GRID_AXIS_MAX = 128;
export const DEFAULT_SMOOTHING_RUNS = 1;
/** Grid resolution target: voxels per median primitive sigma. */
const VOXEL_PER_MEDIAN_SIGMA = 0.5;
/** Voxel is kept between maxExtent/128 and maxExtent/16 of the grid extent. */
const VOXEL_EXTENT_MIN_NODES = 128;
const VOXEL_EXTENT_MAX_NODES = 16;

export interface SurfaceMeshOptions {
  /** Ellipsoid support radius in sigma units. Default 1.4. */
  levelSet?: number;
  /** Contouring threshold as a fraction of the median primitive opacity. Default 0.5. */
  thresholdFraction?: number;
  /** Skip primitives with opacity below this. Default 0.05. */
  minOpacity?: number;
  /** Max voxels per grid axis. Default 128. */
  gridAxisMax?: number;
  /** Separable smoothing passes applied before contouring. Default 1. */
  smoothingRuns?: number;
  /**
   * Optional oriented bound in the SAME frame as the primitives (rigid matrix
   * plus full extent). The grid is built inside its hull (plus one `levelSet`
   * of slop), so primitives far outside the bound are cropped away.
   */
  bounds?: {
    readonly matrix: THREE.Matrix4;
    readonly size: THREE.Vector3;
  } | null;
}

export interface SurfacePrimitives {
  readonly count: number;
  /** Flat xyz centers, 3 entries per primitive. */
  readonly centers: number[];
  /** Flat anisotropic sigmas, 3 entries per primitive. */
  readonly scales: number[];
  /** Flat quaternions, 4 entries per primitive. */
  readonly quaternions: number[];
  /** One opacity value per primitive. */
  readonly opacities: number[];
}

export interface GaussianSurfaceMesh {
  geometry: THREE.BufferGeometry;
  vertexCount: number;
  triangleCount: number;
  voxelSize: number;
  /** Voxel field node counts per axis. */
  grid: readonly [number, number, number];
  /** Bounding box of the mesh in the primitive input frame. */
  bounds: { readonly min: [number, number, number]; readonly max: [number, number, number] };
}

export interface SurfaceExtractionInput {
  readonly splat: SplatMesh;
  /** Viewer generation the extraction is bound to; also validates observations. */
  readonly sceneGeneration: number;
  /** Selected Gaussian storage IDs (the lifter result's `indices`). */
  readonly selectedIds: Uint32Array | readonly number[];
  /**
   * Lifter-fitted OBB in WORLD coordinates, or null. Converted into the
   * splat-local frame here and used to bound the grid.
   */
  readonly obb?: OBB | null;
  /** Frozen capture observations of the selected object; used for coverage only. */
  readonly observations?: readonly ViewObservation[];
  readonly options?: SurfaceMeshOptions;
}

export interface SurfaceViewCoverage {
  readonly view: LiftView | string;
  evaluated: boolean;
  reason?: string;
  /** Fraction of mesh vertices projecting onto that view's foreground mask. */
  seenFraction: number;
  readonly vertexCount: number;
}

export interface SurfaceExtractionResult {
  /** Surface mesh in SPLAT-LOCAL coordinates (add it as a child of the splat). */
  readonly geometry: THREE.BufferGeometry;
  readonly vertexCount: number;
  readonly triangleCount: number;
  readonly voxelSize: number;
  /** Selected primitives read from storage and used for the field. */
  readonly evaluatedCount: number;
  /** Requested IDs below the opacity gate. */
  readonly faintCount: number;
  /** Requested IDs never seen in the splat's storage range. */
  readonly missingIdCount: number;
  readonly viewCoverage: readonly SurfaceViewCoverage[];
  readonly durationMs: number;
}

const median = (values: number[]): number => {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
};

const clamp = (value: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, value));

function resolveMeshOptions(options: SurfaceMeshOptions = {}): Required<SurfaceMeshOptions> {
  const resolved = {
    levelSet: options.levelSet ?? DEFAULT_LEVEL_SET,
    thresholdFraction: options.thresholdFraction ?? DEFAULT_THRESHOLD_FRACTION,
    minOpacity: options.minOpacity ?? DEFAULT_MIN_OPACITY,
    gridAxisMax: options.gridAxisMax ?? DEFAULT_GRID_AXIS_MAX,
    smoothingRuns: options.smoothingRuns ?? DEFAULT_SMOOTHING_RUNS,
    bounds: options.bounds ?? null,
  };
  if (!Number.isFinite(resolved.levelSet) || resolved.levelSet <= 0) {
    throw new RangeError("levelSet must be a finite, positive number");
  }
  if (!Number.isFinite(resolved.thresholdFraction) || resolved.thresholdFraction <= 0 || resolved.thresholdFraction > 1) {
    throw new RangeError("thresholdFraction must be a finite number in (0, 1]");
  }
  if (!Number.isFinite(resolved.minOpacity) || resolved.minOpacity < 0 || resolved.minOpacity > 1) {
    throw new RangeError("minOpacity must be a finite number in [0, 1]");
  }
  if (!Number.isInteger(resolved.gridAxisMax) || resolved.gridAxisMax < 16) {
    throw new RangeError("gridAxisMax must be an integer >= 16");
  }
  if (!Number.isInteger(resolved.smoothingRuns) || resolved.smoothingRuns < 0) {
    throw new RangeError("smoothingRuns must be a non-negative integer");
  }
  return resolved;
}

// --------------------------------------------------------------- voxel field

interface FieldGrid {
  dims: [number, number, number];
  origin: [number, number, number];
  voxel: number;
  field: Float32Array;
}

const NODE_INDEX = (dims: readonly [number, number, number], x: number, y: number, z: number): number =>
  x + dims[0] * (y + dims[1] * z);

function perPrimitiveMaxSigma(primitives: SurfacePrimitives): number[] {
  const maxima = new Array<number>(primitives.count);
  for (let i = 0; i < primitives.count; i++) {
    maxima[i] = Math.max(
      Math.abs(primitives.scales[i * 3]),
      Math.abs(primitives.scales[i * 3 + 1]),
      Math.abs(primitives.scales[i * 3 + 2]),
    );
  }
  return maxima;
}

/**
 * Grid geometry: a padded voxel lattice enclosing the primitives (or the
 * oriented bound's hull), with a voxel size derived from the median primitive
 * sigma and clamped to keep the node count bounded.
 */
function buildGrid(
  primitives: SurfacePrimitives,
  gate: (opacity: number) => boolean,
  resolved: Required<SurfaceMeshOptions>,
): FieldGrid | null {
  const { count, centers, opacities } = primitives;
  const maxima = perPrimitiveMaxSigma(primitives);
  const medianMaxSigma = median(maxima);
  const maxSigma = maxima.reduce((acc, value) => Math.max(acc, value), 0);
  if (!(medianMaxSigma > 0) || !Number.isFinite(medianMaxSigma)) return null;

  // Base extent: the gated primitive centers, or (when bounded) the bound hull.
  const box = new THREE.Box3();
  if (resolved.bounds) {
    const corner = new THREE.Vector3();
    for (const cx of [-1, 1]) for (const cy of [-1, 1]) for (const cz of [-1, 1]) {
      corner.set(cx * resolved.bounds.size.x, cy * resolved.bounds.size.y, cz * resolved.bounds.size.z)
        .multiplyScalar(0.5)
        .applyMatrix4(resolved.bounds.matrix);
      box.expandByPoint(corner);
    }
  } else {
    for (let i = 0; i < count; i++) {
      if (!gate(opacities[i]) || !Number.isFinite(centers[i * 3]) || !Number.isFinite(centers[i * 3 + 1]) || !Number.isFinite(centers[i * 3 + 2])) continue;
      box.expandByPoint(new THREE.Vector3(centers[i * 3], centers[i * 3 + 1], centers[i * 3 + 2]));
    }
  }
  const baseSize = box.getSize(new THREE.Vector3());
  if (box.isEmpty() || !baseSize.toArray().every(Number.isFinite)) return null;
  const maxDim = Math.max(baseSize.x, baseSize.y, baseSize.z, 1e-6);

  let voxel = clamp(
    VOXEL_PER_MEDIAN_SIGMA * medianMaxSigma,
    maxDim / VOXEL_EXTENT_MIN_NODES,
    maxDim / VOXEL_EXTENT_MAX_NODES,
  );
  if (!(voxel > 0) || !Number.isFinite(voxel)) return null;

  // Slop so surface Gaussians just outside the bound keep their ellipsoids.
  const pad = Math.max(resolved.levelSet * medianMaxSigma, maxSigma) + voxel;
  box.expandByScalar(pad);
  const padded = box.getSize(new THREE.Vector3());
  const paddedMax = Math.max(padded.x, padded.y, padded.z, 1e-6);
  // Re-clamp after padding so axis counts stay within gridAxisMax.
  voxel = clamp(
    VOXEL_PER_MEDIAN_SIGMA * medianMaxSigma,
    paddedMax / resolved.gridAxisMax,
    paddedMax / VOXEL_EXTENT_MAX_NODES,
  );
  if (!(voxel > 0) || !Number.isFinite(voxel)) return null;

  const dims: [number, number, number] = [
    Math.min(resolved.gridAxisMax, Math.ceil(padded.x / voxel) + 1),
    Math.min(resolved.gridAxisMax, Math.ceil(padded.y / voxel) + 1),
    Math.min(resolved.gridAxisMax, Math.ceil(padded.z / voxel) + 1),
  ];
  if (dims.some((d) => d < 3)) return null;
  const total = dims[0] * dims[1] * dims[2];
  if (!Number.isSafeInteger(total) || total <= 0) return null;

  return {
    dims,
    origin: [box.min.x, box.min.y, box.min.z],
    voxel,
    field: new Float32Array(total),
  };
}

/** Accumulate every gated primitive as an opacity-weighted ellipsoid bump. */
function accumulateField(
  primitives: SurfacePrimitives,
  gate: (opacity: number) => boolean,
  grid: FieldGrid,
  levelSet: number,
): void {
  const { dims, origin, voxel, field } = grid;
  const [nx, ny, nz] = dims;
  const { centers, scales, quaternions, opacities } = primitives;
  const rotation = new THREE.Matrix4();
  const quaternion = new THREE.Quaternion();
  const offset = new THREE.Vector3();
  const levelSq = levelSet * levelSet;
  for (let i = 0; i < primitives.count; i++) {
    const opacity = opacities[i];
    if (!gate(opacity)) continue;
    const cx = centers[i * 3];
    const cy = centers[i * 3 + 1];
    const cz = centers[i * 3 + 2];
    if (![cx, cy, cz, quaternions[i * 4], quaternions[i * 4 + 1], quaternions[i * 4 + 2], quaternions[i * 4 + 3]].every(Number.isFinite)) {
      continue;
    }
    quaternion.set(quaternions[i * 4], quaternions[i * 4 + 1], quaternions[i * 4 + 2], quaternions[i * 4 + 3]);
    rotation.makeRotationFromQuaternion(quaternion);
    // Column-major elements; grid-axis half extents of the level-set ellipsoid
    // use the row sums |row_j · sigma|.
    const r = rotation.elements;
    const sx = Math.max(Math.abs(scales[i * 3]), 1e-6);
    const sy = Math.max(Math.abs(scales[i * 3 + 1]), 1e-6);
    const sz = Math.max(Math.abs(scales[i * 3 + 2]), 1e-6);
    const half = [
      levelSet * (Math.abs(r[0]) * Math.abs(scales[i * 3]) + Math.abs(r[4]) * Math.abs(scales[i * 3 + 1]) + Math.abs(r[8]) * Math.abs(scales[i * 3 + 2])),
      levelSet * (Math.abs(r[1]) * Math.abs(scales[i * 3]) + Math.abs(r[5]) * Math.abs(scales[i * 3 + 1]) + Math.abs(r[9]) * Math.abs(scales[i * 3 + 2])),
      levelSet * (Math.abs(r[2]) * Math.abs(scales[i * 3]) + Math.abs(r[6]) * Math.abs(scales[i * 3 + 1]) + Math.abs(r[10]) * Math.abs(scales[i * 3 + 2])),
    ];
    const lo = [
      clamp(Math.floor((cx - half[0] - origin[0]) / voxel), 0, nx - 1),
      clamp(Math.floor((cy - half[1] - origin[1]) / voxel), 0, ny - 1),
      clamp(Math.floor((cz - half[2] - origin[2]) / voxel), 0, nz - 1),
    ];
    const hi = [
      clamp(Math.ceil((cx + half[0] - origin[0]) / voxel), 0, nx - 1),
      clamp(Math.ceil((cy + half[1] - origin[1]) / voxel), 0, ny - 1),
      clamp(Math.ceil((cz + half[2] - origin[2]) / voxel), 0, nz - 1),
    ];
    for (let z = lo[2]; z <= hi[2]; z++) {
      offset.z = origin[2] + z * voxel - cz;
      for (let y = lo[1]; y <= hi[1]; y++) {
        offset.y = origin[1] + y * voxel - cy;
        for (let x = lo[0]; x <= hi[0]; x++) {
          offset.x = origin[0] + x * voxel - cx;
          // Offset in the primitive frame: rows of the rotation dotted with the
          // grid-frame offset (rotation columns hold the primitive axes).
          const a0 = r[0] * offset.x + r[4] * offset.y + r[8] * offset.z;
          const a1 = r[1] * offset.x + r[5] * offset.y + r[9] * offset.z;
          const a2 = r[2] * offset.x + r[6] * offset.y + r[10] * offset.z;
          const distSq = (a0 / sx) ** 2 + (a1 / sy) ** 2 + (a2 / sz) ** 2;
          if (distSq >= levelSq) continue;
          const falloff = 1 - distSq / levelSq;
          field[NODE_INDEX(dims, x, y, z)] += opacity * falloff * falloff;
        }
      }
    }
  }
}

/**
 * One separable (1,2,1)/4 blur pass per axis; edges fall back to the
 * neighbouring weight so the kernel keeps summing to one.
 */
function blurAxis(
  src: Float32Array,
  dst: Float32Array,
  stride: number,
  count: number,
  lineCount: number,
  lineBase: (line: number) => number,
): void {
  for (let line = 0; line < lineCount; line++) {
    const begin = lineBase(line);
    for (let k = 0; k < count; k++) {
      const i = begin + k * stride;
      const prev = k > 0 ? src[i - stride] : src[i];
      const next = k < count - 1 ? src[i + stride] : src[i];
      dst[i] = k === 0
        ? (3 * src[i] + next) * 0.25
        : k === count - 1
          ? (prev + 3 * src[i]) * 0.25
          : (prev + 2 * src[i] + next) * 0.25;
    }
  }
}

function blurField(grid: FieldGrid, runs: number): void {
  if (runs <= 0) return;
  const { dims, field } = grid;
  const [nx, ny, nz] = dims;
  const a = new Float32Array(field.length);
  const b = new Float32Array(field.length);
  for (let run = 0; run < runs; run++) {
    blurAxis(field, a, 1, nx, ny * nz, (line) => NODE_INDEX(dims, 0, line % ny, Math.floor(line / ny)));
    blurAxis(a, b, nx, ny, nz * nx, (line) => NODE_INDEX(dims, line % nx, 0, Math.floor(line / nx)));
    blurAxis(b, field, nx * ny, nz, nx * ny, (line) => NODE_INDEX(dims, line % nx, Math.floor(line / nx), 0));
  }
}

// ------------------------------------------------------------- dual surface

/**
 * Surface-nets (dual contouring) on the thresholded field: one dual vertex per
 * sign-change cell (mean of its edge crossings), one quad per crossing grid
 * edge, winding fixed numerically against the material side. Positions come
 * back in the field's input frame; `target` maps them onward (rigid).
 */
function contourSurface(
  grid: FieldGrid,
  threshold: number,
  target: THREE.Matrix4 | null,
): GaussianSurfaceMesh | null {
  const { dims, origin, voxel, field } = grid;
  const [nx, ny, nz] = dims;
  const ncx = nx - 1, ncy = ny - 1, ncz = nz - 1;
  const nodeInside = (i: number): boolean => field[i] >= threshold;
  const cellVertex = new Int32Array(ncx * ncy * ncz).fill(-1);
  const cellIndexOf = (x: number, y: number, z: number): number => x + ncx * (y + ncy * z);

  const CORNER_OFFSETS: readonly (readonly [number, number, number])[] = [
    [0, 0, 0], [1, 0, 0], [0, 1, 0], [1, 1, 0],
    [0, 0, 1], [1, 0, 1], [0, 1, 1], [1, 1, 1],
  ];
  const EDGES: readonly (readonly [number, number])[] = [
    [0, 1], [0, 2], [0, 4], [1, 3], [1, 5], [2, 3], [2, 6],
    [3, 7], [4, 5], [4, 6], [5, 7], [6, 7],
  ];

  const nodePos: number[] = []; // dual vertex positions, node-index units, flat xyz
  for (let cz = 0; cz < ncz; cz++) {
    for (let cy = 0; cy < ncy; cy++) {
      for (let cx = 0; cx < ncx; cx++) {
        let sumX = 0, sumY = 0, sumZ = 0, crossings = 0;
        for (const [a, b] of EDGES) {
          const ca = CORNER_OFFSETS[a];
          const cb = CORNER_OFFSETS[b];
          const ia = NODE_INDEX(dims, cx + ca[0], cy + ca[1], cz + ca[2]);
          const ib = NODE_INDEX(dims, cx + cb[0], cy + cb[1], cz + cb[2]);
          if (nodeInside(ia) === nodeInside(ib)) continue;
          const fa = field[ia];
          const fb = field[ib];
          const denom = fb - fa;
          const t = Math.abs(denom) > 1e-12 ? (threshold - fa) / denom : 0.5;
          crossings += 1;
          sumX += cx + ca[0] + (cb[0] - ca[0]) * t;
          sumY += cy + ca[1] + (cb[1] - ca[1]) * t;
          sumZ += cz + ca[2] + (cb[2] - ca[2]) * t;
        }
        if (crossings === 0) continue;
        const px = sumX / crossings;
        const py = sumY / crossings;
        const pz = sumZ / crossings;
        if (![px, py, pz].every(Number.isFinite)) continue;
        cellVertex[cellIndexOf(cx, cy, cz)] = nodePos.length / 3;
        nodePos.push(px, py, pz);
      }
    }
  }
  if (nodePos.length === 0) return null;

  const cellVertexAt = (x: number, y: number, z: number): number => {
    if (x < 0 || y < 0 || z < 0 || x >= ncx || y >= ncy || z >= ncz) return -1;
    return cellVertex[cellIndexOf(x, y, z)];
  };

  const triangles: number[] = [];
  const pushQuad = (verts: readonly number[], outward: readonly [number, number, number]): void => {
    const [v0, v1, v2, v3] = verts;
    if (v0 < 0 || v1 < 0 || v2 < 0 || v3 < 0) return;
    const p0x = nodePos[v0 * 3], p0y = nodePos[v0 * 3 + 1], p0z = nodePos[v0 * 3 + 2];
    const e1x = nodePos[v1 * 3] - p0x, e1y = nodePos[v1 * 3 + 1] - p0y, e1z = nodePos[v1 * 3 + 2] - p0z;
    const e2x = nodePos[v2 * 3] - p0x, e2y = nodePos[v2 * 3 + 1] - p0y, e2z = nodePos[v2 * 3 + 2] - p0z;
    const ax = e1y * e2z - e1z * e2y;
    const ay = e1z * e2x - e1x * e2z;
    const az = e1x * e2y - e1y * e2x;
    const facing = ax * outward[0] + ay * outward[1] + az * outward[2];
    if (facing >= 0 || !Number.isFinite(facing)) {
      triangles.push(v0, v1, v2, v0, v2, v3);
    } else {
      triangles.push(v0, v2, v1, v0, v3, v2);
    }
  };

  // Crossing edges along each axis; the four adjacent cells in a cyclic order
  // (emitQuad fixes the winding numerically against the material side).
  const quadLoop = (d: 0 | 1 | 2, p: number, q: number): void => {
    const nd = dims[d];
    const np = dims[p];
    const nq = dims[q];
    const strideD = [1, nx, nx * ny][d];
    for (let cq = 0; cq < nq; cq++) {
      for (let cp = 0; cp < np; cp++) {
        for (let cd = 0; cd + 1 < nd; cd++) {
          const node = [0, 0, 0];
          node[d] = cd;
          node[p] = cp;
          node[q] = cq;
          const base = NODE_INDEX(dims, node[0], node[1], node[2]);
          const far = base + strideD;
          if (nodeInside(base) === nodeInside(far)) continue;
          const outward: [number, number, number] = [0, 0, 0];
          outward[d] = nodeInside(far) ? -1 : 1;
          const verts: number[] = [];
          for (const [o1, o2] of [[0, 0], [0, 1], [1, 1], [1, 0]] as const) {
            const cell = [0, 0, 0];
            cell[d] = cd;
            cell[p] = cp - o1;
            cell[q] = cq - o2;
            verts.push(cellVertexAt(cell[0], cell[1], cell[2]));
          }
          pushQuad(verts, outward);
        }
      }
    }
  };
  quadLoop(0, 1, 2);
  quadLoop(1, 0, 2);
  quadLoop(2, 0, 1);
  if (triangles.length === 0) return null;

  const sampleField = (px: number, py: number, pz: number): number => {
    const x = clamp(px, 0, nx - 1);
    const y = clamp(py, 0, ny - 1);
    const z = clamp(pz, 0, nz - 1);
    const x0 = Math.min(nx - 1, Math.floor(x));
    const y0 = Math.min(ny - 1, Math.floor(y));
    const z0 = Math.min(nz - 1, Math.floor(z));
    const x1 = Math.min(nx - 1, x0 + 1);
    const y1 = Math.min(ny - 1, y0 + 1);
    const z1 = Math.min(nz - 1, z0 + 1);
    const fx = x - x0;
    const fy = y - y0;
    const fz = z - z0;
    const f000 = field[NODE_INDEX(dims, x0, y0, z0)];
    const f100 = field[NODE_INDEX(dims, x1, y0, z0)];
    const f010 = field[NODE_INDEX(dims, x0, y1, z0)];
    const f110 = field[NODE_INDEX(dims, x1, y1, z0)];
    const f001 = field[NODE_INDEX(dims, x0, y0, z1)];
    const f101 = field[NODE_INDEX(dims, x1, y0, z1)];
    const f011 = field[NODE_INDEX(dims, x0, y1, z1)];
    const f111 = field[NODE_INDEX(dims, x1, y1, z1)];
    const e00 = f000 + (f100 - f000) * fx;
    const e10 = f010 + (f110 - f010) * fx;
    const e01 = f001 + (f101 - f001) * fx;
    const e11 = f011 + (f111 - f011) * fx;
    const e0 = e00 + (e10 - e00) * fy;
    const e1 = e01 + (e11 - e01) * fy;
    return e0 + (e1 - e0) * fz;
  };

  const vertexCount = nodePos.length / 3;
  const positions = new Float32Array(vertexCount * 3);
  const normals = new Float32Array(vertexCount * 3);
  const mapped = new THREE.Vector3();
  const gradient = new THREE.Vector3();
  const gradientStep = 0.6;
  // Fallback direction when the field is locally flat: away from the centroid.
  let centroidX = 0, centroidY = 0, centroidZ = 0;
  for (let i = 0; i < vertexCount; i++) {
    centroidX += nodePos[i * 3];
    centroidY += nodePos[i * 3 + 1];
    centroidZ += nodePos[i * 3 + 2];
  }
  centroidX /= vertexCount;
  centroidY /= vertexCount;
  centroidZ /= vertexCount;

  for (let i = 0; i < vertexCount; i++) {
    const px = nodePos[i * 3];
    const py = nodePos[i * 3 + 1];
    const pz = nodePos[i * 3 + 2];
    // The field increases toward the material interior, so the outward normal
    // is the negative gradient.
    gradient.set(
      -(sampleField(px + gradientStep, py, pz) - sampleField(px - gradientStep, py, pz)) / (2 * gradientStep),
      -(sampleField(px, py + gradientStep, pz) - sampleField(px, py - gradientStep, pz)) / (2 * gradientStep),
      -(sampleField(px, py, pz + gradientStep) - sampleField(px, py, pz - gradientStep)) / (2 * gradientStep),
    );
    const lengthSq = gradient.lengthSq();
    if (!(lengthSq > 1e-18)) {
      gradient.set(px - centroidX, py - centroidY, pz - centroidZ);
      const centroidLength = gradient.length();
      if (!(centroidLength > 1e-12)) gradient.set(0, 1, 0);
    }
    mapped.set(origin[0] + voxel * px, origin[1] + voxel * py, origin[2] + voxel * pz);
    positions[i * 3] = mapped.x;
    positions[i * 3 + 1] = mapped.y;
    positions[i * 3 + 2] = mapped.z;
    if (target) {
      mapped.applyMatrix4(target);
      gradient.transformDirection(target);
    }
    normals[i * 3] = gradient.x;
    normals[i * 3 + 1] = gradient.y;
    normals[i * 3 + 2] = gradient.z;
  }
  // Positions were written before the per-vertex target application above; redo
  // the transform in one pass to avoid relying on mutation order.
  for (let i = 0; i < vertexCount; i++) {
    if (!target) continue;
    mapped.set(positions[i * 3], positions[i * 3 + 1], positions[i * 3 + 2]).applyMatrix4(target);
    positions[i * 3] = mapped.x;
    positions[i * 3 + 1] = mapped.y;
    positions[i * 3 + 2] = mapped.z;
  }

  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute("position", new THREE.BufferAttribute(positions, 3));
  geometry.setAttribute("normal", new THREE.BufferAttribute(normals, 3));
  geometry.setIndex(new THREE.BufferAttribute(new Uint32Array(triangles), 1));
  geometry.computeBoundingBox();
  const box = geometry.boundingBox!;
  return {
    geometry,
    vertexCount,
    triangleCount: triangles.length / 3,
    voxelSize: voxel,
    grid: dims,
    bounds: {
      min: [box.min.x, box.min.y, box.min.z],
      max: [box.max.x, box.max.y, box.max.z],
    },
  };
}

// ------------------------------------------------------------------- public

/**
 * Pure core: primitives (any frame) + optional oriented bound → surface mesh in
 * the primitive frame. Testable without a splat or a browser.
 */
export function extractGaussianSurfaceMesh(
  primitives: SurfacePrimitives,
  options: SurfaceMeshOptions = {},
): GaussianSurfaceMesh | null {
  const resolved = resolveMeshOptions(options);
  if (!Number.isInteger(primitives.count) || primitives.count <= 0) return null;
  if (
    primitives.centers.length !== primitives.count * 3 ||
    primitives.scales.length !== primitives.count * 3 ||
    primitives.quaternions.length !== primitives.count * 4 ||
    primitives.opacities.length !== primitives.count
  ) {
    throw new TypeError("primitive arrays must be sized to count");
  }
  const gate = (opacity: number): boolean => Number.isFinite(opacity) && opacity >= resolved.minOpacity;
  if (!Array.from(primitives.opacities).some(gate)) return null;

  const grid = buildGrid(primitives, gate, resolved);
  if (!grid) return null;
  accumulateField(primitives, gate, grid, resolved.levelSet);
  let anyField = false;
  for (let i = 0; i < grid.field.length; i++) {
    if (grid.field[i] > 0) { anyField = true; break; }
  }
  if (!anyField) return null;
  blurField(grid, resolved.smoothingRuns);

  const medianOpacity = median(Array.from(primitives.opacities).filter(gate));
  const threshold = Math.max(resolved.thresholdFraction * medianOpacity, 1e-3);
  const matrix = resolved.bounds && resolved.bounds.matrix instanceof THREE.Matrix4 ? resolved.bounds.matrix : null;
  return contourSurface(grid, threshold, matrix);
}

/**
 * Per-observation coverage of the extracted mesh: how much of the surface each
 * frozen view can actually see (vertices projecting onto the view's
 * foreground mask). Observations that are not visible, lack a pixel-aligned
 * mask, or are stale against `worldGeneration` are reported as unevaluated
 * with a reason, never as zero coverage.
 */
function buildCoverage(
  geometry: THREE.BufferGeometry,
  observations: readonly ViewObservation[] | undefined,
  liveWorld: { worldGeneration: number; splat: THREE.Object3D; splatLoaded: true },
  fallbackMatrix: THREE.Matrix4,
): SurfaceViewCoverage[] {
  const result: SurfaceViewCoverage[] = [];
  const position = geometry.getAttribute("position") as THREE.BufferAttribute | undefined;
  const vertexCount = position ? position.count : 0;
  if (!position) return result;
  const positionAttribute = position;
  const worldPoint = new THREE.Vector3();
  for (const observation of observations ?? []) {
    const view: LiftView | string = observation.view;
    const base = { view, seenFraction: 0, vertexCount };
    if (!observation.visible) {
      result.push({ ...base, evaluated: false, reason: "not visible" });
      continue;
    }
    const mask = observation.mask;
    if (!mask || !(mask.width > 0) || !(mask.height > 0) || mask.data.length !== mask.width * mask.height) {
      result.push({ ...base, evaluated: false, reason: "no pixel-aligned mask" });
      continue;
    }
    try {
      assertCaptureCurrent(observation.snapshot, liveWorld);
    } catch (error) {
      result.push({ ...base, evaluated: false, reason: error instanceof Error ? error.message : String(error) });
      continue;
    }
    if (vertexCount === 0) {
      result.push({ ...base, evaluated: true, seenFraction: 0, vertexCount: 0 });
      continue;
    }
    // Local → world in the frame the capture froze: the recorded splat
    // transform is authoritative for its own view.
    const localMatrix = observation.snapshot.splat
      ? new THREE.Matrix4().fromArray([...observation.snapshot.splat.matrixWorld])
      : fallbackMatrix;
    let seen = 0;
    try {
      for (let i = 0; i < vertexCount; i++) {
        worldPoint
          .set(positionAttribute.getX(i), positionAttribute.getY(i), positionAttribute.getZ(i))
          .applyMatrix4(localMatrix);
        const projection = projectSnapshotPoint(
          observation.snapshot,
          { x: worldPoint.x, y: worldPoint.y, z: worldPoint.z },
          liveWorld.worldGeneration,
        );
        if (!projection.normalized) continue;
        const mx = Math.min(mask.width - 1, Math.floor(projection.normalized.u * mask.width));
        const my = Math.min(mask.height - 1, Math.floor(projection.normalized.v * mask.height));
        if (mx >= 0 && my >= 0 && mask.data[my * mask.width + mx] === 1) seen++;
      }
      result.push({ ...base, evaluated: true, seenFraction: seen / vertexCount });
    } catch (error) {
      result.push({ ...base, evaluated: false, reason: error instanceof Error ? error.message : String(error) });
    }
  }
  return result;
}

/**
 * Extract the surface mesh for a set of selected Gaussian storage IDs. The
 * returned geometry is in the SPLAT-LOCAL frame (the frame `forEachSplat`
 * reports), ready to be added as a child of the splat. Returns null when the
 * selection resolves to no usable primitives.
 */
export async function extractMultiViewSurface(
  input: SurfaceExtractionInput,
): Promise<SurfaceExtractionResult | null> {
  const { splat, sceneGeneration, selectedIds } = input;
  if (!Number.isSafeInteger(sceneGeneration) || sceneGeneration < 0) {
    throw new TypeError("sceneGeneration must be a non-negative safe integer");
  }
  await splat.initialized;
  assertNonLodSplat(splat, "Surface extraction");
  const numSplats = splat.numSplats;
  if (!Number.isSafeInteger(numSplats) || numSplats < 0) {
    throw new RangeError("splat.numSplats must be a non-negative safe integer");
  }

  const start = performance.now();
  const resolved = resolveMeshOptions(input.options);
  const want = new Set<number>();
  for (const id of selectedIds) {
    if (typeof id === "number" && Number.isSafeInteger(id) && id >= 0) want.add(id);
  }

  // Spark reuses callback objects between invocations: copy immediately.
  const centers: number[] = [];
  const scales: number[] = [];
  const quaternions: number[] = [];
  const opacities: number[] = [];
  let missingIdCount = 0;
  let faintCount = 0;
  splat.forEachSplat((index, center, splatScales, quaternion, opacity) => {
    if (!want.has(index)) return;
    want.delete(index);
    if (typeof opacity !== "number" || !Number.isFinite(opacity)) { missingIdCount++; return; }
    if (opacity < resolved.minOpacity) { faintCount++; return; }
    if (
      ![center.x, center.y, center.z].every(Number.isFinite) ||
      ![splatScales.x, splatScales.y, splatScales.z].every(Number.isFinite) ||
      ![quaternion.x, quaternion.y, quaternion.z, quaternion.w].every(Number.isFinite)
    ) {
      missingIdCount++;
      return;
    }
    centers.push(center.x, center.y, center.z);
    scales.push(splatScales.x, splatScales.y, splatScales.z);
    const flipped = quaternion.w < 0; // q and -q encode the same rotation
    quaternions.push(
      flipped ? -quaternion.x : quaternion.x,
      flipped ? -quaternion.y : quaternion.y,
      flipped ? -quaternion.z : quaternion.z,
      flipped ? -quaternion.w : quaternion.w,
    );
    opacities.push(opacity);
  });
  missingIdCount += want.size;
  if (centers.length === 0) return null;
  const primitives: SurfacePrimitives = {
    count: opacities.length,
    centers, scales, quaternions, opacities,
  };

  let bounds: SurfaceMeshOptions["bounds"] = null;
  if (input.obb) {
    // Keep the extraction oriented by the object's own box, in splat-local
    // coordinates (the frame the primitives above were read in).
    const localObb = obbWorldToLocal(input.obb, splat);
    bounds = { matrix: localObb.getWorldMatrix(), size: localObb.size.clone() };
  }
  const mesh = extractGaussianSurfaceMesh(primitives, { ...input.options, bounds });
  if (!mesh) return null;

  const liveWorld = { worldGeneration: sceneGeneration, splat, splatLoaded: true as const };
  splat.updateWorldMatrix(true, false);
  const viewCoverage = buildCoverage(mesh.geometry, input.observations, liveWorld, splat.matrixWorld);

  return {
    geometry: mesh.geometry,
    vertexCount: mesh.vertexCount,
    triangleCount: mesh.triangleCount,
    voxelSize: mesh.voxelSize,
    evaluatedCount: primitives.count,
    faintCount,
    missingIdCount,
    viewCoverage,
    durationMs: performance.now() - start,
  };
}
