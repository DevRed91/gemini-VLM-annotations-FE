import * as THREE from "three";

export interface BrushLocalCenters {
  readonly ids: Uint32Array;
  /** Source-local center positions, three floats per storage ID. */
  readonly positions: Float32Array;
}

export interface BrushProjection {
  readonly screen: Float32Array;
  readonly world: Float32Array;
  readonly valid: Uint8Array;
}

/** One storage scan for the source-local centers of the requested IDs. */
export function collectBrushLocalCenters(
  splat: {
    numSplats: number;
    forEachSplat(cb: (index: number, center: THREE.Vector3) => void): void;
  },
  ids: ArrayLike<number>,
): BrushLocalCenters {
  const wanted = new Uint8Array(splat.numSplats);
  for (let i = 0; i < ids.length; i++) {
    const id = ids[i];
    if (Number.isSafeInteger(id) && id >= 0 && id < wanted.length) wanted[id] = 1;
  }
  const found: number[] = [];
  const positions: number[] = [];
  splat.forEachSplat((id, center) => {
    if (id < 0 || id >= wanted.length || wanted[id] !== 1) return;
    wanted[id] = 2;
    if (!Number.isFinite(center.x) || !Number.isFinite(center.y) || !Number.isFinite(center.z)) return;
    found.push(id);
    positions.push(center.x, center.y, center.z);
  });
  const order = found.map((_, index) => index).sort((a, b) => found[a] - found[b]);
  const sortedIds = new Uint32Array(order.length);
  const sortedPositions = new Float32Array(order.length * 3);
  for (let i = 0; i < order.length; i++) {
    const from = order[i];
    sortedIds[i] = found[from];
    sortedPositions[i * 3] = positions[from * 3];
    sortedPositions[i * 3 + 1] = positions[from * 3 + 1];
    sortedPositions[i * 3 + 2] = positions[from * 3 + 2];
  }
  return { ids: sortedIds, positions: sortedPositions };
}

/** Project pLocal through P × V × splatWorld × labelDelta, using CSS pixels. */
export function projectBrushCenters(
  localCenters: Float32Array,
  labelDelta: THREE.Matrix4,
  splatWorld: THREE.Matrix4,
  camera: THREE.Camera,
  rect: Pick<DOMRect, "left" | "top" | "width" | "height">,
): BrushProjection {
  const count = Math.floor(localCenters.length / 3);
  const screen = new Float32Array(count * 2);
  const world = new Float32Array(count * 3);
  const valid = new Uint8Array(count);
  const toClip = new THREE.Matrix4()
    .multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse)
    .multiply(splatWorld)
    .multiply(labelDelta);
  const point = new THREE.Vector4();
  const worldPoint = new THREE.Vector3();
  for (let i = 0; i < count; i++) {
    point.set(localCenters[i * 3], localCenters[i * 3 + 1], localCenters[i * 3 + 2], 1).applyMatrix4(toClip);
    const w = point.w;
    if (!Number.isFinite(point.x) || !Number.isFinite(point.y) || !Number.isFinite(point.z) || !Number.isFinite(w) || w <= 1e-6) continue;
    if (point.z < -w || point.z > w || point.x < -w || point.x > w || point.y < -w || point.y > w) continue;
    const x = rect.left + (point.x / w * 0.5 + 0.5) * rect.width;
    const y = rect.top + (-point.y / w * 0.5 + 0.5) * rect.height;
    if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
    screen[i * 2] = x;
    screen[i * 2 + 1] = y;
    worldPoint.set(localCenters[i * 3], localCenters[i * 3 + 1], localCenters[i * 3 + 2])
      .applyMatrix4(labelDelta).applyMatrix4(splatWorld);
    world[i * 3] = worldPoint.x;
    world[i * 3 + 1] = worldPoint.y;
    world[i * 3 + 2] = worldPoint.z;
    valid[i] = 1;
  }
  return { screen, world, valid };
}

export function pointSegmentDistanceSquared(
  x: number,
  y: number,
  ax: number,
  ay: number,
  bx: number,
  by: number,
): number {
  const dx = bx - ax;
  const dy = by - ay;
  const lengthSquared = dx * dx + dy * dy;
  const t = lengthSquared === 0 ? 0 : Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / lengthSquared));
  const px = ax + t * dx - x;
  const py = ay + t * dy - y;
  return px * px + py * py;
}

/** Add centers touched by one swept stroke segment; returns the number newly added. */
export function addBrushSegmentHits(
  projection: BrushProjection,
  ids: Uint32Array,
  ax: number,
  ay: number,
  bx: number,
  by: number,
  radius: number,
  pending: Set<number>,
): number {
  const radiusSquared = radius * radius;
  let added = 0;
  for (let i = 0; i < ids.length; i++) {
    if (!projection.valid[i] || pending.has(ids[i])) continue;
    if (pointSegmentDistanceSquared(
      projection.screen[i * 2], projection.screen[i * 2 + 1], ax, ay, bx, by,
    ) <= radiusSquared) {
      pending.add(ids[i]);
      added++;
    }
  }
  return added;
}
