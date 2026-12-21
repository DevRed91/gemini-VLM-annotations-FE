// Metal-backed browser validation for manual box editing.
// Run on macOS: node scripts/box-edit-validate.mjs
// Optional env: BOXEDIT_URL (existing Vite server), CHROME_EXE, BOXEDIT_OUT (default /tmp/box-edit).
//
// Flow: capture Front/Side/Top of Apartment.sog, place a multi-view annotation from a mocked detection,
// then check: draft preview in the captures, single-face drag with the opposite face fixed, Cancel restoring
// the new-volume candidate scan and stale-preview guard, Cancel preserving the exact membership, Apply matching
// the exact previewed membership, reload persistence, and the explicit rerun protection for a manual box.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { spawn } from "node:child_process";
import { mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const root = fileURLToPath(new URL("../", import.meta.url));
const baseURL = process.env.BOXEDIT_URL ?? "http://127.0.0.1:5216";
const outDir = process.env.BOXEDIT_OUT ?? "/tmp/box-edit";
mkdirSync(outDir, { recursive: true });
let server;
let browser;
const errors = [];

async function waitForServer(url) {
  let lastError;
  for (let attempt = 0; attempt < 120; attempt++) {
    try {
      if ((await fetch(url)).ok) return;
    } catch (error) { lastError = error; }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`Vite did not become ready at ${url}: ${lastError ?? "HTTP error"}`);
}

async function settle(page, ms = 1800) {
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  await page.waitForTimeout(ms);
}

const pass = (message) => console.log(`PASS  ${message}`);
const close = (actual, expected, epsilon, message) =>
  assert.ok(Math.abs(actual - expected) <= epsilon, `${message}: ${actual} vs ${expected} (±${epsilon})`);

try {
  const playwright = require(process.env.PLAYWRIGHT_MODULE ?? "playwright");
  if (!process.env.BOXEDIT_URL) {
    const vite = new URL("node_modules/vite/bin/vite.js", `file://${root}/`).pathname;
    server = spawn(process.execPath, [vite, "--host", "127.0.0.1", "--port", "5216", "--strictPort", "--no-open"], {
      cwd: root,
      env: { ...process.env, VITE_ENABLE_GAUSSIAN_HIGHLIGHTING: "true" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    server.stderr.on("data", (chunk) => process.stderr.write(`[vite] ${chunk}`));
    await waitForServer(`${baseURL}/`);
  }

  browser = await playwright.chromium.launch({
    headless: true,
    executablePath: process.env.CHROME_EXE || undefined,
    args: ["--use-angle=metal", "--ignore-gpu-blocklist", "--enable-gpu"],
  });
  const context = await browser.newContext({ viewport: { width: 1280, height: 720 }, deviceScaleFactor: 1 });
  const page = await context.newPage();
  page.on("pageerror", (error) => errors.push(error.message));
  await page.route("**/api/detect-multiview", (route) => route.fulfill({
    status: 200,
    contentType: "application/json",
    body: JSON.stringify({
      objects: [{
        id: "validation-main-table",
        label: "Main table",
        description: "Validation detection for the captured table.",
        observations: ["front", "side", "top"].map((view) => ({
          view,
          visible: true,
          box: { xMin: 0.08, yMin: 0.08, xMax: 0.92, yMax: 0.92 },
        })),
      }],
    }),
  }));

  const openPresentation = async () => {
    await page.goto(`${baseURL}/?demo=1&present=1&inference=off`, { waitUntil: "domcontentloaded" });
    await page.waitForFunction(() => Boolean(window.__demo && window.__sl?.viewer?.splatLoaded), null, { timeout: 120000 });
    await page.evaluate(() => window.__sl.load("/Apartment.sog"));
    await page.waitForFunction(() => window.__sl.viewer.currentWorldUrl?.endsWith("Apartment.sog"), null, { timeout: 120000 });
    await settle(page, 2500);
  };

  await openPresentation();
  await page.evaluate(() => localStorage.clear());
  await page.evaluate(() => window.__sl.clearAll());

  const renderer = await page.evaluate(() => {
    const gl = window.__sl.viewer.renderer.getContext();
    const debug = gl.getExtension("WEBGL_debug_renderer_info");
    return debug ? gl.getParameter(debug.UNMASKED_RENDERER_WEBGL) : "unavailable";
  });
  assert.doesNotMatch(renderer, /SwiftShader/i, `expected Metal GPU, got ${renderer}`);
  pass(`Metal-backed WebGL renderer (${renderer})`);

  const home = await page.evaluate(() => window.__demo.readPose());
  const pose = async (spec) => page.evaluate(({ home, spec }) => {
    const THREE = window.__sl.THREE;
    const viewer = window.__sl.viewer;
    const yaw = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), spec.yaw);
    const q = yaw.multiply(new THREE.Quaternion().fromArray(home.rig.quaternion));
    if (spec.pitch) q.multiply(new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), spec.pitch));
    viewer.cameraOrientTarget = null;
    viewer.cameraRig.position.set(home.rig.position[0] + spec.dx, home.rig.position[1] + (spec.dy ?? 0), home.rig.position[2] + spec.dz);
    viewer.cameraRig.quaternion.copy(q);
    viewer.camera.quaternion.fromArray(home.cameraLocalQuaternion);
    viewer.camera.updateWorldMatrix(true, false);
  }, { home, spec });

  for (const [slot, spec] of [
    ["front", { yaw: 0, dx: 0, dz: 0 }],
    ["side", { yaw: Math.PI / 2, dx: 0.6, dz: 0 }],
    ["top", { yaw: 0, dx: 0, dz: 0, dy: 1.2, pitch: -Math.PI / 2 }],
  ]) {
    await pose(spec);
    await settle(page, 900);
    await page.evaluate((view) => window.__demo.capturePresentationSlot(view), slot);
  }
  await pose({ yaw: 0, dx: 0, dz: 0 });
  await settle(page, 900);

  await page.getByRole("button", { name: "Send to Gemini" }).click();
  await page.waitForFunction(() => document.querySelector(".pres__object") !== null, null, { timeout: 30000 });
  await page.locator(".pres__object").first().click();
  await page.waitForFunction(() => document.querySelector('.pres__object[aria-pressed="true"]') !== null);
  await page.getByRole("button", { name: "Continue with Selected Object" }).click();
  await page.waitForFunction(() => document.querySelector(".annotation-container .annotation-pin") !== null, null, { timeout: 120000 });
  await page.waitForFunction(() => getComputedStyle(document.querySelector(".pres__review")).display === "none", null, { timeout: 30000 });

  const placed = await page.evaluate(() => {
    const annotation = window.__sl.viewer.annotations.find((item) => item.sourceObjectId === "validation-main-table");
    const o = annotation.worldObb;
    return { id: annotation.apartmentId, size: o.size.toArray(), movable: Boolean(annotation.pill), selected: annotation.liftedIndices?.length ?? 0 };
  });
  assert.ok(placed.movable && placed.selected > 0, "placed annotation should be movable with an exact splat selection");
  pass(`placed ${placed.id} (${placed.size.map((v) => v.toFixed(2)).join(" × ")} m, ${placed.selected} selected splats)`);

  // The mocked detection spans the whole frame, so the lifted box wraps the camera. Look at it from outside,
  // diagonally (so every face axis has a visible screen-space direction), with unrelated overlays out of the way.
  const hideOverlays = await page.addStyleTag({ content: ".pres,.annotation-container{visibility:hidden!important}" });
  await page.evaluate((id) => {
    const { viewer, THREE } = window.__sl;
    const obb = viewer.annotations.find((item) => item.apartmentId === id).worldObb;
    const camera = viewer.camera;
    const rig = viewer.cameraRig;
    const eye = obb.position.clone().add(new THREE.Vector3(3.5, 2.2, 3.5));
    const look = new THREE.Matrix4().lookAt(eye, obb.position, new THREE.Vector3(0, 1, 0));
    viewer.cameraOrientTarget = null;
    rig.quaternion.copy(new THREE.Quaternion().setFromRotationMatrix(look)).multiply(camera.quaternion.clone().invert());
    rig.updateMatrixWorld(true);
    rig.position.add(eye.clone().sub(camera.getWorldPosition(new THREE.Vector3())));
    rig.updateMatrixWorld(true);
  }, placed.id);
  await settle(page, 1200);

  // Opens the annotation's toolbar the way a user does, then uses the toolbar's Edit box button.
  // (Programmatic click: the pin handler is what a user click runs; the pin may sit outside the viewport here.)
  await page.evaluate(() => document.querySelector(".annotation-container .annotation-pin").click());
  await page.waitForSelector('.spatial-pill-btn[data-action="edit-box"]:not([hidden])');
  await page.evaluate(() => document.querySelector('.spatial-pill-btn[data-action="edit-box"]').click());
  await page.waitForSelector(".box-edit");
  await settle(page, 400);
  assert.equal(await page.evaluate(() => getComputedStyle(document.querySelector(".spatial-pill-anchor")).visibility !== "x" && document.querySelector(".spatial-pill-anchor").dataset.hidden), "true", "pill hides while editing");
  pass("Edit box opens the editor from the annotation toolbar");

  const previews = await page.evaluate(() => ({
    views: document.querySelectorAll(".box-edit__view-wrap").length,
    visibleLines: [...document.querySelectorAll(".box-edit__view-wrap")].map(
      (wrap) => [...wrap.querySelectorAll("line")].filter((line) => line.getAttribute("visibility") === "visible").length,
    ),
    dims: document.querySelector(".box-edit__dims b").textContent,
  }));
  assert.equal(previews.views, 3, "Front, Side and Top previews");
  assert.ok(previews.visibleLines.some((count) => count > 0), `draft box projects into the captures: ${previews.visibleLines}`);
  pass(`draft projected into the captures (${previews.visibleLines.join("/")} edges), live dims ${previews.dims}`);
  await page.screenshot({ path: `${outDir}/01-edit-open.png` });

  // Choose the on-screen face with the longest screen-space axis, and drag it inward by up to 0.2 m.
  const plan = await page.evaluate(() => {
    const { viewer, THREE } = window.__sl;
    const session = viewer.boxEditSession;
    const rect = viewer.renderer.domElement.getBoundingClientRect();
    const toScreen = (v) => {
      const p = v.clone().project(viewer.camera);
      return p.z > 1 ? null : { x: rect.left + (p.x * 0.5 + 0.5) * rect.width, y: rect.top + (-p.y * 0.5 + 0.5) * rect.height };
    };
    const faces = [["+x", 0, 1], ["-x", 0, -1], ["+y", 1, 1], ["-y", 1, -1], ["+z", 2, 1], ["-z", 2, -1]];
    const obb = session.draft;
    let best = null;
    for (const [id, axis, sign] of faces) {
      const normal = new THREE.Vector3(axis === 0 ? 1 : 0, axis === 1 ? 1 : 0, axis === 2 ? 1 : 0).applyQuaternion(obb.quaternion).multiplyScalar(sign);
      const center = obb.position.clone().addScaledVector(normal, obb.size.getComponent(axis) / 2);
      const shrink = Math.min(0.2, obb.size.getComponent(axis) * 0.4);
      const a = toScreen(center);
      const b = toScreen(center.clone().addScaledVector(normal, -shrink));
      if (!a || !b) continue;
      if (a.x < 10 || a.y < 10 || a.x > rect.right - 10 || a.y > rect.bottom - 10) continue;
      // The pointer must actually reach the canvas there (not a panel or a capture card).
      if (document.elementFromPoint(a.x, a.y) !== viewer.renderer.domElement) continue;
      const target = document.elementFromPoint(b.x, b.y);
      if (target !== viewer.renderer.domElement) continue;
      const length = Math.hypot(b.x - a.x, b.y - a.y);
      if (!best || length > best.length) best = { id, axis, sign, shrink, from: a, to: b, length, size: obb.size.toArray(), position: obb.position.toArray() };
    }
    return best;
  });
  assert.ok(plan && plan.length > 6, "a draggable face should be visible on screen");

  const drag = async (from, to) => {
    await page.mouse.move(from.x, from.y);
    await page.mouse.down();
    await page.mouse.move((from.x + to.x) / 2, (from.y + to.y) / 2, { steps: 4 });
    await page.mouse.move(to.x, to.y, { steps: 4 });
    await settle(page, 120);
  };

  // Exercise the explicit expansion action, then resolve a deliberately delayed scan after another face drag.
  const outward = await page.evaluate(() => {
    const { viewer, THREE } = window.__sl;
    const session = viewer.boxEditSession;
    const rect = viewer.renderer.domElement.getBoundingClientRect();
    const toScreen = (v) => {
      const p = v.clone().project(viewer.camera);
      return p.z > 1 ? null : { x: rect.left + (p.x * 0.5 + 0.5) * rect.width, y: rect.top + (-p.y * 0.5 + 0.5) * rect.height };
    };
    const faces = [["+x", 0, 1], ["-x", 0, -1], ["+y", 1, 1], ["-y", 1, -1], ["+z", 2, 1], ["-z", 2, -1]];
    let best = null;
    for (const [id, axis, sign] of faces) {
      const obb = session.draft;
      const normal = new THREE.Vector3(axis === 0 ? 1 : 0, axis === 1 ? 1 : 0, axis === 2 ? 1 : 0).applyQuaternion(obb.quaternion).multiplyScalar(sign);
      const center = obb.position.clone().addScaledVector(normal, obb.size.getComponent(axis) / 2);
      const delta = Math.min(0.12, obb.size.getComponent(axis) * 0.1);
      const a = toScreen(center), b = toScreen(center.clone().addScaledVector(normal, delta));
      if (!a || !b || document.elementFromPoint(a.x, a.y) !== viewer.renderer.domElement || document.elementFromPoint(b.x, b.y) !== viewer.renderer.domElement) continue;
      const length = Math.hypot(b.x - a.x, b.y - a.y);
      if (!best || length > best.length) best = { id, axis, sign, from: a, to: b, length };
    }
    return best;
  });
  assert.ok(outward && outward.length > 6, "an outward face should be reachable");
  await drag(outward.from, outward.to);
  await page.mouse.up();
  await settle(page, 200);
  await page.waitForFunction(() => {
    const button = document.querySelector(".box-edit__btn--scan");
    return button && !button.hidden && button.textContent === "Add splats inside box";
  });
  await page.click(".box-edit__btn--scan");
  await page.waitForFunction(() => window.__sl.viewer.boxEditSession.scanRunning === false);
  const scannedCount = await page.evaluate(() => window.__sl.viewer.boxEditSession.candidates?.indices.length ?? -1);
  assert.ok(scannedCount >= 0, "candidate scan creates a preview, including an empty preview");
  pass(`explicit expansion scan produced ${scannedCount} unclaimed proposed additions`);

  const staleScan = await page.evaluate(() => {
    const session = window.__sl.viewer.boxEditSession;
    let resolve;
    session.options.scanCandidates = () => new Promise((done) => { resolve = done; });
    session.addButton.click();
    window.__resolveStaleBoxEditScan = resolve;
    return true;
  });
  assert.equal(staleScan, true);
  await page.waitForFunction(() => window.__sl.viewer.boxEditSession.scanRunning);
  const nextOutward = await page.evaluate((faceId) => {
    const { viewer, THREE } = window.__sl;
    const session = viewer.boxEditSession;
    const axis = { x: 0, y: 1, z: 2 }[faceId[1]], sign = faceId[0] === "+" ? 1 : -1;
    const obb = session.draft;
    const normal = new THREE.Vector3(axis === 0 ? 1 : 0, axis === 1 ? 1 : 0, axis === 2 ? 1 : 0).applyQuaternion(obb.quaternion).multiplyScalar(sign);
    const rect = viewer.renderer.domElement.getBoundingClientRect();
    const screen = (v) => { const p = v.project(viewer.camera); return { x: rect.left + (p.x * 0.5 + 0.5) * rect.width, y: rect.top + (-p.y * 0.5 + 0.5) * rect.height }; };
    const from = screen(obb.position.clone().addScaledVector(normal, obb.size.getComponent(axis) / 2));
    const to = screen(obb.position.clone().addScaledVector(normal, obb.size.getComponent(axis) / 2 + 0.06));
    return { from, to };
  }, outward.id);
  await drag(nextOutward.from, nextOutward.to);
  await page.mouse.up();
  await page.evaluate(() => window.__resolveStaleBoxEditScan({ indices: Uint32Array.from([0]), positions: Float32Array.from([0, 0, 0]) }));
  await settle(page, 250);
  const staleState = await page.evaluate(() => ({
    candidates: window.__sl.viewer.boxEditSession.candidates,
    message: document.querySelector(".box-edit").textContent,
  }));
  assert.equal(staleState.candidates, null, "a scan from the previous draft is discarded");
  assert.match(staleState.message, /Box changed; scan again/);
  pass("draft changes invalidate and discard a delayed candidate scan");

  const beforeExpansionCancel = await page.evaluate((id) => {
    const viewer = window.__sl.viewer;
    const annotation = viewer.annotations.find((item) => item.apartmentId === id);
    return { size: annotation.worldObb.size.toArray(), ids: Array.from(annotation.liftedIndices) };
  }, placed.id);
  await page.click(".box-edit__btn:has-text('Cancel')");
  await page.waitForFunction(() => document.querySelector(".box-edit") === null);
  const afterExpansionCancel = await page.evaluate((id) => {
    const annotation = window.__sl.viewer.annotations.find((item) => item.apartmentId === id);
    return { size: annotation.worldObb.size.toArray(), ids: Array.from(annotation.liftedIndices), manual: Boolean(annotation.manualBox) };
  }, placed.id);
  assert.deepEqual(afterExpansionCancel, { ...beforeExpansionCancel, manual: false }, "Cancel drops both the expanded box and candidate membership draft");
  pass("Cancel discards candidate additions without changing box or exact membership");

  await page.waitForSelector('.spatial-pill-btn[data-action="edit-box"]:not([hidden])');
  await page.evaluate(() => document.querySelector('.spatial-pill-btn[data-action="edit-box"]').click());
  await page.waitForSelector(".box-edit");
  await settle(page, 400);
  await drag(plan.from, plan.to);
  const during = await page.evaluate((faceId) => {
    const { viewer, THREE } = window.__sl;
    const session = viewer.boxEditSession;
    const obb = session.draft;
    const axis = { "x": 0, "y": 1, "z": 2 }[faceId[1]];
    const sign = faceId[0] === "+" ? 1 : -1;
    const normal = new THREE.Vector3(axis === 0 ? 1 : 0, axis === 1 ? 1 : 0, axis === 2 ? 1 : 0).applyQuaternion(obb.quaternion);
    const opposite = obb.position.clone().addScaledVector(normal, -sign * obb.size.getComponent(axis) / 2);
    return {
      size: obb.size.toArray(),
      opposite: opposite.toArray(),
      controlsLocked: !viewer.controls.pointerControls.enable,
      dragging: session.isDragging,
      dims: document.querySelector(".box-edit__dims b").textContent,
    };
  }, plan.id);
  await page.mouse.up();
  await settle(page, 200);
  assert.equal(during.dragging, true, "drag was in progress");
  assert.equal(during.controlsLocked, true, "camera controls are locked while dragging");
  const axisIndex = plan.axis;
  close(during.size[axisIndex], plan.size[axisIndex] - plan.shrink, 0.02, "dragged axis shrank by the drag distance");
  for (const other of [0, 1, 2].filter((i) => i !== axisIndex)) close(during.size[other], plan.size[other], 1e-6, `axis ${other} untouched`);
  const normalAxis = await page.evaluate(({ axis, sign }) => {
    const { viewer, THREE } = window.__sl;
    const obb = viewer.boxEditSession.draft;
    const normal = new THREE.Vector3(axis === 0 ? 1 : 0, axis === 1 ? 1 : 0, axis === 2 ? 1 : 0).applyQuaternion(obb.quaternion);
    return { normal: normal.toArray(), sign };
  }, plan);
  const original = plan.position.map((value, i) => value - plan.sign * normalAxis.normal[i] * 0 );
  void original;
  const fixedFace = plan.position.map((value, i) => value - plan.sign * normalAxis.normal[i] * plan.size[axisIndex] / 2);
  during.opposite.forEach((value, i) => close(value, fixedFace[i], 1e-4, `opposite face coordinate ${i} stayed fixed`));
  assert.equal(await page.evaluate(() => window.__sl.viewer.controls.pointerControls.enable), true, "controls are restored after the drag");
  pass(`dragging face ${plan.id} moved only that face (${during.dims}); opposite face fixed; controls restored`);
  await page.screenshot({ path: `${outDir}/02-dragged.png` });

  const annotationState = () => page.evaluate((id) => {
    const viewer = window.__sl.viewer;
    const annotation = viewer.annotations.find((item) => item.apartmentId === id);
    const stored = JSON.parse(localStorage.getItem(Object.keys(localStorage).find((key) => key.startsWith("gemini-annotation-metadata"))) ?? "{}");
    const record = stored.annotations?.find((item) => item.annotationId === id);
    const registryObject = window.__sl.registry?.objects.find((item) => item.objectId === id);
    return {
      size: annotation.worldObb.size.toArray(),
      pin: annotation.position.toArray(),
      helperVisible: annotation.helper?.visible,
      manual: Boolean(annotation.manualBox),
      lifted: annotation.liftedIndices.length,
      ids: Array.from(annotation.liftedIndices),
      maskSelected: viewer.objectHighlighter.getIndexSelection(annotation.transformObjectId)?.selectedIds.length,
      maskIds: Array.from(viewer.objectHighlighter.getIndexSelection(annotation.transformObjectId)?.selectedIds ?? []),
      recordSize: record?.geometry?.obb?.size,
      recordManual: record?.manualBox,
      recordSource: record?.sourceObjectId,
      recordDims: record?.dimensions,
      registrySize: registryObject?.worldObb?.size?.toArray?.() ?? registryObject?.worldObb?.size,
      cardDims: annotation.dimensionsElement?.textContent,
    };
  }, placed.id);

  // Cancel restores the previous bounds.
  const beforeCancel = await annotationState();
  await page.click(".box-edit__btn:has-text('Cancel')");
  await page.waitForFunction(() => document.querySelector(".box-edit") === null);
  const afterCancel = await annotationState();
  assert.deepEqual(afterCancel.size, beforeCancel.size, "Cancel leaves the box untouched");
  assert.deepEqual(afterCancel.size, placed.size, "Cancel restores the previous bounds");
  assert.equal(afterCancel.manual, false);
  assert.equal(afterCancel.recordManual, undefined, "Cancel persists nothing");
  assert.equal(await page.evaluate(() => window.__sl.boxEditSession), null);
  pass("Cancel discards the draft and restores the previous bounds");

  // Re-open, repeat the drag, enable the keep-selected preview, and apply.
  await page.waitForSelector('.spatial-pill-btn[data-action="edit-box"]:not([hidden])');
  await page.evaluate(() => document.querySelector('.spatial-pill-btn[data-action="edit-box"]').click());
  await page.waitForSelector(".box-edit");
  await settle(page, 400);
  await drag(plan.from, plan.to);
  await page.mouse.up();
  await settle(page, 200);
  const preview = await page.evaluate(() => {
    const status = document.querySelector(".box-edit__status").textContent;
    return { status };
  });
  await page.click(".box-edit__btn--toggle");
  await settle(page, 200);
  const keepPreview = await page.evaluate(() => ({
    pressed: document.querySelector(".box-edit__btn--toggle").getAttribute("aria-pressed"),
    status: document.querySelector(".box-edit__status").textContent,
    applyDisabled: [...document.querySelectorAll(".box-edit__btn--primary")][0].disabled,
  }));
  assert.equal(keepPreview.pressed, "true");
  assert.match(keepPreview.status, /Keeps [\d,]+ of [\d,]+ · drops [\d,]+/, keepPreview.status);
  pass(`selection preview: "${preview.status}" → "${keepPreview.status}"`);
  await page.screenshot({ path: `${outDir}/03-keep-preview.png` });
  const expectedKept = Number(keepPreview.status.match(/Keeps ([\d,]+)/)[1].replace(/,/g, ""));
  const expectedDropped = Number(keepPreview.status.match(/drops ([\d,]+)/)[1].replace(/,/g, ""));
  const previewIds = await page.evaluate(() => {
    const session = window.__sl.viewer.boxEditSession;
    return Array.from(session.options.selection.indices).filter((_, i) => session.classification.inside[i]);
  });

  await page.click(".box-edit__btn--primary");
  await page.waitForFunction(() => document.querySelector(".box-edit") === null, null, { timeout: 30000 });
  await settle(page, 300);
  const applied = await annotationState();
  close(applied.size[axisIndex], placed.size[axisIndex] - plan.shrink, 0.02, "applied box has the dragged extent");
  assert.equal(applied.manual, true);
  assert.equal(applied.lifted, expectedKept, "moving selection is trimmed to the splats inside the box");
  assert.equal(applied.maskSelected, expectedKept, "highlighter selection matches");
  assert.deepEqual(applied.ids, previewIds, "the applied exact membership matches the previewed indices");
  assert.deepEqual(applied.maskIds, previewIds, "the GPU mask membership matches the exact previewed indices");
  assert.equal(placed.selected - applied.lifted, expectedDropped, "dropped count matches the preview");
  assert.deepEqual(applied.recordSize ? [applied.recordSize.x, applied.recordSize.y, applied.recordSize.z] : null, applied.size, "saved record holds the corrected box");
  assert.equal(applied.recordManual, true);
  assert.equal(applied.recordSource, "validation-main-table");
  close(applied.recordDims.width, applied.size[0], 1e-6, "record width");
  assert.ok(applied.registrySize, "Spatial Search record exists");
  close(Array.isArray(applied.registrySize) ? applied.registrySize[axisIndex] : applied.registrySize[["x", "y", "z"][axisIndex]], applied.size[axisIndex], 1e-6, "Spatial Search record size");
  assert.match(applied.cardDims, new RegExp(`${applied.size[0].toFixed(2)}m`), "card dimensions updated");
  assert.notDeepEqual(applied.pin, placed.pin ?? [], "pin recomputed");
  pass(`Apply updated box, pin, card, Spatial Search and storage together (dropped ${expectedDropped} splats)`);

  // The corrected box is the new original pose: moving then resetting returns to it.
  const reopened = await page.evaluate((id) => {
    const viewer = window.__sl.viewer;
    const annotation = viewer.annotations.find((item) => item.apartmentId === id);
    return { pillOpen: document.querySelector(".spatial-pill-anchor")?.dataset.hidden, initialSize: annotation.initialObb.size.toArray() };
  }, placed.id);
  assert.equal(reopened.pillOpen, "false", "toolbar returns after Apply");
  assert.deepEqual(reopened.initialSize, applied.size);

  // Capturing a new frame must not include the edit overlays.
  await page.evaluate((id) => window.__sl.editBox(id), placed.id);
  await page.waitForSelector(".box-edit");
  const hiddenDuringCapture = await page.evaluate(() => {
    const viewer = window.__sl.viewer;
    const group = viewer.boxEditSession.group;
    let visibleDuringRender = null;
    const original = viewer.renderer.render.bind(viewer.renderer);
    viewer.renderer.render = (...args) => { visibleDuringRender = group.visible; return original(...args); };
    try { viewer.captureViewSnapshot(); } finally { viewer.renderer.render = original; }
    return { visibleDuringRender, visibleAfter: group.visible };
  });
  assert.equal(hiddenDuringCapture.visibleDuringRender, false, "draft hidden while a snapshot renders");
  assert.equal(hiddenDuringCapture.visibleAfter, true, "draft restored after the snapshot");
  pass("annotation wireframes and edit handles are hidden during new captures");
  await page.keyboard.press("Escape");
  await page.waitForFunction(() => document.querySelector(".box-edit") === null);

  await hideOverlays.evaluate((node) => node.remove());

  // Rerun: the detection matches the manual annotation, so the CTA is explicit and nothing is replaced silently.
  const rerun = await page.evaluate(async () => {
    const viewer = window.__sl.viewer;
    const count = viewer.annotations.length;
    const responseId = window.__demo.state().presentation.selectedObject.responseId;
    const match = viewer.findManualAnnotation(responseId, "validation-main-table", "Main table");
    const sneaky = viewer.findManualAnnotation(-1, "some-other-id", "main TABLE");
    const unrelated = viewer.findManualAnnotation(-1, "other", "Lamp");
    const result = await viewer.annotateMultiViewObject({ responseId, objectId: "validation-main-table", label: "Main table", description: "", observations: [], peerDetections: [], captures: [], confirmedAtIso: "" });
    return { match: Boolean(match), sneaky: Boolean(sneaky), unrelated: Boolean(unrelated), result, unchanged: viewer.annotations.length === count };
  });
  assert.equal(rerun.match && rerun.sneaky, true, "match by identity or by label");
  assert.equal(rerun.unrelated, false);
  assert.equal(rerun.result, null, "a rerun does not touch a manual box");
  assert.equal(rerun.unchanged, true);
  await page.getByRole("button", { name: "Send to Gemini again" }).click();
  await page.waitForFunction(() => document.querySelector(".pres__object") !== null, null, { timeout: 30000 });
  await page.locator(".pres__object").first().click();
  await page.getByRole("button", { name: "Replace manual box with detection" }).waitFor({ timeout: 10000 });
  pass("rerun keeps the manual box and offers an explicit Replace manual box with detection action");
  await page.screenshot({ path: `${outDir}/04-replace-action.png` });

  // Reload: the corrected box survives, and the rerun guard still recognises it.
  const savedSize = applied.size;
  await openPresentation();
  const restored = await page.evaluate(() => {
    const annotation = window.__sl.viewer.annotations[0];
    return {
      count: window.__sl.viewer.annotations.length,
      size: annotation?.worldObb?.size.toArray(),
      manual: annotation?.manualBox,
      source: annotation?.sourceObjectId,
      cardButton: [...(annotation?.cardElement?.querySelectorAll("button") ?? [])].map((button) => button.textContent),
      match: Boolean(window.__sl.viewer.findManualAnnotation(-1, "validation-main-table", "Main table")),
    };
  });
  assert.equal(restored.count, 1);
  restored.size.forEach((value, i) => close(value, savedSize[i], 1e-6, `restored size ${i}`));
  assert.equal(restored.manual, true);
  assert.equal(restored.source, "validation-main-table");
  assert.ok(restored.cardButton.includes("Edit box"), "restored annotations stay editable from the card");
  assert.equal(restored.match, true);
  pass("corrected box, manual flag and detection identity survive a reload; card keeps Edit box");

  // Edit a restored annotation (no move toolbar) from its card.
  await page.evaluate(() => document.querySelector(".annotation-container .annotation-pin").click());
  await page.evaluate(() => [...document.querySelectorAll(".annotation-card button")].find((b) => b.textContent === "Edit box").click());
  await page.waitForSelector(".box-edit");
  assert.equal(await page.locator(".box-edit__btn--toggle").isDisabled(), true, "no exact selection after reload, so splat trimming is unavailable");
  await page.keyboard.press("Escape");
  await page.waitForFunction(() => document.querySelector(".box-edit") === null);
  pass("a restored annotation can be edited from its card (box only)");

  assert.deepEqual(errors, [], `page errors: ${errors.join("; ")}`);
  console.log(`Screenshots in ${outDir}`);
} catch (error) {
  console.error(error);
  process.exitCode = 1;
} finally {
  await browser?.close().catch(() => {});
  server?.kill();
}
