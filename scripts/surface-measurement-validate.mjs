// Run against Vite with VITE_ENABLE_GAUSSIAN_HIGHLIGHTING=true.
import assert from "node:assert/strict";
import { chromium } from "playwright";

const browser = await chromium.launch(process.env.CHROME_EXE ? {
  executablePath: process.env.CHROME_EXE,
  args: ["--use-angle=metal", "--ignore-gpu-blocklist"],
} : {});
const baseURL = process.env.WALL_MEASURE_URL ?? "http://127.0.0.1:5242";
const timings = [];
const errors = [];

try {
  const page = await browser.newPage({ viewport: { width: 1100, height: 720 } });
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("console", async (message) => {
    if (message.text().startsWith("[Surface Measurement]")) timings.push(await message.args()[1].jsonValue());
  });
  await page.goto(`${baseURL}/?wallMeasure=1`);
  await page.waitForFunction(() => window.__sl?.ready && window.__sl.splat.context.numSplats.value > 0);
  const panel = page.getByRole("region", { name: "Surface Measurement" });
  const open = () => panel.getByRole("button", { name: "Surface Measurement", exact: true }).click();
  const manual = () => panel.getByRole("button", { name: "Mark corners manually" }).click();
  const status = panel.locator("output");
  const vertices = () => page.evaluate(() => Array.from(window.__sl.viewer.surfaceMeasurement.group.children[0].geometry.attributes.position.array));
  const stage = async (name) => {
    try {
      await page.locator(`.surface-measurement[data-stage="${name}"]`).waitFor({ timeout: 8000 });
    } catch (error) {
      throw new Error(`Expected ${name}. Viewer says "${await status.textContent()}".`, { cause: error });
    }
  };
  const settle = () => page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  await settle();
  const marks = [[810, 223], [942, 223], [942, 400], [810, 400]];
  const clickMarks = async (corners = marks) => {
    for (const [x, y] of corners) await page.mouse.click(x, y);
  };
  await page.evaluate(() => {
    const { viewer, splat } = window.__sl;
    const original = splat.raycast.bind(splat);
    window.wallValidation = { requests: 0, casts: 0 };
    splat.raycast = (...args) => {
      window.wallValidation.casts++;
      return original(...args);
    };
    const fetchOriginal = window.fetch;
    window.fetch = (input, init) => {
      if (!String(input).includes("/annotate")) return fetchOriginal(input, init);
      window.wallValidation.requests++;
      return Promise.resolve(Response.json({ objects: [{
        label: "Cabinet", description: "Drawers", box: [0.77, 0.74, 0.977, 0.995],
      }] }));
    };
    if (!viewer.objectHighlighter) throw new Error("Enable Gaussian highlighting for this validator.");
  });

  // Exercise automatic proposals against a bounded, synthetic wall plane.
  await page.evaluate(() => {
    const { splat, camera, THREE } = window.__sl;
    window.wallValidation.restoreRaycast = splat.raycast;
    const normal = camera.getWorldDirection(new THREE.Vector3()).negate();
    const point = camera.getWorldPosition(new THREE.Vector3()).addScaledVector(normal, -5);
    const plane = new THREE.Plane().setFromNormalAndCoplanarPoint(normal, point);
    splat.raycast = (caster, hits) => {
      const hit = caster.ray.intersectPlane(plane, new THREE.Vector3());
      if (!hit) return;
      const ndc = hit.clone().project(camera);
      if (Math.abs(ndc.x) > 0.5 || Math.abs(ndc.y) > 0.5) return;
      hits.push({ point: hit, distance: caster.ray.origin.distanceTo(hit), object: splat });
    };
  });
  await open();
  await page.mouse.click(550, 360);
  await stage("edit");
  assert.match(await status.textContent(), /Proposed wall corners/);
  await panel.getByRole("button", { name: "Cancel measurement" }).click();
  console.log("PASS automatic wall proposal and cancellation");

  await open();
  await page.mouse.click(550, 360);
  await stage("edit");
  const beforeSnap = await vertices();
  await page.evaluate(() => {
    const { splat, camera, viewer, THREE } = window.__sl;
    const normal = camera.getWorldDirection(new THREE.Vector3()).negate();
    const eye = camera.getWorldPosition(new THREE.Vector3());
    const mesh = viewer.surfaceMeasurement.group.children[0];
    const blocked = new THREE.Vector3().fromBufferAttribute(mesh.geometry.attributes.position, 0).project(camera);
    const wall = new THREE.Plane().setFromNormalAndCoplanarPoint(normal, eye.clone().addScaledVector(normal, -4.975));
    const revealedWall = new THREE.Plane().setFromNormalAndCoplanarPoint(normal, eye.clone().addScaledVector(normal, -5.01));
    const foreground = new THREE.Plane().setFromNormalAndCoplanarPoint(normal, eye.clone().addScaledVector(normal, -4));
    window.wallValidation.blockCorner = true;
    splat.raycast = (caster, hits) => {
      const visibleWall = window.wallValidation.blockCorner ? wall : revealedWall;
      let point = caster.ray.intersectPlane(visibleWall, new THREE.Vector3());
      if (!point) return;
      const ndc = point.clone().project(camera);
      if (window.wallValidation.blockCorner && Math.abs(ndc.x - blocked.x) < 0.1 && Math.abs(ndc.y - blocked.y) < 0.1) {
        point = caster.ray.intersectPlane(foreground, new THREE.Vector3());
      }
      hits.push({ point, distance: caster.ray.origin.distanceTo(point), object: splat });
    };
  });
  await panel.getByRole("button", { name: "Snap to wall surface" }).click();
  await stage("edit");
  assert.match(await status.textContent(), /3 of 4 corners anchored/);
  const snapped = await vertices();
  assert.deepEqual(snapped.slice(0, 3), beforeSnap.slice(0, 3));
  assert.notDeepEqual(snapped.slice(3), beforeSnap.slice(3));
  const depths = await page.evaluate((positions) => {
    const { camera, THREE } = window.__sl;
    return [0, 3, 6, 9].map((offset) =>
      -new THREE.Vector3().fromArray(positions, offset).applyMatrix4(camera.matrixWorldInverse).z);
  }, snapped);
  assert.ok(Math.abs(depths[0] - 5) < 1e-5, `Expected plane depth at the blocked corner, got ${depths[0]}`);
  assert.ok(depths.slice(1).every((depth) => Math.abs(depth - 4.975) < 1e-5), `Expected Gaussian hit depths, got ${depths}`);
  await panel.getByRole("button", { name: "Confirm", exact: true }).click();
  assert.match(await status.textContent(), /Wall-local extents · Width .* scene units/);
  await panel.getByRole("button", { name: "Edit corners", exact: true }).click();
  assert.equal(await page.locator(".surface-measurement-dot.is-anchored:visible").count(), 3);
  await panel.getByRole("button", { name: "Cancel edits", exact: true }).click();
  assert.deepEqual(await vertices(), snapped);
  await page.evaluate(() => { window.wallValidation.blockCorner = false; });
  await panel.getByRole("button", { name: "Edit corners", exact: true }).click();
  await panel.getByRole("button", { name: "Snap to wall surface" }).click();
  await stage("edit");
  assert.match(await status.textContent(), /All four corners anchored/);
  const completedAnchors = await vertices();
  assert.notDeepEqual(completedAnchors.slice(0, 3), snapped.slice(0, 3));
  assert.deepEqual(completedAnchors.slice(3), snapped.slice(3));
  await panel.getByRole("button", { name: "Confirm", exact: true }).click();
  const knownLength = panel.getByLabel("Known distance");
  const unit = panel.getByLabel("Reference unit");
  const applyReference = panel.getByRole("button", { name: "Apply reference" });
  await panel.getByRole("button", { name: "Set reference measurement" }).click();
  await stage("reference");
  await clickMarks([[500, 360], [600, 360]]);
  await knownLength.fill("0");
  await applyReference.click();
  assert.match(await status.textContent(), /positive reference distance/);
  await knownLength.fill("8");
  await applyReference.click();
  await stage("confirmed");
  assert.match(await status.textContent(), /Estimated width .* ft\nArea .* ft²/);
  assert.doesNotMatch(await status.textContent(), /Scale check pending|Wall-local extents|scene units|corners anchored/);
  await panel.getByRole("button", { name: "Check scale" }).click();
  await clickMarks([[500, 385], [600, 385]]);
  await unit.selectOption("in");
  await knownLength.fill("96");
  await applyReference.click();
  assert.match(await status.textContent(), /96.0 in estimated, 96.0 in measured \(0.0% difference\)/);
  await panel.getByRole("button", { name: "Set reference measurement" }).click();
  await page.mouse.click(550, 360);
  await panel.getByRole("button", { name: "Cancel reference" }).click();
  assert.match(await status.textContent(), /0.0% difference/);
  assert.deepEqual(await vertices(), completedAnchors);
  await panel.getByRole("button", { name: "Clear scale" }).click();
  assert.doesNotMatch(await status.textContent(), /Estimated width/);
  console.log("PASS reference calibration, mixed-unit check, cancellation and reset");
  await panel.getByRole("button", { name: "Clear measurement" }).click();
  await panel.getByRole("button", { name: "Cancel measurement" }).click();
  await page.evaluate(() => {
    window.__sl.splat.raycast = window.wallValidation.restoreRaycast;
    delete window.wallValidation.restoreRaycast;
    window.wallValidation.casts = 0;
  });
  console.log("PASS Gaussian corner anchors, foreground rejection and later anchoring of an unobserved corner");
  const annotationTool = page.locator("#annotationToolButton");
  await annotationTool.click();
  await open();
  await manual();
  assert.doesNotMatch(await annotationTool.getAttribute("class"), /\bactive\b/);
  await annotationTool.click();
  assert.doesNotMatch(await annotationTool.getAttribute("class"), /\bactive\b/);
  await page.locator("canvas[data-engine]").evaluate((canvas) => {
    // Set a target and dispatch in the same task so it is pending at lock time.
    const { viewer, THREE } = window.__sl;
    viewer.cameraOrientTarget = new THREE.Quaternion();
    canvas.dispatchEvent(new MouseEvent("click", { clientX: 880, clientY: 323, bubbles: true }));
  });
  await stage("corners");
  assert.equal(await page.evaluate(() => window.__sl.viewer.cameraOrientTarget), null);
  assert.equal(await page.evaluate(() => window.__sl.viewer.controls.fpsMovement.enable), false);
  await clickMarks();
  await stage("edit");
  assert.equal(await page.evaluate(() => window.wallValidation.casts), 26);
  const beforeEdit = await vertices();
  await page.mouse.move(...marks[0]);
  await page.mouse.down();
  await page.mouse.move(827, 235, { steps: 4 });
  await page.mouse.up();
  const afterEdit = await vertices();
  assert.notDeepEqual(afterEdit.slice(0, 3), beforeEdit.slice(0, 3));
  assert.deepEqual(afterEdit.slice(3), beforeEdit.slice(3));
  assert.equal(await page.evaluate(() => window.wallValidation.casts), 26);

  await panel.getByRole("button", { name: "Confirm", exact: true }).click();
  await page.mouse.click(880, 323);
  assert.match(await status.textContent(), /Wall-local extents[\s\S]+Area.+scene units²/);
  const anchored = await page.evaluate(() => {
    const { viewer, THREE } = window.__sl;
    const group = viewer.surfaceMeasurement.group;
    const render = viewer.renderer.render;
    let hiddenDuringCapture = false;
    viewer.renderer.render = function (...args) {
      hiddenDuringCapture = !group.visible;
      return render.apply(this, args);
    };
    try { viewer.captureViewSnapshot(); } finally { viewer.renderer.render = render; }
    const visibleAfterCapture = group.visible;
    const home = viewer.cameraRig.position.clone();
    viewer.cameraRig.position.x += 0.15;
    viewer.camera.updateWorldMatrix(true, false);
    const corners = viewer.surfaceMeasurement.confirmed.corners;
    const ndc = corners.reduce((sum, p) => sum.add(p), new THREE.Vector3()).divideScalar(4).project(viewer.camera);
    return {
      hiddenDuringCapture, visibleAfterCapture, rooted: group.parent === viewer.scene, home: home.toArray(),
      pixel: [(ndc.x + 1) * 550, (1 - ndc.y) * 360],
    };
  });
  assert.ok(anchored.hiddenDuringCapture && anchored.visibleAfterCapture && anchored.rooted);
  assert.deepEqual(await vertices(), afterEdit);
  await panel.getByRole("button", { name: "Exit measurement" }).click();
  await open();
  await page.mouse.click(...anchored.pixel);
  assert.match(await status.textContent(), /Area/);
  const originalDimensions = await status.textContent();
  const reopenCorners = async () => {
    await panel.getByRole("button", { name: "Edit corners", exact: true }).click();
    await stage("edit");
    assert.equal(await page.locator(".surface-measurement-dot:visible").count(), 4);
    assert.deepEqual(await vertices(), afterEdit);
  };
  const dragReopenedCorner = async () => {
    const handle = await page.locator(".surface-measurement-dot:visible").first().boundingBox();
    assert.ok(handle);
    const x = handle.x + handle.width / 2, y = handle.y + handle.height / 2;
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x, y + 24, { steps: 4 });
    await page.mouse.up();
    assert.notDeepEqual((await vertices()).slice(0, 3), afterEdit.slice(0, 3));
    assert.deepEqual((await vertices()).slice(3), afterEdit.slice(3));
  };
  await reopenCorners();
  await dragReopenedCorner();
  await panel.getByRole("button", { name: "Cancel edits", exact: true }).click();
  assert.deepEqual(await vertices(), afterEdit);
  assert.equal(await status.textContent(), originalDimensions);
  await reopenCorners();
  await dragReopenedCorner();
  await panel.getByRole("button", { name: "Confirm", exact: true }).click();
  assert.match(await status.textContent(), /Area/);
  assert.notEqual(await status.textContent(), originalDimensions);
  assert.equal(await page.evaluate(() => window.wallValidation.casts), 26);
  await panel.getByRole("button", { name: "Exit measurement" }).click();
  await page.evaluate((home) => window.__sl.viewer.cameraRig.position.fromArray(home), anchored.home);
  await settle();
  await page.mouse.click(880, 323);
  assert.equal(await status.isVisible(), false);
  assert.equal(await page.evaluate(() => window.wallValidation.requests), 0);
  console.log("PASS fit, edit, confirm, reopen after moving the camera, cancel edits, capture exclusion and annotation click isolation");

  await open();
  await panel.getByRole("button", { name: "Clear measurement" }).click();
  await manual();
  await page.mouse.click(880, 323);
  await stage("corners");
  await page.evaluate(() => {
    const camera = window.__sl.camera;
    camera.position.x += 0.1;
  });
  await stage("seed");
  assert.match(await status.textContent(), /Camera pose/);
  await page.evaluate(() => { window.__sl.camera.position.x -= 0.1; });
  await settle();
  await page.mouse.click(880, 323);
  await stage("corners");
  await page.setViewportSize({ width: 1080, height: 720 });
  await stage("seed");
  assert.match(await status.textContent(), /projection or viewport/);
  await page.setViewportSize({ width: 1100, height: 720 });
  await settle();
  await page.mouse.click(880, 323);
  await stage("corners");
  // The last point starts a genuine fit, then the next click cancels it.
  await clickMarks();
  await stage("fitting");
  await panel.getByRole("button", { name: "Cancel measurement" }).click();
  const cancelledAt = await page.evaluate(() => window.wallValidation.casts);
  await page.waitForTimeout(200);
  assert.equal(await page.evaluate(() => window.wallValidation.casts), cancelledAt);
  await stage("off");
  assert.equal(await page.evaluate(() => window.__sl.viewer.controls.pointerControls.enable), true);
  console.log("PASS camera and viewport invalidation, cancellable sampling and control restoration");

  // Exercise the normal annotation click path with a local response.
  await annotationTool.click();
  await page.mouse.click(1015, 592);
  await page.waitForFunction(() => window.__sl.viewer.annotations.some((a) => a.label === "Cabinet" && a.worldObb));
  await annotationTool.click();
  assert.equal(await page.evaluate(() => window.wallValidation.requests), 1);
  await page.evaluate(async () => {
    // A single-view annotation has no move controls. Seed an exact-index
    // annotation from its fitted OBB and real committed splat membership.
    const { viewer } = window.__sl;
    const original = viewer.annotations.find((annotation) => annotation.label === "Cabinet");
    const owner = original.selectionOwner;
    const fit = viewer.lastClusterFit;
    const ids = owner.mask.getSelectedIds(original.selectionId);
    await viewer.removeAnnotation(original);
    const selection = await owner.selectIndices("validate:cabinet", ids);
    viewer.createAnnotationElement(original.position, "Cabinet", {
      worldObb: fit.world, localObb: fit.local, initialObb: fit.world, selectionOwner: owner,
      selectionId: selection.labelId, transformObjectId: "validate:cabinet", liftedIndices: ids,
    });
  });
  const label = page.locator(".annotation-container").filter({ hasText: "Cabinet" }).locator(".annotation-pin");
  await label.click();
  await page.waitForFunction(() => !!window.__sl.viewer.activeTransformAnnotation);
  await open();
  assert.match(await status.textContent(), /Close the active editing tool/);
  console.log("PASS annotation selection and transform input ownership");

  // Follow the active Translate gizmo's X handle with a real pointer stroke.
  const gizmo = await page.evaluate(() => {
    const { viewer, THREE } = window.__sl;
    const pivot = viewer.activeTransformAnnotation.transformPivot.getWorldPosition(new THREE.Vector3());
    const screen = (p) => {
      const ndc = p.project(viewer.camera);
      return [(ndc.x + 1) * 550, (1 - ndc.y) * 360];
    };
    const a = screen(pivot.clone()), b = screen(pivot.add(new THREE.Vector3(1, 0, 0)));
    return { x: a[0], y: a[1], direction: Math.sign(b[0] - a[0]) };
  });
  for (const offset of [36, 26, 46, 16, 56, 66, 76, 86]) {
    const x = gizmo.x + offset * gizmo.direction;
    await page.mouse.move(x, gizmo.y);
    const axis = await page.evaluate(() => window.__sl.viewer.activeTransformAnnotation.transformControls.axis);
    if (axis !== "X") continue;
    await page.mouse.down();
    await page.mouse.move(x + 38 * gizmo.direction, gizmo.y, { steps: 5 });
    await page.mouse.up();
    break;
  }
  assert.equal(await page.evaluate(() => window.__sl.viewer.activeTransformAnnotation.transformDirty), true);
  await page.getByRole("button", { name: "Close object controls" }).click();
  await open();
  await page.mouse.click(880, 323);
  assert.match(await status.textContent(), /Reset moved objects/);
  assert.equal(await page.evaluate(() => window.__sl.viewer.controls.fpsMovement.enable), true);
  await page.keyboard.press("Escape");
  await label.click();
  await page.getByRole("button", { name: /Reset/ }).click();
  console.log("PASS object translation, source geometry guard and reset");

  for (const [action, pendingText] of [["subtract-brush", /[1-9]\d* pending removals?/], ["add-brush", /[1-9]\d* pending additions?/]]) {
    await page.locator(`[data-action="${action}"]`).click();
    const brush = page.getByRole("dialog", { name: /Gaussians for Cabinet/ });
    await brush.waitFor();
    await open();
    assert.match(await status.textContent(), /Close the active editing tool/);
    if (action === "add-brush") {
      await brush.getByRole("slider", { name: /margin/ }).fill("0.18");
      await brush.getByRole("button", { name: "Refresh Candidates" }).click();
      await page.waitForFunction(() => window.__sl.viewer.brushSession.candidateState === "ready");
    }
    const screen = await page.evaluate(() => {
      const session = window.__sl.viewer.brushSession;
      const { screen, valid } = session.projection;
      for (let i = 0; i < valid.length; i++) {
        const x = screen[2 * i], y = screen[2 * i + 1];
        if (valid[i] && document.elementFromPoint(x, y) === session.options.domElement) return [x, y];
      }
      return null;
    });
    assert.ok(screen, "Brush should have a visible candidate");
    await page.mouse.click(...screen);
    assert.match(await brush.locator(".subtract-brush__stats").textContent(), pendingText);
    const apply = brush.getByRole("button", { name: "Apply" });
    assert.ok(await apply.isEnabled());
    await apply.click();
    await brush.waitFor({ state: "detached" });
    console.log(`PASS ${action} stroke and commit`);
  }
  await page.keyboard.press("Escape");
  await open();
  await page.evaluate(() => { window.__sl.splat.scale.x = 1.1; });
  await page.mouse.click(880, 323);
  assert.match(await status.textContent(), /uniformly scaled/);
  await page.evaluate(() => { window.__sl.splat.scale.x = 1; });
  await settle();
  await manual();
  await page.mouse.click(880, 323);
  await stage("corners");
  // Exercise the inverse ownership guards as well.
  assert.deepEqual(await page.evaluate(() => {
    const { viewer } = window.__sl;
    const annotation = viewer.annotations[0];
    viewer.attachAnnotationTransform(annotation);
    return [viewer.beginBoxEdit(annotation), viewer.beginSubtractBrush(annotation), viewer.beginAddBrush(annotation), !!viewer.activeTransformAnnotation];
  }), [false, false, false, false]);
  await clickMarks();
  await stage("edit");
  await panel.getByRole("button", { name: "Confirm", exact: true }).click();
  await page.evaluate(() => {
    const { viewer } = window.__sl;
    window.wallValidation.disposed = 0;
    const group = viewer.surfaceMeasurement.group;
    for (const child of group.children) {
      child.geometry.addEventListener("dispose", () => window.wallValidation.disposed++);
      child.material.addEventListener("dispose", () => window.wallValidation.disposed++);
    }
    return window.__sl.load("/office_space.sog");
  });
  await stage("off");
  assert.deepEqual(await page.evaluate(() => {
    const { viewer } = window.__sl;
    return [viewer.measurementViewLocked, viewer.surfaceMeasurement.group.parent, window.wallValidation.disposed];
  }), [false, null, 4]);
  await open();
  await manual();
  await page.mouse.click(850, 290);
  await stage("corners");
  await page.evaluate(() => window.__sl.load("/Apartment.sog"));
  await stage("off");
  assert.ok(await page.evaluate(() => window.__sl.viewer.controls.fpsMovement.enable));
  assert.deepEqual(errors, []);
  console.log("PASS identity-label measurement after brush commits, scene cleanup and stale draft release");
  console.log("Apartment timings (ms)", JSON.stringify(timings));
} finally {
  await browser.close();
}
