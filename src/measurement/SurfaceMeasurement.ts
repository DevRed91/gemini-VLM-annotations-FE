import * as THREE from "three";
import { disposeObjectTree } from "../diagnostics/markers.ts";
import { assertBindingCurrent, assertPoseUnchanged, snapshotSplatRay, type LiveWorldState, type SnapshotBinding } from "../viewer/SnapshotBinding.ts";
import { generateSnapshotRay, projectSnapshotPoint } from "../viewer/ViewSnapshot.ts";
import { proposeWall } from "./proposeWall.ts";
import { snapWallCorner } from "./snapWallCorner.ts";
import { boundarySamples, fitWallPlane, intersectWall, isConvexQuad, measureWall, planeMatchesSeed, type Point2, type WallPlane } from "./geometry.ts";

export interface SurfaceMeasurementHost {
  scene: THREE.Scene;
  camera: THREE.PerspectiveCamera;
  canvas: HTMLCanvasElement;
  acquireInput(): boolean;
  lockView(): () => void;
  assertGeometry(): void;
  capture(): SnapshotBinding;
  liveWorld(): LiveWorldState;
}

interface Draft {
  binding: SnapshotBinding;
  unlock: () => void;
  seed: Point2 | null;
  marks: Point2[];
  corners: THREE.Vector3[];
  anchoredCorners: Set<number>;
  plane?: WallPlane;
  maxDistance: number;
}

type Stage = "off" | "seed" | "corners" | "fitting" | "edit" | "confirmed" | "reference";

const metersPerUnit = { ft: 0.3048, in: 0.0254, m: 1 };
type ReferenceUnit = keyof typeof metersPerUnit;
type ReferenceMode = "set" | "check";

export function assertMeasurementView(binding: SnapshotBinding, host: SurfaceMeasurementHost): void {
  const { camera, canvas } = host;
  host.assertGeometry();
  assertBindingCurrent(binding, host.liveWorld());
  camera.updateWorldMatrix(true, false);
  const frozen = binding.snapshot;
  try {
    assertPoseUnchanged(camera.matrixWorld.elements, frozen);
  } catch {
    throw new Error("Camera pose changed after the selection view was captured.");
  }
  const rect = canvas.getBoundingClientRect();
  if (camera.projectionMatrix.elements.some((value, i) => !(Math.abs(value - frozen.camera.projectionMatrix[i]) <= 1e-6)) ||
      rect.left !== frozen.viewport.rect.left || rect.top !== frozen.viewport.rect.top ||
      rect.width !== frozen.viewport.rect.width || rect.height !== frozen.viewport.rect.height ||
      canvas.width !== frozen.image.width || canvas.height !== frozen.image.height) {
    throw new Error("The camera projection or viewport changed.");
  }
}

const nextTask = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

export class SurfaceMeasurement {
  readonly group = new THREE.Group();
  get active(): boolean { return this.stage !== "off"; }

  private stage: Stage = "off";
  private manual = false;
  private draft: Draft | null = null;
  private referenceMode: ReferenceMode = "set";
  private calibration: { binding: SnapshotBinding; scale: number; unit: ReferenceUnit; check?: string } | null = null;
  private confirmed: {
    binding: SnapshotBinding;
    plane: WallPlane;
    corners: THREE.Vector3[];
    anchoredCorners: Set<number>;
    dimensions: ReturnType<typeof measureWall>;
  } | null = null;
  private polygon: THREE.Mesh | null = null;
  private outline: THREE.LineLoop | null = null;
  private press: { id: number; x: number; y: number; moved: boolean } | null = null;
  private drag: { id: number; corner: number; offset: Point2 } | null = null;
  private readonly panel = document.createElement("section");
  private readonly status = document.createElement("output");
  private readonly toggle = document.createElement("button");
  private readonly action = document.createElement("button");
  private readonly editCorners = document.createElement("button");
  private readonly snapCorners = document.createElement("button");
  private readonly referenceActions = document.createElement("div");
  private readonly checkReference = document.createElement("button");
  private readonly clearReference = document.createElement("button");
  private readonly referenceForm = document.createElement("form");
  private readonly referenceLength = document.createElement("input");
  private readonly referenceUnit = document.createElement("select");
  private readonly dots = Array.from({ length: 5 }, () => document.createElement("span"));

