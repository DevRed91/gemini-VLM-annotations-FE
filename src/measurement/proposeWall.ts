import { Vector3 } from "three";
import { intersectWall, measureWall, type Point2, type WallPlane } from "./geometry.ts";

export interface WallProposal {
  marks: Point2[];
  corners: Vector3[];
}

interface ProposalHost {
  project(point: Vector3): Point2 | null;
  hit(point: Point2): Promise<Vector3 | null>;
}

/** Estimate the visible limits of one plane from a point on that plane. */
export async function proposeWall(
  plane: WallPlane,
  seedRay: Parameters<typeof intersectWall>[0],
  depth: number,
  host: ProposalHost,
): Promise<WallProposal> {
  const origin = intersectWall(seedRay, plane, 4 * depth);
  const horizontal = new Vector3().crossVectors(new Vector3(0, 1, 0), plane.normal);
  if (!origin || horizontal.lengthSq() < 0.01) throw new Error("Choose a visible vertical wall.");
  horizontal.normalize();
  const vertical = new Vector3().crossVectors(plane.normal, horizontal).normalize();
  const tolerance = 0.015 * depth;
  const step = 0.08 * depth;
  const project = (point: Vector3): Point2 | null => {
    const p = host.project(point);
    return p && p.x >= 0 && p.x <= 1 && p.y >= 0 && p.y <= 1 ? p : null;
  };
  const supportedAt = async (p: Vector3): Promise<boolean> => {
    const screen = project(p);
    if (!screen) return false;
    const hit = await host.hit(screen);
    return !!hit && Math.abs(plane.normal.dot(hit.clone().sub(plane.point))) <= tolerance;
  };
  const supported = (direction: Vector3, distance: number): Promise<boolean> =>
    supportedAt(origin.clone().addScaledVector(direction, distance));
  const extent = async (direction: Vector3): Promise<number> => {
    let last = 0;
    let misses = 0;
    let firstMiss = 0;
    for (let i = 1; i <= 24; i++) {
      const distance = i * step;
      if (await supported(direction, distance)) {
        last = distance;
        misses = 0;
      } else {
        if (!misses) firstMiss = distance;
        if (++misses === 2) break;
      }
    }
    if (misses) {
      let high = firstMiss;
      let low = last;
      for (let i = 0; i < 4; i++) {
        const mid = (low + high) / 2;
        if (await supported(direction, mid)) low = mid;
        else high = mid;
      }
      return low;
    }
    return last;
  };
  const left = await extent(horizontal.clone().negate());
  const right = await extent(horizontal);
  const bottom = await extent(vertical.clone().negate());
  const top = await extent(vertical);
  if (left + right < step || bottom + top < step) throw new Error("Too little visible wall to propose corners.");
  const offsets = [[-left, top], [right, top], [right, -bottom], [-left, -bottom]];
  const corners = offsets.map(([x, y]) =>
    origin.clone().addScaledVector(horizontal, x).addScaledVector(vertical, y));
  // Axis probes can't see concave shapes (e.g. a cross), so verify the corners
  // themselves, inset a little so a true wall edge isn't rejected.
  const inset = Math.min(step * 0.5, left / 4 || step, right / 4 || step, bottom / 4 || step, top / 4 || step);
  for (const [x, y] of offsets) {
    const probe = origin.clone()
      .addScaledVector(horizontal, x - Math.sign(x) * inset)
      .addScaledVector(vertical, y - Math.sign(y) * inset);
    if (!(await supportedAt(probe))) {
      throw new Error("The visible wall isn't a clean rectangle. Mark the corners manually.");
    }
  }
  const marks = corners.map(project);
  if (!marks.every((p): p is Point2 => p !== null)) {
    throw new Error("Some corners are outside the view. Reframe the wall or mark corners manually.");
  }
  measureWall(corners, plane);
  return { marks, corners };
}
