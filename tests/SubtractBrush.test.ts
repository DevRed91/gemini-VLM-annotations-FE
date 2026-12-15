import "./helpers/registerTsLoader.mjs";
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import * as THREE from "three";

const {
  addBrushSegmentHits,
  collectBrushLocalCenters,
  projectBrushCenters,
} = await import("../src/utils/subtractBrush.ts");
const { SplatMesh } = (await import("./helpers/fakeSpark.ts")) as typeof import("./helpers/fakeSpark.ts");

describe("non-destructive subtract brush geometry", () => {
  test("collects original local centers by storage ID once and sorts them", () => {
    const splat = new SplatMesh([
      { center: [3, 0, 0] }, { center: [1, 0, 0] }, { center: [2, 0, 0] },
    ]);
    const result = collectBrushLocalCenters(splat, Uint32Array.from([2, 0, 2]));
    assert.deepEqual(Array.from(result.ids), [0, 2]);
    assert.deepEqual(Array.from(result.positions), [3, 0, 0, 2, 0, 0]);
  });

  test("projection matches Spark's label-local then splat-world translation and rotation", () => {
    const camera = new THREE.PerspectiveCamera(60, 1.5, 0.1, 100);
    camera.position.set(0.2, 0.3, 5);
    camera.lookAt(0, 0, 0);
    camera.updateMatrixWorld(true);
    const delta = new THREE.Matrix4().compose(
      new THREE.Vector3(0.4, -0.1, 0.2),
      new THREE.Quaternion().setFromEuler(new THREE.Euler(0.2, 0.6, -0.15)),
      new THREE.Vector3(1, 1, 1),
    );
    const splatWorld = new THREE.Matrix4().compose(
      new THREE.Vector3(-0.3, 0.5, -0.2),
      new THREE.Quaternion().setFromEuler(new THREE.Euler(-0.1, 0.3, 0.25)),
      new THREE.Vector3(1, 1, 1),
    );
    const local = new Float32Array([0.7, -0.2, 0.1]);
    const rect = { left: 37, top: 19, width: 900, height: 600 };
    const actual = projectBrushCenters(local, delta, splatWorld, camera, rect);
    const world = new THREE.Vector3(0.7, -0.2, 0.1).applyMatrix4(delta).applyMatrix4(splatWorld);
    const expectedNdc = world.clone().project(camera);
    assert.equal(actual.valid[0], 1);
    assert.ok(Math.abs(actual.world[0] - world.x) < 1e-6);
    assert.ok(Math.abs(actual.world[1] - world.y) < 1e-6);
    assert.ok(Math.abs(actual.world[2] - world.z) < 1e-6);
    assert.ok(Math.abs(actual.screen[0] - (rect.left + (expectedNdc.x * 0.5 + 0.5) * rect.width)) < 1e-4);
    assert.ok(Math.abs(actual.screen[1] - (rect.top + (-expectedNdc.y * 0.5 + 0.5) * rect.height)) < 1e-4);
  });

  test("rejects behind-camera, camera-clipped and non-finite centers", () => {
    const camera = new THREE.PerspectiveCamera(60, 1, 0.1, 10);
    camera.updateMatrixWorld(true);
    const positions = new Float32Array([
      0, 0, -2, // visible
      0, 0, 2, // behind camera
      100, 0, -2, // outside horizontal frustum
      0, 0, -20, // beyond far plane
      Number.NaN, 0, -2,
    ]);
    const projection = projectBrushCenters(positions, new THREE.Matrix4(), new THREE.Matrix4(), camera,
      { left: 0, top: 0, width: 100, height: 100 });
    assert.deepEqual(Array.from(projection.valid), [1, 0, 0, 0, 0]);
  });

  test("swept strokes hit centers along the segment and deduplicate overlapping marks", () => {
    const projection = {
      screen: new Float32Array([10, 10, 20, 10, 20, 14]),
      world: new Float32Array(9),
      valid: new Uint8Array([1, 1, 1]),
    };
    const pending = new Set<number>();
    const ids = Uint32Array.from([4, 9, 12]);
    assert.equal(addBrushSegmentHits(projection, ids, 0, 10, 30, 10, 1, pending), 2);
    assert.deepEqual([...pending], [4, 9]);
    assert.equal(addBrushSegmentHits(projection, ids, 0, 10, 30, 10, 1, pending), 0);
    assert.equal(addBrushSegmentHits(projection, ids, 20, 14, 20, 14, 0.5, pending), 1);
    assert.deepEqual([...pending], [4, 9, 12]);
  });
});
