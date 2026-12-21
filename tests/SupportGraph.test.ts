import "./helpers/registerTsLoader.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { Matrix4, Quaternion, Vector3 } from "three";
import { OBB } from "../src/utils/obb.ts";
import { fitOBB, transformObb } from "../src/utils/obbFit.ts";
import { SpatialObjectRegistry } from "../src/utils/spatialObjectRegistry.ts";
import {
  carrySupportedDelta,
  inferSpatialEdges,
  relativeWorldDelta,
  supportedDescendantIds,
} from "../src/utils/supportGraph.ts";
import { searchObjects } from "../src/spatial/ObjectMatcher.ts";
import { parseLocalQuery } from "../src/chat/LocalQueryParser.ts";
import type { SearchQuery } from "../src/spatial/types.ts";

function box(position: number[], size: number[], yaw = 0): OBB {
  return new OBB({
    position: new Vector3().fromArray(position),
    size: new Vector3().fromArray(size),
    quaternion: new Quaternion().setFromAxisAngle(new Vector3(0, 1, 0), yaw),
  });
}

function add(
  registry: SpatialObjectRegistry,
  objectId: string,
  semanticLabel: string,
  worldObb: OBB,
  attributes: Record<string, string> = {},
): void {
  registry.register({ objectId, semanticLabel, attributes: { obb: "cluster", ...attributes }, worldObb });
}

test("rotated footprints support tight contact and reject AABB-only overlap or vertical gaps", () => {
  const registry = new SpatialObjectRegistry();
  const yaw = Math.PI / 4;
  add(registry, "table", "Dining table", box([0, 0.4, 0], [2, 0.8, 0.5], yaw));
  add(registry, "contact", "Tissue box", box([0.55, 0.91, -0.55], [0.2, 0.2, 0.2], yaw));
  add(registry, "aabb-only", "Box", box([0.55, 0.91, 0.55], [0.2, 0.2, 0.2]));
  add(registry, "floating", "Box", box([0, 1.2, 0], [0.2, 0.2, 0.2]));
  add(registry, "point", "Pin", box([0, 0.9, 0], [0, 0, 0]), { obb: "point" });
  const tilted = box([0, 0.9, 0], [0.2, 0.2, 0.2]);
  tilted.quaternion.setFromAxisAngle(new Vector3(1, 0, 0), 0.3);
  add(registry, "tilted", "Box", tilted);

  const edges = registry.listRelations();
  const supports = edges.filter((edge) => edge.relation === "supported_by");
  assert.deepEqual(supports.map((edge) => [edge.sourceId, edge.targetId]), [["contact", "table"]]);
  assert.equal(supports[0].lockedForTransform, true);
  assert.ok(supports[0].confidence > 0.8 && supports[0].confidence <= 1);
  assert.deepEqual(JSON.parse(JSON.stringify(edges)), edges);
  assert.ok(edges.every((edge) => !["point", "tilted"].some((id) => edge.sourceId === id || edge.targetId === id)));
});

test("PCA boxes can support objects when their local Y axis is horizontal", () => {
  const registry = new SpatialObjectRegistry();
  const yaw = new Quaternion().setFromAxisAngle(new Vector3(0, 1, 0), Math.PI / 3);
  const points = [-1, 1].flatMap((x) => [-0.4, 0.4].flatMap((y) =>
    [-0.6, 0.6].map((z) => new Vector3(x, y + 0.4, z).applyQuaternion(yaw))));
  const table = fitOBB(points, { margin: 0 })!.obb;
  assert.ok(Math.abs(new Vector3(0, 1, 0).applyQuaternion(table.quaternion).y) < 1e-6);
  add(registry, "table", "Table", table);
  const childCenter = new Vector3(0.7, 0.9, 0).applyQuaternion(yaw);
  add(registry, "box", "Box", box(childCenter.toArray(), [0.2, 0.2, 0.2]));
  const edge = registry.listRelations().find((relation) => relation.relation === "supported_by");
  assert.deepEqual([edge?.sourceId, edge?.targetId, edge?.lockedForTransform], ["box", "table", true]);
  table.quaternion.premultiply(new Quaternion().setFromAxisAngle(new Vector3(1, 0, 0), Math.PI / 180));
  registry.update("table", { worldObb: table });
  assert.ok(registry.listRelations().some((relation) => relation.relation === "supported_by"),
    "a small fit error still permits support inference");
});

test("primary support is deterministic and carries connected descendants only", () => {
  const registry = new SpatialObjectRegistry();
  add(registry, "table-b", "Table", box([0, 0.4, 0], [2, 0.8, 1.2]));
  add(registry, "table-a", "Table", box([0, 0.4, 0], [2, 0.8, 1.2]));
  add(registry, "tray", "Tray", box([0, 0.86, 0], [0.5, 0.12, 0.4]));
  add(registry, "tissues", "Tissue box", box([0, 1.02, 0], [0.2, 0.2, 0.2]));
  add(registry, "chair", "Chair", box([0.8, 0.46, 0], [0.6, 0.92, 0.5]));
  const edges = registry.listRelations();
  assert.deepEqual(edges, inferSpatialEdges(registry.list().reverse()));
  assert.deepEqual(supportedDescendantIds(edges, "table-a", () => true), ["tray", "tissues"]);
  assert.deepEqual(supportedDescendantIds(edges, "table-b", () => true), []);
  assert.deepEqual(supportedDescendantIds(edges, "table-a", (id) => id !== "tray"), []);
  assert.ok(edges.some((edge) => edge.relation === "tucked_under" && edge.sourceId === "chair" &&
    edge.targetId === "table-a" && !edge.lockedForTransform));
});