  constructor(private readonly host: SurfaceMeasurementHost) {
    this.group.name = "surface-measurement";
    this.panel.className = "surface-measurement";
    this.panel.setAttribute("aria-label", "Surface Measurement");
    this.status.setAttribute("aria-live", "polite");
    this.toggle.type = this.action.type = this.editCorners.type = this.snapCorners.type = "button";
    this.editCorners.textContent = "Edit corners";
    this.editCorners.onclick = () => this.reopenCorners();
    this.snapCorners.textContent = "Snap to wall surface";
    this.snapCorners.onclick = () => void this.snapDraftCorners();
    const setReference = document.createElement("button");
    setReference.type = this.checkReference.type = this.clearReference.type = "button";
    setReference.textContent = "Set reference measurement";
    this.checkReference.textContent = "Check scale";
    this.clearReference.textContent = "Clear scale";
    setReference.onclick = () => this.beginReference("set");
    this.checkReference.onclick = () => this.beginReference("check");
    this.clearReference.onclick = () => {
      this.calibration = null;
      this.showDimensions();
    };
    this.referenceActions.className = "surface-measurement-reference";
    this.referenceActions.append(setReference, this.checkReference, this.clearReference);
    this.referenceLength.type = "number";
    this.referenceLength.step = "any";
    this.referenceLength.required = true;
    const lengthLabel = document.createElement("label");
    lengthLabel.append("Known distance ", this.referenceLength);
    this.referenceUnit.setAttribute("aria-label", "Reference unit");
    for (const unit of Object.keys(metersPerUnit)) this.referenceUnit.add(new Option(unit, unit));
    const apply = document.createElement("button");
    apply.type = "submit";
    apply.textContent = "Apply reference";
    this.referenceForm.className = "surface-measurement-reference";
    this.referenceForm.append(lengthLabel, this.referenceUnit, apply);
    this.referenceForm.onsubmit = (event) => {
      event.preventDefault();
      this.applyReference();
    };
    this.panel.append(this.toggle, this.editCorners, this.snapCorners, this.action,
      this.referenceActions, this.referenceForm, this.status);
    document.body.append(this.panel);
    for (const dot of this.dots) {
      dot.className = "surface-measurement-dot";
      dot.hidden = true;
      document.body.append(dot);
    }
    this.show("off", "");
    this.toggle.onclick = () => {
      if (this.draft && this.confirmed) {
        this.restoreConfirmed();
        return;
      }
      if (this.active) return this.exit();
      if (!host.acquireInput()) return this.show("off", "Close the active editing tool before measuring.");
      this.manual = false;
      if (this.confirmed && this.calibration) this.showDimensions();
      else if (this.confirmed) this.show("confirmed", "Click the measurement overlay to see its dimensions.");
      else this.show("seed", "Click a visible wall to propose its corners.");
    };
    this.action.onclick = () => {
      if (this.stage === "seed") {
        this.manual = true;
        this.show("seed", "Click the exposed wall, then mark four corners in order.");
      } else if (this.stage === "edit") this.confirm();
      else if (this.stage === "confirmed") {
        this.confirmed = null;
        this.manual = false;
        this.clearOverlay();
        this.show("seed", "Click a visible wall to propose its corners.");
      }
    };

    const { canvas } = host;
    canvas.addEventListener("pointerdown", this.pointerDown, true);
    canvas.addEventListener("pointermove", this.pointerMove, true);
    canvas.addEventListener("pointerup", this.pointerUp, true);
    canvas.addEventListener("pointercancel", this.pointerCancel, true);
    canvas.addEventListener("lostpointercapture", (event) => {
      if (this.drag?.id === event.pointerId) this.drag = null;
    });
    canvas.addEventListener("wheel", (event) => {
      if (this.draft) this.consume(event);
    }, { capture: true, passive: false });
    canvas.addEventListener("click", (event) => {
      if (!this.active) return;
      this.consume(event);
      const press = this.press;
      this.press = null;
      if (event.button === 0 && !press?.moved) this.click(event);
    }, true);
    window.addEventListener("keydown", (event) => {
      if (event.key !== "Escape" || !this.active) return;
      this.consume(event);
      if (this.stage === "reference") this.restoreConfirmed();
      else this.exit();
    }, true);
  }

  clearWorld(): void {
    this.confirmed = null;
    this.calibration = null;
    this.exit();
  }

