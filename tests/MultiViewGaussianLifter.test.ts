import "./helpers/registerTsLoader.mjs";
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import * as THREE from "three";

import { captureViewSnapshot, generateSnapshotRay, projectSnapshotPoint, type ViewSnapshot } from "../src/viewer/ViewSnapshot.ts";

const { liftMultiViewGaussians, sampleMaskInterior, decideCandidate, scoreCandidate } = await import("../src/segmentation/multiViewGaussianLifter.ts");
const { SplatMesh } = (await import("./helpers/fakeSpark.ts")) as typeof import("./helpers/fakeSpark.ts");
import type { CandidateViewVote, DecodedMask, LiftView, PeerViewObservation, ViewObservation } from "../src/segmentation/multiViewGaussianLifter.ts";
import type { SnapshotVector3 } from "../src/viewer/ViewSnapshot.ts";
import type { CastFn } from "../src/segmentation/geometry.ts";

const W = 400;
const H = 400;
const GEN = 3;

// ------------------------------------------------------------ synthetic scene
// Unit cube (the "chair") centred at the origin, surface Gaussians on a 0.1
// lattice, with a wall plane just behind its far face (z = -0.6). Cameras sit on
// +z (front), +x (side) and +y (top), all looking at the origin.

const STEP = 0.1;
const lattice = Array.from({ length: 11 }, (_, i) => Math.round((-0.5 + i * STEP) * 10) / 10);
type P = [number, number, number];
const cube: P[] = [];
for (const a of lattice) for (const b of lattice) {
  cube.push([a, b, 0.5], [a, b, -0.5], [0.5, a, b], [-0.5, a, b], [a, 0.5, b], [a, -0.5, b]);
}
const uniqueCube = [...new Map(cube.map((p) => [p.join(","), p])).values()];
const wallLattice = Array.from({ length: 13 }, (_, i) => Math.round((-0.6 + i * STEP) * 10) / 10);
const wall: P[] = [];
for (const x of wallLattice) for (const y of wallLattice) wall.push([x, y, -0.6]);

function buildSplat() {
  const splat = new SplatMesh([...uniqueCube, ...wall].map((center) => ({ center })), 0.08);
  splat.updateMatrixWorld(true);
  return splat;
}
const cubeIndices = uniqueCube.map((_, i) => i);
const wallIndices = wall.map((_, i) => uniqueCube.length + i);

function capture(position: P, splat: InstanceType<typeof SplatMesh> | null, generation = GEN, up?: P): ViewSnapshot {
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(50, W / H, 0.1, 100);
  camera.position.set(...position);
  if (up) camera.up.set(...up);
  else camera.up.set(0, position[1] > 1 ? 0 : 1, position[1] > 1 ? -1 : 0);
  camera.lookAt(0, 0, 0);
  scene.add(camera);
  const canvas = {
    width: W, height: H, clientWidth: W, clientHeight: H,
    getBoundingClientRect: () => ({ left: 0, top: 0, width: W, height: H }),
    toDataURL: () => "data:image/jpeg;base64,ZmFrZQ==",
  };
  const renderer = {
    domElement: canvas,
    render: () => {
      scene.updateMatrixWorld(true);
      camera.matrixWorldInverse.copy(camera.matrixWorld).invert();
    },
  } as unknown as THREE.WebGLRenderer;
  return captureViewSnapshot(renderer, scene, camera, splat as unknown as THREE.Object3D | null, generation);
}

/** Silhouette mask of the cube: bounding rectangle of its 8 projected corners (exact for these axis-aligned views). */
function cubeMask(snapshot: ViewSnapshot, size = 0.5): DecodedMask {
  let umin = 1, vmin = 1, umax = 0, vmax = 0;
  for (const sx of [-size, size]) for (const sy of [-size, size]) for (const sz of [-size, size]) {
    const n = projectSnapshotPoint(snapshot, { x: sx, y: sy, z: sz }, GEN).normalized!;
    umin = Math.min(umin, n.u); umax = Math.max(umax, n.u);
    vmin = Math.min(vmin, n.v); vmax = Math.max(vmax, n.v);
  }
  const data = new Uint8Array(W * H);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const u = (x + 0.5) / W, v = (y + 0.5) / H;
    if (u >= umin && u <= umax && v >= vmin && v <= vmax) data[y * W + x] = 1;
  }
  return { width: W, height: H, data };
}

function observations(splat: InstanceType<typeof SplatMesh>): ViewObservation[] {
  const poses: Array<[ViewObservation["view"], P]> = [["front", [0, 0, 3]], ["side", [3, 0, 0]], ["top", [0, 3, 0]]];
  return poses.map(([view, position]) => {
    const snapshot = capture(position, splat);
    return { view, snapshot, visible: true, mask: cubeMask(snapshot) };
  });
}

const run = (splat: InstanceType<typeof SplatMesh>, views: ViewObservation[], options = {}, generation = GEN) =>
  liftMultiViewGaussians({ splat: splat as never, worldGeneration: generation, views, options });

function projectedBoundsMask(snapshot: ViewSnapshot, min: P, max: P, generation = GEN): DecodedMask {
  let umin = 1, vmin = 1, umax = 0, vmax = 0;
  for (const x of [min[0], max[0]]) for (const y of [min[1], max[1]]) for (const z of [min[2], max[2]]) {
    const point = projectSnapshotPoint(snapshot, { x, y, z }, generation).normalized!;
    umin = Math.min(umin, point.u); umax = Math.max(umax, point.u);
    vmin = Math.min(vmin, point.v); vmax = Math.max(vmax, point.v);
  }
  const data = new Uint8Array(W * H);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const u = (x + 0.5) / W, v = (y + 0.5) / H;
    if (u >= umin && u <= umax && v >= vmin && v <= vmax) data[y * W + x] = 1;
  }
  return { width: W, height: H, data };
}

function buildTableChairWallScene() {
  const table: P[] = [];
  for (let x = -0.8; x <= 0.8001; x += 0.05) for (let y = -0.5; y <= 0.5001; y += 0.05) {
    table.push([Math.round(x * 20) / 20, Math.round(y * 20) / 20, 0]);
  }
  const chairs: P[][] = [];
  for (const centerX of [-0.6, -0.2, 0.2, 0.6]) {
    const points: P[] = [];
    for (let x = centerX - 0.1; x <= centerX + 0.1001; x += 0.1) for (let y = -0.4; y <= 0.1001; y += 0.1) {
      points.push([Math.round(x * 10) / 10, Math.round(y * 10) / 10, 0.15]);
    }
    chairs.push(points);
  }
  const background: P[] = [];
  for (let x = -0.8; x <= 0.8001; x += 0.1) for (let y = -0.5; y <= 0.5001; y += 0.1) {
    background.push([Math.round(x * 10) / 10, Math.round(y * 10) / 10, -0.18]);
  }
  const all = [...table, ...chairs.flat(), ...background, [0, 0, -0.1] as P];
  const planarScaleIndex = table.findIndex(([x, y]) => x === 0 && y === 0.3);
  const splat = new SplatMesh(all.map((center, index) => ({
    center,
    ...(index === all.length - 1 ? { scales: [2, 0.01, 0.01] as [number, number, number] } : {}),
    ...(index === planarScaleIndex ? { scales: [0.08, 0.08, 0.01] as [number, number, number] } : {}),
  })), 0.035);
  splat.updateMatrixWorld(true);
  const tableIndices = table.map((_, index) => index);
  const chairStart = table.length;
  const chairIndices: number[] = [];
  for (const chair of chairs) {
    chairIndices.push(...Array.from({ length: chair.length }, (_, index) => chairStart + chairIndices.length + index));
  }
  const backgroundStart = table.length + chairs.flat().length;
  const backgroundIndices = background.map((_, index) => backgroundStart + index);
  return { splat, table, chairs, tableIndices, chairIndices, backgroundIndices, planarScaleIndex, scaleOutlierIndex: all.length - 1 };
}

// -------------------------------------------------------------------- tests

