import assert from "node:assert/strict";
import { test } from "node:test";
import { Vector3 } from "three";
import { proposeWall, verifyWallOutline, WallEdgeIssue, type WallExtents } from "../src/measurement/proposeWall.ts";

const plane = { point: new Vector3(0, 0, -5), normal: new Vector3(0, 0, 1) };
const seed = { x: 0.5, y: 0.5 };
const region = { left: 0.28, top: 0.33, right: 0.72, bottom: 0.67 };
const project = (p: Vector3) => ({ x: (p.x + 5) / 10, y: (5 - p.y) / 10 });
const pointOnPlane = ({ x, y }: typeof seed) => new Vector3(10 * x - 5, 5 - 10 * y, -5);
const boundedWall = (p: Vector3) => Math.abs(p.x) <= 2 && Math.abs(p.y) <= 1.5;
const host = {
  viewport: { width: 1000, height: 1000 },
  project,
  ray: (point: typeof seed) => ({ origin: new Vector3(), direction: pointOnPlane(point).normalize() }),
  hit: async (point: typeof seed) => {
    const p = pointOnPlane(point);
    return boundedWall(p) ? p : null;
  },
};

test("finds plane-supported edges inside an approximate Gemini wall region", async () => {
  const proposal = await proposeWall(plane, seed, 5, region, host);
  assert.equal(proposal.marks.length, 4);
  assert.ok(proposal.corners[0].distanceTo(new Vector3(-2, 1.5, -5)) < 0.01);
  assert.ok(proposal.corners[2].distanceTo(new Vector3(2, -1.5, -5)) < 0.01);
});

test("asks to reframe when Gemini's wall region reaches the viewport edge", async () => {
  await assert.rejects(proposeWall(plane, seed, 5, { ...region, right: 0.997 }, host), /clipped.*Reframe/);
});

test("asks to reframe when a continuous wall extends past the viewport", async () => {
  const insetRegion = { left: 0.1, right: 0.9, top: 0.1, bottom: 0.9 };
  await assert.rejects(proposeWall(plane, seed, 5, insetRegion, {
    ...host,
    hit: async (point) => pointOnPlane(point),
  }), /clipped.*Reframe/);
});

test("rejects a proposal whose edge is unsupported away from the center scan", async () => {
  await assert.rejects(proposeWall(plane, seed, 5, region, {
    ...host,
    hit: async (point) => {
      const p = pointOnPlane(point);
      const gaps = p.y > 1.15 && Math.abs(p.x) > 0.9 && Math.abs(p.x) < 1.75;
      return boundedWall(p) && !gaps ? p : null;
    },
  }), /Could not verify the top wall edge/);
});

test("requires a stable ray angle at each of the four proposed corners", async () => {
  for (const oblique of [{ x: 0.3, y: 0.35 }, { x: 0.7, y: 0.35 }, { x: 0.7, y: 0.65 }, { x: 0.3, y: 0.65 }]) {
    await assert.rejects(proposeWall(plane, seed, 5, region, {
      ...host,
      ray: (point) => Math.hypot(point.x - oblique.x, point.y - oblique.y) < 0.01
        ? { origin: new Vector3(), direction: new Vector3(1, 0, -0.1) }
        : host.ray(point),
    }), /too shallow an angle/);
  }
});

test("reuses the other three extents when rechecking a clipped edge", async () => {
  const extents: WallExtents = {};
  const clippedHost = {
    ...host,
    project: (point: Vector3) => ({ x: project(point).x + 0.35, y: project(point).y }),
    ray: ({ x, y }: typeof seed) => host.ray({ x: x - 0.35, y }),
    hit: ({ x, y }: typeof seed) => host.hit({ x: x - 0.35, y }),
  };
  await assert.rejects(proposeWall(plane, { x: 0.85, y: 0.5 }, 5,
    { left: 0.60, top: 0.33, right: 1, bottom: 0.67 }, clippedHost, 5, extents),
    (error: unknown) => error instanceof WallEdgeIssue && error.edge === "right" && error.reason === "clipped");
  assert.deepEqual(Object.keys(extents).sort(), ["bottom", "left", "top"]);
  const proposal = await proposeWall(plane, seed, 5, undefined, host, 5, extents);
  assert.ok(proposal.corners[1].distanceTo(new Vector3(2, 1.5, -5)) < 0.01);
});

test("revalidates the edited outline and reports the unsupported edge", async () => {
  const { corners } = await proposeWall(plane, seed, 5, region, host);
  await verifyWallOutline(plane, 5, corners, host);
  corners[1].x -= 0.55;
  corners[2].x -= 0.55;
  await assert.rejects(verifyWallOutline(plane, 5, corners, host),
    (error: unknown) => error instanceof WallEdgeIssue && error.edge === "right" && error.reason === "unsupported");
});
