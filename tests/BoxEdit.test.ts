import "./helpers/registerTsLoader.mjs";
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import * as THREE from "three";

const {
  BOX_FACES,
  MIN_BOX_EXTENT,
  axisParameterFromRay,
  classifyCentersAgainstObb,
  composeBoxMembershipPreview,
  collectSelectionCenters,
  faceCenter,
  faceNormal,
  keepIndicesInsideBox,
  obbAddsVolume,
  obbCorners,
  projectObbToSnapshot,
  resizeObbFace,
} = await import("../src/utils/boxEdit.ts");
const { OBB } = await import("../src/utils/obb.ts");
const { captureViewSnapshot } = await import("../src/viewer/ViewSnapshot.ts");
const { liftCluster } = await import("../src/utils/clusterLifter.ts");
const { SplatMesh } = await import("./helpers/fakeSpark.ts");

const face = (id: string) => BOX_FACES.find((entry) => entry.id === id)!;
const near = (a: number, b: number, eps = 1e-9) => assert.ok(Math.abs(a - b) <= eps, `${a} != ${b}`);

/** Sofa-like box: 2 wide (x), 1 tall (y), 0.8 deep (z), centred at (1, 0.5, 2). */
function sofa(rotationY = 0): InstanceType<typeof OBB> {
  return new OBB({
    position: new THREE.Vector3(1, 0.5, 2),
    quaternion: new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), rotationY),
    size: new THREE.Vector3(2, 1, 0.8),
  });
}

function snapshotLookingAt(position: THREE.Vector3, target: THREE.Vector3) {
  const camera = new THREE.PerspectiveCamera(60, 4 / 3, 0.1, 100);
  camera.position.copy(position);
  camera.lookAt(target);
  camera.updateMatrixWorld(true);
  camera.updateProjectionMatrix();
  const scene = new THREE.Scene();
  scene.add(camera);
  const canvas = {
    width: 800,
    height: 600,
    clientWidth: 800,
    clientHeight: 600,
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 800, height: 600, right: 800, bottom: 600, x: 0, y: 0, toJSON() {} }),
    toDataURL: () => "data:image/jpeg;base64,ZmFrZQ==",
  } as unknown as HTMLCanvasElement;
  const renderer = {
    domElement: canvas,
    render: (_scene: THREE.Scene, rendered: THREE.Camera) => {
      scene.updateMatrixWorld(true);
      rendered.matrixWorldInverse.copy(rendered.matrixWorld).invert();
    },
  } as unknown as THREE.WebGLRenderer;
  return captureViewSnapshot(renderer, scene, camera, null, 1);
}

describe("resizeObbFace", () => {
  test("moves only the dragged face; the opposite face stays fixed", () => {
    const box = sofa();
    const before = faceCenter(box, face("-x"));
    const result = resizeObbFace(box, face("+x"), -0.5);
    near(result.size.x, 1.5);
    near(result.size.y, 1);
    near(result.size.z, 0.8);
    const after = faceCenter(result, face("-x"));
    near(after.x, before.x);
    near(after.y, before.y);
    near(after.z, before.z);
    near(faceCenter(result, face("+x")).x, faceCenter(box, face("+x")).x - 0.5);
  });

  test("inward drag of the plant-side face keeps the lamp-side face and the base", () => {
    const box = sofa();
    const result = resizeObbFace(box, face("+z"), -0.3);
    near(faceCenter(result, face("-z")).z, faceCenter(box, face("-z")).z);
    near(result.position.y - result.size.y / 2, box.position.y - box.size.y / 2); // base untouched
    near(result.size.z, 0.5);
  });

  test("works on a rotated box using its own axes", () => {
    const box = sofa(Math.PI / 2); // local +x now points along world -z
    const normal = faceNormal(box, face("+x"));
    near(normal.z, -1, 1e-9);
    const fixedBefore = faceCenter(box, face("-x"));
    const result = resizeObbFace(box, face("+x"), 0.4);
    near(result.size.x, 2.4);
    const fixedAfter = faceCenter(result, face("-x"));
    near(fixedAfter.distanceTo(fixedBefore), 0, 1e-9);
    near(faceCenter(result, face("+x")).z, faceCenter(box, face("+x")).z - 0.4, 1e-9);
  });

  test("never collapses below the minimum extent and never mutates the input", () => {
    const box = sofa();
    const original = box.size.clone();
    const result = resizeObbFace(box, face("+y"), -10);
    near(result.size.y, MIN_BOX_EXTENT);
    assert.deepEqual(box.size.toArray(), original.toArray());
    // Fixed face stays fixed even when clamped.
    near(faceCenter(result, face("-y")).y, faceCenter(box, face("-y")).y);
  });

  test("an already thin box may grow but not shrink further", () => {
    const thin = new OBB({ size: new THREE.Vector3(0.02, 1, 1) });
    near(resizeObbFace(thin, face("+x"), -1).size.x, 0.02);
    near(resizeObbFace(thin, face("+x"), 0.5).size.x, 0.52);
  });

  test("rejects non-finite deltas", () => {
    assert.throws(() => resizeObbFace(sofa(), face("+x"), Number.NaN), RangeError);
  });
});

