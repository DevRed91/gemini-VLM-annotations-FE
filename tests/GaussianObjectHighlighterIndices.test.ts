import "./helpers/registerTsLoader.mjs";
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import * as THREE from "three";

// Loaded dynamically so the TS/spark loader hooks above are active.
const { GaussianObjectHighlighter } = await import("../src/utils/gaussianObjectHighlighter.ts");
const { OBB } = await import("../src/utils/obb.ts");
const { SplatMesh } = (await import("./helpers/fakeSpark.ts")) as typeof import("./helpers/fakeSpark.ts");

const makeSplat = (n = 20) =>
  new SplatMesh(Array.from({ length: n }, (_, i) => ({ center: [i * 0.1, 0, 0] as [number, number, number] })));
const make = async (n = 20) => {
  const splat = makeSplat(n);
  const highlighter = await GaussianObjectHighlighter.create(splat as never);
  return { splat, highlighter };
};
const ids = (a: Uint32Array) => Array.from(a);
function assertLabelMatrix(highlighter: { mask: { transformTexture: THREE.DataTexture } }, label: number, matrix: THREE.Matrix4) {
  const data = highlighter.mask.transformTexture.image.data as Float32Array;
  for (let column = 0; column < 4; column++) for (let component = 0; component < 4; component++) {
    assert.ok(Math.abs(data[(column * 256 + label) * 4 + component] - matrix.elements[column * 4 + component]) < 1e-6);
  }
}