describe("multi-view Gaussian lifter", () => {
  test("occlusion: with generous padding the wall is a candidate and is rejected, even where it projects inside the front mask", async () => {
    const splat = buildSplat();
    const views = observations(splat);

    // Precondition: much of the wall really does project inside the front mask.
    const frontMask = views[0].mask!;
    const wallInsideFront = wall.filter(([x, y, z]) => {
      const n = projectSnapshotPoint(views[0].snapshot, { x, y, z }, GEN).normalized!;
      return frontMask.data[Math.floor(n.v * H) * W + Math.floor(n.u * W)] === 1;
    });
    assert.ok(wallInsideFront.length > 50);

    // Padding 0.5 grows the hit-derived search volume (visible surfaces only) back past the wall at z = -0.6.
    const result = await run(splat, views, { bboxPaddingRatio: 0.5 });
    const accepted = new Set(result.indices);

    // Every Gaussian on a face some camera looks at (+z front, +x side, +y top) is accepted.
    const seenByACamera = cubeIndices.filter((i) => uniqueCube[i][2] === 0.5 || uniqueCube[i][0] === 0.5 || uniqueCube[i][1] === 0.5);
    assert.equal(seenByACamera.length, 3 * 121 - 3 * 11 + 1);
    for (const i of seenByACamera) assert.ok(accepted.has(i), `cube Gaussian ${i} (${uniqueCube[i]}) should be accepted`);
    for (const i of wallIndices) assert.ok(!accepted.has(i), `wall Gaussian ${i} (${wall[i - uniqueCube.length]}) should be rejected`);

    const d = result.diagnostics;
    assert.deepEqual([...d.viewsUsed].sort(), ["front", "side", "top"]);
    assert.deepEqual(d.excludedViews, []);
    for (const view of ["front", "side", "top"] as const) assert.equal(d.sparseHitsPerView[view], 40, "default raysPerView is 40");
    assert.equal(d.acceptedCount, result.indices.length);
    assert.equal(d.candidateCount, d.acceptedCount + d.rejectedBackgroundCount + d.rejectedPeerCount + d.rejectedScaleCount + d.rejectedFloorCount + d.rejectedInsufficientVotesCount);
    assert.ok(d.abstainedOccludedCount > 0);
    // The wall was genuinely in play (inside the search volume), not rejected for being out of range.
    const { min, max } = d.searchVolume!;
    const wallCandidates = wall.filter(([x, y, z]) => x >= min.x && x <= max.x && y >= min.y && y <= max.y && z >= min.z && z <= max.z);
    assert.ok(wallCandidates.length > 30, `only ${wallCandidates.length} wall Gaussians were candidates`);
    assert.ok(d.rejectedBackgroundCount + d.rejectedInsufficientVotesCount >= wallCandidates.length);
    assert.ok(result.obb);
    // Fitted box covers the visible cube surfaces (~1 unit per side).
    const dims = result.obb.obb.size.toArray().sort();
    assert.ok(dims[0] > 0.6 && dims[2] < 1.6, `unexpected OBB size ${dims}`);
  });

  test("default padding: visible faces accepted; the wall is outside the search volume and never a candidate", async () => {
    const splat = buildSplat();
    const result = await run(splat, observations(splat));
    const accepted = new Set(result.indices);
    for (const i of cubeIndices) {
      const p = uniqueCube[i];
      if (p[2] === 0.5 || p[0] === 0.5 || p[1] === 0.5) assert.ok(accepted.has(i), `cube Gaussian ${i} (${p})`);
    }
    for (const i of wallIndices) assert.ok(!accepted.has(i));
    const { min } = result.diagnostics.searchVolume!;
    assert.ok(min.z > -0.6);
  });

  test("output is sorted, unique, and deterministic", async () => {
    const splat = buildSplat();
    const views = observations(splat);
    const a = await run(splat, views);
    const b = await run(splat, views);
    assert.deepEqual(Array.from(a.indices), Array.from(b.indices));
    assert.deepEqual(Array.from(a.indices), [...new Set(a.indices)].sort((x, y) => x - y));
    assert.ok(a.indices instanceof Uint32Array);
  });

  test("opt-in splat traces preserve membership indices and OBB", async () => {
    const splat = buildSplat();
    const views = observations(splat);
    const baseline = await run(splat, views);
    const empty = await run(splat, views, { diagnosticSplatIds: [] });
    const inspected = await run(splat, views, { diagnosticSplatIds: [0, 0, cubeIndices[0], splat.numSplats + 5] });
    const typed = await run(splat, views, { diagnosticSplatIds: Uint32Array.from([cubeIndices[1]]) });
    assert.deepEqual([...empty.indices], [...baseline.indices]);
    assert.deepEqual([...inspected.indices], [...baseline.indices]);
    assert.deepEqual([...typed.indices], [...baseline.indices]);
    assert.deepEqual(empty.obb, baseline.obb);
    assert.deepEqual(inspected.obb, baseline.obb);
    assert.deepEqual(typed.obb, baseline.obb);
    assert.equal(baseline.diagnostics.splatTraces, undefined);
    assert.equal(empty.diagnostics.splatTraces, undefined);
    const trace = inspected.diagnostics.splatTraces!.find((entry) => entry.splatId === cubeIndices[0])!;
    assert.equal(trace.foundInSource, true);
    assert.equal(trace.finalMember, baseline.indices.includes(cubeIndices[0]));
    assert.ok(trace.preStageB);
    assert.deepEqual(inspected.diagnostics.invalidDiagnosticSplatIds, [splat.numSplats + 5]);
    assert.deepEqual(typed.diagnostics.splatTraces!.map((entry) => entry.splatId), [cubeIndices[1]]);
  });

  test("trace evidence is null when unevaluated: abstains carry no coverage, residuals stay target/peer-specific", async () => {
    const splat = buildSplat();
    const views = observations(splat);
    const baseline = await run(splat, views);
    const all = [...cubeIndices, ...wallIndices];
    const traced = await run(splat, views, { diagnosticSplatIds: all });
    assert.deepEqual([...traced.indices], [...baseline.indices]);
    assert.deepEqual(traced.obb, baseline.obb);
    let abstainWithRealResidual = 0;
    for (const trace of traced.diagnostics.splatTraces!) {
      for (const v of trace.stageB?.views ?? []) {
        if (v.status === "abstain") {
          assert.equal(v.maskCoverage, null, "abstain must not report mask coverage");
          if (v.targetDepthResidual !== null && v.targetDepthResidual > 0) abstainWithRealResidual++;
        }
        if (v.status !== "peer") assert.equal(v.peerDepthResidual, null, "non-peer vote has no peer residual");
        if (v.maskCoverage === null) assert.ok(v.status === "abstain" || v.status === "background");
      }
    }
    assert.ok(abstainWithRealResidual > 0, "occluded wall splats keep their measured target residual");
  });

  test("limitation: Gaussians no view can see are not lifted (hidden far corner abstains everywhere)", async () => {
    const splat = buildSplat();
    const result = await run(splat, observations(splat));
    const corner = uniqueCube.findIndex((p) => p[0] === -0.5 && p[1] === -0.5 && p[2] === -0.5);
    assert.ok(corner >= 0);
    assert.ok(!new Set(result.indices).has(corner));
    assert.ok(result.indices.length < uniqueCube.length);
  });

  test("a stale snapshot (old world generation) is excluded, not mixed in", async () => {
    const splat = buildSplat();
    const views = observations(splat);
    const stale = capture([0, 0, 3], splat, GEN - 1);
    views[0] = { ...views[0], snapshot: stale };
    const result = await run(splat, views);
    assert.deepEqual([...result.diagnostics.viewsUsed].sort(), ["side", "top"]);
    assert.equal(result.diagnostics.excludedViews.length, 1);
    assert.equal(result.diagnostics.excludedViews[0].view, "front");
    assert.match(result.diagnostics.excludedViews[0].reason, /stale/i);
  });

  test("a splat that moved after capture invalidates every view", async () => {
    const splat = buildSplat();
    const views = observations(splat);
    splat.position.set(0.5, 0, 0);
    splat.updateMatrixWorld(true);
    const result = await run(splat, views);
    assert.equal(result.indices.length, 0);
    assert.equal(result.obb, null);
    assert.equal(result.diagnostics.viewsUsed.length, 0);
    assert.equal(result.diagnostics.excludedViews.length, 3);
    assert.ok(result.diagnostics.excludedViews.every((e) => /transform/i.test(e.reason)));
    assert.equal(result.diagnostics.candidateCount, 0);
  });

  test("a snapshot taken with no splat loaded is excluded", async () => {
    const splat = buildSplat();
    const views = observations(splat);
    views[1] = { ...views[1], snapshot: capture([3, 0, 0], null) };
    const result = await run(splat, views);
    assert.deepEqual(result.diagnostics.excludedViews.map((e) => e.view), ["side"]);
  });

  test("not-visible views are skipped; a view with no mask falls back to its bbox", async () => {
    const splat = buildSplat();
    const views = observations(splat);
    const topMask = views[2].mask!;
    let ymin = H, ymax = 0, xmin = W, xmax = 0;
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) if (topMask.data[y * W + x]) {
      ymin = Math.min(ymin, y); ymax = Math.max(ymax, y); xmin = Math.min(xmin, x); xmax = Math.max(xmax, x);
    }
    views[1] = { ...views[1], visible: false };
    views[2] = { ...views[2], mask: null, bboxNormalized: [ymin / H, xmin / W, (ymax + 1) / H, (xmax + 1) / W] };
    const result = await run(splat, views);
    assert.deepEqual([...result.diagnostics.viewsUsed].sort(), ["front", "top"]);
    assert.deepEqual(result.diagnostics.bboxFallbackViews, ["top"]);
    assert.deepEqual(result.diagnostics.excludedViews, [{ view: "side", reason: "not visible" }]);
    for (const i of wallIndices) assert.ok(!new Set(result.indices).has(i));
  });

  test("low-opacity Gaussians are never candidates", async () => {
    const splat = buildSplat();
    splat.gaussians[0] = { ...splat.gaussians[0], opacity: 0.01 };
    const result = await run(splat, observations(splat));
    assert.ok(!new Set(result.indices).has(0));
  });

  test("minPositiveVotes and option validation", async () => {
    const splat = buildSplat();
    const views = observations(splat);
    const strict = await run(splat, views, { minPositiveVotes: 3 });
    assert.ok(strict.indices.length < uniqueCube.length); // faces seen by one view only now fail
    await assert.rejects(run(splat, views, { raysPerView: 0 }), RangeError);
    await assert.rejects(run(splat, views, { minOpacity: 2 }), RangeError);
    await assert.rejects(run(splat, [views[0], views[0]]), /Duplicate/);
  });

  test("peer competition removes four tucked chairs from target membership and rejects a broad wall primitive", async () => {
    const scene = buildTableChairWallScene();
    const snapshot = capture([0, 0, 3], scene.splat);
    const targetView: ViewObservation = {
      view: "front",
      snapshot,
      visible: true,
      mask: projectedBoundsMask(snapshot, [-0.8, -0.5, 0], [0.8, 0.5, 0]),
    };
    const peerObjects: PeerViewObservation[] = scene.chairs.map((_, index) => {
      const centerX = [-0.6, -0.2, 0.2, 0.6][index];
      return {
        objectId: `chair-${index + 1}`,
        view: "front" as const,
        snapshot,
        visible: true,
        mask: projectedBoundsMask(snapshot, [centerX - 0.14, -0.45, 0.15], [centerX + 0.14, 0.15, 0.15]),
      };
    });
    const staleSnapshot = capture([3, 0, 0], scene.splat, GEN - 1);
    peerObjects.push({
      objectId: "stale-peer",
      view: "side",
      snapshot: staleSnapshot,
      visible: true,
      mask: projectedBoundsMask(staleSnapshot, [-0.2, -0.4, 0], [0.2, 0.1, 0], GEN - 1),
    });
    const mismatchedSnapshot = capture([0, 0, 4], scene.splat);
    peerObjects.push({
      objectId: "misaligned-peer",
      view: "front",
      snapshot: mismatchedSnapshot,
      visible: true,
      mask: projectedBoundsMask(mismatchedSnapshot, [-0.2, -0.4, 0], [0.2, 0.1, 0]),
    });
    const result = await liftMultiViewGaussians({
      splat: scene.splat as never,
      worldGeneration: GEN,
      views: [targetView],
      peerObjects,
      options: { raysPerView: 160, bboxPaddingRatio: 0.2, depthToleranceSceneUnits: 0.1, useAdaptiveDepthTolerance: false },
    });
    const selected = new Set(result.indices);
    assert.ok(scene.tableIndices.some((index) => selected.has(index)), "at least part of the tabletop should remain selected");
    for (const index of scene.chairIndices) assert.ok(!selected.has(index), `chair Gaussian ${index} should be peer-owned`);
    for (const index of scene.backgroundIndices) assert.ok(!selected.has(index), `wall Gaussian ${index} should be rejected`);
    assert.ok(selected.has(scene.planarScaleIndex), "a moderate anisotropic surface splat remains eligible");
    assert.ok(!selected.has(scene.scaleOutlierIndex));
    assert.ok(result.diagnostics.rejectedPeerCount > 0);
    assert.ok(result.diagnostics.peerSurfaceHitsRemoved > 0);
    assert.ok(result.diagnostics.rejectedScaleCount > 0);
    assert.equal(result.diagnostics.excludedPeerViews, 2, "stale and mismatched peer snapshots are skipped without excluding valid peers");
  });

  test("zero-variance Stage A depth samples use the configured 0.25 scene-unit fallback", async () => {
    const splat = buildSplat();
    const snapshot = capture([0, 0, 3], splat);
    const views: ViewObservation[] = [{ ...observations(splat)[0], snapshot }];
    const cast = (origin: SnapshotVector3, direction: SnapshotVector3) => {
      const t = (0.5 - origin.z) / direction.z;
      const point = { x: origin.x + direction.x * t, y: origin.y + direction.y * t, z: 0.5 };
      return [{ distance: t, point }];
    };
    const result = await liftMultiViewGaussians({ splat: splat as never, worldGeneration: GEN, views, cast });
    assert.equal(result.diagnostics.depthToleranceByView.front, 0.25);
  });

  const plateScene = () => {
    const points: P[] = [];
    for (let x = -0.4; x <= 0.4001; x += 0.1) for (let y = -0.4; y <= 0.4001; y += 0.1) {
      points.push([Math.round(x * 10) / 10, Math.round(y * 10) / 10, 0]);
    }
    const splat = new SplatMesh(points.map((center) => ({ center })), 0.06);
    splat.updateMatrixWorld(true);
    const snapshot = capture([0, 0, 3], splat);
    const mask = projectedBoundsMask(snapshot, [-0.4, -0.4, 0], [0.4, 0.4, 0]);
    return { points, splat, snapshot, mask };
  };

  test("a duplicate/parent peer (same mask, IoU >= 0.7) is ignored instead of emptying the lift", async () => {
    const { points, splat, snapshot, mask } = plateScene();
    const result = await liftMultiViewGaussians({
      splat: splat as never,
      worldGeneration: GEN,
      views: [{ view: "front", snapshot, visible: true, mask }],
      peerObjects: [{ objectId: "dining-table", view: "front", snapshot, visible: true, mask }],
      options: { raysPerView: 80 },
    });
    assert.deepEqual(result.diagnostics.duplicatePeerIds, ["dining-table"]);
    assert.equal(result.diagnostics.peerSurfaceHitsRemoved, 0);
    assert.equal(result.diagnostics.rejectedPeerCount, 0);
    assert.ok(result.diagnostics.surfacePointCount > 0);
    assert.ok(result.obb);
    assert.ok(result.indices.length >= points.length * 0.9, `only ${result.indices.length}/${points.length} plate splats kept`);
  });

  test("a non-duplicate co-surface peer wins ambiguous hits, but the consumption cap keeps the target alive", async () => {
    const { splat, snapshot, mask } = plateScene();
    // Slightly larger parent: covers the whole target but only ~1.9x its area (IoU ~0.53), so it is neither a
    // duplicate nor a container (needs >= 2.5x); same depth surface.
    const peerMask = projectedBoundsMask(snapshot, [-0.55, -0.55, 0], [0.55, 0.55, 0]);
    const lift = (maxPeerHitConsumptionRatio: number) => liftMultiViewGaussians({
      splat: splat as never,
      worldGeneration: GEN,
      views: [{ view: "front", snapshot, visible: true, mask }],
      peerObjects: [{ objectId: "floor", view: "front", snapshot, visible: true, mask: peerMask }],
      options: { raysPerView: 80, maxPeerHitConsumptionRatio },
    });

    const uncapped = await lift(1);
    assert.deepEqual(uncapped.diagnostics.duplicatePeerIds, []);
    assert.equal(uncapped.indices.length, 0);
    assert.equal(uncapped.obb, null);
    assert.deepEqual(uncapped.diagnostics.excludedViews, [{ view: "front", reason: "all hits peer-owned" }]);

    const capped = await lift(0.85);
    assert.deepEqual(capped.diagnostics.peerOwnershipCappedViews, ["front"]);
    assert.ok(capped.diagnostics.surfacePointCount > 0);
    assert.ok(capped.diagnostics.peerSurfaceHitsRemoved <= Math.floor(0.85 * capped.diagnostics.sparseHitsPerView.front!));
    assert.deepEqual(capped.diagnostics.excludedViews, []);
    assert.ok(capped.obb);
  });

  test("a view with no hits at all keeps the distinct 'no splat surface hits' reason", async () => {
    const { splat, snapshot } = plateScene();
    // Mask over empty space: rays miss every splat.
    const empty = projectedBoundsMask(snapshot, [1.2, 1.2, 0], [1.4, 1.4, 0]);
    const result = await liftMultiViewGaussians({
      splat: splat as never,
      worldGeneration: GEN,
      views: [{ view: "front", snapshot, visible: true, mask: empty }],
      options: { raysPerView: 20 },
    });
    assert.deepEqual(result.diagnostics.excludedViews, [{ view: "front", reason: "no splat surface hits inside the mask" }]);
  });

  test("overlapping peer 0.1 behind: the target keeps its exclusive region and none of the peer's surface leaks in", async () => {
    const targetPoints: P[] = [];
    const peerPoints: P[] = [];
    for (let y = -0.3; y <= 0.3001; y += 0.1) {
      const yy = Math.round(y * 10) / 10;
      for (let x = -0.6; x <= 0.2001; x += 0.1) targetPoints.push([Math.round(x * 10) / 10, yy, 0]);
      for (let x = -0.2; x <= 0.6001; x += 0.1) peerPoints.push([Math.round(x * 10) / 10, yy, -0.1]);
    }
    const splat = new SplatMesh([...targetPoints, ...peerPoints].map((center) => ({ center })), 0.06);
    splat.updateMatrixWorld(true);
    const snapshot = capture([0, 0, 3], splat);
    const result = await liftMultiViewGaussians({
      splat: splat as never,
      worldGeneration: GEN,
      views: [{ view: "front", snapshot, visible: true, mask: projectedBoundsMask(snapshot, [-0.65, -0.35, 0], [0.25, 0.35, 0]) }],
      peerObjects: [{ objectId: "neighbour", view: "front", snapshot, visible: true, mask: projectedBoundsMask(snapshot, [-0.25, -0.35, -0.1], [0.65, 0.35, -0.1]) }],
      // Fixed 0.08 tolerance: tighter than the 0.1 gap between the two surfaces, wider than a splat radius.
      options: { raysPerView: 120, bboxPaddingRatio: 0.3, useAdaptiveDepthTolerance: false, depthToleranceSceneUnits: 0.08 },
    });
    const traced = await liftMultiViewGaussians({
      splat: splat as never,
      worldGeneration: GEN,
      views: [{ view: "front", snapshot, visible: true, mask: projectedBoundsMask(snapshot, [-0.65, -0.35, 0], [0.25, 0.35, 0]) }],
      peerObjects: [{ objectId: "neighbour", view: "front", snapshot, visible: true, mask: projectedBoundsMask(snapshot, [-0.25, -0.35, -0.1], [0.65, 0.35, -0.1]) }],
      options: { raysPerView: 120, bboxPaddingRatio: 0.3, useAdaptiveDepthTolerance: false, depthToleranceSceneUnits: 0.08, diagnosticSplatIds: [...targetPoints, ...peerPoints].map((_, i) => i) },
    });
    assert.deepEqual([...traced.indices], [...result.indices], "tracing leaves membership unchanged");
    const traceViews = traced.diagnostics.splatTraces!.flatMap((t) => t.stageB?.views ?? []);
    const surfacePeer = traceViews.filter((v) => v.status === "peer");
    assert.ok(surfacePeer.length > 0, "peer-surface scene yields peer votes");
    assert.ok(surfacePeer.some((v) => v.peerDepthResidual !== null && Number.isFinite(v.peerDepthResidual)), "peer residual measured from the peer surface");
    assert.ok(traceViews.filter((v) => v.status !== "peer").every((v) => v.peerDepthResidual === null));
    const selected = new Set(result.indices);
    assert.deepEqual(result.diagnostics.duplicatePeerIds, [], "overlapping but distinct peers are kept");
    // Target splats clear of the overlap are all kept.
    targetPoints.forEach(([x], i) => { if (x <= -0.3) assert.ok(selected.has(i), `target splat ${i} (x=${x}) should be kept`); });
    // No splat of the peer's own surface (z = -0.1) is claimed by the target.
    peerPoints.forEach((_, i) => assert.ok(!selected.has(targetPoints.length + i), `peer splat ${i} must not be lifted`));
  });

  test("nested peer: a tissue box on the tabletop does not punch a hole; table splats hidden behind it survive via other views", async () => {
    const table: P[] = [];
    for (let x = -0.8; x <= 0.8001; x += 0.1) for (let z = -0.5; z <= 0.5001; z += 0.1) table.push([Math.round(x * 10) / 10, 0, Math.round(z * 10) / 10]);
    const box: P[] = [];
    const ticks = [-0.1, -0.05, 0, 0.05, 0.1];
    for (const x of ticks) for (const z of ticks) for (const y of [0, 0.05, 0.1, 0.15, 0.2]) {
      if (Math.abs(x) === 0.1 || Math.abs(z) === 0.1 || y === 0.2) box.push([x, y, z]);
    }
    const splat = new SplatMesh([...table, ...box].map((center) => ({ center })), 0.06);
    splat.updateMatrixWorld(true);
    const up: P = [0, 1, 0];
    const poses: Array<[ViewObservation["view"], P, P | undefined]> = [
      ["front", [0, 1.2, 2.5], up], ["side", [2.5, 1.2, 0], up], ["top", [0, 3, 0], undefined],
    ];
    const views: ViewObservation[] = [];
    const peerObjects: PeerViewObservation[] = [];
    for (const [view, position, upVector] of poses) {
      const snapshot = capture(position, splat, GEN, upVector);
      views.push({ view, snapshot, visible: true, mask: projectedBoundsMask(snapshot, [-0.9, -0.07, -0.6], [0.9, 0.07, 0.6]) });
      peerObjects.push({ objectId: "tissue-box", view, snapshot, visible: true, // Masks cover the whole object, splat radius (0.06) included.
      mask: projectedBoundsMask(snapshot, [-0.17, -0.06, -0.17], [0.17, 0.27, 0.17]) });
    }
    const result = await liftMultiViewGaussians({
      splat: splat as never, worldGeneration: GEN, views, peerObjects,
      options: { raysPerView: 150, bboxPaddingRatio: 0.2 },
    });
    const selected = new Set(result.indices);
    assert.deepEqual(result.diagnostics.duplicatePeerIds, []);
    // The splat at (0, 0, -0.3) is hidden behind the box from the front-oblique camera but visible from the top.
    const shadow = table.findIndex(([x, , z]) => x === 0 && z === -0.3);
    assert.ok(shadow >= 0 && selected.has(shadow), "table splat hidden behind the box in one view must survive");
    assert.ok(result.diagnostics.abstainedOccludedCount > 0, "occluded views abstain");
    // The table as a whole keeps high recall (no hole around the box).
    const tableKept = table.filter((_, i) => selected.has(i)).length;
    assert.ok(tableKept >= table.length * 0.85, `table recall ${tableKept}/${table.length}`);
    // The box faces the cameras see (front +z, side +x, top) are not lifted into the table. The far
    // back/left faces are visible to no view, which is the documented hidden-surface limitation.
    box.forEach(([x, y, z], i) => {
      if (y >= 0.1 && (z === 0.1 || x === 0.1 || y === 0.2)) assert.ok(!selected.has(table.length + i), `box splat ${i} (${x}, ${y}, ${z}) must stay with the peer`);
    });
    assert.ok(result.diagnostics.rejectedPeerCount > 0);
  });

  test("sloped plane: a grazing tabletop keeps high splat recall under the adaptive tolerance", async () => {
    const plane: P[] = [];
    for (let x = -0.8; x <= 0.8001; x += 0.1) for (let z = -1; z <= 1.0001; z += 0.1) plane.push([Math.round(x * 10) / 10, 0, Math.round(z * 10) / 10]);
    const splat = new SplatMesh(plane.map((center) => ({ center })), 0.06);
    splat.updateMatrixWorld(true);
    const snapshot = capture([0, 0.9, 3.2], splat, GEN, [0, 1, 0]);
    const result = await liftMultiViewGaussians({
      splat: splat as never,
      worldGeneration: GEN,
      views: [{ view: "front", snapshot, visible: true, mask: projectedBoundsMask(snapshot, [-0.9, -0.07, -1.1], [0.9, 0.07, 1.1]) }],
      options: { raysPerView: 150, bboxPaddingRatio: 0.2 },
    });
    const tolerance = result.diagnostics.depthToleranceByView.front!;
    const kept = result.indices.length;
    assert.ok(kept >= plane.length * 0.9, `grazing plane recall ${kept}/${plane.length} (tolerance ${tolerance})`);
  });

  /**
   * Y-up dining table. Left half of the top is compact splats; the right half (x >= 0.3, rim and both right
   * corners included) is a few very wide flat ellipsoids, as on a low-texture white surface. Four legs, a dense
   * floor with wide grazing splats directly beneath the table, and three chairs pulled partway in: seats below
   * the top (y = 0.45), backrests poking above it, boxes overlapping the table in the image.
   */
  const buildDiningScene = () => {
    const r1 = (v: number) => Math.round(v * 10) / 10;
    const topY = 0.75;
    const tabletop: P[] = [];
    for (let x = -0.8; x <= 0.8001; x += 0.1) for (let z = -0.4; z <= 0.4001; z += 0.1) tabletop.push([r1(x), topY, r1(z)]);
    const legs: P[] = [];
    for (const x of [-0.7, 0.7]) for (const z of [-0.3, 0.3]) for (let y = 0; y <= 0.7001; y += 0.1) legs.push([x, r1(y), z]);
    const floor: P[] = [];
    for (let x = -1.2; x <= 1.2001; x += 0.1) for (let z = -0.8; z <= 1.0001; z += 0.1) floor.push([r1(x), 0, r1(z)]);
    const chairCenters = [-0.5, 0.35, 0.75];
    const seats: P[] = [];
    const backrests: P[] = [];
    for (const cx of chairCenters) {
      for (let x = cx - 0.1; x <= cx + 0.1001; x += 0.1) {
        for (let z = 0.2; z <= 0.8001; z += 0.1) seats.push([r1(x), 0.45, r1(z)]);
        for (let y = 0.55; y <= 0.95001; y += 0.1) backrests.push([r1(x), r1(y), 0.8]);
      }
    }
    const all = [...tabletop, ...legs, ...floor, ...seats, ...backrests];
    const wideTop = (p: P) => p[0] >= 0.3;
    const underTable = (p: P) => Math.abs(p[0]) <= 0.8 && Math.abs(p[2]) <= 0.4;
    const flat = (sigma: number): [number, number, number] => [sigma, 0.01, sigma * 0.5];
    const splat = new SplatMesh(all.map((center) => {
      if (center[1] === topY && wideTop(center)) return { center, scales: flat(0.5) };
      if (center[1] === 0 && underTable(center)) return { center, scales: flat(0.5) };
      return { center };
    }), 0.06);
    splat.updateMatrixWorld(true);
    const range = (list: P[], offset: number) => list.map((_, i) => offset + i);
    const tabletopIdx = range(tabletop, 0);
    const legIdx = range(legs, tabletop.length);
    const floorStart = tabletop.length + legs.length;
    const floorIdx = range(floor, floorStart);
    const seatIdx = range(seats, floorStart + floor.length);
    const backrestIdx = range(backrests, floorStart + floor.length + seats.length);
    return { splat, tabletop, legs, floor, seats, backrests, tabletopIdx, floorIdx, seatIdx, backrestIdx, legIdx, chairCenters, wideTop, underTable };
  };

  const diningViews = (scene: ReturnType<typeof buildDiningScene>) => {
    const up: P = [0, 1, 0];
    const poses: Array<[ViewObservation["view"], P, P | undefined]> = [
      ["front", [0, 1.6, 3], up], ["side", [3, 1.6, 0], up], ["top", [0, 4, 0], undefined],
    ];
    const views: ViewObservation[] = [];
    const peerObjects: PeerViewObservation[] = [];
    for (const [view, position, upVector] of poses) {
      const snapshot = capture(position, scene.splat, GEN, upVector);
      views.push({ view, snapshot, visible: true, mask: projectedBoundsMask(snapshot, [-0.8, 0, -0.4], [0.8, 0.78, 0.4]) });
      scene.chairCenters.forEach((cx, i) => peerObjects.push({
        objectId: `chair-${i + 1}`, view, snapshot, visible: true,
        mask: projectedBoundsMask(snapshot, [cx - 0.15, 0.4, 0.2], [cx + 0.15, 0.95, 0.85]),
      }));
    }
    return { views, peerObjects };
  };

  test("dining tabletop: wide flat top ellipsoids (right rim and corners) are kept; the grazing floor beneath and tucked-in chairs are not", async () => {
    const scene = buildDiningScene();
    const { views, peerObjects } = diningViews(scene);

    // Precondition: the right-rim tabletop (corners included) really does project inside a chair peer box.
    const cornerIdx = scene.tabletopIdx.filter((i) => Math.abs(scene.tabletop[i][0]) === 0.8 && Math.abs(scene.tabletop[i][2]) === 0.4);
    assert.equal(cornerIdx.length, 4);
    const overlapping = (view: LiftView, i: number) => peerObjects.some((peer) => {
      if (peer.view !== view) return false;
      const [x, y, z] = scene.tabletop[i];
      const n = projectSnapshotPoint(peer.snapshot, { x, y, z }, GEN).normalized!;
      return peer.mask!.data[Math.min(H - 1, Math.floor(n.v * H)) * W + Math.min(W - 1, Math.floor(n.u * W))] === 1;
    });
    const rightRimOverlap = scene.tabletopIdx.filter((i) => scene.tabletop[i][0] >= 0.6 && (overlapping("front", i) || overlapping("side", i)));
    assert.ok(rightRimOverlap.length >= 4, `only ${rightRimOverlap.length} right-rim tabletop splats overlap a chair box`);

    const result = await liftMultiViewGaussians({ splat: scene.splat as never, worldGeneration: GEN, views, peerObjects });
    const selected = new Set(result.indices);
    const d = result.diagnostics;

    // The whole tabletop is lifted: compact left half, wide right half, and every corner.
    const missing = scene.tabletopIdx.filter((i) => !selected.has(i)).map((i) => scene.tabletop[i].join(","));
    assert.deepEqual(missing, [], "every tabletop splat should be selected");
    for (const i of cornerIdx) assert.ok(selected.has(i), `corner splat ${scene.tabletop[i]} should be selected`);
    const wide = scene.tabletopIdx.filter((i) => scene.wideTop(scene.tabletop[i]));
    assert.ok(wide.length > 0 && wide.every((i) => selected.has(i)), "wide flat top ellipsoids survive the scale fence");
    assert.ok(d.slabScaleExemptCount > 0, "the scale fence really would have pruned them");

    // Floor beneath the table is gone; the separate support slab was detected.
    const floorUnderTable = scene.floorIdx.filter((i) => scene.underTable(scene.floor[i - scene.floorIdx[0]]));
    assert.ok(floorUnderTable.length > 100);
    assert.deepEqual(floorUnderTable.filter((i) => selected.has(i)), [], "no floor splat beneath the table is selected");
    assert.ok(d.rejectedFloorCount >= floorUnderTable.length);
    assert.ok(Math.abs(d.upperSurfaceY! - 0.75) < 0.1, `upperSurfaceY ${d.upperSurfaceY}`);
    assert.ok(d.minHitY! < 0.1, `minHitY ${d.minHitY}`);

    // Tucked-in chairs (seats and backrests) stay out.
    assert.deepEqual([...scene.seatIdx, ...scene.backrestIdx].filter((i) => selected.has(i)), []);
    assert.ok(d.rejectedPeerCount > 0, "peers were genuinely in play");
    assert.equal(d.candidateCount, d.acceptedCount + d.rejectedBackgroundCount + d.rejectedPeerCount + d.rejectedScaleCount + d.rejectedFloorCount + d.rejectedInsufficientVotesCount);
  });

  const liftDining = async (scene: ReturnType<typeof buildDiningScene>, consensus: "unanimous" | "scored") => {
    const { views, peerObjects } = diningViews(scene);
    return new Set(
      (await liftMultiViewGaussians({ splat: scene.splat as never, worldGeneration: GEN, views, peerObjects, options: { consensus } })).indices,
    );
  };

  test("dining scene under consensus 'scored': the whole tabletop stays and everything unanimous accepted is kept", async () => {
    const scene = buildDiningScene();
    const unanimous = await liftDining(scene, "unanimous");
    const scored = await liftDining(scene, "scored");
    for (const i of scene.tabletopIdx) assert.ok(scored.has(i), `tabletop splat ${i} should be selected`);
    for (const i of unanimous) assert.ok(scored.has(i), `unanimous-accepted splat ${i} should stay under scored`);
  });

  test("dining scene under consensus 'scored': tabletop kept; chairs and legs excluded (a single back-rim floor splat is tolerated)", async () => {
    const scene = buildDiningScene();
    const unanimous = await liftDining(scene, "unanimous");
    const scored = await liftDining(scene, "scored");
    for (const i of scene.tabletopIdx) assert.ok(scored.has(i), `tabletop splat ${i} should be selected`);
    for (const i of scene.legIdx) if (!unanimous.has(i)) assert.ok(!scored.has(i), `leg splat ${i} must not be re-admitted`);
    const readmittedFloor = scene.floorIdx.filter((i) => !unanimous.has(i) && scored.has(i));
    assert.ok(readmittedFloor.length <= 1, `at most the back-rim floor splat may be re-admitted, got ${readmittedFloor.length}`);
    for (const i of [...scene.seatIdx, ...scene.backrestIdx]) assert.ok(!scored.has(i), `chair splat ${i} must not be admitted`);
  });

  test("adaptive depth tolerance is floored at 2.5x the median primitive size so grazing views do not abstain", async () => {
    const radius = 0.3; // large enough that the floor exceeds the 0.25 zero-variance fallback and the 1.5x floor (0.45)
    const points: P[] = [];
    for (let x = -0.8; x <= 0.8001; x += 0.2) for (let z = -1; z <= 1.0001; z += 0.2) points.push([Math.round(x * 10) / 10, 0, Math.round(z * 10) / 10]);
    const splat = new SplatMesh(points.map((center) => ({ center })), radius);
    splat.updateMatrixWorld(true);
    const snapshot = capture([0, 0.9, 3.2], splat, GEN, [0, 1, 0]);
    const result = await liftMultiViewGaussians({
      splat: splat as never,
      worldGeneration: GEN,
      views: [{ view: "front", snapshot, visible: true, mask: projectedBoundsMask(snapshot, [-0.9, -0.3, -1.1], [0.9, 0.3, 1.1]) }],
    });
    assert.ok(result.diagnostics.depthToleranceByView.front! >= 2.5 * radius - 1e-9, `tolerance ${result.diagnostics.depthToleranceByView.front}`);
  });

  test("floor-level object: a wide flat rug has no separate upper slab, so its own splats are not floor-rejected", async () => {
    const points: P[] = [];
    for (let x = -0.8; x <= 0.8001; x += 0.1) for (let z = -0.6; z <= 0.6001; z += 0.1) points.push([Math.round(x * 10) / 10, 0, Math.round(z * 10) / 10]);
    const splat = new SplatMesh(points.map((center) => ({ center, scales: [0.1, 0.01, 0.1] as [number, number, number] })), 0.06);
    splat.updateMatrixWorld(true);
    const views: ViewObservation[] = [];
    for (const [view, position, up] of [["front", [0, 2.5, 2.5], [0, 1, 0]], ["top", [0, 4, 0], undefined]] as Array<[ViewObservation["view"], P, P | undefined]>) {
      const snapshot = capture(position, splat, GEN, up);
      views.push({ view, snapshot, visible: true, mask: projectedBoundsMask(snapshot, [-0.9, -0.07, -0.7], [0.9, 0.07, 0.7]) });
    }
    const result = await liftMultiViewGaussians({ splat: splat as never, worldGeneration: GEN, views });
    assert.equal(result.diagnostics.rejectedFloorCount, 0);
    assert.ok(result.indices.length >= points.length * 0.9, `rug recall ${result.indices.length}/${points.length}`);
  });

  test("defaults: a box-only view probes closer to the rim than the old 10% inset did", async () => {
    const { splat, snapshot } = plateScene();
    // Gemini-convention box exactly around the plate's projection (u/v extents of the 0.8 x 0.8 plate).
    const mask = projectedBoundsMask(snapshot, [-0.4, -0.4, 0], [0.4, 0.4, 0]);
    let ymin = H, ymax = 0, xmin = W, xmax = 0;
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) if (mask.data[y * W + x]) {
      ymin = Math.min(ymin, y); ymax = Math.max(ymax, y); xmin = Math.min(xmin, x); xmax = Math.max(xmax, x);
    }
    const view: ViewObservation = { view: "front", snapshot, visible: true, mask: null, bboxNormalized: [ymin / H, xmin / W, (ymax + 1) / H, (xmax + 1) / W] };
    const extent = async (options: object) => {
      const r = await liftMultiViewGaussians({ splat: splat as never, worldGeneration: GEN, views: [view], options });
      const xs = r.surfacePoints.map((p) => p.x);
      return Math.max(...xs) - Math.min(...xs);
    };
    const current = await extent({});
    const legacy = await extent({ boxInsetRatio: 0.1 });
    assert.ok(current > legacy, `default hit extent ${current} should exceed the 10%-inset extent ${legacy}`);
  });

  test("multi-part object: a sofa keeps its full height unless dominantLayer is requested", async () => {
    const sofa: P[] = [];
    for (let x = -0.6; x <= 0.6001; x += 0.05) for (let z = -0.3; z <= 0.3001; z += 0.05) sofa.push([Math.round(x * 20) / 20, 0.3, Math.round(z * 20) / 20]);
    for (let x = -0.6; x <= 0.6001; x += 0.1) for (let y = 0.4; y <= 0.9001; y += 0.1) sofa.push([Math.round(x * 10) / 10, Math.round(y * 10) / 10, -0.3]);
    const splat = new SplatMesh(sofa.map((center) => ({ center })), 0.06);
    splat.updateMatrixWorld(true);
    const poses: Array<[ViewObservation["view"], P]> = [["front", [0, 0.25, 3]], ["side", [3, 0.25, 0]], ["top", [0, 3.5, 0]]];
    const views: ViewObservation[] = poses.map(([view, position]) => {
      const snapshot = capture(position, splat);
      return { view, snapshot, visible: true, mask: projectedBoundsMask(snapshot, [-0.7, 0.24, -0.36], [0.7, 0.96, 0.36]) };
    });
    const lift = (options: object) => liftMultiViewGaussians({ splat: splat as never, worldGeneration: GEN, views, options: { raysPerView: 120, ...options } });
    const full = await lift({});
    const slab = await lift({ dominantLayer: true });
    assert.ok(full.obb && slab.obb);
    assert.equal(full.obb.method, "upright");
    assert.ok(full.obb.obb.size.y >= 0.5, `default OBB height ${full.obb.obb.size.y} should span seat + backrest`);
    assert.ok(slab.obb.obb.size.y < 0.3, `dominantLayer OBB height ${slab.obb.obb.size.y} should collapse to the seat slab`);
  });

  test("the upright OBB spans the accepted Gaussians, not the inset Stage A probe cloud", async () => {
    const splat = buildSplat();
    const result = await run(splat, observations(splat), { boxInsetRatio: 0.3 });
    const accepted = [...result.indices].map((i) => uniqueCube[i]);
    const ys = accepted.map((p) => p[1]);
    assert.ok(result.obb);
    const height = result.obb.obb.size.y;
    // Accepted splats reach the cube's top face (y = 0.5) even though probes are inset.
    assert.ok(Math.max(...ys) === 0.5);
    assert.ok(height > 0.85, `OBB height ${height}`);
  });

  test("scales/quaternion are only cloned for Gaussians that pass the cheap opacity and AABB rejects", async () => {
    const splat = buildSplat();
    const original = splat.forEachSplat.bind(splat);
    let clones = 0;
    const wrapped = new WeakSet<object>();
    splat.forEachSplat = ((cb: Parameters<typeof original>[0]) => original((i, c, sc, q, o, col) => {
      if (!wrapped.has(sc)) {
        wrapped.add(sc);
        const clone = sc.clone.bind(sc);
        sc.clone = () => { clones++; return clone(); };
      }
      cb(i, c, sc, q, o, col);
    })) as typeof splat.forEachSplat;
    const result = await run(splat, observations(splat));
    assert.ok(result.diagnostics.scannedCount > result.diagnostics.candidateCount, "some Gaussians are outside the search box");
    assert.equal(clones, result.diagnostics.candidateCount);
  });

  test("LOD splats are rejected before any work", async () => {
    const splat = buildSplat();
    splat.enableLod = true;
    await assert.rejects(run(splat, observations(splat)), /non-LOD/);
  });
});