describe("axisParameterFromRay", () => {
  test("recovers the position along the axis closest to the pointer ray", () => {
    const origin = new THREE.Vector3(0, 0, 0);
    const axis = new THREE.Vector3(1, 0, 0);
    // Ray from above, straight down at x = 0.7 (offset in y is irrelevant to the axis param).
    const ray = new THREE.Ray(new THREE.Vector3(0.7, 5, 0.3), new THREE.Vector3(0, -1, 0));
    near(axisParameterFromRay(origin, axis, ray)!, 0.7);
  });

  test("returns null when the ray is parallel to the axis", () => {
    const ray = new THREE.Ray(new THREE.Vector3(0, 1, 0), new THREE.Vector3(1, 0, 0));
    assert.equal(axisParameterFromRay(new THREE.Vector3(), new THREE.Vector3(1, 0, 0), ray), null);
  });
});

describe("projectObbToSnapshot", () => {
  test("projects all eight corners and tracks a resized face", () => {
    const box = sofa();
    const snapshot = snapshotLookingAt(new THREE.Vector3(1, 1, 8), box.position);
    const full = projectObbToSnapshot(snapshot, box);
    assert.equal(full.corners.filter(Boolean).length, 8);
    assert.equal(full.segments.length, 12);
    assert.equal(full.partial, false);
    assert.ok(full.bounds && full.bounds.uMin >= 0 && full.bounds.uMax <= 1);

    const narrower = projectObbToSnapshot(snapshot, resizeObbFace(box, face("+x"), -1));
    assert.ok(narrower.bounds!.uMax < full.bounds!.uMax - 1e-3, "pulling the +x face in shrinks the projected box");
    near(narrower.bounds!.uMin, full.bounds!.uMin, 1e-6);
  });

  test("marks the outline partial when part of the box is behind the camera", () => {
    const box = sofa();
    const snapshot = snapshotLookingAt(new THREE.Vector3(1, 0.5, 2.3), new THREE.Vector3(1, 0.5, 8));
    const projected = projectObbToSnapshot(snapshot, box);
    assert.equal(projected.partial, true);
    assert.ok(projected.corners.some((corner) => corner === null));
    // Edges that cross the camera plane are clipped, not dropped, so the part in front still shows.
    assert.equal(projected.edges.length, 12);
    assert.ok(projected.segments.length > 0);
    assert.ok(projected.segments.every((s) => [s.from.u, s.from.v, s.to.u, s.to.v].every(Number.isFinite)));
    const crossing = projected.edges.filter((edge, i) => {
      const [a, b] = [[0, 1], [2, 3], [4, 5], [6, 7], [0, 2], [1, 3], [4, 6], [5, 7], [0, 4], [1, 5], [2, 6], [3, 7]][i];
      return edge && (projected.corners[a] === null) !== (projected.corners[b] === null);
    });
    assert.ok(crossing.length > 0, "at least one edge is kept even though one end is behind the camera");
  });

  test("a box entirely behind the camera projects to nothing", () => {
    const box = sofa();
    const snapshot = snapshotLookingAt(new THREE.Vector3(1, 0.5, 10), new THREE.Vector3(1, 0.5, 20));
    const projected = projectObbToSnapshot(snapshot, box);
    assert.equal(projected.segments.length, 0);
    assert.equal(projected.bounds, null);
    assert.ok(projected.edges.every((edge) => edge === null));
  });
});

