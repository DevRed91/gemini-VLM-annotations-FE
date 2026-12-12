import "./helpers/registerTsLoader.mjs";
import { describe, test } from "node:test";
import assert from "node:assert/strict";

const { GaussianObjectHighlighter } = await import("../src/utils/gaussianObjectHighlighter.ts");
const { SplatMesh } = (await import("./helpers/fakeSpark.ts")) as typeof import("./helpers/fakeSpark.ts");
const {
  DiagnosticSession, classifyOwnership, recordObservedLabelChanges, resolveCommitStatus, runDiagnosticCapture,
} = await import("../src/diagnostics/ownershipDiagnostics.ts");

const make = async () => {
  const splat = new SplatMesh(Array.from({ length: 20 }, (_, i) => ({ center: [i * 0.1, 0, 0] as [number, number, number] })));
  return GaussianObjectHighlighter.create(splat as never);
};

/** Mirrors script.ts: classify each traced splat from real CPU labels. */
function classifyAll(owner: Awaited<ReturnType<typeof make>>, members: number[], traced: number[], committedLabelId: number | null) {
  const status = resolveCommitStatus(committedLabelId !== null, true, members.length);
  return Object.fromEntries(owner.getLabelsForIndices(traced).map((l) =>
    [l.splatId, classifyOwnership(status, members.includes(l.splatId), l.labelId, committedLabelId)]));
}

describe("commit status and expected label", () => {
  test("a successful commit reports the label that was actually committed", async () => {
    const owner = await make();
    const committed = (await owner.selectIndices("target", [1, 2, 3]))!;
    assert.equal(resolveCommitStatus(true, true, 3), "committed");
    assert.equal(owner.getLabelForObject("target"), committed.labelId);
    assert.equal(classifyAll(owner, [1, 2, 3], [1], committed.labelId)[1], "included-correctly-owned");
  });

  test("failed/skipped commits never adopt a previously allocated label as the expected label", async () => {
    const owner = await make();
    const old = (await owner.selectIndices("target", [1, 2]))!; // allocates a label for this objectId
    const intended = owner.getLabelForObject("target");
    assert.equal(intended, old.labelId);
    assert.equal(resolveCommitStatus(false, true, 5), "failed");
    assert.equal(resolveCommitStatus(false, false, 5), "skipped");
    assert.equal(resolveCommitStatus(false, true, 0), "skipped");
    // committedLabelId is null for a failed commit, so intended (stale) and expected stay separate.
    const classified = classifyAll(owner, [1, 2, 9], [1, 9], null);
    assert.deepEqual(classified, { 1: "unknown-commit-failed", 9: "unknown-commit-failed" });
    assert.notEqual(intended, null);
  });

  test("effective CPU ownership is distinguishable from the intended label", async () => {
    const owner = await make();
    const target = (await owner.selectIndices("target", [1, 2, 3]))!;
    const other = (await owner.selectIndices("other", [3]))!;
    const intended = owner.getLabelForObject("target");
    const [, , three] = owner.getLabelsForIndices([1, 2, 3]);
    assert.equal(intended, target.labelId);
    assert.equal(three.labelId, other.labelId);
    assert.notEqual(three.labelId, intended);
  });
});

describe("ownership classification (real CPU labels)", () => {
  test("covers correct, unassigned, other-owned, correctly excluded and wrongly owned-by-target", async () => {
    const owner = await make();
    const target = (await owner.selectIndices("target", [1, 2, 3]))!;
    await owner.selectIndices("other", [3, 4]); // steals 3
    // 1: member, target-owned. 7: member never written (label 0). 3: member, other-owned.
    // 5: excluded neighbour, label 0. 4: excluded, other-owned. 2: excluded but target-owned.
    const result = classifyAll(owner, [1, 7, 3], [1, 7, 3, 5, 4, 2], target.labelId);
    assert.deepEqual(result, {
      1: "included-correctly-owned",
      7: "included-unassigned",
      3: "included-owned-by-other",
      5: "excluded-not-owned-by-target",
      4: "excluded-not-owned-by-target",
      2: "excluded-owned-by-target",
    });
  });

  test("an excluded neighbour is not an ownership failure; observed changes carry no causality", async () => {
    const owner = await make();
    const target = (await owner.selectIndices("target", [1, 2]))!;
    const before = classifyAll(owner, [1, 2], [1, 2, 5], target.labelId);
    assert.equal(before[5], "excluded-not-owned-by-target");
    const report = (statuses: Record<number, string>) => ({
      ownership: owner.getLabelsForIndices([1]).map((l) => ({ ...l, ownershipStatus: statuses[l.splatId] })),
      ownershipHistory: [] as any[],
    });
    const first = report(before);
    await owner.selectIndices("thief", [1]);
    const afterLabels = owner.getLabelsForIndices([1]).map((l) => ({ ...l, ownershipStatus: "included-owned-by-other" }));
    recordObservedLabelChanges([first], afterLabels, 2);
    assert.equal(first.ownershipHistory.length, 1);
    const entry = first.ownershipHistory[0];
    assert.equal(entry.observedStateChange, true);
    assert.equal(entry.cause, "unknown");
    assert.equal(entry.previousObjectId, "target");
    assert.equal(entry.currentObjectId, "thief");
    // Unchanged labels record nothing.
    recordObservedLabelChanges([first], afterLabels, 3);
    assert.equal(first.ownershipHistory.length, 1);
  });
});

describe("diagnostic lifecycle and error isolation", () => {
  test("scene change invalidates a pending report", () => {
    const session = new DiagnosticSession();
    session.setIds([1, 2]);
    const token = session.begin();
    assert.ok(session.isCurrent(token));
    session.onSceneChange();
    assert.equal(session.isCurrent(token), false);
    assert.deepEqual(session.ids, []);
    assert.deepEqual(session.reports, []);
  });

  test("changing or clearing inspected IDs invalidates a pending report", () => {
    const session = new DiagnosticSession();
    session.setIds([1]);
    let token = session.begin();
    session.setIds([1]); // same values, still a new configuration
    assert.equal(session.isCurrent(token), false);
    token = session.begin();
    session.clear();
    assert.equal(session.isCurrent(token), false);
    token = session.begin();
    assert.ok(session.isCurrent(token));
  });

  test("a throwing capture is reported, not thrown; production errors outside it still propagate", async () => {
    const warnings: unknown[] = [];
    assert.doesNotThrow(() => runDiagnosticCapture(() => { throw new Error("capture boom"); }, (e) => warnings.push(e)));
    assert.equal(warnings.length, 1);
    // Mirrors script.ts ordering: production work runs (and may throw) outside the capture wrapper.
    const annotate = async (production: () => Promise<string>, capture: () => void) => {
      const result = await production();
      runDiagnosticCapture(capture, () => {});
      return result;
    };
    assert.equal(await annotate(async () => "annotation", () => { throw new Error("x"); }), "annotation");
    await assert.rejects(annotate(async () => { throw new Error("production failed"); }, () => {}), /production failed/);
  });
});