describe("tucked-in chair under a tabletop overhang (scored consensus)", () => {
  const r2 = (n: number) => Math.round(n * 100) / 100;
  const build = () => {
    const top: P[] = [];
    for (let x = -0.8; x <= 0.8001; x += 0.05) for (let z = -0.5; z <= 0.5001; z += 0.05) top.push([r2(x), 0.4, r2(z)]);
    const pedestal: P[] = [];
    for (let y = 0; y < 0.38; y += 0.05) for (const [x, z] of [[-0.05, 0], [0.05, 0], [0, -0.05], [0, 0.05]]) pedestal.push([x, r2(y), z]);
    const seat: P[] = [];
    for (let x = -0.2; x <= 0.2001; x += 0.05) for (let z = 0.35; z <= 0.7001; z += 0.05) seat.push([r2(x), 0.2, r2(z)]);
    const back: P[] = [];
    for (let x = -0.2; x <= 0.2001; x += 0.05) for (let y = 0.2; y <= 0.6001; y += 0.05) back.push([r2(x), r2(y), 0.72]);
    const all = [...top, ...pedestal, ...seat, ...back];
    const splat = new SplatMesh(all.map((center) => ({ center })), 0.04);
    splat.updateMatrixWorld(true);
    const range = (start: number, n: number) => Array.from({ length: n }, (_, i) => start + i);
    return {
      splat, seat, top, pedestal,
      topIdx: range(0, top.length),
      pedestalIdx: range(top.length, pedestal.length),
      seatIdx: range(top.length + pedestal.length, seat.length),
      backIdx: range(top.length + pedestal.length + seat.length, back.length),
    };
  };

  test("a 2-view chair occluded in Top keeps its under-hang seat out of the 3-view table lift", async () => {
    const scene = build();
    const poses: Array<[LiftView, P]> = [["front", [0, 0.25, 3]], ["side", [3, 0.25, 0]], ["top", [0, 3, 0]]];
    const snaps = poses.map(([view, pos]) => [view, capture(pos, scene.splat)] as const);
    const views: ViewObservation[] = snaps.map(([view, snapshot]) => ({
      view, snapshot, visible: true, mask: projectedBoundsMask(snapshot, [-0.8, 0, -0.5], [0.8, 0.4, 0.5]),
    }));
    const peerObjects: PeerViewObservation[] = snaps.filter(([view]) => view !== "top").map(([view, snapshot]) => ({
      objectId: "chair", view, snapshot, visible: true,
      mask: projectedBoundsMask(snapshot, [-0.22, 0.15, 0.5], [0.22, 0.6, 0.74]),
    }));
    const result = await liftMultiViewGaussians({
      splat: scene.splat as never,
      worldGeneration: GEN,
      views,
      peerObjects,
      options: { consensus: "scored", raysPerView: 120, depthToleranceSceneUnits: 0.1, useAdaptiveDepthTolerance: false },
    });
    const selected = new Set(result.indices);
    const topKept = scene.topIdx.filter((i) => selected.has(i)).length;
    assert.ok(topKept >= scene.topIdx.length * 0.9, `tabletop kept ${topKept}/${scene.topIdx.length}`);
    assert.ok(scene.pedestalIdx.filter((i) => selected.has(i)).length >= scene.pedestalIdx.length * 0.8, "pedestal preserved");
    const leaked = scene.seatIdx.filter((i) => selected.has(i));
    assert.deepEqual(leaked, [], `chair seat splats leaked into the table lift: ${leaked.length}`);
    for (const i of scene.backIdx) assert.ok(!selected.has(i), `backrest ${i} leaked`);
  });
});

