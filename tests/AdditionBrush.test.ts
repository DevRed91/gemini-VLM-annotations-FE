import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { filterAdditionBrushCandidates } from "../src/utils/additionBrush.ts";

describe("addition brush candidates", () => {
  it("includes original and expanded-region centers while excluding every claimed ID", () => {
    const result = filterAdditionBrushCandidates({
      indices: Uint32Array.of(1, 2, 3, 4),
      positions: Float32Array.of(1, 0, 0, 2, 0, 0, 3, 0, 0, 4, 0, 0),
      diagnostics: { numSplats: 5, scanned: 5, candidates: 4, accepted: 4, opacityRejected: 0, invalid: 0, duplicateIndices: 0, scanDurationMs: 1 },
    }, Uint32Array.of(1), (id) => id === 3 || id === 4);

    assert.deepEqual([...result.ids], [2]);
    assert.deepEqual([...result.worldCenters], [2, 0, 0]);
  });

  it("requires world centers aligned with candidate IDs", () => {
    assert.throws(() => filterAdditionBrushCandidates({
      indices: Uint32Array.of(1), positions: null,
      diagnostics: { numSplats: 2, scanned: 2, candidates: 1, accepted: 1, opacityRejected: 0, invalid: 0, duplicateIndices: 0, scanDurationMs: 0 },
    }, new Uint32Array(0), () => false), /world-space centers/);
  });
});
