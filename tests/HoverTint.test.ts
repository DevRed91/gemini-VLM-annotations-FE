import "./helpers/registerTsLoader.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { Matrix4, Quaternion, Vector3 } from "three";
const { HoverTint, OBB } = await import("../src/utils/hoverTint.ts");
const { SplatMesh } = await import("./helpers/fakeSpark.ts");

test("splat-space tint tests centers against a translated and rotated box", () => {
  const splat = new SplatMesh();
  splat.position.set(2, 3, 4);
  const obb = new OBB({
    position: new Vector3(5, -2, 1),
    quaternion: new Quaternion().setFromAxisAngle(new Vector3(0, 1, 0), Math.PI / 2),
    size: new Vector3(4, 2, 1),
  });
  const tint = new HoverTint(splat as never, { space: "splat" });
  tint.setHovered(obb);
  const { value: splatToBox } = (tint as unknown as { splatToBox: { value: Matrix4 } }).splatToBox;
  assert.ok(obb.position.clone().applyMatrix4(splatToBox).length() < 1e-9);
  const offset = new Vector3(1.5, 0.5, 0.25);
  const centerInSplat = offset.clone().applyMatrix4(obb.getWorldMatrix());
  assert.ok(centerInSplat.applyMatrix4(splatToBox).distanceTo(offset) < 1e-9);
  tint.dispose();
});
