import "./helpers/registerTsLoader.mjs";
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import * as THREE from "three";

const { trimToSupportLayer } = await import("../src/utils/supportLayer.ts");
const { default: GeometricContextManager } = await import("../src/GeometricContextManager/GeometricContextManager.ts");

const TOP = 0.75;

/** Round table top sampled on a grid (spacing 0.1), radius 0.5. */
function tableTop(): THREE.Vector3[] {
  const points: THREE.Vector3[] = [];
  for (let x = -0.5; x <= 0.5001; x += 0.1) {
    for (let z = -0.5; z <= 0.5001; z += 0.1) {
      if (Math.hypot(x, z) <= 0.5) points.push(new THREE.Vector3(x, TOP, z));
    }
  }
  return points;
}

/** A chair beside the table: seat below the top, backrest slightly above it, both outside the disc. */
function chair(centreX: number): THREE.Vector3[] {
  const points: THREE.Vector3[] = [];
  for (let dz = -0.2; dz <= 0.2001; dz += 0.1) {
    for (let dx = 0; dx < 0.3; dx += 0.1) points.push(new THREE.Vector3(centreX + dx, 0.5, dz));
    points.push(new THREE.Vector3(centreX + 0.3, TOP + 0.08, dz));
  }
  return points;
}

const extent = (points: THREE.Vector3[], axis: "x" | "y" | "z") => {
  const values = points.map((p) => p[axis]);
  return Math.max(...values) - Math.min(...values);
};

describe("trimToSupportLayer", () => {
  test("drops chained chair points and keeps the table top plus what rests on it", () => {
    const vase = [new THREE.Vector3(0, TOP + 0.2, 0), new THREE.Vector3(0.05, TOP + 0.3, 0)];
    const points = [...tableTop(), ...vase, ...chair(0.5), ...chair(-0.8)];
    const result = trimToSupportLayer(points);
    assert.equal(result.trimmed, true);
    assert.ok(Math.abs((result.layerY ?? 0) - TOP) < 1e-6);
    assert.ok(extent(result.points, "x") <= 1.0 + 1e-6, `x extent ${extent(result.points, "x")} must stay on the table`);
    assert.ok(result.points.every((p) => p.y >= TOP - 0.05), "no seat points remain");
    assert.ok(vase.every((v) => result.points.includes(v)), "items on the table are kept");
    assert.equal(result.removed, points.length - result.points.length);
  });

  test("a cluster with no dominant horizontal layer is returned untouched", () => {
    const points: THREE.Vector3[] = [];
    for (let y = 0; y < 1.5; y += 0.05) for (let x = 0; x < 0.3; x += 0.1) points.push(new THREE.Vector3(x, y, 0));
    const result = trimToSupportLayer(points);
    assert.equal(result.trimmed, false);
    assert.equal(result.points.length, points.length);
  });

  test("a single flat object (rug) is not trimmed", () => {
    const rug = tableTop().map((p) => new THREE.Vector3(p.x, 0.01, p.z));
    const result = trimToSupportLayer(rug);
    assert.equal(result.trimmed, false);
    assert.equal(result.points.length, rug.length);
  });

  test("small clusters are never trimmed", () => {
    const points = tableTop().slice(0, 10);
    assert.equal(trimToSupportLayer(points).trimmed, false);
  });

  test("does not mutate or alias its input", () => {
    const points = [...tableTop(), ...chair(0.5)];
    const snapshot = points.map((p) => p.toArray());
    const result = trimToSupportLayer(points);
    assert.deepEqual(points.map((p) => p.toArray()), snapshot);
    assert.notEqual(result.points, points);
  });
});

describe("GeometricContextManager support-layer measurement", () => {
  const scene = () => [...tableTop(), ...chair(0.5), ...chair(-0.8)];
  const measure = (supportLayer?: boolean) =>
    new GeometricContextManager().registerAndMeasureObject("dining table", scene(), { eps: 0.3, minPts: 4, supportLayer })!;

  test("measures the table, not the table plus chairs", () => {
    const measured = measure();
    assert.ok(measured.dimensions.width <= 1.0 + 1e-6, `width ${measured.dimensions.width}`);
    assert.ok(Math.abs(measured.centroid.x) < 0.05, "anchor stays at the table centre");
  });

  test("supportLayer: false measures the raw cluster", () => {
    const measured = measure(false);
    assert.ok(measured.dimensions.width > 1.2, `width ${measured.dimensions.width}`);
  });
});