describe("selection classification", () => {
  function plantSplat() {
    // Sofa x in [0,2]; plant sits beyond the +x face at x = 2.2 .. 2.4.
    const gaussians = [
      { center: [0.2, 0.5, 2] as [number, number, number] },
      { center: [1.0, 0.5, 2] as [number, number, number] },
      { center: [1.9, 0.5, 2] as [number, number, number] },
      { center: [2.2, 0.5, 2] as [number, number, number] },
      { center: [2.4, 0.9, 2] as [number, number, number] },
      { center: [9, 9, 9] as [number, number, number] }, // not selected
    ];
    const splat = new SplatMesh(gaussians);
    splat.position.set(0, 0, 0);
    return splat;
  }

  test("collects world centres for exactly the selected, valid, unique indices", () => {
    const splat = plantSplat();
    splat.position.set(10, 0, 0);
    const centers = collectSelectionCenters(splat as never, [4, 1, 1, 3, 99, -1]);
    assert.deepEqual(Array.from(centers.indices), [1, 3, 4]);
    near(centers.positions[0], 11.0, 1e-5);
    near(centers.positions[3], 12.2, 1e-5);
    near(centers.positions[6], 12.4, 1e-5);
  });

  test("dropping the plant-side face partitions the selection and keeps the sofa body", () => {
    const splat = plantSplat();
    const selected = [0, 1, 2, 3, 4];
    const centers = collectSelectionCenters(splat as never, selected);
    const box = new OBB({ position: new THREE.Vector3(1.1, 0.5, 2), size: new THREE.Vector3(2.2, 1, 0.8) });
    // Original (plant-inclusive) box keeps everything...
    const full = classifyCentersAgainstObb(centers.positions, new OBB({ position: new THREE.Vector3(1.2, 0.5, 2), size: new THREE.Vector3(2.6, 1, 0.8) }));
    assert.equal(full.droppedCount, 0);
    // ...pulling the +x face in to x = 2.0 drops the two plant splats.
    const trimmed = resizeObbFace(new OBB({ position: new THREE.Vector3(1.2, 0.5, 2), size: new THREE.Vector3(2.6, 1, 0.8) }), face("+x"), -0.5);
    near(faceCenter(trimmed, face("+x")).x, 2.0);
    const result = classifyCentersAgainstObb(centers.positions, trimmed);
    assert.equal(result.keptCount, 3);
    assert.equal(result.droppedCount, 2);
    assert.deepEqual(Array.from(keepIndicesInsideBox(centers, result)), [0, 1, 2]);
    void box;
  });

  test("a splat exactly on the new face is kept", () => {
    const centers = { indices: Uint32Array.from([7]), positions: Float32Array.from([2, 0.5, 2]) };
    const result = classifyCentersAgainstObb(centers.positions, new OBB({ position: new THREE.Vector3(1, 0.5, 2), size: new THREE.Vector3(2, 1, 0.8) }));
    assert.equal(result.keptCount, 1);
    assert.deepEqual(Array.from(keepIndicesInsideBox(centers, result)), [7]);
  });

  test("classification respects box rotation", () => {
    const box = new OBB({
      position: new THREE.Vector3(0, 0, 0),
      quaternion: new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), Math.PI / 2),
      size: new THREE.Vector3(2, 1, 0.2), // long axis now along world z
    });
    const positions = Float32Array.from([0, 0, 0.9, 0.9, 0, 0]);
    const result = classifyCentersAgainstObb(positions, box);
    assert.deepEqual(Array.from(result.inside), [1, 0]);
  });
});