describe("GaussianObjectHighlighter.selectIndices", () => {
  test("highlight toggle preserves membership, tint, transforms and other labels", async () => {
    const { highlighter } = await make();
    const a = (await highlighter.selectIndices("chair", [1, 2], { tinted: false }))!;
    const b = (await highlighter.selectIndices("table", [3]))!;
    const delta = new THREE.Matrix4().makeTranslation(1, 2, 3);
    highlighter.setTransform("chair", delta);
    const uploads = highlighter.mask.uploadSubmissions;
    assert.equal(highlighter.setHighlightVisible("chair", false), true);
    assert.equal(highlighter.isHighlightVisible("chair"), false);
    assert.equal(highlighter.isHighlightVisible("table"), true);
    assert.equal(highlighter.mask.isLabelTinted(b.labelId), true);
    assert.equal(highlighter.setHighlightVisible("table", false), true);
    assert.equal(highlighter.mask.isLabelTinted(b.labelId), true);
    assert.equal(highlighter.setHighlightVisible("table", true), true);
    assert.equal(highlighter.mask.isLabelTinted(b.labelId), true);
    assert.equal(highlighter.mask.getLabelAt(2), a.labelId);
    assert.equal(highlighter.mask.getLabelAt(3), b.labelId);
    assert.equal(highlighter.mask.isLabelTinted(a.labelId), false);
    assert.deepEqual(highlighter.getTransform("chair")!.elements, delta.elements);
    assert.equal(highlighter.mask.uploadSubmissions, uploads);
    const palette = highlighter.mask.paletteTexture.image.data as Uint8Array;
    assert.equal(palette[(256 + a.labelId) * 4], 0);
    assert.equal(highlighter.setHighlightVisible("chair", true), true);
    assert.equal(palette[(256 + a.labelId) * 4], 255);
    assert.equal(highlighter.setHighlightVisible("missing", false), false);
    highlighter.setHighlightVisible("chair", false);
    await highlighter.clear(a.labelId);
    await highlighter.selectIndices("chair", [4]);
    assert.equal(highlighter.isHighlightVisible("chair"), true);
    highlighter.dispose();
  });

  test("writes exact indices, deduplicated and sorted, and reports what it dropped", async () => {
    const { highlighter } = await make();
    const result = await highlighter.selectIndices("sofa", [7, 3, 3, 5, 99, -1, 2.5, 7]);
    assert.ok(result);
    assert.equal(result.mode, "indices");
    assert.equal(result.acceptedCount, 3);
    assert.equal(result.invalidCount, 3); // 99, -1, 2.5
    assert.equal(result.duplicateCount, 2);
    assert.deepEqual(ids(highlighter.mask.getSelectedIds(result.labelId)), [3, 5, 7]);
    assert.deepEqual(ids(highlighter.getIndexSelection("sofa")!.selectedIds), [3, 5, 7]);
    assert.equal(highlighter.mask.getLabelAt(5), result.labelId);
    assert.equal(highlighter.mask.getLabelAt(4), 0);
  });

  test("accepts a Uint32Array and does not alias the caller's buffer", async () => {
    const { highlighter } = await make();
    const input = Uint32Array.from([4, 1]);
    const pending = highlighter.selectIndices("a", input);
    input[0] = 9; // mutate after the call, before the queue runs
    const result = await pending;
    assert.deepEqual(ids(highlighter.mask.getSelectedIds(result!.labelId)), [1, 4]);
  });

  test("same objectId keeps its label and replaces membership; new ids get new labels", async () => {
    const { highlighter } = await make();
    const a1 = (await highlighter.selectIndices("a", [1, 2]))!;
    const b = (await highlighter.selectIndices("b", [10]))!;
    const a2 = (await highlighter.selectIndices("a", [3]))!;
    assert.equal(a1.labelId, a2.labelId);
    assert.notEqual(a1.labelId, b.labelId);
    assert.deepEqual(ids(highlighter.mask.getSelectedIds(a1.labelId)), [3]);
    assert.equal(highlighter.mask.getLabelAt(1), 0);
    assert.equal(highlighter.getLabelForObject("a"), a1.labelId);
  });

  test("a guarded replacement preserves membership, pose and peer precedence until commit", async () => {
    const { highlighter } = await make();
    const old = (await highlighter.selectIndices("chair", [1, 2]))!;
    const peer = (await highlighter.selectIndices("peer", [2]))!;
    const moved = new THREE.Matrix4().makeTranslation(1, 0, 0);
    highlighter.setTransform("chair", moved);
    const uploads = highlighter.mask.uploadSubmissions;
    let current = true;
    const pending = highlighter.selectIndices("chair", [4], { resetTransform: true, beforeCommit: () => current });
    current = false;
    assert.equal(await pending, null);
    assert.equal(await highlighter.selectIndices("chair", [100], {
      resetTransform: true,
      beforeCommit: () => assert.fail("no valid indices"),
    }), null);
    await assert.rejects(highlighter.selectIndices("chair", [4], {
      resetTransform: true,
      beforeCommit: () => { throw new Error("placement failed"); },
    }), /placement failed/);
    assert.deepEqual(ids(highlighter.getIndexSelection("chair")!.selectedIds), [1, 2]);
    assert.deepEqual(highlighter.getTransform("chair")!.elements, moved.elements);
    assert.equal(highlighter.mask.getLabelAt(2), peer.labelId);
    assert.equal(highlighter.mask.uploadSubmissions, uploads);
    const replaced = await highlighter.selectIndices("chair", [4], {
      resetTransform: true,
      beforeCommit: (label, indices) => {
        assert.equal(label, old.labelId);
        assert.deepEqual(ids(indices), [4]);
        return true;
      },
    });
    assert.equal(replaced?.labelId, old.labelId);
    assert.deepEqual(ids(highlighter.getIndexSelection("chair")!.selectedIds), [4]);
    assert.deepEqual(highlighter.getTransform("chair")!.elements, new THREE.Matrix4().elements);
    assert.equal(highlighter.mask.getLabelAt(2), peer.labelId);
  });

  test("overlap: the most recent selection wins, and clearing it restores the other", async () => {
    const { highlighter } = await make();
    const a = (await highlighter.selectIndices("a", [1, 2, 3]))!;
    const b = (await highlighter.selectIndices("b", [3, 4]))!;
    assert.equal(highlighter.mask.getLabelAt(3), b.labelId);
    assert.equal(highlighter.mask.getLabelAt(2), a.labelId);
    await highlighter.clear(b.labelId);
    assert.equal(highlighter.mask.getLabelAt(3), a.labelId);
    assert.equal(highlighter.mask.getLabelAt(4), 0);
  });

  test("read-only label inspection reports CPU ownership, preserves duplicates, and rejects invalid indices", async () => {
    const { highlighter } = await make();
    const beforeUploads = highlighter.mask.uploadSubmissions;
    const a = (await highlighter.selectIndices("a", [1, 2, 3]))!;
    const b = (await highlighter.selectIndices("b", [3, 4]))!;
    const afterUploads = highlighter.mask.uploadSubmissions;
    const records = highlighter.getLabelsForIndices([1, 3, 3, 4, 5]);
    assert.deepEqual(records, [
      { splatId: 1, labelId: a.labelId, objectId: "a" },
      { splatId: 3, labelId: b.labelId, objectId: "b" },
      { splatId: 3, labelId: b.labelId, objectId: "b" },
      { splatId: 4, labelId: b.labelId, objectId: "b" },
      { splatId: 5, labelId: 0, objectId: null },
    ]);
    records[0].labelId = 255;
    assert.equal(highlighter.mask.getLabelAt(1), a.labelId);
    assert.equal(highlighter.mask.uploadSubmissions, afterUploads);
    assert.ok(afterUploads > beforeUploads);
    await highlighter.clear(b.labelId);
    assert.deepEqual(highlighter.getLabelsForIndices([3, 4]), [
      { splatId: 3, labelId: a.labelId, objectId: "a" },
      { splatId: 4, labelId: 0, objectId: null },
    ]);
    assert.throws(() => highlighter.getLabelsForIndices([20]), RangeError);
  });

  test("guarded edit sees hidden peer claims and preserves the winner of retained shared indices", async () => {
    const { highlighter } = await make();
    const a = (await highlighter.selectIndices("sofa", [1, 2]))!;
    const b = (await highlighter.selectIndices("pillows", [2, 3]))!;
    assert.equal(highlighter.mask.getLabelAt(2), b.labelId, "the newer peer is the visible winner");
    assert.deepEqual(highlighter.mask.getClaimingLabels(2), [a.labelId, b.labelId], "both hidden and visible claims are reported");

    const conflicts = await highlighter.updateIndicesPreservingOwnership(
      "sofa", Uint32Array.from([1, 2, 4]), Uint32Array.from([1, 2]), Uint32Array.from([4]),
    );
    assert.equal(conflicts?.status, "committed", "unclaimed new membership commits");
    assert.equal(highlighter.mask.getLabelAt(2), b.labelId, "retained shared ownership priority stays unchanged");

    // A newly committed peer claim between preview and Apply must reject the edit atomically.
    const laterPeer = (await highlighter.selectIndices("lamp", [5]))!;
    const conflict = await highlighter.updateIndicesPreservingOwnership(
      "sofa", Uint32Array.from([1, 2, 4, 5]), Uint32Array.from([1, 2, 4]), Uint32Array.from([5]),
    );
    assert.equal(conflict?.status, "peer-claimed");
    assert.deepEqual(Array.from(highlighter.getIndexSelection("sofa")!.selectedIds), [1, 2, 4]);
    assert.equal(highlighter.mask.getLabelAt(5), laterPeer.labelId);

    const deltaA = new THREE.Matrix4().makeTranslation(1, 0, 0);
    const deltaB = new THREE.Matrix4().makeTranslation(0, 2, 0);
    highlighter.setTransform("sofa", deltaA);
    highlighter.setTransform("pillows", deltaB);
    assert.equal(highlighter.mask.getLabelAt(1), a.labelId, "sofa-exclusive splat follows the sofa transform");
    assert.equal(highlighter.mask.getLabelAt(2), b.labelId, "shared splat follows the preserved peer winner");
    assert.equal(highlighter.mask.getLabelAt(3), b.labelId, "pillow-exclusive splat follows the peer transform");
    assert.equal(highlighter.mask.getLabelAt(4), a.labelId, "approved addition follows the sofa transform");
    assertLabelMatrix(highlighter, a.labelId, deltaA);
    assertLabelMatrix(highlighter, b.labelId, deltaB);
    highlighter.dispose();
  });

  test("guarded subtract rejects an empty complete membership and returns a detached transform snapshot", async () => {
    const { highlighter } = await make();
    const selected = await highlighter.selectIndices("bin", [1, 2], { tinted: false });
    assert.ok(selected);
    const matrix = new THREE.Matrix4().compose(
      new THREE.Vector3(1, 2, 3), new THREE.Quaternion().setFromEuler(new THREE.Euler(0.1, 0.4, 0.2)),
      new THREE.Vector3(1, 1, 1),
    );
    highlighter.setTransform("bin", matrix);
    const snapshot = highlighter.getTransform("bin")!;
    snapshot.identity();
    highlighter.getTransform("bin")!.elements.forEach((value, index) => {
      assert.ok(Math.abs(value - matrix.elements[index]) < 1e-6);
    });

    const beforeUploads = highlighter.mask.uploadSubmissions;
    const result = await highlighter.updateIndicesPreservingOwnership(
      "bin", new Uint32Array(0), highlighter.getIndexSelection("bin")!.selectedIds, new Uint32Array(0), () => true, { requireNonEmpty: true },
    );
    assert.equal(result?.status, "empty-selection");
    assert.deepEqual(Array.from(highlighter.getIndexSelection("bin")!.selectedIds), [1, 2]);
    assert.equal(highlighter.mask.getLabelAt(1), selected.labelId);
    assert.equal(highlighter.mask.uploadSubmissions, beforeUploads, "empty prevention does not upload the ownership texture");
    highlighter.dispose();
  });

  test("guarded subtract preserves peer claims, reveals a peer owner, and keeps the removed label transform", async () => {
    const { highlighter } = await make();
    const a = (await highlighter.selectIndices("metal-bin", [1, 2, 3], { tinted: false }))!;
    const b = (await highlighter.selectIndices("black-bin", [2, 4], { tinted: false }))!;
    const delta = new THREE.Matrix4().makeTranslation(0.5, 0, 0);
    highlighter.setTransform("metal-bin", delta);
    const claimsBefore = highlighter.mask.getClaimingLabels(2);

    const result = await highlighter.updateIndicesPreservingOwnership(
      "metal-bin", Uint32Array.from([1, 3]), highlighter.getIndexSelection("metal-bin")!.selectedIds, new Uint32Array(0), () => true,
      { requireNonEmpty: true },
    );
    assert.equal(result?.status, "committed");
    if (result?.status !== "committed") return;
    assert.deepEqual(Array.from(result.selectedIds), [1, 3]);
    assert.notDeepEqual(highlighter.mask.getClaimingLabels(2), claimsBefore, "the removed membership claim is gone");
    assert.deepEqual(highlighter.mask.getClaimingLabels(2), [b.labelId]);
    assert.equal(highlighter.mask.getLabelAt(2), b.labelId, "the remaining peer becomes effective");
    assert.deepEqual(highlighter.mask.getLabelTransform(a.labelId).elements, delta.elements);
    assert.deepEqual(Array.from(highlighter.getIndexSelection("metal-bin")!.selectedIds), [1, 3]);
    highlighter.dispose();
  });

  test("subtracting a different Gaussian preserves a non-winning claim and its precedence", async () => {
    const { highlighter } = await make();
    await highlighter.selectIndices("a", [1, 2, 3], { tinted: false });
    const b = (await highlighter.selectIndices("b", [2], { tinted: false }))!;
    const before = highlighter.mask.getClaimingLabels(2);
    const result = await highlighter.updateIndicesPreservingOwnership(
      "a", Uint32Array.from([1, 2]), highlighter.getIndexSelection("a")!.selectedIds, new Uint32Array(0), () => true,
      { requireNonEmpty: true },
    );
    assert.equal(result?.status, "committed");
    assert.deepEqual(highlighter.mask.getClaimingLabels(2), before);
    assert.equal(highlighter.mask.getLabelAt(2), b.labelId);
    assert.deepEqual(Array.from(highlighter.getIndexSelection("a")!.selectedIds), [1, 2]);
    highlighter.dispose();
  });

  test("guarded subtract blocks a non-empty result with zero effective ownership", async () => {
    const { highlighter } = await make();
    await highlighter.selectIndices("a", [1, 2, 3], { tinted: false });
    const peer = (await highlighter.selectIndices("peer", [1, 3], { tinted: false }))!;
    const before = highlighter.getIndexSelection("a")!.selectedIds;
    const result = await highlighter.updateIndicesPreservingOwnership(
      "a", Uint32Array.from([1, 3]), before, new Uint32Array(0), () => true,
      { requireNonEmpty: true, requireEffectiveMembership: true },
    );
    assert.equal(result?.status, "no-effective-selection");
    assert.deepEqual(Array.from(highlighter.getIndexSelection("a")!.selectedIds), [1, 2, 3]);
    assert.equal(highlighter.mask.getLabelAt(1), peer.labelId);
    highlighter.dispose();
  });

  test("effective-ownership and transform snapshots reject a stale guarded subtract before mutation", async () => {
    const { highlighter } = await make();
    const a = (await highlighter.selectIndices("a", [1, 2], { tinted: false }))!;
    const expected = highlighter.getIndexSelection("a")!.selectedIds;
    const baselineDelta = highlighter.getTransform("a")!;
    const effectiveAtStart = Uint32Array.from(Array.from(expected).filter((id) => highlighter.mask.getLabelAt(id) === a.labelId));
    await highlighter.selectIndices("peer", [2], { tinted: false });
    const stillCurrent = () => {
      const currentDelta = highlighter.getTransform("a");
      if (!currentDelta || !currentDelta.elements.every((value, index) => Math.abs(value - baselineDelta.elements[index]) < 1e-6)) return false;
      const nowEffective = Uint32Array.from(Array.from(expected).filter((id) => highlighter.mask.getLabelAt(id) === a.labelId));
      return nowEffective.length === effectiveAtStart.length && nowEffective.every((id, index) => id === effectiveAtStart[index]);
    };
    const result = await highlighter.updateIndicesPreservingOwnership(
      "a", Uint32Array.from([1]), expected, new Uint32Array(0), stillCurrent, { requireNonEmpty: true },
    );
    assert.equal(result, null);
    assert.deepEqual(Array.from(highlighter.getIndexSelection("a")!.selectedIds), [1, 2]);
    assert.equal(highlighter.mask.getLabelAt(2), highlighter.getLabelForObject("peer"));
    highlighter.dispose();
  });

  test("a cancelled guarded commit does not change membership", async () => {
    const { highlighter } = await make();
    const a = (await highlighter.selectIndices("sofa", [1, 2]))!;
    const result = await highlighter.updateIndicesPreservingOwnership(
      "sofa", Uint32Array.from([1, 2, 3]), Uint32Array.from([1, 2]), Uint32Array.from([3]), () => false,
    );
    assert.equal(result, null);
    assert.deepEqual(Array.from(highlighter.getIndexSelection("sofa")!.selectedIds), [1, 2]);
    assert.equal(highlighter.mask.getLabelAt(3), 0);
    assert.equal(a.labelId, highlighter.mask.getLabelAt(1));
    highlighter.dispose();
  });

  test("labels are never reused within a world, including after clear and alongside select(obb)", async () => {
    const { highlighter } = await make();
    const a = (await highlighter.selectIndices("a", [1]))!;
    await highlighter.clear(a.labelId);
    const b = (await highlighter.selectIndices("b", [2]))!;
    assert.notEqual(b.labelId, a.labelId);
    const obbSelection = (await highlighter.select(new OBB({ position: new THREE.Vector3(0.5, 0, 0), size: new THREE.Vector3(0.4, 0.4, 0.4) })))!;
    assert.ok(![a.labelId, b.labelId].includes(obbSelection.objectId));
    // Re-selecting a cleared id reuses its own stable label, never anyone else's.
    const a2 = (await highlighter.selectIndices("a", [5]))!;
    assert.equal(a2.labelId, a.labelId);
    assert.equal(highlighter.size, 3);
  });

  test("clear(label) removes only that object; clearAll removes every kind", async () => {
    const { highlighter } = await make();
    const a = (await highlighter.selectIndices("a", [1, 2]))!;
    const b = (await highlighter.selectIndices("b", [8, 9]))!;
    await highlighter.clear(a.labelId);
    assert.equal(highlighter.getIndexSelection("a"), undefined);
    assert.deepEqual(ids(highlighter.mask.selectedIds), [8, 9]);
    assert.equal(highlighter.listIndexSelections().length, 1);
    await highlighter.clearAll();
    assert.equal(highlighter.mask.count, 0);
    assert.equal(highlighter.size, 0);
    assert.equal(highlighter.getIndexSelection("b"), undefined);
    assert.ok(b);
  });

  test("a queued request is dropped by clearAll or dispose and never mutates the mask", async () => {
    const { highlighter } = await make();
    const stale = highlighter.selectIndices("a", [1, 2, 3]);
    const clearing = highlighter.clearAll();
    assert.equal(await stale, null);
    await clearing;
    assert.equal(highlighter.mask.count, 0);

    const pending = highlighter.selectIndices("b", [4]);
    highlighter.dispose();
    assert.equal(await pending, null);
    assert.equal(await highlighter.selectIndices("c", [5]), null);
    assert.equal(highlighter.size, 0);
    assert.equal(highlighter.isDisposed, true);
  });

  test("clearing an object invalidates its own in-flight update", async () => {
    const { highlighter } = await make();
    const a = (await highlighter.selectIndices("a", [1]))!;
    const update = highlighter.selectIndices("a", [2]);
    const clearing = highlighter.clear(a.labelId);
    assert.equal(await update, null);
    await clearing;
    assert.equal(highlighter.mask.count, 0);
  });

  test("an empty selection clears the object's previous membership", async () => {
    const { highlighter } = await make();
    await highlighter.selectIndices("a", [1, 2]);
    const result = (await highlighter.selectIndices("a", []))!;
    assert.equal(result.acceptedCount, 0);
    assert.equal(highlighter.mask.count, 0);
    assert.equal(highlighter.getIndexSelection("a"), undefined);
  });

  test("LOD splat: rejects without a fallback, returns the OBB without masking when given one", async () => {
    const { splat, highlighter } = await make();
    splat.enableLod = true;
    await assert.rejects(highlighter.selectIndices("a", [1, 2]), /non-LOD/);

    const obb = new OBB({ position: new THREE.Vector3(1, 2, 3), size: new THREE.Vector3(1, 1, 1) });
    const result = (await highlighter.selectIndices("a", [1, 2], { fallbackObb: obb }))!;
    assert.equal(result.mode, "obb-fallback");
    assert.equal(result.acceptedCount, 0);
    assert.equal(result.labelId, 0);
    assert.match(result.fallbackReason!, /enableLod/);
    assert.deepEqual(result.fallbackObb!.position.toArray(), [1, 2, 3]);
    assert.notEqual(result.fallbackObb, obb);
    assert.equal(highlighter.mask.count, 0);
    assert.equal(highlighter.getLabelForObject("a"), undefined); // no label consumed
  });

  test("paged splat takes the same fallback path", async () => {
    const { splat, highlighter } = await make();
    splat.paged = true;
    const obb = new OBB({ position: new THREE.Vector3(), size: new THREE.Vector3(1, 1, 1) });
    const result = (await highlighter.selectIndices("a", [1], { fallbackObb: obb }))!;
    assert.equal(result.mode, "obb-fallback");
    assert.match(result.fallbackReason!, /paged/);
  });

  test("rejects malformed arguments synchronously and exhausts at 255 labels", async () => {
    const { highlighter } = await make();
    assert.throws(() => highlighter.selectIndices("", [1]), TypeError);
    assert.throws(() => highlighter.selectIndices("x", null as never), TypeError);
    for (let i = 0; i < 255; i++) await highlighter.selectIndices(`o${i}`, [i % 20]);
    assert.throws(() => highlighter.selectIndices("one-too-many", [1]), RangeError);
  });
});
