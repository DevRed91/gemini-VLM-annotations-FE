import { Vector3 } from "three";
import { intersectWall, measureWall, type Point2, type WallPlane } from "./geometry.ts";

export interface WallRegion {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export interface WallProposal {
  marks: Point2[];
  corners: Vector3[];
}

interface ProposalHost {
  viewport: { width: number; height: number };
  ray(point: Point2): Parameters<typeof intersectWall>[0];
  project(point: Vector3): Point2 | null;
  hit(point: Point2): Promise<Vector3 | null>;
}

const clockwiseEdges = ["top", "right", "bottom", "left"] as const;
type WallEdge = typeof clockwiseEdges[number];
export type WallExtents = Partial<Record<WallEdge, number>>;

export class WallEdgeIssue extends Error {
  readonly edge: WallEdge;
  readonly reason: "clipped" | "unsupported" | "oblique";
  readonly segment?: readonly [Vector3, Vector3];

  constructor(edge: WallEdge, reason: WallEdgeIssue["reason"], segment?: WallEdgeIssue["segment"]) {
    const label = edge[0].toUpperCase() + edge.slice(1);
    super(reason === "clipped" ? `${label} wall edge is clipped. Reframe so the whole wall is visible.`
      : reason === "oblique" ? `${label} corner is viewed at too shallow an angle. Face the wall more directly.`
      : `Could not verify the ${edge} wall edge. Reframe for a clearer view or adjust the outline.`);
    this.edge = edge;
    this.reason = reason;
    this.segment = segment;
  }
}

export const minProposedCornerIncidence = 0.2;
const viewportInset = 8;

export function nearViewportEdge(point: Point2, { width, height }: ProposalHost["viewport"]): boolean {
  return Math.min(point.x, 1 - point.x) * width < viewportInset ||
    Math.min(point.y, 1 - point.y) * height < viewportInset;
}

type Probe = "wall" | "outside wall" | "foreground" | "clipped" | "outside proposal";

function wallProbe(plane: WallPlane, depth: number, host: ProposalHost, region?: WallRegion) {
  return async (point: Vector3): Promise<Probe> => {
    const screen = host.project(point);
    if (!screen || nearViewportEdge(screen, host.viewport)) return "clipped";
    if (region && (screen.x < region.left || screen.x > region.right ||
      screen.y < region.top || screen.y > region.bottom)) return "outside proposal";
    const hit = await host.hit(screen);
    if (!hit) return "outside wall";
    const offset = plane.normal.dot(hit.clone().sub(plane.point));
    if (Math.abs(offset) <= 0.015 * depth) return "wall";
    return offset > 0 ? "foreground" : "outside wall";
  };
}

/** Check the four corners and both sides of each edge of the current outline. */
async function verifyEdges(corners: readonly Vector3[], probe: ReturnType<typeof wallProbe>, inset: number): Promise<void> {
  const center = corners.reduce((sum, point) => sum.add(point), new Vector3()).multiplyScalar(0.25);
  for (const [index, corner] of corners.entries()) {
    const end = corners[(index + 1) % 4];
    const edge = clockwiseEdges[index];
    const issue = (reason: WallEdgeIssue["reason"]) => new WallEdgeIssue(edge, reason, [corner, end]);
    const insideCorner = await probe(corner.clone().addScaledVector(center.clone().sub(corner).normalize(), inset));
    if (insideCorner === "clipped") throw issue("clipped");
    if (insideCorner !== "wall") throw issue("unsupported");
    const direction = end.clone().sub(corner).normalize();
    const inward = center.clone().sub(corner);
    inward.addScaledVector(direction, -direction.dot(inward)).normalize();
    let supported = 0;
    for (const fraction of [0.15, 0.5, 0.85]) {
      const point = corner.clone().lerp(end, fraction);
      const inside = await probe(point.clone().addScaledVector(inward, inset));
      const outside = await probe(point.addScaledVector(inward, -inset));
      if (inside === "clipped" || outside === "clipped") throw issue("clipped");
      if (inside === "wall" && outside === "outside wall") supported++;
    }
    if (supported < 2) throw issue("unsupported");
  }
}

export async function verifyWallOutline(
  plane: WallPlane, depth: number, corners: readonly Vector3[], host: ProposalHost,
): Promise<void> {
  const planar = corners.map((point) => point.clone().addScaledVector(plane.normal, -plane.normal.dot(point.clone().sub(plane.point))));
  const { width, height } = measureWall(planar, plane);
  for (const [index, corner] of planar.entries()) {
    const mark = host.project(corner);
    const segment = [corner, planar[(index + 1) % 4]] as const;
    if (!mark || nearViewportEdge(mark, host.viewport)) throw new WallEdgeIssue(clockwiseEdges[index], "clipped", segment);
    if (!intersectWall(host.ray(mark), plane, 4 * depth, minProposedCornerIncidence)) {
      throw new WallEdgeIssue(clockwiseEdges[index], "oblique", segment);
    }
  }
  await verifyEdges(planar, wallProbe(plane, depth, host), Math.min(0.035 * depth, 0.06 * Math.min(width, height)));
}

/** Bound the first search with Gemini's region and reuse resolved distances after reframing. */
export async function proposeWall(
  plane: WallPlane,
  seed: Point2,
  depth: number,
  region: WallRegion | undefined,
  host: ProposalHost,
  searchScale = depth,
  resolved: WallExtents = {},
  origin = intersectWall(host.ray(seed), plane, 4 * depth, minProposedCornerIncidence),
): Promise<WallProposal> {
  if (!origin) throw new WallEdgeIssue("top", "oblique");
  const horizontal = new Vector3().crossVectors(new Vector3(0, 1, 0), plane.normal);
  if (horizontal.lengthSq() < 0.01) throw new Error("Choose a visible vertical wall.");
  horizontal.normalize();
  const vertical = new Vector3().crossVectors(plane.normal, horizontal).normalize();
  const step = 0.04 * searchScale;
  const padX = region ? Math.max(0.04, 0.2 * (region.right - region.left)) : 0;
  const padY = region ? Math.max(0.04, 0.2 * (region.bottom - region.top)) : 0;
  const probe = wallProbe(plane, depth, host, region && {
    left: region.left - padX, top: region.top - padY, right: region.right + padX, bottom: region.bottom + padY,
  });

  const extent = async (edge: WallEdge, direction: Vector3): Promise<number> => {
    const sample = (distance: number) => probe(origin.clone().addScaledVector(direction, distance));
    let low = 0;
    let high = 0;
    let firstMiss: Probe = "wall";
    for (let i = 1; i <= 64; i++) {
      const distance = i * step;
      const result = await sample(distance);
      if (result === "wall") {
        low = distance;
        firstMiss = "wall";
      } else {
        const secondMiss = firstMiss !== "wall";
        if (!secondMiss) {
          high = distance;
          firstMiss = result;
        }
        if (secondMiss || result === "clipped" || result === "outside proposal") break;
      }
    }
    if (firstMiss === "wall") throw new WallEdgeIssue(edge, "unsupported");
    for (let i = 0; i < 7; i++) {
      const mid = (low + high) / 2;
      const result = await sample(mid);
      if (result === "wall") low = mid;
      else {
        high = mid;
        firstMiss = result;
      }
    }
    if (firstMiss === "clipped") throw new WallEdgeIssue(edge, "clipped");
    if (firstMiss !== "outside wall") throw new WallEdgeIssue(edge, "unsupported");
    return low;
  };

  const directions = {
    top: vertical, right: horizontal, bottom: vertical.clone().negate(), left: horizontal.clone().negate(),
  };
  let issue: WallEdgeIssue | undefined;
  if (region) {
    const { left, top, right, bottom } = region;
    const touchesViewport = { top: { x: seed.x, y: top }, right: { x: right, y: seed.y },
      bottom: { x: seed.x, y: bottom }, left: { x: left, y: seed.y } };
    const clipped = clockwiseEdges.find((edge) => nearViewportEdge(touchesViewport[edge], host.viewport));
    if (clipped) issue = new WallEdgeIssue(clipped, "clipped");
  }
  for (const edge of clockwiseEdges) {
    if (resolved[edge] !== undefined) continue;
    try {
      resolved[edge] = await extent(edge, directions[edge]);
    } catch (error) {
      if (!(error instanceof WallEdgeIssue)) throw error;
      if (!issue || (error.reason === "clipped" && issue.reason !== "clipped")) issue = error;
    }
  }
  const { left, right, bottom, top } = resolved;
  if (issue) {
    if (issue.reason === "clipped") delete resolved[issue.edge];
    throw issue;
  }
  if (left === undefined || right === undefined || bottom === undefined || top === undefined ||
      left + right < step || bottom + top < step) throw new Error("Could not resolve the wall outline.");

  const offsets = [[-left, top], [right, top], [right, -bottom], [-left, -bottom]];
  const corners = offsets.map(([x, y]) => origin.clone().addScaledVector(horizontal, x).addScaledVector(vertical, y));
  try {
    const marks = corners.map((corner, index) => {
      const mark = host.project(corner);
      const segment = [corner, corners[(index + 1) % 4]] as const;
      if (!mark || nearViewportEdge(mark, host.viewport)) throw new WallEdgeIssue(clockwiseEdges[index], "clipped", segment);
      if (!intersectWall(host.ray(mark), plane, 4 * depth, minProposedCornerIncidence)) {
        throw new WallEdgeIssue(clockwiseEdges[index], "oblique", segment);
      }
      return mark;
    });
    measureWall(corners, plane);
    await verifyEdges(corners, probe, Math.min(step * 0.5, 0.04 * Math.min(left + right, bottom + top)));
    return { marks, corners };
  } catch (error) {
    if (error instanceof WallEdgeIssue && error.reason === "unsupported") delete resolved[error.edge];
    throw error;
  }
}