  update(): void {
    if (this.draft) this.validate(this.draft);
  }

  private show(stage: Stage, message: string): void {
    this.stage = stage;
    this.panel.dataset.stage = stage;
    this.toggle.textContent = stage === "off" ? "Surface Measurement" :
      stage === "reference" ? "Cancel reference" :
      stage === "confirmed" ? "Exit measurement" : this.confirmed ? "Cancel edits" : "Cancel measurement";
    this.toggle.setAttribute("aria-pressed", String(this.active));
    this.action.textContent = stage === "seed" ? "Mark corners manually" : stage === "edit" ? "Confirm" : "Clear measurement";
    this.action.hidden = stage !== "seed" && stage !== "edit" && stage !== "confirmed";
    this.editCorners.hidden = stage !== "confirmed";
    this.snapCorners.hidden = stage !== "edit";
    this.referenceActions.hidden = stage !== "confirmed";
    this.checkReference.hidden = this.clearReference.hidden = !this.calibration;
    this.referenceForm.hidden = stage !== "reference" || this.draft?.corners.length !== 2;
    this.status.textContent = message;
    this.status.hidden = !message;
  }

  private exit(): void {
    if (this.draft && this.confirmed) this.drawPolygon(this.confirmed.corners);
    this.releaseDraft();
    this.press = null;
    if (!this.confirmed) this.clearOverlay();
    this.show("off", "");
  }

  private releaseDraft(): void {
    const drag = this.drag;
    this.drag = null;
    if (drag && this.host.canvas.hasPointerCapture(drag.id)) this.host.canvas.releasePointerCapture(drag.id);
    this.draft?.unlock();
    this.draft = null;
    for (const dot of this.dots) dot.hidden = true;
  }

  private restart(message: string): void {
    if (this.press) this.press.moved = true;
    if (this.confirmed) return this.restoreConfirmed(message);
    this.releaseDraft();
    this.clearOverlay();
    this.show("seed", `${message} Click an exposed part of the wall to restart.`);
  }

  private validate(draft: Draft): boolean {
    try {
      assertMeasurementView(draft.binding, this.host);
      return true;
    } catch (error) {
      this.restart((error as Error).message);
      return false;
    }
  }

  private consume(event: Event): void {
    event.preventDefault();
    event.stopImmediatePropagation();
  }

  private pointerDown = (event: PointerEvent): void => {
    if (!this.active) return;
    if (this.draft) this.consume(event);
    if (!event.isPrimary || event.button !== 0) return;
    this.press = { id: event.pointerId, x: event.clientX, y: event.clientY, moved: false };
    const draft = this.draft;
    if (this.stage !== "edit" || !draft || !this.validate(draft)) return;
    const { width, height } = draft.binding.snapshot.viewport.rect;
    const point = this.normalized(event);
    const distances = draft.marks.map((mark) => Math.hypot((point.x - mark.x) * width, (point.y - mark.y) * height));
    const nearest = Math.min(...distances);
    if (nearest > 18) return;
    const corner = distances.indexOf(nearest);
    const mark = draft.marks[corner];
    this.drag = { id: event.pointerId, corner, offset: { x: mark.x - point.x, y: mark.y - point.y } };
    this.host.canvas.setPointerCapture(event.pointerId);
  };

  private trackPress(event: PointerEvent): void {
    const press = this.press;
    if (press?.id === event.pointerId && Math.hypot(press.x - event.clientX, press.y - event.clientY) > 4) press.moved = true;
  }

  private pointerMove = (event: PointerEvent): void => {
    this.trackPress(event);
    if (!this.draft) return;
    this.consume(event);
    if (this.drag?.id === event.pointerId) this.moveCorner(event);
  };

  private pointerUp = (event: PointerEvent): void => {
    this.trackPress(event);
    if (!this.draft) return;
    this.consume(event);
    if (this.drag?.id === event.pointerId) {
      this.moveCorner(event);
      this.drag = null;
    }
  };

  private pointerCancel = (event: PointerEvent): void => {
    if (this.drag?.id === event.pointerId) this.drag = null;
    if (this.press?.id === event.pointerId) this.press = null;
  };

  private normalized(event: MouseEvent): Point2 {
    const rect = this.host.canvas.getBoundingClientRect();
    return { x: (event.clientX - rect.left) / rect.width, y: (event.clientY - rect.top) / rect.height };
  }

