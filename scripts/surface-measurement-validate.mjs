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
  const open = () => panel.getByRole("button", { name: "Measure wall", exact: true }).click();
  const more = panel.locator("details");
  const showMore = async () => {
    if (await more.getAttribute("open") === null) await more.locator("summary").click();
  };
  const option = async (name) => {
    await showMore();
    await panel.getByRole("button", { name, exact: true }).click();
  };
  const manual = async () => {
    const button = panel.getByRole("button", { name: "Mark corners manually" });
    if (!await button.isVisible()) await showMore();
    await button.click();
  };
  const status = panel.locator("output");
  const projection = panel.getByLabel("Camera projection");
  const switchProjection = async (mode) => {
    await showMore();
    await projection.selectOption(mode);
    await more.locator("summary").click();
  };
  const accept = panel.getByRole("button", { name: "Accept", exact: true });
  const adjust = panel.getByRole("button", { name: "Adjust corners", exact: true });
  const dragCorner = async (index, dx, dy) => {
    const handle = await page.locator(".surface-measurement-dot:visible").nth(index).boundingBox();
    assert.ok(handle);
    const x = handle.x + handle.width / 2, y = handle.y + handle.height / 2;
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + dx, y + dy, { steps: 4 });
    await page.mouse.up();
    await stage("edit");
  };
  const cameraState = () => page.evaluate(() => {
    const { camera } = window.__sl;
    camera.updateWorldMatrix(true, false);
    return { pose: camera.matrixWorld.toArray(), projection: camera.projectionMatrix.toArray(), type: camera.type };
  });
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
    window.wallValidation = { requests: 0, wallRequests: 0, casts: 0, wallReply: "valid" };
    splat.raycast = (...args) => {
      window.wallValidation.casts++;
      return original(...args);
    };
    const fetchOriginal = window.fetch;
    window.fetch = (input, init) => {
      if (!String(input).includes("/annotate")) return fetchOriginal(input, init);
      if (document.querySelector('.surface-measurement[data-stage="fitting"]')) {
        const state = window.wallValidation;
        state.wallRequests++;
        const { image, clickX, clickY } = JSON.parse(init.body);
        state.wallRequest = { image: image.startsWith("data:image/"), clickX, clickY };
        if (state.wallReply === "unavailable") return Promise.resolve(Response.json({}, { status: 503 }));
        if (state.wallReply === "pending") {
          return new Promise((_resolve, reject) => {
            init.signal.addEventListener("abort", () => {
              state.wallAborted = true;
              reject(init.signal.reason);
            }, { once: true });
          });
        }
        return Promise.resolve(Response.json({ objects: [
          { label: "Picture on the wall", box: [0.48, 0.48, 0.52, 0.52] },
          { label: "Accent wall", box: state.wallReply === "clipped" ? [0, 0.23, 0.77, 0.77] : [0.23, 0.23, 0.77, 0.77] },
        ] }));
      }
      window.wallValidation.requests++;
      return Promise.resolve(Response.json({ objects: [{
        label: "Cabinet", description: "Drawers", box: [0.77, 0.74, 0.977, 0.995],
      }] }));
    };
    if (!viewer.objectHighlighter) throw new Error("Enable Gaussian highlighting for this validator.");
  });

  // Exercise the automatic workflow against a bounded, fixed wall in world space.
  await switchProjection("orthographic");
  await page.evaluate(() => {
    const { splat, camera, THREE } = window.__sl;
    window.wallValidation.restoreRaycast = splat.raycast;
    camera.updateWorldMatrix(true, false);
    const frame = camera.clone();
    frame.matrixWorldInverse.copy(camera.matrixWorldInverse);
    const normal = camera.getWorldDirection(new THREE.Vector3()).negate();
    const eye = camera.getWorldPosition(new THREE.Vector3());
    window.wallValidation.blockCorner = false;
    window.wallValidation.surfaceDepth = 5;
    splat.raycast = (caster, hits) => {
      const state = window.wallValidation;
      const plane = new THREE.Plane().setFromNormalAndCoplanarPoint(normal,
        eye.clone().addScaledVector(normal, -state.surfaceDepth));
      let hit = caster.ray.intersectPlane(plane, new THREE.Vector3());
      if (!hit) return;
      const ndc = hit.clone().project(frame);
      if (Math.abs(ndc.x) > 0.5 || Math.abs(ndc.y) > 0.5) return;
      if (state.blockCorner && ndc.x < -0.36 && ndc.y > 0.36) {
        hit = caster.ray.intersectPlane(plane.clone().translate(normal), new THREE.Vector3());
      }
      hits.push({ point: hit, distance: caster.ray.origin.distanceTo(hit), object: splat });
    };
  });
  await open();
  await page.mouse.click(550, 360);
  await stage("edit");
  assert.deepEqual(await page.evaluate(() => window.wallValidation.wallRequest), { image: true, clickX: 0.5, clickY: 0.5 });
  assert.match(await status.textContent(), /Review the dimensions/);
  const previewLabels = page.locator(".surface-measurement-dimension:visible");
  assert.equal(await previewLabels.count(), 2);
  assert.match(await previewLabels.first().textContent(), /Width .*scene units/);
  assert.equal(await page.locator(".surface-measurement-dot:visible").count(), 0);
  assert.ok(await accept.isEnabled());
  await panel.getByRole("button", { name: "Cancel measurement" }).click();

  await page.evaluate(() => { window.wallValidation.wallReply = "clipped"; });
  await open();
  await page.mouse.click(550, 360);
  await stage("reframe");
  assert.match(await status.textContent(), /Top wall edge is clipped.*Reframe/);
  assert.ok(await page.locator(".surface-measurement-edge").isVisible());
  assert.equal(await accept.count(), 0);
  assert.ok(await panel.getByRole("button", { name: "Mark corners manually" }).isEnabled());
  await option("Zoom out");
  await more.locator("summary").click();
  await panel.getByRole("button", { name: "Recheck wall" }).click();
  await stage("edit");
  assert.ok(await accept.isEnabled());
  assert.equal(await page.evaluate(() => window.wallValidation.wallRequests), 2);
  await panel.getByRole("button", { name: "Cancel measurement" }).click();
  await option("Zoom in");
  await more.locator("summary").click();

  for (const reply of ["unavailable", "pending"]) {
    await page.evaluate((reply) => { window.wallValidation.wallReply = reply; }, reply);
    await open();
    await page.mouse.click(550, 360);
    if (reply === "unavailable") {
      await stage("seed");
      assert.match(await status.textContent(), /Gemini is unavailable/i);
      assert.ok(await panel.getByRole("button", { name: "Mark corners manually" }).isEnabled());
    } else await page.waitForFunction(() => window.wallValidation.wallRequests === 4);
    await panel.getByRole("button", { name: "Cancel measurement" }).click();
  }
  await page.waitForFunction(() => window.wallValidation.wallAborted);
  await page.evaluate(() => { window.wallValidation.wallReply = "valid"; });
  console.log("PASS wall preview, clipped edge highlight, reframe and recheck without resending to Gemini, outage and cancellation");

  await open();
  await page.mouse.click(550, 360);
  await stage("edit");
  await adjust.click();
  const beforeSnap = await vertices();
  await page.evaluate(() => { window.wallValidation.surfaceDepth = 4.975; });
  await dragCorner(1, -5, 3);
  assert.ok(await accept.isEnabled(), await status.textContent());
  const snapped = await vertices();
  assert.deepEqual(snapped.slice(0, 3), beforeSnap.slice(0, 3));
  assert.notDeepEqual(snapped.slice(3, 6), beforeSnap.slice(3, 6));
  assert.deepEqual(snapped.slice(6), beforeSnap.slice(6));
  assert.equal(await page.locator(".surface-measurement-dot.is-anchored:visible").count(), 1);
  await page.evaluate(() => { window.wallValidation.blockCorner = true; });
  await dragCorner(0, 5, 2);
  assert.ok(await accept.isDisabled(), "An edge obscured by foreground geometry must block acceptance");
  assert.ok(await page.locator(".surface-measurement-edge").isVisible());
  assert.equal(await page.locator(".surface-measurement-dot.is-anchored:visible").count(), 1);
  await page.evaluate(() => { window.wallValidation.blockCorner = false; });
  await dragCorner(0, -5, -2);
  assert.ok(await accept.isEnabled(), await status.textContent());
  assert.equal(await page.locator(".surface-measurement-dot.is-anchored:visible").count(), 2);
  await accept.click();
  assert.match(await status.textContent(), /Width .* scene units/);
  const confirmedVertices = await vertices();
  const knownLength = panel.getByLabel("Known distance");
  const unit = panel.getByLabel("Reference unit");
  const applyReference = panel.getByRole("button", { name: "Apply reference" });
  await panel.getByRole("button", { name: "Set scale", exact: true }).click();
  await stage("reference");
  assert.ok(await projection.isDisabled());
  await clickMarks([[500, 360], [600, 360]]);
  await knownLength.fill("0");
  await applyReference.click();
  assert.match(await status.textContent(), /positive reference distance/);
  await knownLength.fill("8");
  await applyReference.click();
  await stage("confirmed");
  assert.match(await status.textContent(), /Estimated width .* ft\nArea .* ft²/);
  assert.match(await previewLabels.first().textContent(), /Width ≈.* ft/);
  assert.equal(await panel.getByRole("button", { name: "Check scale" }).count(), 0);
  assert.equal(await panel.getByRole("button", { name: "Set scale", exact: true }).count(), 0);
  await option("Check scale");
  await clickMarks([[500, 385], [600, 385]]);
  await unit.selectOption("in");
  await knownLength.fill("96");
  await applyReference.click();
  assert.match(await status.textContent(), /96.0 in estimated, 96.0 in measured \(0.0% difference\)/);
  await option("Change scale");
  await page.mouse.click(550, 360);
  await panel.getByRole("button", { name: "Cancel reference" }).click();
  assert.match(await status.textContent(), /0.0% difference/);
  assert.deepEqual(await vertices(), confirmedVertices);
  const calibratedDimensions = await status.textContent();
  await switchProjection("perspective");
  const perspective = await cameraState();
  await switchProjection("orthographic");
  const orthographic = await cameraState();
  assert.equal(orthographic.type, "OrthographicCamera");
  assert.deepEqual(orthographic.pose, perspective.pose);
  assert.equal(await status.textContent(), calibratedDimensions);
  await switchProjection("perspective");
  assert.deepEqual(await cameraState(), perspective);
  await option("Face wall");
  assert.equal(await projection.inputValue(), "orthographic");
  assert.deepEqual(await vertices(), confirmedVertices);
  const align = await page.evaluate(() => {
    const { viewer, camera, THREE } = window.__sl;
    const { plane, corners } = viewer.surfaceMeasurement.confirmed;
    return {
      alignment: Math.abs(plane.normal.dot(camera.getWorldDirection(new THREE.Vector3()))),
      corners: corners.map((corner) => corner.clone().project(camera).toArray()),
    };
  });
  assert.ok(align.alignment > 1 - 1e-8);
  assert.ok(align.corners.flat().every((value) => Math.abs(value) < 1));
  const wallView = await cameraState();
  await option("Zoom in");
  assert.notDeepEqual((await cameraState()).projection, wallView.projection);
  await option("Zoom out");
  await more.locator("summary").click();
  await adjust.click();
  await stage("edit");
  assert.ok(await projection.isDisabled());
  await panel.getByRole("button", { name: "Cancel edits", exact: true }).click();
  await option("Return to previous view");
  assert.deepEqual(await cameraState(), perspective);
  assert.deepEqual(await vertices(), confirmedVertices);
  assert.equal(await status.textContent(), calibratedDimensions);
  await panel.getByRole("button", { name: "Measure another wall" }).click();
  await page.mouse.click(550, 360);
  await stage("edit");
  assert.match(await previewLabels.first().textContent(), /Width ≈.* ft/);
  await accept.click();
  await option("Clear scale");
  assert.doesNotMatch(await status.textContent(), /Estimated width/);
  console.log("PASS automatic snapping, edited-edge validation, reusable calibration, secondary menu and camera controls");
  await panel.getByRole("button", { name: "Measure another wall" }).click();
  await panel.getByRole("button", { name: "Cancel measurement" }).click();
  await page.evaluate(() => {
    window.__sl.splat.raycast = window.wallValidation.restoreRaycast;
    delete window.wallValidation.restoreRaycast;
    window.wallValidation.casts = 0;
  });
  // The center ray is common to both views and should hit the same real Gaussian surface.
  const centerHit = () => page.evaluate(() => window.__sl.viewer.splatRay(0.5, 0.5)?.intersection?.point.toArray());
  const originalHit = await centerHit();
  assert.ok(originalHit);
  await switchProjection("orthographic");
  await settle();
  const orthoHit = await centerHit();
  assert.ok(orthoHit?.every((value, i) => Math.abs(value - originalHit[i]) < 1e-5));
  const snapshot = await page.evaluate(() => {
    const { viewer, shaderErrors, glError } = window.__sl;
    const snapshot = viewer.captureViewSnapshot();
    const buffer = document.createElement("canvas");
    buffer.width = buffer.height = 16;
    const ctx = buffer.getContext("2d");
    ctx.drawImage(viewer.renderer.domElement, 0, 0, 16, 16);
    const pixels = ctx.getImageData(0, 0, 16, 16).data;
    return {
      projection: snapshot.camera.projectionKind, shaderErrors, glError: glError(),
      colors: new Set(Array.from({ length: 256 }, (_, i) => pixels.slice(4 * i, 4 * i + 4).join(","))).size,
    };
  });
  assert.equal(snapshot.projection, "orthographic");
  assert.ok(snapshot.colors > 16, "Expected a rendered Gaussian scene in orthographic projection");
  assert.deepEqual(snapshot.shaderErrors, []);
  assert.equal(snapshot.glError, 0);
  // Fit actual Gaussian hits in orthographic mode using the same physical
  // target as the perspective manual test, projected into the active camera.
  await switchProjection("perspective");
  const worldMarks = await page.evaluate((pixels) => {
    const { viewer } = window.__sl;
    return pixels.map(([x, y]) => viewer.splatRay(x / 1100, y / 720)?.intersection?.point.toArray());
  }, [[880, 323], ...marks]);
  assert.ok(worldMarks.every(Boolean));
  await switchProjection("orthographic");
  const orthoMarks = await page.evaluate((points) => {
    const { camera, THREE } = window.__sl;
    return points.map((point) => {
      const ndc = new THREE.Vector3().fromArray(point).project(camera);
      return [(1 + ndc.x) * 550, (1 - ndc.y) * 360];
    });
  }, worldMarks);
  await open();
  await manual();
  await clickMarks(orthoMarks);
  await stage("edit");
  await accept.click();
  assert.match(await status.textContent(), /Width .*scene units/);
  await panel.getByRole("button", { name: "Measure another wall" }).click();
  await panel.getByRole("button", { name: "Cancel measurement" }).click();
  await switchProjection("perspective");
  await page.evaluate(() => { window.wallValidation.casts = 0; });
  console.log("PASS real Gaussian rendering, center picking and manual fitting in orthographic projection");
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
  await adjust.click();
  await page.mouse.move(...marks[0]);
  await page.mouse.down();
  await page.mouse.move(827, 235, { steps: 4 });
  await page.mouse.up();
  await stage("edit");
  const afterEdit = await vertices();
  assert.notDeepEqual(afterEdit.slice(0, 3), beforeEdit.slice(0, 3));
  assert.deepEqual(afterEdit.slice(3), beforeEdit.slice(3));
  assert.ok(await page.evaluate(() => window.wallValidation.casts > 26));

  await accept.click();
  await page.mouse.click(880, 323);
  assert.match(await status.textContent(), /Width [\s\S]+Area.+scene units²/);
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
    await panel.getByRole("button", { name: "Adjust corners", exact: true }).click();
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
    await stage("edit");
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
  await accept.click();
  assert.match(await status.textContent(), /Area/);
  assert.notEqual(await status.textContent(), originalDimensions);
  assert.ok(await page.evaluate(() => window.wallValidation.casts > 26));
  await panel.getByRole("button", { name: "Exit measurement" }).click();
  await page.evaluate((home) => window.__sl.viewer.cameraRig.position.fromArray(home), anchored.home);
  await settle();
  await page.mouse.click(880, 323);
  assert.equal(await status.isVisible(), false);
  assert.equal(await page.evaluate(() => window.wallValidation.requests), 0);
  console.log("PASS fit, edit, confirm, reopen after moving the camera, cancel edits, capture exclusion and annotation click isolation");

  await open();
  await panel.getByRole("button", { name: "Measure another wall" }).click();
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
  await switchProjection("orthographic");
  const boxEditCamera = await page.evaluate(() => {
    const { viewer, diagnostics } = window.__sl;
    if (!viewer.beginBoxEdit(viewer.annotations[0])) return null;
    viewer.boxEditSession.update();
    return {
      session: viewer.boxEditSession.options.camera.type,
      diagnostics: diagnostics.captureLiveState().camera.cameraType,
      handleScale: viewer.boxEditSession.handles.values().next().value.scale.x,
    };
  });
  assert.equal(boxEditCamera?.session, "OrthographicCamera");
  assert.equal(boxEditCamera?.diagnostics, "OrthographicCamera");
  assert.ok(boxEditCamera.handleScale > 0 && Number.isFinite(boxEditCamera.handleScale));
  await page.waitForFunction(() => document.querySelector(".surface-measurement-view select").disabled);
  await page.evaluate(() => {
    const { viewer } = window.__sl;
    viewer.endBoxEdit(viewer.annotations[0], { reopen: false });
  });
  await switchProjection("perspective");
  console.log("PASS orthographic box edit and diagnostics camera");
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
  await accept.click();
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
  await page.goto(baseURL);
  await page.waitForFunction(() => !!window.__sl?.camera);
  assert.equal(await page.getByLabel("Camera projection").count(), 0);
  assert.equal((await cameraState()).type, "PerspectiveCamera");
  console.log("PASS camera projection controls stay behind the wall measurement flag");
  console.log("Apartment timings (ms)", JSON.stringify(timings));
} finally {
  await browser.close();
}
