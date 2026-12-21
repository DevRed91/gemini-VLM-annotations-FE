import { Matrix4, Vector2, Vector3 } from "three";
import type { OBB } from "./obb.ts";
import { spatialGeometryKind, type GeometryQualifiableObject } from "../spatial/types.ts";

export type SpatialRelationType = "supported_by" | "tucked_under" | "adjacent_to" | "mounted_on";

export interface SpatialEdge {
  sourceId: string;
  targetId: string;
  relation: SpatialRelationType;
  source: "geometry" | "vlm" | "user";
  confidence: number;
  lockedForTransform: boolean;
}

interface GraphObject extends GeometryQualifiableObject {
  readonly objectId: string;
  readonly worldObb: OBB;
}

interface Footprint {
  id: string;
  corners: Vector2[];
  area: number;
  centerY: number;
  minY: number;
  maxY: number;
  height: number;
  shortSide: number;
}

const EPSILON = 1e-8;
const MIN_VERTICAL_ALIGNMENT = Math.cos(Math.PI / 90);

function compareIds(a: string, b: string): number {
  return a === b ? 0 : a < b ? -1 : 1;
}

function footprint(object: GraphObject): Footprint | undefined {
  if (spatialGeometryKind(object) === "point") return undefined;
  const { size, position, quaternion } = object.worldObb;
  if ([size.x, size.y, size.z].some((extent) => !Number.isFinite(extent) || extent <= EPSILON)) return undefined;
  const axes = [
    { direction: new Vector3(1, 0, 0).applyQuaternion(quaternion), extent: size.x },
    { direction: new Vector3(0, 1, 0).applyQuaternion(quaternion), extent: size.y },
    { direction: new Vector3(0, 0, 1).applyQuaternion(quaternion), extent: size.z },
  ];
  // PCA orders axes by variance. Any of them can represent the vertical side.
  const vertical = axes.find(({ direction }) => Math.abs(direction.y) >= MIN_VERTICAL_ALIGNMENT);
  if (!vertical) return undefined;
  const [first, second] = axes.filter((axis) => axis !== vertical);
  const horizontalHalf = ({ direction, extent }: typeof first) =>
    new Vector2(direction.x, direction.z).multiplyScalar(extent / 2);
  const a = horizontalHalf(first);
  const b = horizontalHalf(second);
  const center = new Vector2(position.x, position.z);
  const corners = [
    center.clone().sub(a).sub(b),
    center.clone().add(a).sub(b),
    center.clone().add(a).add(b),
    center.clone().sub(a).add(b),
  ];
  const signedArea = 4 * a.cross(b);
  if (signedArea < 0) corners.reverse();
  const height = axes.reduce((sum, { direction, extent }) => sum + Math.abs(direction.y) * extent, 0);
  return {
    id: object.objectId,
    corners,
    area: Math.abs(signedArea),
    centerY: position.y,
    minY: position.y - height / 2,
    maxY: position.y + height / 2,
    height,
    shortSide: 2 * Math.min(a.length(), b.length()),
  };
}

/** Clip one CCW footprint against the four sides of the other in XZ. */
function intersectionArea(subject: Footprint, clip: Footprint): number {
  let polygon = subject.corners;
  for (let i = 0; i < clip.corners.length && polygon.length > 0; i++) {
    const a = clip.corners[i];
    const side = clip.corners[(i + 1) % clip.corners.length].clone().sub(a);
    const input = polygon;
    polygon = [];
    let previous = input[input.length - 1];
    let before = side.cross(previous.clone().sub(a));
    for (const point of input) {
      const after = side.cross(point.clone().sub(a));
      if ((before >= 0) !== (after >= 0)) {
        polygon.push(previous.clone().lerp(point, before / (before - after)));
      }
      if (after >= 0) polygon.push(point);
      previous = point;
      before = after;
    }
  }
  let twiceArea = 0;
  for (let i = 1; i + 1 < polygon.length; i++) {
    twiceArea += polygon[i].clone().sub(polygon[0]).cross(polygon[i + 1].clone().sub(polygon[0]));
  }
  return Math.abs(twiceArea) / 2;
}

/** For disjoint footprints a closest pair includes a vertex of one footprint. */
function footprintGap(a: Footprint, b: Footprint): number {
  function vertexToEdges(vertices: Vector2[], edges: Vector2[]): number {
    let best = Infinity;
    for (let i = 0; i < edges.length; i++) {
      const start = edges[i];
      const side = edges[(i + 1) % edges.length].clone().sub(start);
      for (const vertex of vertices) {
        const offset = vertex.clone().sub(start);
        const along = Math.max(0, Math.min(1, offset.dot(side) / side.lengthSq()));
        best = Math.min(best, offset.addScaledVector(side, -along).lengthSq());
      }
    }
    return best;
  }
  return Math.sqrt(Math.min(vertexToEdges(a.corners, b.corners), vertexToEdges(b.corners, a.corners)));
}

