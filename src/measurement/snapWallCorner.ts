import type { Vector3 } from "three";
import type { Point2, WallPlane } from "./geometry.ts";

// Neighborhood in CSS pixels, starting with the user's exact mark.
const offsets = [
  [0, 0], [-8, 0], [8, 0], [0, -8], [0, 8],
  [-12, -12], [12, -12], [-12, 12], [12, 12],
];

/** Find a nearby Gaussian surface hit with corroborating wall depth. */
export async function snapWallCorner(
  mark: Point2,
  viewport: { width: number; height: number },
  plane: WallPlane,
  tolerance: number,
  hit: (mark: Point2) => Promise<Vector3 | null>,
): Promise<{ mark: Point2; point: Vector3 } | null> {
  let closest: { mark: Point2; point: Vector3 } | null = null;
  for (const [dx, dy] of offsets) {
    const probe = { x: mark.x + dx / viewport.width, y: mark.y + dy / viewport.height };
    if (probe.x < 0 || probe.x > 1 || probe.y < 0 || probe.y > 1) continue;
    const point = await hit(probe);
    if (!point || Math.abs(plane.normal.dot(point.clone().sub(plane.point))) > tolerance) continue;
    if (closest) return closest;
    closest = { mark: probe, point };
  }
  return null;
}