  private click(event: MouseEvent): void {
    const point = this.normalized(event);
    if (!(point.x >= 0 && point.x <= 1 && point.y >= 0 && point.y <= 1)) return;
    if (this.stage === "reference" && this.draft && this.validate(this.draft)) {
      this.pickReference(point, this.draft);
    } else if (this.stage === "seed") {
      let unlock: (() => void) | undefined;
      try {
        this.host.assertGeometry();
        unlock = this.host.lockView();
        const binding = this.host.capture();
        assertMeasurementView(binding, this.host);
        this.draft = { binding, unlock, seed: point, marks: [], corners: [], anchoredCorners: new Set(), maxDistance: 0 };
        this.drawDots(this.draft);
        if (this.manual) this.show("corners", "Mark four corners in order around the wall. The view is locked.");
        else void this.autoFit(this.draft, point);
      } catch (error) {
        unlock?.();
        this.restart((error as Error).message);
      }
    } else if (this.stage === "corners" && this.draft && this.validate(this.draft)) {
      const draft = this.draft;
      const { width, height } = draft.binding.snapshot.viewport.rect;
      const marks = [...draft.marks, point];
      const pixels = marks.map(({ x, y }) => ({ x: x * width, y: y * height }));
      if (pixels.slice(0, -1).some((mark) => Math.hypot(mark.x - point.x * width, mark.y - point.y * height) < 8) ||
          (marks.length === 4 && !isConvexQuad(pixels))) {
        this.restart("The corners must form a convex, uncrossed polygon.");
        return;
      }
      draft.marks = marks;
      this.drawDots(draft);
      if (marks.length === 4) void this.fit(draft);
      else this.show("corners", `Mark the remaining ${4 - marks.length} corner(s) in order.`);
    } else if (this.stage === "confirmed") {
      this.pick(point);
    }
  }

  private async autoFit(draft: Draft, screenSeed: Point2): Promise<void> {
    this.show("fitting", "Estimating visible wall corners…");
    try {
      await new Promise<void>((resolve) => requestAnimationFrame(() => setTimeout(resolve, 0)));
      const { binding } = draft;
      const hit = async (point: Point2): Promise<THREE.Vector3 | null> => {
        if (this.draft !== draft || !this.validate(draft)) throw new Error("Selection cancelled.");
        const result = snapshotSplatRay(binding, this.host.liveWorld(), point.x, point.y).intersection?.point ?? null;
        await nextTask();
        return result;
      };
      const seed = await hit(screenSeed);
      if (!seed) throw new Error("The click missed the wall.");
      const eye = new THREE.Vector3().copy(binding.snapshot.camera.position);
      const depth = eye.distanceTo(seed);
      const samples: THREE.Vector3[] = [];
      for (let y = -2; y <= 2; y++) {
        for (let x = -2; x <= 2; x++) {
          const point = { x: screenSeed.x + x * 0.02, y: screenSeed.y + y * 0.02 };
          if (point.x < 0 || point.x > 1 || point.y < 0 || point.y > 1) continue;
          const sample = await hit(point);
          if (sample) samples.push(sample);
        }
      }
      const plane = fitWallPlane(samples, seed, eye, depth, depth * 0.2);
      if (!planeMatchesSeed(plane, seed, depth, depth * 0.2)) throw new Error("Could not fit the clicked wall.");
      const proposal = await proposeWall(plane, this.ray(draft, screenSeed), depth, {
        hit,
        project: (point) => {
          const p = projectSnapshotPoint(binding.snapshot, point, binding.worldGeneration);
          return p.normalized ? { x: p.normalized.u, y: p.normalized.v } : null;
        },
      });
      if (this.draft !== draft || !this.validate(draft)) return;
      draft.plane = plane;
      draft.maxDistance = 4 * depth;
      draft.marks = proposal.marks;
      draft.corners = proposal.corners;
      this.drawDots(draft);
      this.drawPolygon(draft.corners);
      this.show("edit", "Proposed wall corners. Drag the handles to align them, then confirm.");
    } catch (error) {
      if (this.draft === draft) this.restart(`${(error as Error).message} You can also mark corners manually.`);
    }
  }