function makeEdge(source: Footprint, target: Footprint, relation: SpatialRelationType, confidence: number): SpatialEdge {
  return {
    sourceId: source.id,
    targetId: target.id,
    relation,
    source: "geometry",
    confidence: Math.min(1, Math.max(0, confidence)),
    lockedForTransform: false,
  };
}

function supportEdge(child: Footprint, parent: Footprint, area: number): SpatialEdge | undefined {
  const gap = child.minY - parent.maxY;
  const coverage = area / child.area;
  // Upright fits add margins to both boxes. Allow slight penetration as well
  // as a small positive gap, while keeping the child's center above the top.
  const tolerance = Math.min(0.10, 0.04 + 0.12 * child.height);
  if (coverage < 0.55 || Math.abs(gap) >= tolerance || child.centerY <= parent.maxY) return undefined;
  return makeEdge(child, parent, "supported_by", coverage * (1 - Math.abs(gap) / tolerance));
}

function tuckedEdge(child: Footprint, parent: Footprint, area: number): SpatialEdge | undefined {
  const coverage = area / child.area;
  const heightBelowTop = Math.min(child.maxY, parent.maxY) - child.minY;
  const clearance = Math.max(0, parent.minY - child.maxY);
  const maxClearance = Math.min(0.3, 0.4 * child.height);
  // OBBs around tables include the legs. A chair can share that volume and
  // extend above the tabletop, so measure how much of it lies below the top.
  if (child.area >= 0.8 * parent.area || coverage < 0.35 ||
      child.centerY >= parent.maxY || heightBelowTop < 0.5 * child.height ||
      clearance >= maxClearance) return undefined;
  return makeEdge(child, parent, "tucked_under", coverage * (heightBelowTop / child.height) *
    (1 - clearance / maxClearance));
}

/** Infer directed support/under relations and one canonical edge per adjacent pair. */
export function inferSpatialEdges(objects: readonly GraphObject[]): SpatialEdge[] {
  const boxes = objects.flatMap((object) => {
    const box = footprint(object);
    return box ? [box] : [];
  }).sort((a, b) => compareIds(a.id, b.id));
  const edges: SpatialEdge[] = [];
  const primarySupport = new Map<string, { edge: SpatialEdge; area: number }>();

  for (let i = 0; i < boxes.length; i++) {
    for (let j = i + 1; j < boxes.length; j++) {
      const a = boxes[i];
      const b = boxes[j];
      const area = intersectionArea(a, b);
      if (area > EPSILON) {
        const [higher, lower] = a.centerY >= b.centerY ? [a, b] : [b, a];
        const support = supportEdge(higher, lower, area);
        if (support) {
          edges.push(support);
          const previous = primarySupport.get(higher.id);
          if (!previous || support.confidence > previous.edge.confidence ||
              (support.confidence === previous.edge.confidence && lower.area < previous.area)) {
            primarySupport.set(higher.id, { edge: support, area: lower.area });
          }
        } else {
          const [smaller, larger] = a.area <= b.area ? [a, b] : [b, a];
          const tucked = tuckedEdge(smaller, larger, area);
          if (tucked) edges.push(tucked);
        }
      } else {
        const overlapY = Math.min(a.maxY, b.maxY) - Math.max(a.minY, b.minY);
        const heightFraction = overlapY / Math.min(a.height, b.height);
        if (heightFraction < 0.25) continue;
        const limit = Math.min(0.35, Math.max(0.08, 0.4 * Math.min(a.shortSide, b.shortSide)));
        const gap = footprintGap(a, b);
        if (gap < limit) edges.push(makeEdge(a, b, "adjacent_to", heightFraction * (1 - gap / limit)));
      }
    }
  }
  // A child's center is strictly above its supporting parent's center, so
  // these links form an acyclic forest. Pair order breaks remaining ties by ID.
  for (const { edge } of primarySupport.values()) edge.lockedForTransform = true;
  return edges;
}

/** Follow locked support edges downwards once, stopping at unavailable objects. */
export function supportedDescendantIds(
  edges: readonly SpatialEdge[],
  rootId: string,
  canMove: (id: string) => boolean,
): string[] {
  const children = new Map<string, Set<string>>();
  for (const edge of edges) {
    if (!edge.lockedForTransform || edge.relation !== "supported_by") continue;
    const ids = children.get(edge.targetId) ?? new Set<string>();
    ids.add(edge.sourceId);
    children.set(edge.targetId, ids);
  }
  const visited = new Set([rootId]);
  const group = [rootId];
  for (const parent of group) {
    for (const child of children.get(parent) ?? []) {
      if (visited.has(child) || !canMove(child)) continue;
      visited.add(child);
      group.push(child);
    }
  }
  return group.slice(1);
}

/** Apply the parent's movement since drag start to the child's drag-start delta. */
export function carrySupportedDelta(parentMotion: Matrix4, childStart: Matrix4): Matrix4 {
  return new Matrix4().multiplyMatrices(parentMotion, childStart);
}

export function relativeWorldDelta(start: Matrix4, next: Matrix4): Matrix4 {
  return next.clone().multiply(start.clone().invert());
}
