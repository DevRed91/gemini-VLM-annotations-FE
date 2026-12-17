import * as THREE from "three";
import { disposeObjectTree } from "../diagnostics/markers.ts";
import { assertBindingCurrent, assertPoseUnchanged, snapshotSplatRay, type LiveWorldState, type SnapshotBinding } from "../viewer/SnapshotBinding.ts";
import { generateSnapshotRay, projectSnapshotPoint } from "../viewer/ViewSnapshot.ts";
import { minProposedCornerIncidence, nearViewportEdge, proposeWall, verifyWallOutline, WallEdgeIssue, type WallExtents } from "./proposeWall.ts";
import type { WallDetector } from "./requestWallRegion.ts";
import { snapWallCorner } from "./snapWallCorner.ts";
import { boundarySamples, fitWallPlane, intersectWall, isConvexQuad, measureWall, planeMatchesSeed, type Point2, type WallPlane } from "./geometry.ts";

export type ViewerCamera = THREE.PerspectiveCamera | THREE.OrthographicCamera;
export type ProjectionMode = "perspective" | "orthographic";

export interface SurfaceMeasurementHost {
  scene: THREE.Scene;
  readonly camera: ViewerCamera;
  canvas: HTMLCanvasElement;
  canChangeView(): boolean;
  setProjection(mode: ProjectionMode, target?: THREE.Vector3): void;
  faceWall(plane: WallPlane, corners: readonly THREE.Vector3[], topInset: number): void;
  hasPreviousView(): boolean;
  restoreView(): void;
  zoomView(factor: number): void;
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
  minCornerIncidence?: number;
  proposalRequest?: AbortController;
  search?: WallSearch;
}

interface WallSearch {
  binding: SnapshotBinding;
  plane: WallPlane;
  origin: THREE.Vector3;
  extents: WallExtents;
}