describe("manual expansion membership", () => {
  test("addition opacity policy accepts every finite positive opacity and rejects zero", async () => {
    const splat = new SplatMesh([
      { center: [1, 0.5, 2], opacity: 0 },
      { center: [1, 0.5, 2], opacity: 0.000001 },
      { center: [1, 0.5, 2], opacity: 0.05 },
    ]);
    const result = await liftCluster(splat as never, sofa(), { margin: 0, minOpacity: Number.MIN_VALUE });
    assert.deepEqual(Array.from(result.indices), [1, 2]);
    assert.equal(result.diagnostics.opacityRejected, 1);
  });

  test("scans only the newly enclosed volume in world space with the requested opacity threshold", async () => {
    const splat = new SplatMesh([
      { center: [0.5, 0.5, 2] }, // already inside the starting box
      { center: [2.25, 0.5, 2] }, // newly enclosed
      { center: [2.5, 0.5, 2] }, // inclusive draft boundary
      { center: [2.75, 0.5, 2] }, // outside the draft
      { center: [2.3, 0.5, 2], opacity: 0.049 }, // below initial threshold
    ]);
    splat.position.set(10, 0, 0);
    const start = new OBB({ position: new THREE.Vector3(11, 0.5, 2), size: new THREE.Vector3(2, 1, 0.8) });
    const draft = new OBB({ position: new THREE.Vector3(11.25, 0.5, 2), size: new THREE.Vector3(2.5, 1, 0.8) });
    let scans = 0;
    const original = splat.forEachSplat.bind(splat);
    splat.forEachSplat = ((callback: Parameters<typeof splat.forEachSplat>[0]) => {
      scans++;
      return original(callback);
    }) as typeof splat.forEachSplat;

    const result = await liftCluster(splat as never, draft, {
      margin: 0,
      minOpacity: 0.05,
      excludeObb: start,
      includePositions: true,
    });
    assert.equal(scans, 1, "one full candidate scan");
    assert.deepEqual(Array.from(result.indices), [1, 2]);
    assert.ok(result.positions);
    near(result.positions[0], 12.25);
    near(result.positions[3], 12.5);
  });

  test("reports when a resized box adds volume beyond its starting OBB", () => {
    const start = sofa();
    assert.equal(obbAddsVolume(start, start), false);
    assert.equal(obbAddsVolume(start, resizeObbFace(start, face("+x"), 0.2)), true);
    assert.equal(obbAddsVolume(start, resizeObbFace(start, face("+x"), -0.2)), false);
  });

  test("deduplicates additions, supports trim plus expansion, and keeps the default membership", () => {
    const splat = new SplatMesh([
      { center: [-0.1, 0.5, 2] },
      { center: [1, 0.5, 2] },
      { center: [2.2, 0.5, 2] },
    ]);
    const current = collectSelectionCenters(splat as never, [0, 1, 2]);
    const draft = new OBB({ position: new THREE.Vector3(1.25, 0.5, 2), size: new THREE.Vector3(2.5, 1, 0.8) });
    const candidates = Uint32Array.from([3, 4, 4, 5]);
    const rejected = new Set([5]);

    const trimmed = composeBoxMembershipPreview(Uint32Array.from([0, 1, 2]), current, candidates, rejected, draft, true);
    assert.deepEqual(Array.from(trimmed.removedIndices), [0]);
    assert.deepEqual(Array.from(trimmed.addedIndices), [3, 4]);
    assert.deepEqual(Array.from(trimmed.selectedIndices), [1, 2, 3, 4]);

    const preserved = composeBoxMembershipPreview(Uint32Array.from([0, 1, 2]), current, candidates, rejected, draft, false);
    assert.deepEqual(Array.from(preserved.removedIndices), []);
    assert.deepEqual(Array.from(preserved.selectedIndices), [0, 1, 2, 3, 4]);
  });
});

describe("obbCorners", () => {
  test("returns eight distinct corners at the right distance from the centre", () => {
    const corners = obbCorners(sofa(0.4));
    assert.equal(corners.length, 8);
    const radius = Math.hypot(1, 0.5, 0.4);
    for (const corner of corners) near(corner.distanceTo(sofa().position), radius, 1e-9);
    assert.equal(new Set(corners.map((c) => c.toArray().map((v) => v.toFixed(6)).join())).size, 8);
  });
});
