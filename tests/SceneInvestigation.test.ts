import "./helpers/registerTsLoader.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { Color, Object3D, Quaternion, Vector3 } from "three";
import type { FakeGaussian } from "./helpers/fakeSpark.ts";

const { SplatMesh } = await import("./helpers/fakeSpark.ts");
const { GaussianObjectHighlighter } = await import("../src/utils/gaussianObjectHighlighter.ts");
const { OBB } = await import("../src/utils/obb.ts");
const { inspectGaussianMembership, sampleGaussianCandidates } = await import("../src/diagnostics/sceneInvestigation.ts");

test("compares the whole CPU mask with committed membership and reports all representative claims", async () => {
  const splat = new SplatMesh(Array.from({ length: 16 }, () => ({ center: [0, 0, 0] })));
  const owner = await GaussianObjectHighlighter.create(splat as never);
  const target = (await owner.selectIndices("multi-view:target", [1, 2, 3]))!.labelId;
  const firstPeer = (await owner.selectIndices("multi-view:first-peer", [2]))!.labelId;
  const secondPeer = (await owner.selectIndices("multi-view:second-peer", [2]))!.labelId;
  // Model a divergence between the highlighter's committed indices and the CPU mask.
  owner.mask.replaceLabelPreservingOwnership(target, [1, 2, 15]);
  const allIds = Array.from({ length: splat.numSplats }, (_, i) => i);
  const beforeLabels = owner.getLabelsForIndices(allIds);
  const beforeClaims = allIds.map((i) => owner.mask.getClaimingLabels(i));
  const beforeUploads = owner.mask.uploadSubmissions;

  const report = inspectGaussianMembership(owner, "target", { includeIds: true });
  assert.equal(report.status, "available");
  assert.equal(report.targetLabelId, target);
  assert.equal(report.membershipSource, "current-committed-exact-indices");
  assert.deepEqual(report.counts, {
    committedMembership: 3,
    effectiveOwnership: 2,
    correctlyOwnedMembers: 1,
    missingOwnership: 2,
    additionalOwnership: 1,
    unassignedMembers: 1,
    otherOwnedMembers: 1,
  });
  assert.deepEqual(report.ids, {
    committed: Uint32Array.of(1, 2, 3),
    effective: Uint32Array.of(1, 15),
    missing: Uint32Array.of(2, 3),
    additional: Uint32Array.of(15),
  });
  assert.deepEqual(report.samples.otherOwnedMembers, [{
    splatId: 2, effectiveCpuLabelId: secondPeer, effectiveObjectId: "multi-view:second-peer",
    claimingLabelIds: [target, firstPeer, secondPeer],
  }]);
  assert.deepEqual(report.samples.unassignedMembers.map((entry) => [entry.splatId, entry.claimingLabelIds]), [[3, []]]);
  assert.deepEqual(report.samples.additionalOwnership.map((entry) => [entry.splatId, entry.claimingLabelIds]), [[15, [target]]]);
  report.ids!.committed[0] = 0;
  assert.deepEqual(owner.getIndexSelection("multi-view:target")!.selectedIds, Uint32Array.of(1, 2, 3));
  assert.deepEqual(owner.getLabelsForIndices(allIds), beforeLabels);
  assert.deepEqual(allIds.map((i) => owner.mask.getClaimingLabels(i)), beforeClaims);
  assert.equal(owner.mask.uploadSubmissions, beforeUploads);
});

test("default ownership output caps samples and requires an established commit and label", async () => {
  const splat = new SplatMesh(Array.from({ length: 24 }, () => ({ center: [0, 0, 0] })));
  const owner = await GaussianObjectHighlighter.create(splat as never);
  const ids = Array.from({ length: 24 }, (_, i) => i);
  const target = (await owner.selectIndices("multi-view:target", ids))!.labelId;
  await owner.selectIndices("multi-view:peer", ids);
  const report = inspectGaussianMembership(owner, "target");
  assert.equal(report.status, "available");
  assert.equal(report.counts.otherOwnedMembers, 24);
  assert.equal(report.samples.otherOwnedMembers.length, 8);
  assert.ok(!Object.hasOwn(report, "ids"));

  assert.deepEqual(inspectGaussianMembership({
    mask: owner.mask,
    getIndexSelection: owner.getIndexSelection.bind(owner),
    getLabelsForIndices: owner.getLabelsForIndices.bind(owner),
    getLabelForObject: () => undefined,
  }, "target"), { status: "unavailable", objectId: "target", reason: "no-verified-target-label" });
  await owner.clear(target);
  assert.deepEqual(inspectGaussianMembership(owner, "target"), {
    status: "unavailable", objectId: "target", reason: "no-committed-exact-index-selection",
  });
});