  private async fit(draft: Draft): Promise<void> {
    if (!draft.seed) return;
    const seedMark = draft.seed;
    this.show("fitting", "Fitting wall surface…");
    const started = performance.now();
    try {
      // Let the indicator paint before the first synchronous Spark cast.
      await new Promise<void>((resolve) => requestAnimationFrame(() => setTimeout(resolve, 0)));
      const { binding, marks } = draft;
      const samples: THREE.Vector3[] = [];
      let seed: THREE.Vector3 | null = null;
      let castMs = 0;
      const locations = [seedMark];
      for (let y = 1; y <= 5; y++) {
        for (let x = 1; x <= 5; x++) {
          const u = x / 6, v = y / 6;
          const weights = [(1 - u) * (1 - v), u * (1 - v), u * v, (1 - u) * v];
          locations.push(marks.reduce((point, mark, i) => ({
            x: point.x + mark.x * weights[i], y: point.y + mark.y * weights[i],
          }), { x: 0, y: 0 }));
        }
      }
      for (const [i, { x, y }] of locations.entries()) {
        if (this.draft !== draft || !this.validate(draft)) return;
        const beforeCast = performance.now();
        const hit = snapshotSplatRay(binding, this.host.liveWorld(), x, y).intersection?.point;
        castMs += performance.now() - beforeCast;
        if (i === 0) seed = hit ?? null;
        else if (hit) samples.push(hit);
        await nextTask();
      }
      if (this.draft !== draft || !this.validate(draft)) return;

      const eye = new THREE.Vector3().copy(binding.snapshot.camera.position);
      if (!seed) throw new Error("The seed missed the wall. Click an exposed wall surface beside the opening.");
      const depth = eye.distanceTo(seed);
      const rays = marks.map((p) => this.ray(draft, p));
      const directions = rays.map((ray) => new THREE.Vector3().copy(ray.direction));
      const footprint = depth * Math.max(directions[0].distanceTo(directions[2]), directions[1].distanceTo(directions[3]));
      const beforeFit = performance.now();
      let plane: WallPlane | undefined;
      try {
        const interior = fitWallPlane(samples, seed, eye, depth, footprint);
        if (planeMatchesSeed(interior, seed, depth, footprint)) plane = interior;
      } catch {
        // An opening can have too little support inside the marked region.
      }
      if (!plane) {
        const surrounding: THREE.Vector3[] = [];
        for (const { x, y } of boundarySamples(marks)) {
          if (this.draft !== draft || !this.validate(draft)) return;
          const beforeCast = performance.now();
          const hit = snapshotSplatRay(binding, this.host.liveWorld(), x, y).intersection?.point;
          castMs += performance.now() - beforeCast;
          if (hit) surrounding.push(hit);
          await nextTask();
        }
        if (this.draft !== draft || !this.validate(draft)) return;
        const exterior = fitWallPlane(surrounding, seed, eye, depth, footprint);
        if (!planeMatchesSeed(exterior, seed, depth, footprint)) {
          throw new Error("Could not find the wall around this opening. Restart with a seed on the adjacent wall.");
        }
        plane = exterior;
      }
      const fitMs = performance.now() - beforeFit;
      draft.plane = plane;
      draft.maxDistance = 4 * depth;
      const corners = rays.map((ray) => intersectWall(ray, plane, draft.maxDistance));
      if (!corners.every((p) => p !== null)) throw new Error("The corner rays meet the wall at an unstable angle or distance.");
      measureWall(corners, plane);
      draft.corners = corners;
      this.drawDots(draft);
      this.drawPolygon(corners);
      this.show("edit", "Drag corners to adjust the depth-independent overlay, then confirm.");
      console.info("[Surface Measurement]", { samples: samples.length, castMs, fitMs, elapsedMs: performance.now() - started });
    } catch (error) {
      if (this.draft === draft) this.restart((error as Error).message);
    }
  }

  private ray({ binding }: Draft, point: Point2) {
    return generateSnapshotRay(binding.snapshot, point.x, point.y, binding.worldGeneration);
  }