describe("cross-view viewport and ray-hit evidence", () => {
  function outOfFrameScene() {
    const center = { x: 0, y: 0, z: 0.55 };
    const splat = new SplatMesh([{ center: [center.x, center.y, center.z] }], 0.01);
    const front = capture([0, 0, 3], splat);
    const side = capture([1, 0, 0], splat);
    const sideProjection = projectSnapshotPoint(side, center, GEN);
    assert.equal(sideProjection.behindCamera, false);
    assert.ok(sideProjection.normalized!.u < 0 || sideProjection.normalized!.u > 1);
    const frontView: ViewObservation = { view: "front", snapshot: front, visible: true, mask: cubeMask(front, 0.15) };
    const sideView: ViewObservation = { view: "side", snapshot: side, visible: true, mask: cubeMask(side, 0.15) };
    const cast: CastFn = (origin, direction) => {
      const distance = origin.z > 0 ? (center.z - origin.z) / direction.z : -origin.x / direction.x;
      return [{ distance, point: {
        x: origin.x + distance * direction.x,
        y: origin.y + distance * direction.y,
        z: origin.z + distance * direction.z,
      } }];
    };
    const lift = (views: ViewObservation[], consensus: "unanimous" | "scored") => liftMultiViewGaussians({
      splat: splat as never, worldGeneration: GEN, views, cast,
      options: { consensus, raysPerView: 2, bboxPaddingRatio: 0.5 },
    });
    return { frontView, sideView, lift };
  }

  test("an unclipped out-of-frame view supplies background evidence in both consensus modes", async () => {
    const { frontView, sideView, lift } = outOfFrameScene();
    for (const consensus of ["unanimous", "scored"] as const) {
      const frontOnly = await lift([frontView], consensus);
      assert.deepEqual([...frontOnly.indices], [0]);
      const result = await lift([frontView, sideView], consensus);
      assert.deepEqual(result.diagnostics.viewsUsed, ["front", "side"]);
      assert.equal(result.diagnostics.candidateCount, 1);
      assert.equal(result.diagnostics.rejectedBackgroundCount, 1);
      assert.equal(result.diagnostics.rejectedInsufficientVotesCount, 0);
      assert.deepEqual([...result.indices], []);
    }
  });

  test("edge-touching supplied masks and raw boxes abstain on out-of-frame candidates", async () => {
    const { frontView, sideView, lift } = outOfFrameScene();
    const edgeMask = { ...sideView.mask!, data: sideView.mask!.data.slice() };
    edgeMask.data[(H - 1) * W + W / 2] = 1;
    const box = { ...sideView, mask: null, bboxNormalized: [0.0005, 0.32, 0.68, 0.68] } as const;
    for (const side of [{ ...sideView, mask: edgeMask }, box, { ...box, mask: sideView.mask }]) {
      for (const consensus of ["unanimous", "scored"] as const) {
        const result = await lift([frontView, side], consensus);
        assert.deepEqual(result.diagnostics.viewsUsed, ["front", "side"]);
        assert.deepEqual(result.diagnostics.bboxFallbackViews, side.mask === null ? ["side"] : []);
        assert.deepEqual([...result.indices], [0]);
        assert.equal(result.diagnostics.rejectedBackgroundCount, 0);
      }
    }
  });

  const asPoint = ([x, y, z]: P): SnapshotVector3 => ({ x, y, z });
  const rayKey = (origin: SnapshotVector3, direction: SnapshotVector3) =>
    [origin.x, origin.y, origin.z, direction.x, direction.y, direction.z].join(",");

  function rayHitScene(frontHits: P[], sideHits: P[], foreground: P[]) {
    const splat = new SplatMesh(foreground.map((center) => ({ center })), 0.001);
    const front = capture([0, 0, 3], splat);
    const side = capture([3, 0, 0], splat);
    const hitsByRay = new Map<string, ReturnType<CastFn>>();
    const pixel = (snapshot: ViewSnapshot, point: P) => {
      const { u, v } = projectSnapshotPoint(snapshot, asPoint(point), GEN).normalized!;
      assert.ok(u > 0 && u < 1 && v > 0 && v < 1);
      return { x: Math.floor(u * W), y: Math.floor(v * H) };
    };
    for (const [snapshot, hits] of [[front, frontHits], [side, sideHits]] as const) {
      for (const center of hits) {
        const { x, y } = pixel(snapshot, center);
        const { origin, direction } = generateSnapshotRay(snapshot, (x + 0.5) / W, (y + 0.5) / H, GEN);
        const point = asPoint(center);
        hitsByRay.set(rayKey(origin, direction), [{
          point, distance: Math.hypot(point.x - origin.x, point.y - origin.y, point.z - origin.z),
        }]);
      }
    }
    const mask = (snapshot: ViewSnapshot, centers: P[], clipped = false): DecodedMask => {
      const data = new Uint8Array(W * H);
      for (const center of centers) {
        const { x, y } = pixel(snapshot, center);
        for (let dy = -1; dy <= 1; dy++) {
          for (let dx = -1; dx <= 1; dx++) data[(y + dy) * W + x + dx] = 1;
        }
      }
      if (clipped) data[0] = 1;
      return { width: W, height: H, data };
    };
    const frontView: ViewObservation = { view: "front", snapshot: front, visible: true, mask: mask(front, [...foreground, ...frontHits]) };
    const sideView = (clipped = false): ViewObservation =>
      ({ view: "side", snapshot: side, visible: true, mask: mask(side, foreground, clipped) });
    const lift = (views: ViewObservation[], depthToleranceSceneUnits = 0.25, peerObjects: PeerViewObservation[] = []) =>
      liftMultiViewGaussians({
        splat: splat as never, worldGeneration: GEN, views, peerObjects,
        cast: (origin, direction) => hitsByRay.get(rayKey(origin, direction)) ?? [],
        options: { raysPerView: 80, useAdaptiveDepthTolerance: false, depthToleranceSceneUnits },
      });
    return { frontView, sideView, lift, frontMask: (centers: P[]) => mask(front, centers) };
  }

  const target: P[] = [[-0.22, -0.22, 0.16], [0.22, 0.22, 0.16], [-0.22, 0.22, -0.16], [0.22, -0.22, -0.16]];
  const corner: P = [0.25, 0.25, -0.44];

  test("unoccluded background in a second view prunes a corner hit and tightens the search volume", async () => {
    const { frontView, sideView, lift } = rayHitScene([...target.slice(0, 2), corner], target.slice(2), target);
    const baseline = await lift([frontView, sideView(true)]);
    assert.ok(baseline.surfacePoints.some((point) => point.z === corner[2]));
    const result = await lift([frontView, sideView()]);
    assert.deepEqual(result.diagnostics.sparseHitsPerView, { front: 3, side: 2 });
    assert.equal(result.surfacePoints.length, 4);
    assert.ok(result.surfacePoints.every((point) => point.z !== corner[2]));
    assert.ok(result.diagnostics.searchVolume!.min.z > baseline.diagnostics.searchVolume!.min.z);
    assert.deepEqual([...result.indices], [0, 1, 2, 3]);
  });

  test("pruning below four hits falls back to the peer-filtered set and leaves single-view bounds intact", async () => {
    const foreground = target.slice(0, 3);
    const peerHit: P = [-0.01, -0.21, 0.31];
    const { frontView, sideView, lift, frontMask } = rayHitScene(
      [...foreground.slice(0, 2), corner, peerHit], foreground.slice(2), foreground,
    );
    const peers = [{ ...frontView, objectId: "peer", mask: frontMask([peerHit]) }];
    const result = await lift([frontView, sideView()], 0.25, peers);
    const baseline = await lift([frontView, sideView(true)], 0.25, peers);
    assert.equal(result.diagnostics.peerSurfaceHitsRemoved, 1);
    assert.equal(result.surfacePoints.length, 4);
    assert.ok(result.surfacePoints.some((point) => point.z === corner[2]));
    assert.ok(result.surfacePoints.every((point) => point.z !== peerHit[2]));
    assert.deepEqual(result.surfacePoints, baseline.surfacePoints);
    assert.deepEqual(result.diagnostics.searchVolume, baseline.diagnostics.searchVolume);
    const single = await lift([frontView], 0.25, peers);
    assert.equal(single.diagnostics.peerSurfaceHitsRemoved, 1);
    assert.equal(single.surfacePoints.length, 3);
    assert.ok(single.surfacePoints.some((point) => point.z === corner[2]));
    assert.ok(single.diagnostics.searchVolume!.min.z < corner[2]);
  });

  test("a nearer local surface makes a background projection abstain during ray-hit pruning", async () => {
    const occluded: P = [-0.43, -0.24, -0.22];
    const { frontView, sideView, lift } = rayHitScene([...target.slice(0, 2), occluded], target.slice(2), target);
    const visible = await lift([frontView, sideView()], 1);
    assert.equal(visible.surfacePoints.length, 4);
    assert.ok(visible.surfacePoints.every((point) => point.x !== occluded[0]));
    const hidden = await lift([frontView, sideView()], 0.25);
    assert.equal(hidden.surfacePoints.length, 5);
    assert.ok(hidden.surfacePoints.some((point) => point.x === occluded[0]));
  });
});