test("candidate overlap uses decoded extent, world coordinates, margin, storage IDs and current membership", async () => {
  const splat = new SplatMesh([
    { center: [20, 0, 0] },
    { center: [0, 0, 0], scales: [0, 0, 0] },
    { center: [0.825, 0, 0], scales: [0.1, 0.002, 0.004], opacity: 0, color: [0.2, 0.4, 0.6] },
    { center: [0.825, 0, 0], scales: [0.001, 0.001, 0.001] },
  ]);
  const parent = new Object3D();
  parent.position.set(5, 6, 7);
  parent.rotateZ(Math.PI / 2);
  parent.scale.set(2, 1, 1);
  parent.add(splat);
  splat.position.set(0, 1, 0);
  const owner = await GaussianObjectHighlighter.create(splat as never);
  const target = (await owner.selectIndices("multi-view:target", [1]))!.labelId;
  const peer = (await owner.selectIndices("multi-view:peer", [2]))!.labelId;
  const obb = new OBB({
    position: new Vector3(4, 6, 7),
    quaternion: new Quaternion().setFromAxisAngle(new Vector3(0, 0, 1), Math.PI / 2),
    size: new Vector3(2, 0.2, 0.2),
  });
  const sample = (mode: "selected" | "unselected", margin = 0, extentMultiplier = 3) =>
    sampleGaussianCandidates(splat as never, owner, "target", obb, { mode, margin, extentMultiplier });
  const beforeUploads = owner.mask.uploadSubmissions;
  const missing = sample("unselected", 0.1);
  assert.equal(missing.status, "available");
  assert.equal(missing.candidatePoolCount, 1);
  assert.equal(missing.sampledCount, 1);
  const [candidate] = missing.candidates;
  assert.ok(new Vector3(...candidate.centerWorld).distanceTo(new Vector3(4, 7.65, 7)) < 1e-12);
  assert.ok(Math.abs(candidate.extentWorld - 0.6) < 1e-12);
  assert.equal(candidate.splatId, 2);
  assert.equal(candidate.selected, false);
  assert.equal(candidate.effectiveCpuLabelId, peer);
  assert.equal(candidate.opacity, 0);
  assert.deepEqual(candidate.color, [0.2, 0.4, 0.6]);

  for (const result of [sample("unselected"), sample("unselected", 0.1, 2)]) {
    assert.equal(result.status, "available");
    assert.equal(result.candidatePoolCount, 0);
  }
  const selected = sample("selected", 0.1);
  assert.equal(selected.status, "available");
  assert.deepEqual(selected.candidates.map(({ splatId, effectiveCpuLabelId, selected }) =>
    [splatId, effectiveCpuLabelId, selected]), [[1, target, true]]);
  assert.equal(owner.mask.uploadSubmissions, beforeUploads);
});

test("the sampler caps output, retains spatial diversity and reproduces storage IDs in reverse traversal", async () => {
  const gaussians: FakeGaussian[] = Array.from({ length: 400 }, (_, id) => ({
    center: [id & 1 ? -0.5 : 0.5, id & 2 ? -0.5 : 0.5, id & 4 ? -0.5 : 0.5],
    opacity: id / 400,
  }));
  const splat = new SplatMesh(gaussians);
  const owner = await GaussianObjectHighlighter.create(splat as never);
  await owner.selectIndices("multi-view:target", [111]);
  const region = new OBB({ size: new Vector3(2, 2, 2) });
  const sample = () => sampleGaussianCandidates(splat as never, owner, "target", region, { mode: "unselected" });
  const first = sample();
  assert.equal(first.status, "available");
  assert.equal(first.candidatePoolCount, 399);
  assert.equal(first.sampledCount, 32);
  assert.equal(first.candidates.length, 32);
  assert.equal(new Set(first.candidates.map((entry) => entry.splatId)).size, 32);
  assert.equal(new Set(first.candidates.map((entry) => entry.centerWorld.join(","))).size, 8);
  for (const candidate of first.candidates) {
    assert.notEqual(candidate.splatId, 111);
    assert.deepEqual(candidate.centerWorld, gaussians[candidate.splatId].center);
    assert.equal(candidate.opacity, gaussians[candidate.splatId].opacity);
  }

  splat.forEachSplat = (callback) => {
    const center = new Vector3();
    const scale = new Vector3(splat.radius, splat.radius, splat.radius);
    const orientation = new Quaternion();
    const color = new Color(0);
    for (let id = gaussians.length - 1; id >= 0; id--) {
      callback(id, center.set(...gaussians[id].center), scale, orientation, gaussians[id].opacity!, color);
    }
  };
  assert.deepEqual(sample(), first);
});