type Stage = "off" | "seed" | "corners" | "fitting" | "reframe" | "edit" | "confirmed" | "reference";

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
  private manualFallback = false;
  private adjusting = false;
  private issue: WallEdgeIssue | null = null;
  private recovery: { search: WallSearch; outline?: Pick<Draft, "corners" | "anchoredCorners"> } | null = null;
  private draft: Draft | null = null;
  private referenceMode: ReferenceMode = "set";
  private calibration: { binding: SnapshotBinding; scale: number; unit: ReferenceUnit; check?: string } | null = null;
  private confirmed: {
    binding: SnapshotBinding;
    plane: WallPlane;
    corners: THREE.Vector3[];
    anchoredCorners: Set<number>;
    dimensions: ReturnType<typeof measureWall>;
    search?: WallSearch;
  } | null = null;
  private polygon: THREE.Mesh | null = null;
  private outline: THREE.LineLoop | null = null;
  private press: { id: number; x: number; y: number; moved: boolean } | null = null;
  private drag: { id: number; corner: number; offset: Point2; moved: boolean } | null = null;
  private readonly panel = document.createElement("section");
  private readonly status = document.createElement("output");
  private readonly toggle = document.createElement("button");
  private readonly action = document.createElement("button");
  private readonly editCorners = document.createElement("button");
  private readonly reframe = document.createElement("button");
  private readonly manualCorners = document.createElement("button");
  private readonly manualOption = document.createElement("button");
  private readonly scaleActions = document.createElement("div");
  private readonly more = document.createElement("details");
  private readonly dimensions = Array.from({ length: 2 }, () => document.createElement("span"));
  private readonly edgeHint = document.createElement("span");
  private readonly faceWall = document.createElement("button");
  private readonly returnView = document.createElement("button");
  private readonly projection = document.createElement("select");
  private readonly zoomIn = document.createElement("button");
  private readonly zoomOut = document.createElement("button");
  private readonly setReference = document.createElement("button");
  private readonly checkReference = document.createElement("button");
  private readonly clearReference = document.createElement("button");
  private readonly referenceForm = document.createElement("form");
  private readonly referenceLength = document.createElement("input");
  private readonly referenceUnit = document.createElement("select");
  private readonly dots = Array.from({ length: 5 }, () => document.createElement("span"));

  constructor(private readonly host: SurfaceMeasurementHost, private readonly detectWall: WallDetector) {
    this.group.name = "surface-measurement";
    this.panel.className = "surface-measurement";
    this.panel.setAttribute("aria-label", "Surface Measurement");
    this.status.setAttribute("aria-live", "polite");
    this.toggle.type = this.action.type = this.editCorners.type = this.manualCorners.type = this.reframe.type = "button";
    this.editCorners.textContent = "Adjust corners";
    this.editCorners.onclick = () => {
      if (this.stage === "confirmed") this.reopenCorners();
      else if (this.draft) {
        this.adjusting = true;
        this.drawDots(this.draft);
        this.show("edit", this.issue?.message ?? "Drag a corner to align it with the wall.");
      }
    };
    this.reframe.textContent = "Reframe";
    this.reframe.onclick = () => {
      const draft = this.draft;
      if (!draft?.search || !this.issue) return;
      this.pauseForReframe(draft.search, this.issue, draft);
    };
    this.manualCorners.textContent = "Mark corners manually";
    this.manualCorners.onclick = () => {
      this.recovery = null;
      this.issue = null;
      this.clearOverlay();
      this.manual = true;
      this.more.open = false;
      this.show("seed", "Click exposed wall, then mark its four corners.");
    };
    this.faceWall.type = this.returnView.type = this.zoomIn.type = this.zoomOut.type = "button";
    this.faceWall.textContent = "Face wall";
    this.faceWall.onclick = () => this.alignViewToWall();
    this.returnView.textContent = "Return to previous view";
    this.returnView.onclick = () => this.host.restoreView();
    this.projection.add(new Option("Perspective", "perspective"));
    this.projection.add(new Option("Orthographic", "orthographic"));
    this.projection.onkeydown = (event) => event.stopPropagation();
    this.projection.onchange = () => {
      const corners = this.confirmed?.corners;
      const target = corners?.reduce((sum, point) => sum.add(point), new THREE.Vector3())
        .divideScalar(corners.length);
      this.host.setProjection(this.projection.value === "orthographic" ? "orthographic" : "perspective", target);
      this.updateViewControls();
    };
    this.zoomIn.textContent = "+";
    this.zoomOut.textContent = "−";
    this.zoomIn.setAttribute("aria-label", "Zoom in");
    this.zoomOut.setAttribute("aria-label", "Zoom out");
    this.zoomIn.onclick = () => this.host.zoomView(1.2);
    this.zoomOut.onclick = () => this.host.zoomView(1 / 1.2);
    const viewActions = document.createElement("div");
    viewActions.className = "surface-measurement-view";
    const projectionLabel = document.createElement("label");
    projectionLabel.append("Camera projection", this.projection);
    viewActions.append(projectionLabel, this.zoomOut, this.zoomIn, this.faceWall, this.returnView);
    this.setReference.type = this.checkReference.type = this.clearReference.type = "button";
    this.setReference.textContent = "Set scale";
    const changeScale = document.createElement("button");
    changeScale.type = "button";
    changeScale.textContent = "Change scale";
    changeScale.onclick = this.setReference.onclick = () => this.beginReference("set");
    this.checkReference.textContent = "Check scale";
    this.clearReference.textContent = "Clear scale";
    this.checkReference.onclick = () => this.beginReference("check");
    this.clearReference.onclick = () => {
      this.calibration = null;
      this.more.open = false;
      this.showDimensions();
    };
    this.scaleActions.className = "surface-measurement-reference";
    this.scaleActions.append(changeScale, this.checkReference, this.clearReference);
    this.more.className = "surface-measurement-more";
    const summary = document.createElement("summary");
    summary.textContent = "More options";
    const menu = document.createElement("div");
    menu.className = "surface-measurement-menu";
    this.manualOption.type = "button";
    this.manualOption.textContent = this.manualCorners.textContent;
    this.manualOption.onclick = () => this.manualCorners.click();
    menu.append(this.manualOption, this.scaleActions, viewActions);
    this.more.append(summary, menu);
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
    const actions = document.createElement("div");
    actions.className = "surface-measurement-actions";
    actions.append(this.action, this.editCorners, this.reframe, this.setReference, this.manualCorners, this.toggle, this.more);
    this.panel.append(actions, this.referenceForm, this.status);
    for (const label of this.dimensions) {
      label.className = "surface-measurement-dimension";
      label.hidden = true;
    }
    this.edgeHint.className = "surface-measurement-edge";
    this.edgeHint.hidden = true;
    document.body.append(this.panel, ...this.dimensions, this.edgeHint);
    for (const dot of this.dots) {
      dot.className = "surface-measurement-dot";
      dot.hidden = true;
      document.body.append(dot);
    }
    this.show("off", "");
    this.toggle.onclick = () => {
      if ((this.draft || this.recovery) && this.confirmed) {
        this.restoreConfirmed();
        return;
      }
      if (this.active) return this.exit();
      if (!host.acquireInput()) return this.show("off", "Close the active editing tool before measuring.");
      this.manual = false;
      if (this.confirmed) this.showDimensions();
      else this.show("seed", "Click an exposed part of the wall.");
    };
    this.action.onclick = () => {
      if (this.stage === "edit") this.confirm();
      else if (this.stage === "reframe") this.recheckWall();
      else if (this.stage === "confirmed") {
        this.confirmed = null;
        this.manual = false;
        this.clearOverlay();
        this.show("seed", "Click an exposed part of the wall.");
      }
    };


    const { canvas } = host;
    canvas.addEventListener("pointerdown", this.pointerDown, true);
    canvas.addEventListener("pointermove", this.pointerMove, true);
    canvas.addEventListener("pointerup", this.pointerUp, true);
    canvas.addEventListener("pointercancel", this.pointerCancel, true);
    canvas.addEventListener("lostpointercapture", (event) => {
      if (this.drag?.id === event.pointerId) this.finishDrag();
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
      if (event.key !== "Escape" || (!this.active && !this.more.open)) return;
      this.consume(event);
      if (this.more.open) {
        this.more.open = false;
        summary.focus();
      } else if (this.stage === "reference" || ((this.draft || this.recovery) && this.confirmed)) this.restoreConfirmed();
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
    this.updateViewControls();
    this.updateOverlayLabels();
  }

  private updateViewControls(): void {
    const orthographic = this.host.camera instanceof THREE.OrthographicCamera;
    const disabled = !this.host.canChangeView();
    const mode = orthographic ? "orthographic" : "perspective";
    if (this.projection.value !== mode) this.projection.value = mode;
    this.projection.disabled = this.zoomIn.disabled = this.zoomOut.disabled =
      this.faceWall.disabled = this.returnView.disabled = disabled;
    this.zoomIn.hidden = this.zoomOut.hidden = !orthographic;
    this.faceWall.hidden = this.stage !== "confirmed";
    this.scaleActions.hidden = this.stage !== "confirmed" || !this.calibration;
    this.returnView.hidden = !this.host.hasPreviousView();
  }

  private alignViewToWall(): void {
    const wall = this.confirmed;
    if (!wall || this.stage !== "confirmed" || !this.host.canChangeView()) return;
    try {
      this.host.assertGeometry();
      assertBindingCurrent(wall.binding, this.host.liveWorld());
      const canvas = this.host.canvas.getBoundingClientRect();
      this.more.open = false;
      const topInset = (this.panel.getBoundingClientRect().bottom - canvas.top + 24) / canvas.height;
      this.host.faceWall(wall.plane, wall.corners, THREE.MathUtils.clamp(topInset, 0, 0.5));
      this.updateViewControls();
    } catch (error) {
      this.show("confirmed", (error as Error).message);
    }
  }

  private show(stage: Stage, message: string): void {
    if (this.stage !== stage) this.more.open = false;
    this.stage = stage;
    this.panel.dataset.stage = stage;
    this.toggle.textContent = stage === "off" ? "Measure wall" :
      stage === "reference" ? "Cancel reference" :
      stage === "confirmed" ? "Exit measurement" : this.confirmed ? "Cancel edits" : "Cancel measurement";
    this.toggle.setAttribute("aria-pressed", String(this.active));
    this.action.textContent = stage === "edit" ? "Accept" : stage === "reframe" ? "Recheck wall" : "Measure another wall";
    this.action.hidden = stage !== "edit" && stage !== "reframe" && stage !== "confirmed";
    this.action.disabled = stage === "edit" && (this.issue !== null || this.drag?.moved === true);
    this.editCorners.hidden = stage !== "confirmed" && (stage !== "edit" || this.adjusting);
    this.reframe.hidden = stage !== "edit" || !this.issue || !this.draft?.search;
    this.manualCorners.hidden = stage !== "reframe" && (stage !== "seed" || this.manual || !this.manualFallback);
    this.manualOption.hidden = stage !== "seed" || !this.manualCorners.hidden || this.manual;
    this.more.hidden = stage === "fitting" || stage === "corners" || stage === "reference" || stage === "edit";
    this.setReference.hidden = stage !== "confirmed" || !!this.calibration;
    this.referenceForm.hidden = stage !== "reference" || this.draft?.corners.length !== 2;
    this.status.textContent = message;
    this.status.hidden = !message;
    this.updateViewControls();
    this.updateOverlayLabels();
  }

  private exit(): void {
    if (this.confirmed) this.drawPolygon(this.confirmed.corners);
    this.releaseDraft();
    this.press = null;
    this.recovery = null;
    this.issue = null;
    this.manualFallback = false;
    if (!this.confirmed) this.clearOverlay();
    this.show("off", "");
  }

  private releaseDraft(): void {
    const drag = this.drag;
    this.drag = null;
    if (drag && this.host.canvas.hasPointerCapture(drag.id)) this.host.canvas.releasePointerCapture(drag.id);
    this.draft?.proposalRequest?.abort();
    this.draft?.unlock();
    this.draft = null;
    this.adjusting = false;
    for (const dot of this.dots) dot.hidden = true;
  }

  private restart(message: string, guidance = " Click an exposed part of the wall to restart."): void {
    if (this.press) this.press.moved = true;
    if (this.confirmed) return this.restoreConfirmed(message);
    this.releaseDraft();
    this.recovery = null;
    this.issue = null;
    this.manualFallback = !this.manual;
    this.clearOverlay();
    this.show("seed", message + guidance);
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
    if (this.stage !== "edit" || !this.adjusting || !draft || !this.validate(draft)) return;
    const { width, height } = draft.binding.snapshot.viewport.rect;
    const point = this.normalized(event);
    const distances = draft.marks.map((mark) => Math.hypot((point.x - mark.x) * width, (point.y - mark.y) * height));
    const nearest = Math.min(...distances);
    if (nearest > 18) return;
    const corner = distances.indexOf(nearest);
    const mark = draft.marks[corner];
    this.drag = { id: event.pointerId, corner, offset: { x: mark.x - point.x, y: mark.y - point.y }, moved: false };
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
      this.finishDrag();
    }
  };

  private pointerCancel = (event: PointerEvent): void => {
    if (this.drag?.id === event.pointerId) this.finishDrag();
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
      if (nearViewportEdge(point, { width, height })) {
        this.restart("A marked corner is too close to the viewport edge. Reframe so all four corners are visible.");
        return;
      }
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
    const request = new AbortController();
    draft.proposalRequest = request;
    this.show("fitting", "Asking Gemini to identify the clicked wall…");
    try {
      await new Promise<void>((resolve) => requestAnimationFrame(() => setTimeout(resolve, 0)));
      const { binding } = draft;
      const { hit } = this.proposalHost(draft);
      const seed = await hit(screenSeed);
      if (!seed) throw new Error("The click missed the wall. Try a visible part of the wall.");
      const region = await this.detectWall(binding.snapshot, screenSeed, request.signal);
      if (this.draft !== draft || !this.validate(draft)) return;
      this.show("fitting", "Fitting the wall plane and checking all four edges…");
      const eye = new THREE.Vector3().copy(binding.snapshot.camera.position);
      const depth = eye.distanceTo(seed);
      const projection = binding.snapshot.camera;
      const searchScale = this.searchScale(draft, depth);
      const footprint = projection.projectionKind === "orthographic"
        ? 0.32 / Math.max(Math.abs(projection.projectionMatrix[0]), Math.abs(projection.projectionMatrix[5])) : 0.2 * depth;
      const samples: THREE.Vector3[] = [];
      const stepX = Math.min(0.02, (region.right - region.left) / 5);
      const stepY = Math.min(0.02, (region.bottom - region.top) / 5);
      for (let y = -2; y <= 2; y++) {
        for (let x = -2; x <= 2; x++) {
          const point = { x: screenSeed.x + x * stepX, y: screenSeed.y + y * stepY };
          if (point.x < region.left || point.x > region.right ||
              point.y < region.top || point.y > region.bottom) continue;
          const sample = await hit(point);
          if (sample) samples.push(sample);
        }
      }
      const plane = fitWallPlane(samples, seed, eye, depth, footprint);
      if (!planeMatchesSeed(plane, seed, depth, footprint)) throw new Error("Could not fit the clicked wall.");
      const origin = intersectWall(this.ray(draft, screenSeed), plane, 4 * depth, minProposedCornerIncidence);
      if (!origin) throw new Error("Face the wall more directly so its corners can be measured.");
      draft.search = { binding, plane, origin, extents: {} };
      const proposal = await proposeWall(plane, screenSeed, depth, region, this.proposalHost(draft),
        searchScale, draft.search.extents, origin);
      if (this.draft !== draft || !this.validate(draft)) return;
      this.preview(draft, draft.search, depth, proposal.marks, proposal.corners);
    } catch (error) {
      if (this.draft !== draft) return;
      if (error instanceof WallEdgeIssue && draft.search) this.pauseForReframe(draft.search, error);
      else this.restart((error as Error).message, "");
    } finally {
      draft.proposalRequest = undefined;
    }
  }

  private searchScale(draft: Draft, depth: number): number {
    const camera = draft.binding.snapshot.camera;
    return camera.projectionKind === "orthographic"
      ? Math.max(1 / Math.abs(camera.projectionMatrix[0]), 1 / Math.abs(camera.projectionMatrix[5])) : depth;
  }

  private proposalHost(draft: Draft) {
    const { binding } = draft;
    return {
      viewport: binding.snapshot.viewport.rect,
      ray: (point: Point2) => this.ray(draft, point),
      project: (point: THREE.Vector3): Point2 | null => {
        const projected = projectSnapshotPoint(binding.snapshot, point, binding.worldGeneration);
        return projected.normalized && !projected.outsideClipVolume
          ? { x: projected.normalized.u, y: projected.normalized.v } : null;
      },
      hit: async (point: Point2): Promise<THREE.Vector3 | null> => {
        if (this.draft !== draft || !this.validate(draft)) throw new Error("Selection cancelled.");
        const hit = snapshotSplatRay(binding, this.host.liveWorld(), point.x, point.y).intersection?.point ?? null;
        await nextTask();
        return hit;
      },
    };
  }

  private preview(draft: Draft, search: WallSearch, depth: number, marks: Point2[], corners: THREE.Vector3[]): void {
    draft.search = search;
    draft.plane = search.plane;
    draft.maxDistance = 4 * depth;
    draft.minCornerIncidence = minProposedCornerIncidence;
    draft.marks = marks;
    draft.corners = corners;
    this.recovery = null;
    this.issue = null;
    this.drawPolygon(corners);
    this.drawDots(draft);
    this.show("edit", "Review the dimensions.");
  }

  private pauseForReframe(search: WallSearch, error: WallEdgeIssue, outline?: Pick<Draft, "corners" | "anchoredCorners">): void {
    this.releaseDraft();
    this.recovery = { search, outline };
    this.issue = error;
    this.show("reframe", error.message);
  }

  private async recheckWall(): Promise<void> {
    const recovery = this.recovery;
    if (!recovery || this.stage !== "reframe") return;
    const { search, outline } = recovery;
    let unlock: (() => void) | undefined;
    try {
      this.host.assertGeometry();
      assertBindingCurrent(search.binding, this.host.liveWorld());
      unlock = this.host.lockView();
      const binding = this.host.capture();
      assertMeasurementView(binding, this.host);
      const draft: Draft = { binding, unlock, seed: null, marks: [], corners: [],
        anchoredCorners: new Set(outline?.anchoredCorners), maxDistance: 0 };
      this.draft = draft;
      const host = this.proposalHost(draft);
      const seed = host.project(search.origin);
      if (!seed || nearViewportEdge(seed, host.viewport)) {
        this.releaseDraft();
        this.show("reframe", "Keep the original wall in the view, then recheck.");
        return;
      }
      const eye = new THREE.Vector3().copy(binding.snapshot.camera.position);
      const depth = eye.distanceTo(search.origin);
      this.show("fitting", "Rechecking the wall edges…");
      try {
        if (outline) {
          await verifyWallOutline(search.plane, depth, outline.corners, host);
          if (this.draft !== draft || !this.validate(draft)) return;
          const marks = outline.corners.map(host.project);
          if (!marks.every((mark): mark is Point2 => mark !== null && !nearViewportEdge(mark, host.viewport))) {
            throw new WallEdgeIssue(this.issue?.edge ?? "top", "clipped");
          }
          this.preview(draft, search, depth, marks, outline.corners);
        } else {
          const proposal = await proposeWall(search.plane, seed, depth, undefined, host,
            this.searchScale(draft, depth), search.extents, search.origin);
          if (this.draft !== draft || !this.validate(draft)) return;
          this.preview(draft, search, depth, proposal.marks, proposal.corners);
        }
      } catch (error) {
        if (this.draft !== draft) return;
        if (!(error instanceof WallEdgeIssue)) throw error;
        // An unsupported edit can be corrected in the new view without starting over.
        const marks = outline?.corners.map(host.project);
        if (outline && error.reason === "unsupported" && marks?.every((mark): mark is Point2 => mark !== null && !nearViewportEdge(mark, host.viewport))) {
          this.adjusting = true;
          this.preview(draft, search, depth, marks, outline.corners);
          this.issue = error;
          this.show("edit", error.message);
        } else this.pauseForReframe(search, error, outline);
      }
    } catch (error) {
      if (!this.draft) unlock?.();
      this.restart((error as Error).message);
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
      // Orthographic rays have the same direction, so their origins give the
      // spread across the selected region at any depth.
      const orthographic = binding.snapshot.camera.projectionKind === "orthographic";
      const offsets = rays.map((ray) => new THREE.Vector3().copy(orthographic ? ray.origin : ray.direction));
      const footprint = (orthographic ? 1 : depth) *
        Math.max(offsets[0].distanceTo(offsets[2]), offsets[1].distanceTo(offsets[3]));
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
      this.drawPolygon(corners);
      this.drawDots(draft);
      this.show("edit", "Review the dimensions.");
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
    if (nearViewportEdge(point, draft.binding.snapshot.viewport.rect)) {
      this.show("edit", "Keep all four corners inside the view.");
      return;
    }
    const next = intersectWall(this.ray(draft, point), draft.plane, draft.maxDistance, draft.minCornerIncidence);
    if (!next) {
      this.show("edit", "The corner meets the wall at an unstable angle or distance. Reframe if needed.");
      return;
    }
    const corners = draft.corners.slice();
    corners[drag.corner] = next;
    try {
      measureWall(corners, draft.plane);
    } catch {
      this.show("edit", "Keep the four corners separate and the polygon convex.");
      return;
    }
    drag.moved = true;
    draft.corners = corners;
    draft.marks[drag.corner] = point;
    draft.anchoredCorners.delete(drag.corner);
    this.drawDots(draft);
    this.drawPolygon(corners);
    this.action.disabled = true;
    this.updateOverlayLabels();
  }

  private finishDrag(): void {
    const drag = this.drag;
    this.drag = null;
    if (drag?.moved && this.draft?.plane) void this.refineCorner(this.draft, drag.corner);
  }

  private async refineCorner(draft: Draft, index: number): Promise<void> {
    const { binding, plane } = draft;
    if (!plane || !this.validate(draft)) return;
    this.show("fitting", "Checking the adjusted corner…");
    try {
      const host = this.proposalHost(draft);
      const eye = new THREE.Vector3().copy(binding.snapshot.camera.position);
      const diagonal = Math.max(draft.corners[0].distanceTo(draft.corners[2]), draft.corners[1].distanceTo(draft.corners[3]));
      const tolerance = Math.min(0.0075 * eye.distanceTo(draft.corners[index]), 0.0125 * diagonal);
      const anchor = await snapWallCorner(draft.marks[index], host.viewport, plane, tolerance, async (mark) => {
        if (nearViewportEdge(mark, host.viewport)) return null;
        const expected = intersectWall(host.ray(mark), plane, draft.maxDistance, draft.minCornerIncidence);
        if (!expected) return null;
        const hit = await host.hit(mark);
        return hit && expected.distanceTo(hit) <= 0.035 * diagonal ? hit : null;
      });
      if (this.draft !== draft || !this.validate(draft)) return;
      if (anchor) {
        const corners = draft.corners.slice();
        corners[index] = anchor.point;
        try {
          measureWall(corners, plane);
          draft.corners = corners;
          draft.marks[index] = anchor.mark;
          draft.anchoredCorners.add(index);
        } catch {
          // Keep the original mark if a nearby hit would make the outline invalid.
        }
      }
      this.drawDots(draft);
      this.drawPolygon(draft.corners);
      if (draft.search) await verifyWallOutline(plane, eye.distanceTo(draft.search.origin), draft.corners, host);
      if (this.draft !== draft || !this.validate(draft)) return;
      this.issue = null;
      this.show("edit", "Review the dimensions.");
    } catch (error) {
      if (this.draft !== draft) return;
      if (error instanceof WallEdgeIssue) {
        this.issue = error;
        this.show("edit", error.message);
      } else this.restart((error as Error).message);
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
        const mark = projection.normalized && { x: projection.normalized.u, y: projection.normalized.v };
        if (!mark || projection.outsideClipVolume || nearViewportEdge(mark, binding.snapshot.viewport.rect)) {
          throw new Error("Move the camera until every corner is fully visible, then choose Adjust corners.");
        }
        marks.push(mark);
      }
      const draft = {
        binding, unlock, seed: null, marks, corners, plane, maxDistance,
        anchoredCorners: new Set(confirmed.anchoredCorners), search: confirmed.search,
        minCornerIncidence: confirmed.search ? minProposedCornerIncidence : undefined,
      };
      if (marks.some((mark) => !intersectWall(this.ray(draft, mark), plane, maxDistance, draft.minCornerIncidence))) {
        throw new Error("Face the wall more directly, then choose Adjust corners.");
      }
      this.draft = draft;
      this.adjusting = true;
      this.drawDots(draft);
      this.show("edit", "Drag a corner to align it with the wall.");
    } catch (error) {
      unlock?.();
      this.show("confirmed", (error as Error).message);
    }
  }

  private restoreConfirmed(message?: string): void {
    this.releaseDraft();
    this.recovery = null;
    this.issue = null;
    if (!this.confirmed) return;
    this.drawPolygon(this.confirmed.corners);
    if (message) this.show("confirmed", `${message} Your previous measurement is still selected.`);
    else this.showDimensions();
  }

  private confirm(): void {
    const draft = this.draft;
    if (this.stage !== "edit" || this.issue || this.drag?.moved || !draft?.plane || !this.validate(draft)) return;
    if (draft.marks.some((mark) => nearViewportEdge(mark, draft.binding.snapshot.viewport.rect))) {
      this.show("edit", "A corner is too close to the viewport edge. Edit it or reframe before confirming.");
      return;
    }
    const { binding, corners, plane, anchoredCorners, search } = draft;
    this.confirmed = { binding, corners, plane, anchoredCorners, search, dimensions: measureWall(corners, plane) };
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
    const { scale = 1, unit = "scene units", check } = this.calibration ?? {};
    const prefix = this.calibration ? "Estimated width" : "Width";
    this.show("confirmed", `${prefix} ${(width * scale).toPrecision(3)} × height ${(height * scale).toPrecision(3)} ${unit}\nArea ${(area * scale ** 2).toPrecision(3)} ${unit}²` +
      (check ? `\n${check}` : ""));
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
      const point = draft.plane && !this.adjusting ? null :
        index === 0 ? (draft.plane ? null : draft.seed) : draft.marks[index - 1];
      dot.hidden = !point;
      if (!point) return;
      dot.style.left = `${left + width * point.x}px`;
      dot.style.top = `${top + height * point.y}px`;
      dot.textContent = index ? String(index) : "•";
      dot.classList.toggle("is-anchored", draft.anchoredCorners.has(index - 1));
    });
  }

  private updateOverlayLabels(): void {
    const issue = this.stage === "reframe" || this.stage === "edit" ? this.issue : null;
    const reviewing = this.stage === "edit" || (this.stage === "fitting" && this.adjusting);
    const wall = this.stage === "confirmed" ? this.confirmed : reviewing ? this.draft : null;
    const available = wall?.plane && wall.corners.length === 4 && (!issue || this.drag?.moved);
    if (!available) for (const label of this.dimensions) label.hidden = true;
    this.edgeHint.hidden = !issue;
    if (!available && !issue) return;

    const { camera, canvas } = this.host;
    const { left, top, width, height } = canvas.getBoundingClientRect();
    const screen = (point: THREE.Vector3): Point2 | null => {
      const ndc = point.clone().project(camera);
      return Math.abs(ndc.z) <= 1 && Math.abs(ndc.x) <= 1 && Math.abs(ndc.y) <= 1
        ? { x: left + (ndc.x + 1) * width / 2, y: top + (1 - ndc.y) * height / 2 } : null;
    };
    if (issue) {
      const segment = issue.segment?.map(screen);
      const side = issue.edge;
      const horizontal = side === "top" || side === "bottom";
      const origin = { x: left + (side === "right" ? width - 6 : 6), y: top + (side === "bottom" ? height - 6 : 6) };
      const visible = segment?.every((point) => point !== null) ? segment : undefined;
      const start = visible?.[0] ?? origin;
      const end = visible?.[1] ?? { x: origin.x + (horizontal ? width - 12 : 0), y: origin.y + (horizontal ? 0 : height - 12) };
      this.edgeHint.style.left = `${start.x}px`;
      this.edgeHint.style.top = `${start.y}px`;
      this.edgeHint.style.width = `${Math.hypot(end.x - start.x, end.y - start.y)}px`;
      this.edgeHint.style.transform = `rotate(${Math.atan2(end.y - start.y, end.x - start.x)}rad)`;

    }
    if (!wall?.plane || !available) return;
    const { width: wallWidth, height: wallHeight } = measureWall(wall.corners, wall.plane);
    const { scale = 1, unit = "scene units" } = this.calibration ?? {};
    const edges = wall.corners.map((corner, index) => {
      const end = wall.corners[(index + 1) % 4];
      return { point: screen(corner.clone().lerp(end, 0.5)), slope: Math.abs(end.y - corner.y) / corner.distanceTo(end) };
    }).sort((a, b) => a.slope - b.slope);
    const widthPoint = edges.slice(0, 2).map(({ point }) => point).filter((point) => point !== null).sort((a, b) => b.y - a.y)[0];
    const heightPoint = edges.slice(2).map(({ point }) => point).filter((point) => point !== null).sort((a, b) => b.x - a.x)[0];
    [widthPoint, heightPoint].forEach((point, index) => {
      const label = this.dimensions[index];
      label.hidden = !point;
      if (!point) return;
      const value = index === 0 ? wallWidth : wallHeight;
      const text = `${index === 0 ? "Width" : "Height"} ${this.calibration ? "≈" : ""}${(value * scale).toPrecision(3)} ${unit}`;
      if (label.textContent !== text) label.textContent = text;
      label.style.left = `${THREE.MathUtils.clamp(point.x, left + 85, left + width - 85)}px`;
      label.style.top = `${THREE.MathUtils.clamp(point.y, top + 14, top + height - 14)}px`;
    });
  }

  private drawPolygon(corners: readonly THREE.Vector3[]): void {
    if (!this.polygon || !this.outline) {
      const position = new THREE.BufferAttribute(new Float32Array(12), 3);
      const fill = new THREE.BufferGeometry().setAttribute("position", position).setIndex([0, 1, 2, 0, 2, 3]);
      const outline = new THREE.BufferGeometry().setAttribute("position", position);
      this.polygon = new THREE.Mesh(fill, new THREE.MeshBasicMaterial({
        color: 0x23cddd, side: THREE.DoubleSide, opacity: 0.035, transparent: true, depthTest: false, depthWrite: false,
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