describe("decideCandidate (unanimous Stage B decision)", () => {
  const vote = (status: CandidateViewVote["status"], maskCoverage = status === "positive" ? 1 : 0): CandidateViewVote =>
    ({ status, maskCoverage, depthResidual: 0, depthTolerance: 0.25 });
  const decide = (views: CandidateViewVote[], minPositiveVotes = 1) =>
    decideCandidate({ opacity: 1, views }, { minPositiveVotes });

  test("unanimous positive views are accepted", () => {
    assert.deepEqual(decide([vote("positive"), vote("positive"), vote("positive")]), {
      outcome: "accept", positive: 3, penalties: 0, peerVotes: 0,
    });
  });

  test("a single background view vetoes despite other positive views", () => {
    const decision = decide([vote("positive"), vote("positive"), vote("background")]);
    assert.equal(decision.outcome, "background");
    assert.equal(decision.penalties, 1);
  });

  test("peer votes reject only on a strict majority of positives", () => {
    assert.equal(decide([vote("peer"), vote("peer"), vote("positive")]).outcome, "peer");
    // Tie: peers do not win, so the candidate is accepted.
    assert.equal(decide([vote("peer"), vote("positive")]).outcome, "accept");
    // Peer majority is checked before the background veto.
    assert.equal(decide([vote("peer"), vote("background")]).outcome, "peer");
  });

  test("abstentions (occlusion) are ignored: neither veto nor support", () => {
    assert.equal(decide([vote("positive"), vote("abstain"), vote("abstain")]).outcome, "accept");
    assert.equal(decide([vote("abstain"), vote("abstain")]).outcome, "insufficient");
  });

  test("zero positive votes are rejected; minPositiveVotes is honoured", () => {
    assert.equal(decide([]).outcome, "insufficient");
    assert.equal(decide([vote("positive")], 2).outcome, "insufficient");
    assert.equal(decide([vote("positive"), vote("positive")], 2).outcome, "accept");
  });
});