test("current bounds, registration, deletion and clear invalidate registry relations", () => {
  const registry = new SpatialObjectRegistry();
  add(registry, "table", "Table", box([0, 0.4, 0], [2, 0.8, 1]));
  assert.deepEqual(registry.listRelations(), []);
  add(registry, "box", "Box", box([0, 0.9, 0], [0.2, 0.2, 0.2]));
  assert.equal(registry.listRelations().length, 1);
  registry.update("box", { worldObb: box([3, 0.9, 0], [0.2, 0.2, 0.2]) });
  assert.deepEqual(registry.listRelations(), []);
  registry.update("box", { worldObb: box([0, 0.9, 0], [0.2, 0.2, 0.2]) });
  assert.equal(registry.listRelations().length, 1);
  registry.remove("table");
  assert.deepEqual(registry.listRelations(), []);
  add(registry, "new-table", "Table", box([0, 0.4, 0], [2, 0.8, 1]));
  assert.equal(registry.listRelations().length, 1);
  registry.clear();
  assert.deepEqual(registry.listRelations(), []);
});

test("a chair fits under a tabletop-only OBB when its top is close to the tabletop", () => {
  const registry = new SpatialObjectRegistry();
  add(registry, "top", "Table", box([0, 0.85, 0], [2, 0.1, 1.2]));
  add(registry, "chair", "Chair", box([0.8, 0.35, 0], [0.6, 0.7, 0.5]));
  add(registry, "low-box", "Box", box([0, 0.1, 0], [0.3, 0.2, 0.3]));
  assert.deepEqual(registry.listRelations().map((edge) => [edge.sourceId, edge.targetId, edge.relation]), [
    ["chair", "top", "tucked_under"],
  ]);
});

test("relational search filters by anchor ID or semantic criteria before disambiguating", () => {
  const registry = new SpatialObjectRegistry();
  add(registry, "wood-table", "Dining table", box([0, 0.4, 0], [2, 0.8, 1.2]), { material: "wood" });
  add(registry, "glass-table", "Dining table", box([4, 0.4, 0], [2, 0.8, 1.2]), { material: "glass" });
  add(registry, "wood-chair", "Chair", box([0.8, 0.46, 0], [0.6, 0.92, 0.5]));
  add(registry, "glass-chair", "Chair", box([4.8, 0.46, 0], [0.6, 0.92, 0.5]));
  add(registry, "stool", "Stool", box([1.22, 0.3, 0.6], [0.3, 0.6, 0.3]));
  const search = (query: SearchQuery) => searchObjects(registry.list(), query, { relations: registry.listRelations() });
  const local = parseLocalQuery("Find the chair tucked under the wooden dining table");
  assert.ok(local.ok);
  assert.equal(search({ label: "chair", quantifier: "one" }).status, "ambiguous");
  assert.deepEqual(search(local.query).annotationIds, ["wood-chair"]);
  assert.equal(search(local.query).status, "matched");
  assert.deepEqual(search({ relation: { type: "tucked_under", target: { objectId: "glass-table" } } }).annotationIds, ["glass-chair"]);
  assert.equal(search({ label: "chair", quantifier: "one", relation: { type: "tucked_under", target: { label: "table" } } }).status, "ambiguous");

  const adjacent = { type: "adjacent_to" } as const;
  assert.deepEqual(search({ label: "stool", relation: { ...adjacent, target: { objectId: "wood-table" } } }).annotationIds, ["stool"]);
  assert.deepEqual(search({ label: "table", relation: { ...adjacent, target: { objectId: "stool" } } }).annotationIds, ["wood-table"]);
  assert.deepEqual(supportedDescendantIds(registry.listRelations(), "wood-table", () => true), []);
});

function assertMatrixNear(actual: Matrix4, expected: Matrix4): void {
  actual.elements.forEach((value, index) => assert.ok(Math.abs(value - expected.elements[index]) < 1e-9));
}

test("repeated frames apply translation and yaw once to an already moved child, and reset reverses the motion", () => {
  const parentStart = new Matrix4().makeTranslation(2, 0, 0);
  const parentEnd = new Matrix4().makeTranslation(3, 0, 1).multiply(new Matrix4().makeRotationY(Math.PI / 2));
  const childStart = new Matrix4().makeTranslation(2.3, 0, 0.1);
  const original = box([0.2, 0.9, 0], [0.2, 0.2, 0.2]);
  const motion = relativeWorldDelta(parentStart, parentEnd);
  const first = carrySupportedDelta(motion, childStart);
  const repeated = carrySupportedDelta(motion, childStart);
  const startBox = transformObb(original, childStart);
  const endBox = transformObb(original, first);
  assertMatrixNear(first, repeated);
  assertMatrixNear(parentEnd.clone().invert().multiply(first), parentStart.clone().invert().multiply(childStart));
  assert.ok(endBox.position.distanceTo(startBox.position.clone().applyMatrix4(motion)) < 1e-9);
  assert.deepEqual(endBox.size.toArray(), original.size.toArray());
  assertMatrixNear(carrySupportedDelta(relativeWorldDelta(parentEnd, parentStart), first), childStart);
});
