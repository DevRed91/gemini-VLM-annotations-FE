import assert from "node:assert/strict";
import { test } from "node:test";
import { Vector3 } from "three";
import { boundarySamples, fitWallPlane, intersectWall, isConvexQuad, measureWall, planeMatchesSeed } from "../src/measurement/geometry.ts";

const eye = new Vector3();

test("samples around the opening and rejects a background plane against the wall seed", () => {
  const marks = [{ x: 0.3, y: 0.2 }, { x: 0.6, y: 0.2 }, { x: 0.6, y: 0.8 }, { x: 0.3, y: 0.8 }];
  const ring = boundarySamples(marks);
  assert.equal(ring.length, 24);
  for (const p of ring) assert.ok(p.x < 0.3 || p.x > 0.6 || p.y < 0.2 || p.y > 0.8);
  const seed = new Vector3(0, 0, -5);
  const background = { point: new Vector3(0, 0, -10), normal: new Vector3(0, 0, 1) };
  assert.equal(planeMatchesSeed(background, seed, 5, 3), false);
  assert.equal(planeMatchesSeed({ ...background, point: seed }, seed, 5, 3), true);
  const clipped = boundarySamples(marks.map((p) => ({ x: p.x - 0.3, y: p.y - 0.2 })));
  assert.ok(clipped.length < 24 && clipped.every((p) => p.x >= 0 && p.y >= 0));
});
const makeWall = (z: (x: number, y: number) => number) =>
  Array.from({ length: 25 }, (_, i) => {
    const x = (i % 5 - 2) * 0.5;
    const y = (Math.floor(i / 5) - 2) * 0.5;
    return new Vector3(x, y, z(x, y));
  });

function close(actual: number, expected: number, tolerance = 1e-9): void {
  assert.ok(Math.abs(actual - expected) <= tolerance, `${actual} differs from ${expected}`);
}

test("fits clean and tilted walls with a unit normal facing the camera", () => {
  for (const [xSlope, ySlope] of [[0, 0], [0.3, -0.2]]) {
    const samples = makeWall((x, y) => -5 + xSlope * x + ySlope * y);
    const plane = fitWallPlane(samples, samples[12], eye, 5, 3);
    const normal = new Vector3(-xSlope, -ySlope, 1).normalize();
    close(plane.normal.distanceTo(normal), 0);
    close(plane.normal.length(), 1);
    for (const sample of samples) close(plane.normal.dot(sample.clone().sub(plane.point)), 0);
  }
});

test("foreground outliers and a noisy, unrelated or missing seed leave dominant wall support intact", () => {
  const samples = makeWall(() => -5);
  for (const i of [1, 4, 12, 16, 20, 23]) samples[i].z = -2;
  for (const seed of [new Vector3(0, 0, -4.92), new Vector3(0, 0, -2), null]) {
    const plane = fitWallPlane(samples, seed, eye, 5, 3);
    close(plane.point.z, -5);
    close(plane.normal.z, 1);
  }
});

test("a nearby seed resolves competing planes while an unrelated seed leaves them ambiguous", () => {
  const samples = makeWall((x) => x < 0 ? -4 : -5).filter((p) => p.x !== 0);
  assert.throws(() => fitWallPlane(samples, new Vector3(0, 0, -2), eye, 5, 3), /Multiple surfaces/);
  const plane = fitWallPlane(samples, new Vector3(-0.75, 0, -4.002), eye, 5, 3);
  close(plane.point.z, -4);
  close(plane.normal.z, 1);
});

test("rejects degenerate triples, narrow support and too few hits", () => {
  const line = Array.from({ length: 25 }, (_, i) => new Vector3(i * 0.1, 0, -5));
  const strip = makeWall(() => -5).map((p) => p.setY(p.y * 0.02));
  for (const samples of [line, strip, makeWall(() => -5).slice(0, 7)]) {
    assert.throws(() => fitWallPlane(samples, null, eye, 5, 3), /Too little wall support/);
  }
});

test("accepts either quad winding and rejects repeated, concave, crossed and collinear corners", () => {
  const quad = [{ x: 0, y: 0 }, { x: 3, y: 0 }, { x: 2, y: 2 }, { x: 0, y: 2 }];
  assert.ok(isConvexQuad(quad));
  assert.ok(isConvexQuad(quad.slice().reverse()));
  for (const corners of [
    [quad[0], quad[1], quad[1], quad[3]],
    [quad[0], quad[1], { x: 0.1, y: 0.1 }, quad[3]],
    [quad[0], quad[2], quad[1], quad[3]],
    [quad[0], { x: 2, y: 0 }, quad[1], quad[3]],
  ]) assert.equal(isConvexQuad(corners), false);
});

test("intersects forward rays and rejects backward, far and near-parallel intersections", () => {
  const plane = { point: new Vector3(0, 0, -5), normal: new Vector3(0, 0, 1) };
  assert.deepEqual(intersectWall({ origin: eye, direction: new Vector3(1, 0, -1) }, plane, 10)?.toArray(), [5, 0, -5]);
  for (const direction of [new Vector3(0, 0, 1), new Vector3(1, 0, -0.01)]) {
    assert.equal(intersectWall({ origin: eye, direction }, plane, 1000), null);
  }
  assert.equal(intersectWall({ origin: eye, direction: new Vector3(0, 0, -1) }, plane, 4), null);
});

test("uses world +Y wall-local extents and polygon area with no rectification", () => {
  const plane = { point: new Vector3(1, 2, 3), normal: new Vector3(1, 0.2, 1).normalize() };
  const horizontal = new Vector3(1, 0, -1).normalize();
  const vertical = new Vector3().crossVectors(plane.normal, horizontal).normalize();
  const corners = [[0, 0], [3, 0], [2, 2], [0, 2]].map(([x, y]) =>
    plane.point.clone().addScaledVector(horizontal, x).addScaledVector(vertical, y));
  const { width, height, area } = measureWall(corners, plane);
  close(width, 3);
  close(height, 2);
  close(area, 5);
  assert.throws(() => measureWall(corners, { ...plane, normal: new Vector3(0, 1, 0) }), /horizontal/);
});
