import "./helpers/registerTsLoader.mjs";
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import * as THREE from "three";

const { GaussianObjectHighlighter } = await import("../src/utils/gaussianObjectHighlighter.ts");
const { OBB } = await import("../src/utils/obb.ts");
const { obbTopSurfaceCenter, transformObb } = await import("../src/utils/obbFit.ts");
const { SplatMesh } = (await import("./helpers/fakeSpark.ts")) as typeof import("./helpers/fakeSpark.ts");

const makeHighlighter = async () => {
  const splat = new SplatMesh(Array.from({ length: 8 }, (_, i) => ({
    center: [i * 0.1, 0, 0] as [number, number, number],
  })));
  return GaussianObjectHighlighter.create(splat as never, { tinted: false });
};

function transformTexelData(highlighter: { mask: { transformTexture: THREE.DataTexture } }): Float32Array {
  return highlighter.mask.transformTexture.image.data as Float32Array;
}

function assertLabelMatrix(data: Float32Array, label: number, matrix: THREE.Matrix4): void {
  for (let column = 0; column < 4; column++) {
    for (let component = 0; component < 4; component++) {
      assert.ok(Math.abs(
        data[(column * 256 + label) * 4 + component] - matrix.elements[column * 4 + component],
      ) < 1e-6);
    }
  }
}

describe("Gaussian mask rigid transforms", () => {
  test("measurement ignores round-off from pivot inversion but detects real motion", async () => {
    const highlighter = await makeHighlighter();
    await highlighter.selectIndices("chair", [1, 2]);
    const delta = new THREE.Matrix4().makeRotationY(3e-18).setPosition(4.44e-16, 0, 0);
    highlighter.setTransform("chair", delta);
    assert.equal(highlighter.mask.hasTransformedMembers(), false);
    for (const motion of [delta.setPosition(0.001, 0, 0), new THREE.Matrix4().makeRotationY(0.001)]) {
      highlighter.setTransform("chair", motion);
      assert.equal(highlighter.mask.hasTransformedMembers(), true);
    }
    highlighter.resetTransform("chair");
    assert.equal(highlighter.mask.hasTransformedMembers(), false);
    highlighter.dispose();
  });

  test("encodes Matrix4 columns in the 256 by 4 RGBA32F transform texture", async () => {
    const highlighter = await makeHighlighter();
    const texture = highlighter.mask.transformTexture;
    assert.equal(texture.image.width, 256);
    assert.equal(texture.image.height, 4);
    assert.equal(texture.type, THREE.FloatType);
    assert.equal(texture.internalFormat, "RGBA32F");

    const selected = await highlighter.selectIndices("chair", [1, 5], { tinted: false });
    assert.ok(selected);
    const delta = new THREE.Matrix4().compose(
      new THREE.Vector3(1.25, -2.5, 3.75),
      new THREE.Quaternion().setFromEuler(new THREE.Euler(0.2, 0.7, -0.4)),
      new THREE.Vector3(1, 1, 1),
    );
    assert.equal(highlighter.setTransform("chair", delta), true);
    const data = transformTexelData(highlighter);
    assertLabelMatrix(data, selected.labelId, delta);
    assertLabelMatrix(data, 0, new THREE.Matrix4());

    highlighter.resetTransform("chair");
    assertLabelMatrix(data, selected.labelId, new THREE.Matrix4());
    highlighter.mask.setLabelTransform(selected.labelId, delta);
    highlighter.mask.clearLabelTransform(selected.labelId);
    assertLabelMatrix(data, selected.labelId, new THREE.Matrix4());
    assert.equal(highlighter.setTransform("chair", delta), true);
    await highlighter.clear(selected.labelId);
    assertLabelMatrix(data, selected.labelId, new THREE.Matrix4());
    highlighter.dispose();
  });

  test("keeps R8UI membership active for an untinted transformed selection", async () => {
    const highlighter = await makeHighlighter();
    const result = await highlighter.selectIndices("table", [2, 4], { tinted: false });
    assert.ok(result);
    const alpha = highlighter.mask.paletteTexture.image.data as Uint8Array;
    assert.equal(highlighter.mask.texture.internalFormat, "R8UI");
    assert.equal(highlighter.mask.getLabelAt(2), result.labelId);
    assert.equal(highlighter.mask.getLabelAt(4), result.labelId);
    assert.equal(alpha[result.labelId * 4 + 3], 0);
    assert.equal(highlighter.mask.isLabelTinted(result.labelId), false);

    const delta = new THREE.Matrix4().makeTranslation(0.5, 0, -0.75);
    assert.equal(highlighter.setTransform("table", delta), true);
    assert.equal(highlighter.mask.getLabelAt(2), result.labelId);
    assert.equal(highlighter.mask.getLabelAt(4), result.labelId);
    assert.equal(alpha[result.labelId * 4 + 3], 0);
    highlighter.dispose();
  });

  test("clearAll restores every label transform to identity", async () => {
    const highlighter = await makeHighlighter();
    const a = await highlighter.selectIndices("a", [1], { tinted: false });
    const b = await highlighter.selectIndices("b", [6], { tinted: false });
    assert.ok(a && b);
    const deltaA = new THREE.Matrix4().makeTranslation(1, 2, 3);
    const deltaB = new THREE.Matrix4().makeRotationY(Math.PI / 4);
    highlighter.setTransform("a", deltaA);
    highlighter.setTransform("b", deltaB);
    await highlighter.clearAll();
    const data = transformTexelData(highlighter);
    for (let label = 0; label < 256; label++) {
      assertLabelMatrix(data, label, new THREE.Matrix4());
    }
    highlighter.dispose();
  });

  test("rigid OBB deltas preserve size and move the top surface consistently", () => {
    const initial = new OBB({
      position: new THREE.Vector3(0.4, 1.2, -0.7),
      quaternion: new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), 0.35),
      size: new THREE.Vector3(1.5, 2.25, 0.8),
    });
    const delta = new THREE.Matrix4().compose(
      new THREE.Vector3(2, -0.25, 1),
      new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), -0.8),
      new THREE.Vector3(1, 1, 1),
    );

    const moved = transformObb(initial, delta);
    assert.deepEqual(moved.size.toArray(), initial.size.toArray());
    assert.ok(moved.position.distanceTo(initial.position.clone().applyMatrix4(delta)) < 1e-10);
    const expectedTop = obbTopSurfaceCenter(initial).applyMatrix4(delta);
    assert.ok(obbTopSurfaceCenter(moved).distanceTo(expectedTop) < 1e-10);
  });
});
