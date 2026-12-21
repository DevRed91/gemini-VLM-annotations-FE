// Real Spark scene and viewer, isolated browser storage, no inference service.
import assert from "node:assert/strict";
import { chromium } from "playwright";
import { createServer } from "vite";

const server = await createServer({
  server: { host: "127.0.0.1", port: 5219, open: false },
  define: { "import.meta.env.VITE_ENABLE_GAUSSIAN_HIGHLIGHTING": '"true"' },
});
let browser;
try {
  await server.listen();
  const base = server.resolvedUrls.local[0];
  browser = await chromium.launch({
    executablePath: process.env.CHROME_EXE || (process.platform === "darwin" ? chromium.executablePath() : undefined),
    args: process.platform === "darwin" ? ["--use-angle=metal", "--ignore-gpu-blocklist"] :
      ["--use-angle=swiftshader", "--enable-unsafe-swiftshader"],
  });
  const page = await browser.newPage({ viewport: { width: 1100, height: 720 } });
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("console", (message) => {
    if (message.text().startsWith("PASS ")) console.log(message.text());
  });
  await page.route("**/*", (route) => {
    const url = route.request().url();
    return url.startsWith(base) && !url.startsWith(base + "api/") ? route.continue() : route.abort();
  });
  await page.goto(base + "?wallMeasure=1");
  await page.waitForFunction(() => window.__sl?.ready && window.__sl.viewer.surfaceMeasurement &&
    window.__sl.splat.context.numSplats.value > 0);

  await page.evaluate(async () => {
    const check = (condition, message) => { if (!condition) throw new Error(message); };
    const { viewer, THREE, inject, load } = window.__sl;
    const fit = await inject("Cabinet", [0.77, 0.74, 0.977, 0.995]);
    const original = viewer.annotations[0];
    const ids = original.selectionOwner.mask.getSelectedIds(original.selectionId);
    check(ids.length >= 20, "Expected a real nonempty cabinet selection");
    const { helper, apartmentId } = original;
    const color = helper.material.color.clone();
    check(helper.visible, "Wireframe should initially be visible");
    viewer.setChatSelection([apartmentId]);
    viewer.clearChatSelection();
    check(helper.visible && helper.material.color.equals(color), "Clearing search should restore the wireframe");
    check(viewer.beginBoxEdit(original), "Box editor did not open");
    viewer.setChatSelection([apartmentId]);
    viewer.clearChatSelection();
    check(!helper.visible, "The draft should hide its stored wireframe");
    viewer.boxEditSession.cancel();
    check(helper.visible, "Cancelling the edit should restore the wireframe");
    helper.visible = false;
    viewer.setChatSelection([apartmentId]);
    viewer.clearChatSelection();
    viewer.beginBoxEdit(original);
    viewer.boxEditSession.cancel();
    check(!helper.visible, "A previously hidden wireframe should stay hidden");
    helper.visible = true;
    console.log("PASS wireframe visibility after search and edit cancellation");

    const realFetch = window.fetch;
    const releases = [];
    const pending = () => viewer.requestAnnotationFromGemini(0.5, 0.5, null);
    const loading = () => getComputedStyle(viewer.annotationLoadingEl).display !== "none";
    window.fetch = (url, init) => String(url).includes("/annotate")
      ? new Promise((resolve) => releases.push(() => resolve(Response.json([]))))
      : realFetch(url, init);
    try {
      const old = pending();
      check(loading(), "Expected loading while the request is pending");
      await load("/Apartment.sog");
      check(!loading(), "World switch should clear pending request state");
      const first = pending(), second = pending();
      releases[0]();
      await old;
      check(loading(), "Stale response cleared a new world's loading state");
      releases[2]();
      await second;
      check(loading(), "Concurrent request is still pending");
      releases[1]();
      await first;
      check(!loading(), "All current requests have settled");
    } finally {
      window.fetch = realFetch;
    }
    console.log("PASS stale and overlapping annotation requests");

    const restored = viewer.annotations[0];
    const tint = restored.fallbackTint;
    const matrix = tint.splatToBox.value;
    const local = fit.local;
    check(local.position.clone().applyMatrix4(matrix).length() < 1e-5, "Restored tint misses its center");
    const offset = new THREE.Vector3(0.1, -0.2, 0.3);
    const point = offset.clone().applyQuaternion(local.quaternion).add(local.position);
    check(point.applyMatrix4(matrix).distanceTo(offset) < 1e-5, "Restored tint axes do not match the box");
    console.log("PASS restored splat-local tint translation and rotation");

    // Like the measurement validator, seed movable annotations from real
    // storage indices. Put the unrelated same-label object first.
    await viewer.removeAnnotation(restored);
    const owner = viewer.objectHighlighter;
    const create = async (sourceObjectId, selected) => {
      const key = "multi-view:" + sourceObjectId;
      const result = await owner.selectIndices(key, selected);
      return viewer.createAnnotationElement(original.position, "Cabinet", {
        worldObb: fit.world, localObb: fit.local, initialObb: fit.world,
        selectionOwner: owner, selectionId: result.labelId, transformObjectId: key,
        liftedIndices: selected, sourceObjectId, manualBox: true,
      });
    };
    const other = await create("other", ids.slice(0, 10));
    const target = await create("target", ids.slice(10, 20));
    const click = (annotation) => annotation.element.querySelector(".annotation-label").click();
    click(other);
    click(target);
    check(viewer.activeTransformAnnotation === target && !other.transformControls &&
      !other.pill.visible && target.pill.visible, "Switch left the wrong object active");
    console.log("PASS direct switch between movable annotations");
    target.pill.setMode("rotate");
    click(target);
    check(!target.transformDirty && !owner.mask.hasTransformedMembers(), "Changing mode registered motion");
    viewer.surfaceMeasurement.host.assertGeometry();
    console.log("PASS measurement after a mode change without movement");

    const detection = {
      label: "Cabinet", objectId: "target", description: "Cabinet", peerDetections: [],
      captures: [{ slot: "front", snapshot: viewer.captureViewSnapshot() }],
      observations: [{ view: "front", visible: true, box: { xMin: 0.74, xMax: 0.995, yMin: 0.77, yMax: 0.977 } }],
    };
    const place = (id, selected = detection) =>
      viewer.annotateMultiViewObject(selected, () => true, { replaceManualId: id });
    const key = target.transformObjectId;
    const pose = new THREE.Matrix4().makeTranslation(1, 0, 0);
    owner.setTransform(key, pose);
    owner.setHighlightVisible(key, false);
    const records = () => viewer.annotationMetadataStore.list();
    const before = JSON.stringify(records());
    const splat = window.__sl.splat;
    const raycast = splat.raycast;
    try {
      splat.raycast = () => {};
      check(await place(target.apartmentId) === null, "A missed detection should fail");
    } finally {
      splat.raycast = raycast;
    }
    check(viewer.annotations.includes(target) && JSON.stringify(records()) === before &&
      owner.getTransform(key)?.equals(pose) && !owner.isHighlightVisible(key) &&
      owner.getIndexSelection(key)?.selectedIds.join() === target.liftedIndices.join(),
      "Failed rerun changed the original annotation, mask, pose or visibility");
    console.log("PASS failed rerun preserves the original selection");

    check(!viewer.findManualAnnotation("unknown", "Cabinet"), "Ambiguous label chose a manual box");
    check(await place(other.apartmentId) === null, "Stale confirmation should not authorize replacement");
    // Invalidate the caller the instant it observes the replacement mask.
    // A committed mask must still have its corresponding annotation.
    const uploads = owner.mask.uploadSubmissions;
    const placed = await viewer.annotateMultiViewObject(detection,
      () => owner.mask.uploadSubmissions === uploads,
      { replaceManualId: target.apartmentId });
    check(placed && placed.selectionId === target.selectionId && owner.getTransform(key).equals(new THREE.Matrix4()),
      "Successful rerun should reuse the label and reset its pose");
    check(viewer.annotations.length === 2 && viewer.annotations.includes(other) &&
      !viewer.annotations.includes(target) && viewer.spatialRegistry.has(other.apartmentId) &&
      records().length === 2 && records().some((r) => r.annotationId === other.apartmentId && r.manualBox) &&
      owner.getIndexSelection(other.transformObjectId)?.selectedIds.join() === other.liftedIndices.join(),
      "Replacement affected a peer with the same label");
    const changed = await place(other.apartmentId, { ...detection, objectId: "changed" });
    check(changed && !owner.getIndexSelection(other.transformObjectId) && owner.listIndexSelections().length === 2,
      "Explicit replacement under a changed detection ID left an orphan mask");
    console.log("PASS targeted replacement preserves same-label peers and retires obsolete labels");
  });
  assert.deepEqual(errors, []);
} finally {
  await browser?.close();
  await server.close();
}
