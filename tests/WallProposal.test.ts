import assert from "node:assert/strict";
import { test } from "node:test";
import { Vector3 } from "three";
import { proposeWall } from "../src/measurement/proposeWall.ts";

const plane = { point: new Vector3(0, 0, -5), normal: new Vector3(0, 0, 1) };
const ray = { origin: new Vector3(), direction: new Vector3(0, 0, -1) };
const project = (p: Vector3) => ({ x: (p.x + 5) / 10, y: (5 - p.y) / 10 });

test("proposes four corners from the visible limits of a wall", async () => {
  const proposal = await proposeWall(plane, ray, 5, {
    project,
    hit: async ({ x, y }) => {
      const p = new Vector3(10 * x - 5, 5 - 10 * y, -5);
      return Math.abs(p.x) <= 2 && Math.abs(p.y) <= 1.5 ? p : null;
    },
  });
  assert.equal(proposal.marks.length, 4);
  assert.ok(Math.abs(proposal.corners[0].x + 2) < 0.03);
  assert.ok(Math.abs(proposal.corners[0].y - 1.5) < 0.03);
  assert.ok(Math.abs(proposal.corners[2].x - 2) < 0.03);
  assert.ok(Math.abs(proposal.corners[2].y + 1.5) < 0.03);
});

test("rejects a proposal without sufficient wall support", async () => {
  await assert.rejects(proposeWall(plane, ray, 5, { project, hit: async () => null }), /Too little visible wall/);
});
