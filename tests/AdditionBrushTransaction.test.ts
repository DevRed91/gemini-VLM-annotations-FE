import "./helpers/registerTsLoader.mjs";
import { describe, test } from "node:test";
import assert from "node:assert/strict";

const { GaussianObjectHighlighter } = await import("../src/utils/gaussianObjectHighlighter.ts");
const { SplatMesh } = (await import("./helpers/fakeSpark.ts")) as typeof import("./helpers/fakeSpark.ts");

describe("addition brush guarded transaction", () => {
  test("commits the exact additions and rejects the whole transaction after a peer claim", async () => {
    const splat = new SplatMesh(Array.from({ length: 8 }, (_, i) => ({ center: [i, 0, 0] as [number, number, number] })));
    const highlighter = await GaussianObjectHighlighter.create(splat as never);
    const selected = (await highlighter.selectIndices("bin", [1, 2]))!;
    const expected = highlighter.getIndexSelection("bin")!.selectedIds;

    const accepted = await highlighter.updateIndicesPreservingOwnership(
      "bin", Uint32Array.of(1, 2, 4, 5), expected, Uint32Array.of(4, 5),
    );
    assert.equal(accepted?.status, "committed");
    assert.deepEqual(Array.from(highlighter.getIndexSelection("bin")!.selectedIds), [1, 2, 4, 5]);

    const peer = (await highlighter.selectIndices("pillow", [6]))!;
    const before = highlighter.getIndexSelection("bin")!.selectedIds;
    const rejected = await highlighter.updateIndicesPreservingOwnership(
      "bin", Uint32Array.of(1, 2, 4, 5, 6, 7), before, Uint32Array.of(6, 7),
    );
    assert.equal(rejected?.status, "peer-claimed");
    assert.deepEqual(Array.from(highlighter.getIndexSelection("bin")!.selectedIds), [1, 2, 4, 5]);
    assert.equal(highlighter.mask.getLabelAt(7), 0, "the unclaimed member in the rejected batch is also untouched");
    assert.equal(highlighter.mask.getLabelAt(6), peer.labelId);
    assert.equal(highlighter.getLabelForObject("bin"), selected.labelId);
    highlighter.dispose();
  });
});