describe("scoreCandidate (soft scorer)", () => {
  const view = (status: CandidateViewVote["status"], maskCoverage: number, depthResidual = 0, extra: Partial<CandidateViewVote> = {}): CandidateViewVote =>
    ({ status, maskCoverage, depthResidual, depthTolerance: 0.25, ...extra });

  test("weights follow opacity * exp(-residual / tolerance); abstentions contribute nothing", () => {
    const score = scoreCandidate({
      opacity: 0.5,
      views: [view("positive", 1, 0.25), view("abstain", 1)],
    });
    assert.ok(Math.abs(score.scoreTarget - 0.5 * Math.exp(-1)) < 1e-12);
    assert.equal(score.scoreBackground, 0.05, "background starts at the default prior");
    assert.equal(score.accept, true);
  });

  test("positive views add only target evidence: the uncovered remainder is not background evidence", () => {
    const score = scoreCandidate({ opacity: 1, views: [view("positive", 0.6)] });
    assert.ok(Math.abs(score.scoreTarget - 0.6) < 1e-12);
    assert.equal(score.scoreBackground, 0.05);
  });

  test("background views add w * (1 - coverage) to the background score; the prior is configurable", () => {
    const score = scoreCandidate({ opacity: 0.5, views: [view("background", 0.2)] }, { scoredBackgroundPrior: 0.1 });
    assert.ok(Math.abs(score.scoreBackground - (0.1 + 0.5 * 0.8)) < 1e-12);
    assert.equal(score.accept, false);
  });

  test("peer views credit only the owning peers and add 0 to the target", () => {
    const peer = view("peer", 0.5, 0, { peerCoverages: [{ objectId: "a", coverage: 0.3 }] });
    const score = scoreCandidate({ opacity: 1, views: [peer] });
    assert.equal(score.scoreTarget, 0);
    assert.ok(Math.abs(score.scorePeerMax - 0.3) < 1e-12);
    assert.equal(score.accept, false);
  });

  test("the prior breaks opacity scale invariance: one weak faint view fails, the same view at full opacity passes", () => {
    const views = [view("positive", 0.6)];
    assert.equal(scoreCandidate({ opacity: 0.06, views }).accept, false); // 0.036 <= 0.05
    assert.equal(scoreCandidate({ opacity: 1, views }).accept, true);
    assert.equal(scoreCandidate({ opacity: 0.06, views: [view("positive", 1)] }).accept, true); // 0.06 > 0.05
  });

  test("negative residuals clamp to zero and a tiny tolerance is floored", () => {
    const a = scoreCandidate({ opacity: 1, views: [view("positive", 1, -5)] });
    assert.equal(a.scoreTarget, 1);
    const b = scoreCandidate({ opacity: 1, views: [{ status: "positive", maskCoverage: 1, depthResidual: 1e-4, depthTolerance: 0 }] });
    assert.ok(Math.abs(b.scoreTarget - Math.exp(-1)) < 1e-12);
  });

  test("zero positive evidence is rejected; peer score compares per-peer sums", () => {
    assert.equal(scoreCandidate({ opacity: 1, views: [] }).accept, false);
    const peers = (a: number, b: number) => view("peer", 0, 0, { peerCoverages: [{ objectId: "a", coverage: a }, { objectId: "b", coverage: b }] });
    const strong = scoreCandidate({ opacity: 1, views: [view("positive", 1), peers(0.4, 0.9)] });
    assert.equal(strong.scorePeerMax, 0.9);
    assert.equal(strong.accept, true);
    // Sums are per peer across views, so a consistent peer overtakes the target.
    const owned = scoreCandidate({ opacity: 1, views: [view("positive", 1), peers(0.9, 0), peers(0.9, 0)] });
    assert.ok(Math.abs(owned.scorePeerMax - 1.8) < 1e-12);
    assert.equal(owned.accept, false);
  });

  test("peer rejection attribution follows the shared-view comparison, not maximum aggregate score", () => {
    const votes = {
      opacity: 1,
      views: [
        { ...view("positive", 0.5), view: "front" as LiftView },
        view("peer", 0, 0, { peerCoverages: [
          { objectId: "lower-total-rejector", coverage: 0.6 },
          { objectId: "max-total-nonrejector", coverage: 0.9 },
        ] }),
        { ...view("positive", 1), view: "side" as LiftView },
      ],
    };
    const score = scoreCandidate(votes, { peerViews: new Map([
      ["lower-total-rejector", new Set<LiftView>(["front"])],
      ["max-total-nonrejector", new Set<LiftView>(["side"])],
    ]) });
    assert.equal(score.maxScorePeerId, "max-total-nonrejector");
    assert.deepEqual(score.rejectingPeerIds, ["lower-total-rejector"]);
    assert.equal(score.accept, false);
  });
});