  private moveCorner(event: PointerEvent): void {
    const draft = this.draft;
    const drag = this.drag;
    if (!drag || !draft?.plane || !this.validate(draft)) return;
    const pointer = this.normalized(event);
    const point = { x: pointer.x + drag.offset.x, y: pointer.y + drag.offset.y };
    const current = draft.marks[drag.corner];
    if (Math.hypot(current.x - point.x, current.y - point.y) < 1e-6) return;
    if (!(point.x >= 0 && point.x <= 1 && point.y >= 0 && point.y <= 1)) return;
    const next = intersectWall(this.ray(draft, point), draft.plane, draft.maxDistance);
    const corners = draft.corners.slice();
    if (next) {
      corners[drag.corner] = next;
      try {
        measureWall(corners, draft.plane);
        draft.corners = corners;
        draft.marks[drag.corner] = point;
        draft.anchoredCorners.delete(drag.corner);
        this.drawDots(draft);
        this.drawPolygon(corners);
        this.show("edit", "Drag corners to adjust the depth-independent overlay, then confirm.");
        return;
      } catch {
        // Keep the last valid corner position.
      }
    }
    this.show("edit", "Keep the four corners separate and the polygon convex.");
  }

  private async snapDraftCorners(): Promise<void> {
    const draft = this.draft;
    if (this.stage !== "edit" || this.drag || !draft?.plane || !this.validate(draft)) return;
    const { binding, plane } = draft;
    this.show("fitting", "Checking Gaussian surface depth near each corner…");
    try {
      await new Promise<void>((resolve) => requestAnimationFrame(() => setTimeout(resolve, 0)));
      const eye = new THREE.Vector3().copy(binding.snapshot.camera.position);
      const diagonal = Math.max(draft.corners[0].distanceTo(draft.corners[2]), draft.corners[1].distanceTo(draft.corners[3]));
      const corners = [...draft.corners];
      const marks = [...draft.marks];
      const anchoredCorners = new Set(draft.anchoredCorners);
      const hit = async (mark: Point2): Promise<THREE.Vector3 | null> => {
        if (this.draft !== draft || !this.validate(draft)) throw new Error("Selection cancelled.");
        const expected = intersectWall(this.ray(draft, mark), plane, draft.maxDistance);
        if (!expected) return null;
        const point = snapshotSplatRay(binding, this.host.liveWorld(), mark.x, mark.y).intersection?.point ?? null;
        await nextTask();
        return point && expected.distanceTo(point) <= 0.035 * diagonal ? point : null;
      };
      for (const [index, mark] of draft.marks.entries()) {
        if (anchoredCorners.has(index)) continue;
        // Keep the search near the selected wall to reject foreground objects and other surfaces.
        const tolerance = Math.min(0.0075 * eye.distanceTo(corners[index]), 0.0125 * diagonal);
        const anchor = await snapWallCorner(mark, binding.snapshot.viewport.rect, plane, tolerance, hit);
        if (!anchor) continue;
        const previousCorner = corners[index];
        corners[index] = anchor.point;
        try {
          // Dimensions are taken in the fitted wall plane even when a hit has a small depth offset.
          measureWall(corners, plane);
        } catch {
          corners[index] = previousCorner;
          continue;
        }
        marks[index] = anchor.mark;
        anchoredCorners.add(index);
      }
      if (this.draft !== draft || !this.validate(draft)) return;
      draft.corners = corners;
      draft.marks = marks;
      draft.anchoredCorners = anchoredCorners;
      this.drawDots(draft);
      this.drawPolygon(corners);
      const remaining = 4 - anchoredCorners.size;
      this.show("edit", remaining
        ? `${anchoredCorners.size} of 4 corners anchored. Confirm and reopen from a clearer view to try the rest.`
        : "All four corners anchored to the wall surface. Confirm to apply.");
    } catch (error) {
      if (this.draft === draft) this.show("edit", (error as Error).message);
    }
  }

