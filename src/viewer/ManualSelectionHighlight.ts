import { Box3, Vector3 } from "three";
import type { SplatMesh } from "@sparkjsdev/spark";
import { obbCorners } from "../utils/boxEdit.ts";
import { liftCluster, type ClusterLiftResult } from "../utils/clusterLifter.ts";
import { GaussianMaskManager } from "../utils/gaussianMaskManager.ts";
import { OBB } from "../utils/obb.ts";

const EMPTY = new Uint32Array(0);

/** Index nearby surface samples so the brush can exclude splats at other depths. */
function surfaceNeighborhood(points: readonly Vector3[], radius: number): (point: Vector3) => boolean {
  const cells = new Map<string, Vector3[]>();
  const cell = (value: number) => Math.floor(value / radius);
  for (const point of points) {
    for (let x = cell(point.x - radius); x <= cell(point.x + radius); x++) {
      for (let y = cell(point.y - radius); y <= cell(point.y + radius); y++) {
        for (let z = cell(point.z - radius); z <= cell(point.z + radius); z++) {
          const key = `${x},${y},${z}`;
          const neighbors = cells.get(key);
          if (neighbors) neighbors.push(point);
          else cells.set(key, [point]);
        }
      }
    }
  }
  const radiusSquared = radius * radius;
  return (point) => cells.get(`${cell(point.x)},${cell(point.y)},${cell(point.z)}`)
    ?.some((surface) => surface.distanceToSquared(point) <= radiusSquared) ?? false;
}

export class ManualSelectionHighlight {
  private readonly maskReady: Promise<GaussianMaskManager>;
  private mask?: GaussianMaskManager;
  private cache?: { box: OBB; result: ClusterLiftResult };
  private timer?: number;
  private revision = 0;
  private disposed = false;

  constructor(private readonly splat: SplatMesh, private readonly onError: () => void) {
    this.maskReady = GaussianMaskManager.create(splat, { strength: 0.58 }).then((mask) => {
      if (this.disposed) mask.dispose();
      else {
        this.mask = mask;
        mask.setLabelColor(1, [0.02, 0.72, 0.94]);
      }
      return mask;
    });
    // A quick close can cancel the first scheduled preview before it awaits creation.
    void this.maskReady.catch(() => {});
  }

  update(box: OBB, points?: readonly Vector3[], clipToBox = false): void {
    const revision = ++this.revision;
    window.clearTimeout(this.timer);
    this.timer = window.setTimeout(() => void this.render(revision, box, points, clipToBox), 75);
  }

  dispose(): void {
    this.disposed = true;
    window.clearTimeout(this.timer);
    this.mask?.dispose();
    this.cache = undefined;
  }

  private async render(revision: number, box: OBB, points: readonly Vector3[] | undefined, clipToBox: boolean): Promise<void> {
    const current = () => !this.disposed && revision === this.revision;
    try {
      const mask = await this.maskReady;
      if (!current()) return;
      if (points?.length === 0) {
        mask.replaceLabel(1, EMPTY);
        return;
      }
      const radius = Math.max(1e-5, Math.max(box.size.x, box.size.y, box.size.z) * 0.028);
      let bounds = box;
      if (points) {
        const region = new Box3();
        for (const point of points) region.expandByPoint(point);
        region.expandByScalar(radius);
        bounds = new OBB({ position: region.getCenter(new Vector3()), size: region.getSize(new Vector3()) });
      }
      let cache = this.cache;
      const searchBounds = cache && new Box3().setFromCenterAndSize(cache.box.position, cache.box.size);
      if (!cache || !obbCorners(bounds).every((corner) => searchBounds?.containsPoint(corner))) {
        const region = new Box3().setFromPoints(obbCorners(bounds)).expandByScalar(radius * 6);
        const searchBox = new OBB({ position: region.getCenter(new Vector3()), size: region.getSize(new Vector3()) });
        const result = await liftCluster(this.splat, searchBox, { includePositions: true, minOpacity: 0.05 });
        if (!current()) return;
        cache = { box: searchBox, result };
        this.cache = cache;
      }

      const { positions, indices } = cache.result;
      if (!positions) return;
      const selected: number[] = [];
      const insideSurface = points && surfaceNeighborhood(points, radius);
      const half = box.halfExtents;
      const inverse = box.quaternion.clone().invert();
      const point = new Vector3();
      for (let i = 0; i < indices.length; i++) {
        point.fromArray(positions, i * 3);
        if (insideSurface && !insideSurface(point)) continue;
        if (!insideSurface || clipToBox) {
          point.sub(box.position).applyQuaternion(inverse);
          if (Math.abs(point.x) > half.x || Math.abs(point.y) > half.y || Math.abs(point.z) > half.z) continue;
        }
        selected.push(indices[i]);
      }
      mask.replaceLabel(1, selected);
    } catch (error) {
      if (!current()) return;
      console.warn("[manual-annotation] Splat highlighting failed", error);
      this.dispose();
      this.onError();
    }
  }
}