describe("shadow diagnostics in the lifter", () => {
  test("boundary graze: rim Gaussians strongly seen by 2 views but grazing outside the 3rd mask are vetoed, would be rescued, and indices are untouched", async () => {
    const splat = buildSplat();
    const full = observations(splat);
    // Front mask shrunk by one lattice step: rim Gaussians graze outside it while side/top still see them strongly.
    const grazing = full.map((o) => (o.view === "front" ? { ...o, mask: cubeMask(o.snapshot, 0.4) } : o));
    const baseline = (await run(splat, full)).diagnostics;
    const result = await run(splat, grazing, { expandInterior: false });
    const d = result.diagnostics;

    assert.ok(d.rejectedBackgroundCount > 0, "the grazing front view must veto some candidates");
    assert.ok(d.shadowWouldRescueCount > 0, "scorer should rescue vetoed candidates backed by two strong views");
    assert.ok(d.shadowWouldRescueCount <= d.rejectedBackgroundCount + d.rejectedInsufficientVotesCount);
    // Selection stays the unanimous one: shadow counts never leak into the outputs.
    assert.equal(result.indices.length, d.acceptedCount);
    assert.equal(
      d.candidateCount,
      d.acceptedCount + d.rejectedBackgroundCount + d.rejectedPeerCount + d.rejectedScaleCount + d.rejectedFloorCount + d.rejectedInsufficientVotesCount,
    );
    // No peers in this scene, so the shadow accept set is exactly accepted - wouldReject + wouldRescue.
    assert.equal(d.shadowScoredAcceptedCount, d.acceptedCount - d.shadowWouldRejectCount + d.shadowWouldRescueCount);
    // With full masks nothing is vetoed, so nothing can be rescued.
    assert.equal(baseline.rejectedBackgroundCount, 0);
    assert.equal(baseline.shadowWouldRescueCount, 0);
    assert.ok(d.shadowWouldRescueCount > baseline.shadowWouldRescueCount);
  });

  test("clean cube: the scorer never rejects a unanimously accepted Gaussian (0 false rejections of 385)", async () => {
    const d = (await run(buildSplat(), observations(buildSplat()), { expandInterior: false })).diagnostics;
    assert.equal(d.acceptedCount, 385);
    assert.equal(d.shadowWouldRejectCount, 0);
    assert.equal(d.shadowWouldRescueCount, 0);
    assert.equal(d.shadowScoredAcceptedCount, 385);
  });

  test("faint floater: the unanimous rule cannot tell opacity apart, but consensus 'scored' rejects 0.06 floaters and keeps 1.0 ones", async () => {
    const spots: P[] = [[0.52, 0.1, 0.2], [0.3, 0.1, 0.56], [0.1, 0.56, 0.3], [-0.2, 0.52, 0.1], [0.56, -0.2, 0.2]];
    const floaterIndices = spots.map((_, i) => uniqueCube.length + i);
    const lift = async (opacity: number, consensus: "unanimous" | "scored") => {
      const splat = new SplatMesh(
        [...uniqueCube.map((center) => ({ center })), ...spots.map((center) => ({ center, opacity }))],
        0.08,
      );
      splat.updateMatrixWorld(true);
      const result = await run(splat, observations(splat), { consensus, expandInterior: false });
      return { selected: new Set(result.indices), d: result.diagnostics };
    };
    const cleanSplat = buildSplat();
    const clean = new Set((await run(cleanSplat, observations(cleanSplat), { expandInterior: false })).indices);
    assert.equal(clean.size, 385);
    const faintUnanimous = await lift(0.06, "unanimous");
    const faint = await lift(0.06, "scored");
    const opaque = await lift(1, "scored");
    assert.equal(faint.d.candidateCount, 607, "0.06 is above minOpacity (0.05), so the floaters are candidates");

    // Default rule: opacity is ignored, so the faint floaters are accepted; the scorer would reject exactly them.
    for (const i of floaterIndices) assert.ok(faintUnanimous.selected.has(i));
    assert.equal(faintUnanimous.d.shadowWouldRejectCount, floaterIndices.length);

    for (const i of floaterIndices) assert.ok(!faint.selected.has(i), `faint floater ${i} should be rejected`);
    for (const i of clean) assert.ok(faint.selected.has(i), `opaque cube splat ${i} should be kept alongside faint floaters`);
    assert.equal(faint.d.acceptedCount, 385);

    for (const i of floaterIndices) assert.ok(opaque.selected.has(i), `opacity-1 splat ${i} should be kept`);
    for (const i of clean) assert.ok(opaque.selected.has(i));
    assert.equal(opaque.d.acceptedCount, 390);
    assert.equal(opaque.d.shadowWouldRejectCount, 0);
  });

  test("scored consensus: counts partition the candidates and invalid options are rejected", async () => {
    const splat = buildSplat();
    const grazing = observations(splat).map((o) => (o.view === "front" ? { ...o, mask: cubeMask(o.snapshot, 0.4) } : o));
    const d = (await run(splat, grazing, { consensus: "scored", expandInterior: false })).diagnostics;
    assert.equal(
      d.candidateCount,
      d.acceptedCount + d.rejectedBackgroundCount + d.rejectedPeerCount + d.rejectedScaleCount + d.rejectedFloorCount + d.rejectedInsufficientVotesCount,
    );
    assert.equal(d.acceptedCount, d.shadowScoredAcceptedCount);
    await assert.rejects(run(splat, grazing, { consensus: "majority" as never }), TypeError);
    await assert.rejects(run(splat, grazing, { scoredBackgroundPrior: -1 }), RangeError);
  });

  test("boundary graze under consensus 'scored': rescues the 19 edge splats and nothing else, never the wall", async () => {
    const splat = buildSplat();
    const grazing = observations(splat).map((o) => (o.view === "front" ? { ...o, mask: cubeMask(o.snapshot, 0.4) } : o));
    const unanimous = await run(splat, grazing, { expandInterior: false });
    const scored = await run(splat, grazing, { consensus: "scored", expandInterior: false });
    const before = new Set(unanimous.indices);
    const after = new Set(scored.indices);
    assert.equal(unanimous.diagnostics.shadowWouldRescueCount, 19);
    const added = [...after].filter((i) => !before.has(i));
    assert.equal(added.length, 19);
    assert.ok([...before].every((i) => after.has(i)), "scored consensus keeps everything unanimous accepted");
    for (const i of added) assert.ok(i < uniqueCube.length, `rescued splat ${i} must be a cube splat`);
    for (const i of wallIndices) assert.ok(!after.has(i), `wall Gaussian ${i} must stay rejected`);
    assert.equal(scored.diagnostics.shadowWouldRejectCount, 0);
  });
});

describe("sampleMaskInterior", () => {
  const rect = (w: number, h: number, x0: number, y0: number, x1: number, y1: number): DecodedMask => {
    const data = new Uint8Array(w * h);
    for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) data[y * w + x] = 1;
    return { width: w, height: h, data };
  };

  test("samples only foreground, spread across the mask, off its boundary", () => {
    const mask = rect(100, 100, 20, 20, 80, 80);
    const samples = sampleMaskInterior(mask, 20);
    assert.equal(samples.length, 20);
    for (const { u, v } of samples) {
      const x = Math.floor(u * 100), y = Math.floor(v * 100);
      assert.equal(mask.data[y * 100 + x], 1);
      assert.ok(x >= 25 && x <= 74 && y >= 25 && y <= 74, `sample (${x},${y}) is too close to the edge`);
    }
    const us = samples.map((s) => s.u);
    assert.ok(Math.max(...us) - Math.min(...us) > 0.4); // covers the extent, not just the centre
  });

  test("an empty mask yields no samples; a tiny mask yields what it has", () => {
    assert.deepEqual(sampleMaskInterior(rect(10, 10, 0, 0, 0, 0), 5), []);
    assert.ok(sampleMaskInterior(rect(10, 10, 4, 4, 6, 6), 20).length <= 4);
  });
});

test("round table silhouettes reduce chair and corner bleed and tighten the upright OBB", async () => {
  const radius = 0.6;
  const tabletop: P[] = [];
  for (let ix = -7; ix <= 7; ix++) for (let iz = -7; iz <= 7; iz++) {
    const x = ix * 0.08, z = iz * 0.08;
    if (Math.hypot(x, z) <= radius) tabletop.push([x, 0, z]);
  }
  const chairs: P[] = [];
  const corners: P[] = [];
  for (const sign of [-1, 1]) {
    for (const x of [0.49, 0.56, 0.63]) for (const z of [0.49, 0.56, 0.63]) {
      chairs.push([sign * x, 0, sign * z], [sign * (x - 0.03), -0.22, sign * (z - 0.03)]);
      corners.push([sign * x, 0, -sign * z]);
    }
  }
  const splat = new SplatMesh([...tabletop, ...chairs, ...corners].map((center) => ({ center })), 0.036);
  const poses: Array<[ViewObservation["view"], P]> = [
    ["front", [0, 0.85, 3]], ["side", [3, 0.85, 0]], ["top", [0, 3, 0]],
  ];
  const views = poses.map(([view, position]): ViewObservation => {
    const snapshot = capture(position, splat);
    const rim = Array.from({ length: 96 }, (_, i) => {
      const angle = i * 2 * Math.PI / 96;
      return projectSnapshotPoint(snapshot, { x: radius * Math.cos(angle), y: 0, z: radius * Math.sin(angle) }, GEN).normalized!;
    });
    const us = rim.map(({ u }) => u), vs = rim.map(({ v }) => v);
    const data = new Uint8Array(W * H);
    for (let y = 0; y < H; y++) {
      const v = (y + 0.5) / H;
      const crossings = rim.flatMap((a, i) => {
        const b = rim[(i + 1) % rim.length];
        return (a.v > v) !== (b.v > v) ? [a.u + (b.u - a.u) * (v - a.v) / (b.v - a.v)] : [];
      });
      if (crossings.length === 2) {
        const left = Math.ceil(Math.min(...crossings) * W - 0.5);
        const right = Math.ceil(Math.max(...crossings) * W - 0.5);
        data.fill(1, y * W + left, y * W + right);
      }
    }
    // Both passes receive the same rectangular detector bounds.
    const pad = 0.03;
    const bboxNormalized = [Math.min(...vs) - pad, Math.min(...us) - pad, Math.max(...vs) + pad, Math.max(...us) + pad] as const;
    return { view, snapshot, visible: true, bboxNormalized, mask: { width: W, height: H, data } };
  });

  const boxes = await run(splat, views.map((view) => ({ ...view, mask: null })));
  const silhouettes = await run(splat, views);
  const chairBleed = (indices: Uint32Array) => indices.filter((i) => i >= tabletop.length && i < tabletop.length + chairs.length).length;
  const cornerBleed = (indices: Uint32Array) => indices.filter((i) => i >= tabletop.length + chairs.length).length;
  assert.ok(chairBleed(silhouettes.indices) < chairBleed(boxes.indices), "silhouettes should keep fewer chair splats");
  assert.ok(cornerBleed(silhouettes.indices) < cornerBleed(boxes.indices), "silhouettes should keep fewer corner splats");
  assert.ok(silhouettes.indices.filter((i) => i < tabletop.length).length >= tabletop.length * 0.9);
  assert.ok(boxes.obb && silhouettes.obb);
  assert.equal(silhouettes.obb.method, "upright");
  const horizontalArea = ({ x, z }: THREE.Vector3) => x * z;
  assert.ok(horizontalArea(silhouettes.obb.obb.size) < horizontalArea(boxes.obb.obb.size));
});