  private reopenCorners(): void {
    const confirmed = this.confirmed;
    if (this.stage !== "confirmed" || !confirmed) return;
    let unlock: (() => void) | undefined;
    try {
      this.host.assertGeometry();
      assertBindingCurrent(confirmed.binding, this.host.liveWorld());
      unlock = this.host.lockView();
      const binding = this.host.capture();
      assertMeasurementView(binding, this.host);
      const { corners, plane } = confirmed;
      const eye = new THREE.Vector3().copy(binding.snapshot.camera.position);
      const maxDistance = 4 * Math.max(...corners.map((corner) => eye.distanceTo(corner)));
      const marks: Point2[] = [];
      for (const corner of corners) {
        const projection = projectSnapshotPoint(binding.snapshot, corner, binding.worldGeneration);
        if (!projection.normalized || projection.outsideClipVolume) {
          throw new Error("Move the camera until all four corners are in view, then try Edit corners again.");
        }
        marks.push({ x: projection.normalized.u, y: projection.normalized.v });
      }
      const draft = {
        binding, unlock, seed: null, marks, corners, plane, maxDistance,
        anchoredCorners: new Set(confirmed.anchoredCorners),
      };
      if (marks.some((mark) => !intersectWall(this.ray(draft, mark), plane, maxDistance))) {
        throw new Error("Face the wall more directly, then try Edit corners again.");
      }
      this.draft = draft;
      this.drawDots(draft);
      this.show("edit", "Drag the handles to the wall edges, then confirm.");
    } catch (error) {
      unlock?.();
      this.show("confirmed", (error as Error).message);
    }
  }

  private restoreConfirmed(message?: string): void {
    this.releaseDraft();
    if (!this.confirmed) return;
    this.drawPolygon(this.confirmed.corners);
    if (message) this.show("confirmed", `${message} Your previous measurement is still selected.`);
    else this.showDimensions();
  }

  private confirm(): void {
    const draft = this.draft;
    if (!draft?.plane || !this.validate(draft)) return;
    const { binding, corners, plane, anchoredCorners } = draft;
    this.confirmed = { binding, corners, plane, anchoredCorners, dimensions: measureWall(corners, plane) };
    this.releaseDraft();
    this.showDimensions();
  }

  private pick(point: Point2): void {
    if (!this.polygon || !this.confirmed) return;
    const { camera } = this.host;
    camera.updateWorldMatrix(true, false);
    this.group.updateMatrixWorld(true);
    const picker = new THREE.Raycaster();
    picker.setFromCamera(new THREE.Vector2(2 * point.x - 1, 1 - 2 * point.y), camera);
    if (picker.intersectObject(this.polygon, false).length === 0) return;
    this.showDimensions();
  }

  private showDimensions(): void {
    if (!this.confirmed) return;
    this.validateCalibration();
    const { width, height, area } = this.confirmed.dimensions;
    const scene = `Wall-local extents · Width ${width.toPrecision(3)} × height ${height.toPrecision(3)} scene units\nArea ${area.toPrecision(3)} scene units²`;
    const calibration = this.calibration;
    if (calibration) {
      const result = `Estimated width ${(width * calibration.scale).toPrecision(3)} × height ${(height * calibration.scale).toPrecision(3)} ${calibration.unit}\nArea ${(area * calibration.scale ** 2).toPrecision(3)} ${calibration.unit}²`;
      this.show("confirmed", result + (calibration.check ? `\n${calibration.check}` : ""));
      return;
    }
    this.show("confirmed", scene);
  }

  private beginReference(mode: ReferenceMode): void {
    if (this.stage !== "confirmed" || !this.confirmed) return;
    let unlock: (() => void) | undefined;
    try {
      this.host.assertGeometry();
      assertBindingCurrent(this.confirmed.binding, this.host.liveWorld());
      this.validateCalibration();
      if (mode === "check" && !this.calibration) {
        this.show("confirmed", "The scene changed. Set a new reference measurement.");
        return;
      }
      unlock = this.host.lockView();
      const binding = this.host.capture();
      assertMeasurementView(binding, this.host);
      this.draft = { binding, unlock, seed: null, marks: [], corners: [], anchoredCorners: new Set(), maxDistance: 0 };
      this.referenceMode = mode;
      this.referenceForm.reset();
      this.referenceUnit.value = this.calibration?.unit ?? "ft";
      this.show("reference", mode === "set"
        ? "Click the first endpoint of a known distance on visible geometry."
        : "Click the first endpoint of a different known distance.");
    } catch (error) {
      unlock?.();
      this.show("confirmed", (error as Error).message);
    }
  }