describe("resting cushion: enclosing container peers and back-shell expansion", () => {
  const r1 = (value: number) => Math.round(value * 100) / 100;
  const solidBox = (min: P, max: P, step = 0.05): P[] => {
    const points: P[] = [];
    for (let x = min[0]; x <= max[0] + 1e-6; x += step) for (let y = min[1]; y <= max[1] + 1e-6; y += step) {
      for (let z = min[2]; z <= max[2] + 1e-6; z += step) points.push([r1(x), r1(y), r1(z)]);
    }
    return points;
  };
  const PILLOW_MIN: P = [-0.2, -0.1, -0.15];
  const PILLOW_MAX: P = [0.2, 0.1, 0.15];
  const WHITE: [number, number, number] = [0.9, 0.9, 0.9];
  const BROWN: [number, number, number] = [0.35, 0.2, 0.1];
  const SOFA: [number, number, number] = [0.2, 0.25, 0.4];
  const up: P = [0, 1, 0];
  // Front/side/top views all look at the cushion from one (front-right-top) hemisphere.
  const poses: Array<[LiftView, P, P | undefined]> = [
    ["front", [0, 1.2, 2.6], up], ["side", [2.6, 1.2, 0], up], ["top", [0, 3, 0], undefined],
  ];

  function scene() {
    const pillow = solidBox(PILLOW_MIN, PILLOW_MAX);
    const brown = solidBox([0.25, -0.1, 0.2], [0.65, 0.1, 0.5]); // front-right neighbour whose silhouette overlaps the target's rim in every view
    // Sofa: seat slab under both cushions and a back slab behind them.
    const seat = solidBox([-1, -0.2, -0.45], [1, -0.15, 0.4]);
    const back = solidBox([-1, -0.15, -0.5], [1, 0.45, -0.45]);
    const sofa = [...seat, ...back];
    const gaussians = [
      ...pillow.map((center) => ({ center, color: WHITE })),
      ...brown.map((center) => ({ center, color: BROWN })),
      ...sofa.map((center) => ({ center, color: SOFA })),
    ];
    const splat = new SplatMesh(gaussians, 0.06);
    splat.updateMatrixWorld(true);
    const pad = 0.06; // masks cover the whole object, splat radius included
    const views = poses.map(([view, position, upVector]): ViewObservation => {
      const snapshot = capture(position, splat, GEN, upVector);
      return {
        view, snapshot, visible: true,
        mask: projectedBoundsMask(snapshot, [PILLOW_MIN[0] - pad, PILLOW_MIN[1] - pad, PILLOW_MIN[2] - pad], [PILLOW_MAX[0] + pad, PILLOW_MAX[1] + pad, PILLOW_MAX[2] + pad]),
      };
    });
    const peers = (spec: Array<[string, P, P]>): PeerViewObservation[] =>
      views.flatMap(({ view, snapshot }) => spec.map(([objectId, min, max]): PeerViewObservation =>
        ({ objectId, view, snapshot, visible: true, mask: projectedBoundsMask(snapshot, min, max) })));
    return { splat, pillow, brown, sofa, views, peers };
  }

  test("a large enclosing sofa peer is skipped as a container while the adjacent brown pillow still carves its boundary", async () => {
    const { splat, pillow, brown, sofa, views, peers } = scene();
    const peerObjects = peers([
      ["sofa", [-1.06, -0.26, -0.56], [1.06, 0.51, 0.46]],
      ["brown pillow", [0.19, -0.16, 0.14], [0.71, 0.16, 0.56]],
    ]);
    const result = await liftMultiViewGaussians({ splat: splat as never, worldGeneration: GEN, views, peerObjects, options: { raysPerView: 120 } });
    const selected = new Set(result.indices);

    assert.deepEqual(result.diagnostics.containerPeerIds, ["sofa"], "only the enclosing sofa is a container");
    assert.deepEqual(result.diagnostics.duplicatePeerIds, []);

    const pillowSplats = pillow.map((_, i) => i);
    const kept = pillowSplats.filter((i) => selected.has(i)).length;
    assert.ok(kept >= pillow.length * 0.7, `pillow recall ${kept}/${pillow.length}`);
    // The pillow's back and bottom shells survive the sofa's co-surface seams.
    const bottomBack = pillow.map((p, i) => ({ p, i })).filter(({ p }) => p[1] <= -0.05 || p[2] <= -0.1);
    const bottomBackKept = bottomBack.filter(({ i }) => selected.has(i)).length;
    assert.ok(bottomBackKept >= bottomBack.length * 0.7, `back/bottom recall ${bottomBackKept}/${bottomBack.length}`);

    // The adjacent sibling stays an active peer: none of its splats are lifted.
    brown.forEach((_, i) => assert.ok(!selected.has(pillow.length + i), `brown pillow splat ${i} must stay with its own object`));
    // Nor is the sofa dragged along (colour veto keeps the seat/back slabs out of the expansion).
    const sofaStart = pillow.length + brown.length;
    const sofaTaken = sofa.filter((_, i) => selected.has(sofaStart + i)).length;
    assert.ok(sofaTaken <= sofa.length * 0.02, `sofa splats lifted: ${sofaTaken}/${sofa.length}`);
  });

  test("a thick cushion seen from one hemisphere keeps its back/bottom half instead of collapsing to a wafer", async () => {
    const { splat, pillow, views } = scene();
    const lift = (expandInterior: boolean) => liftMultiViewGaussians({ splat: splat as never, worldGeneration: GEN, views, options: { raysPerView: 120, expandInterior } });
    const wafer = await lift(false);
    const full = await lift(true);
    const extent = (indices: Uint32Array) => {
      const picked = [...indices].filter((i) => i < pillow.length).map((i) => pillow[i]);
      return {
        count: picked.length,
        minY: Math.min(...picked.map((p) => p[1])),
        minZ: Math.min(...picked.map((p) => p[2])),
        minX: Math.min(...picked.map((p) => p[0])),
      };
    };
    const before = extent(wafer.indices);
    const after = extent(full.indices);
    assert.equal(wafer.diagnostics.expandedCount, 0);
    assert.ok(full.diagnostics.expandedCount > 0, "the hidden shell is admitted by the local expansion");
    assert.ok(after.count > before.count);
    assert.ok(after.count >= pillow.length * 0.9, `recall ${after.count}/${pillow.length}`);
    // Full thickness retained on every axis the cameras only see the near side of.
    assert.ok(after.minY <= PILLOW_MIN[1] + 0.05, `bottom reached: minY=${after.minY}`);
    assert.ok(after.minZ <= PILLOW_MIN[2] + 0.05, `back reached: minZ=${after.minZ}`);
    assert.ok(after.minX <= PILLOW_MIN[0] + 0.05, `far side reached: minX=${after.minX}`);
    // Invariants: indices stay ascending/unique and the diagnostics still partition the candidates.
    assert.deepEqual([...full.indices], [...new Set(full.indices)].sort((a, b) => a - b));
    const d = full.diagnostics;
    assert.equal(d.candidateCount, d.acceptedCount + d.rejectedBackgroundCount + d.rejectedPeerCount + d.rejectedScaleCount + d.rejectedFloorCount + d.rejectedInsufficientVotesCount);
  });

  test("houndstooth pillow: a right lobe under the brown pillow's 2D box is recovered by colour while the brown splats stay out", async () => {
    const BLACK: [number, number, number] = [0.05, 0.05, 0.05];
    const step = 0.05;
    // Black/white checker lattice: every splat is far (> 0.15) from the brown pillow's colour.
    const houndstooth = solidBox(PILLOW_MIN, PILLOW_MAX).map((center) => {
      const parity = (Math.round((center[0] - PILLOW_MIN[0]) / step) + Math.round((center[1] - PILLOW_MIN[1]) / step) + Math.round((center[2] - PILLOW_MIN[2]) / step)) % 2;
      return { center, color: parity === 0 ? WHITE : BLACK };
    });
    const brown = solidBox([0.25, -0.1, 0.2], [0.65, 0.1, 0.5]);
    const splat = new SplatMesh([
      ...houndstooth,
      ...brown.map((center) => ({ center, color: BROWN })),
    ], 0.06);
    splat.updateMatrixWorld(true);
    const pad = 0.06;
    const views = poses.map(([view, position, upVector]): ViewObservation => {
      const snapshot = capture(position, splat, GEN, upVector);
      return {
        view, snapshot, visible: true,
        mask: projectedBoundsMask(snapshot, [PILLOW_MIN[0] - pad, PILLOW_MIN[1] - pad, PILLOW_MIN[2] - pad], [PILLOW_MAX[0] + pad, PILLOW_MAX[1] + pad, PILLOW_MAX[2] + pad]),
      };
    });
    // The brown pillow's detection box reaches x = 0.07, i.e. over the pillow's right ~35%.
    const peerSpec: Array<[string, P, P]> = [
      ["brown pillow", [0.07, -0.16, 0.14], [0.71, 0.16, 0.56]],
    ];
    const peerObjects = views.flatMap(({ view, snapshot }) => peerSpec.map(([objectId, min, max]): PeerViewObservation =>
      ({ objectId, view, snapshot, visible: true, mask: projectedBoundsMask(snapshot, min, max) })));
    const baseline = await liftMultiViewGaussians({ splat: splat as never, worldGeneration: GEN, views, peerObjects, options: { raysPerView: 120 } });
    const result = await liftMultiViewGaussians({
      splat: splat as never, worldGeneration: GEN, views, peerObjects,
      options: { raysPerView: 120, diagnosticSplatIds: [0, houndstooth.length - 1, houndstooth.length] },
    });
    assert.deepEqual([...result.indices], [...baseline.indices]);
    assert.deepEqual(result.obb, baseline.obb);
    // This scene's peer votes all come through the under-hang envelope, which has no peer surface probe:
    // the peer residual must be null (not a synthetic 0) while the target residual stays measured.
    const peerTrace = (await liftMultiViewGaussians({
      splat: splat as never, worldGeneration: GEN, views, peerObjects,
      options: { raysPerView: 120, diagnosticSplatIds: houndstooth.map((_, i) => i) },
    })).diagnostics.splatTraces!;
    const peerVotes = peerTrace.flatMap((t) => t.stageB?.views ?? []).filter((v) => v.status === "peer");
    assert.ok(peerVotes.length > 0, "scene must produce peer votes");
    for (const v of peerVotes) {
      assert.equal(v.peerDepthResidual, null);
      assert.ok(v.targetDepthResidual === null || Number.isFinite(v.targetDepthResidual));
    }
    for (const v of peerTrace.flatMap((t) => t.stageB?.views ?? []).filter((x) => x.status !== "peer")) assert.equal(v.peerDepthResidual, null);
    assert.deepEqual(result.diagnostics.splatTraces!.map((trace) => trace.finalMember),
      [0, houndstooth.length - 1, houndstooth.length].map((id) => baseline.indices.includes(id)));
    const selected = new Set(result.indices);

    const rightLobe = houndstooth.map((g, i) => ({ g, i })).filter(({ g }) => g.center[0] >= 0.07);
    assert.ok(rightLobe.length > 0);
    const lobeKept = rightLobe.filter(({ i }) => selected.has(i)).length;
    assert.ok(lobeKept >= rightLobe.length * 0.9, `right lobe recall ${lobeKept}/${rightLobe.length}`);
    const kept = houndstooth.filter((_, i) => selected.has(i)).length;
    assert.ok(kept >= houndstooth.length * 0.9, `pillow recall ${kept}/${houndstooth.length}`);

    assert.ok(result.diagnostics.colorRescuedCount > 0, "the colour guard returned peer-claimed splats to the target");
    const brownLeaked = brown.filter((_, i) => selected.has(houndstooth.length + i)).length;
    assert.equal(brownLeaked, 0, "no brown pillow splat may leak into the houndstooth pillow");
  });

  test("small compact objects keep their own body Gaussians: the scale fence is floored at 0.15", async () => {
    const points = solidBox([-0.1, -0.05, -0.1], [0.1, 0.05, 0.1], 0.05);
    const splat = new SplatMesh(points.map((center, i) => ({ center, ...(i === 0 ? { scales: [0.14, 0.14, 0.14] as [number, number, number] } : {}) })), 0.03);
    splat.updateMatrixWorld(true);
    const views = poses.map(([view, position, upVector]): ViewObservation => {
      const snapshot = capture(position, splat, GEN, upVector);
      return { view, snapshot, visible: true, mask: projectedBoundsMask(snapshot, [-0.16, -0.11, -0.16], [0.16, 0.11, 0.16]) };
    });
    const result = await liftMultiViewGaussians({ splat: splat as never, worldGeneration: GEN, views, options: { raysPerView: 60, expandInterior: false } });
    assert.equal(result.diagnostics.rejectedScaleCount, 0, "a 0.14 primitive on a ~0.2 m object is its own body, not an outlier");
  });
});