  private pickReference(mark: Point2, draft: Draft): void {
    if (draft.corners.length === 2) return;
    const hit = snapshotSplatRay(draft.binding, this.host.liveWorld(), mark.x, mark.y).intersection?.point;
    if (!hit || !hit.toArray().every(Number.isFinite)) {
      this.show("reference", "No Gaussian surface hit. Try a visible point just inside the edge.");
      return;
    }
    if (draft.marks.length) {
      const first = draft.marks[0];
      const { width, height } = draft.binding.snapshot.viewport.rect;
      if (Math.hypot((mark.x - first.x) * width, (mark.y - first.y) * height) < 8 ||
          hit.distanceTo(draft.corners[0]) < 1e-6) {
        this.show("reference", "Choose a second endpoint farther from the first.");
        return;
      }
    }
    draft.marks.push(mark);
    draft.corners.push(hit.clone());
    draft.anchoredCorners.add(draft.corners.length - 1);
    this.drawDots(draft);
    if (draft.corners.length === 1) {
      this.show("reference", "Click the second endpoint of the known distance.");
      return;
    }
    const distance = draft.corners[0].distanceTo(draft.corners[1]);
    this.show("reference", `Picked span ${distance.toPrecision(4)} scene units. Enter its measured length.`);
    this.referenceLength.focus();
  }

  private validateCalibration(): void {
    if (!this.calibration) return;
    try {
      assertBindingCurrent(this.calibration.binding, this.host.liveWorld());
    } catch {
      this.calibration = null;
    }
  }

  private applyReference(): void {
    const draft = this.draft;
    if (this.stage !== "reference" || draft?.corners.length !== 2 || !this.validate(draft)) return;
    const unit = this.referenceUnit.value as ReferenceUnit;
    const length = this.referenceLength.valueAsNumber;
    const distance = draft.corners[0].distanceTo(draft.corners[1]);
    const scale = length / distance;
    if (!Number.isFinite(scale) || scale <= 0 || !Number.isFinite(scale ** 2) || scale ** 2 === 0) {
      this.show("reference", "Enter a finite positive reference distance.");
      return;
    }
    if (this.referenceMode === "set") {
      this.calibration = { binding: draft.binding, scale, unit };
    } else if (this.calibration) {
      const estimated = distance * this.calibration.scale * (metersPerUnit[this.calibration.unit] / metersPerUnit[unit]);
      const difference = 100 * Math.abs(estimated / length - 1);
      this.calibration.check = `Scale check · ${estimated.toPrecision(3)} ${unit} estimated, ${length.toPrecision(3)} ${unit} measured (${difference.toFixed(1)}% difference)`;
    }
    this.restoreConfirmed();
  }

  private drawDots(draft: Draft): void {
    const { left, top, width, height } = draft.binding.snapshot.viewport.rect;
    this.dots.forEach((dot, index) => {
      const point = index === 0 ? (draft.plane ? null : draft.seed) : draft.marks[index - 1];
      dot.hidden = !point;
      if (!point) return;
      dot.style.left = `${left + width * point.x}px`;
      dot.style.top = `${top + height * point.y}px`;
      dot.textContent = index ? String(index) : "•";
      dot.classList.toggle("is-anchored", draft.anchoredCorners.has(index - 1));
    });
  }

  private drawPolygon(corners: readonly THREE.Vector3[]): void {
    if (!this.polygon || !this.outline) {
      const position = new THREE.BufferAttribute(new Float32Array(12), 3);
      const fill = new THREE.BufferGeometry().setAttribute("position", position).setIndex([0, 1, 2, 0, 2, 3]);
      const outline = new THREE.BufferGeometry().setAttribute("position", position);
      this.polygon = new THREE.Mesh(fill, new THREE.MeshBasicMaterial({
        color: 0x23cddd, side: THREE.DoubleSide, opacity: 0.16, transparent: true, depthTest: false, depthWrite: false,
      }));
      this.outline = new THREE.LineLoop(outline, new THREE.LineBasicMaterial({
        color: 0x6ff4ff, transparent: true, depthTest: false, depthWrite: false,
      }));
      this.polygon.renderOrder = 1000;
      this.outline.renderOrder = 1001;
      this.group.add(this.polygon, this.outline);
      this.host.scene.add(this.group);
    }
    const position = this.polygon.geometry.getAttribute("position");
    corners.forEach((point, i) => position.setXYZ(i, point.x, point.y, point.z));
    position.needsUpdate = true;
    this.polygon.geometry.computeBoundingSphere();
    this.outline.geometry.computeBoundingSphere();
  }

  private clearOverlay(): void {
    for (const child of [...this.group.children]) disposeObjectTree(child);
    this.group.removeFromParent();
    this.polygon = this.outline = null;
  }
}
