import * as THREE from "three";
import { OBB } from "../utils/obb";
import {
  BOX_EDGE_INDICES,
  BOX_FACES,
  axisParameterFromRay,
  classifyCentersAgainstObb,
  composeBoxMembershipPreview,
  faceCenter,
  faceNormal,
  obbAddsVolume,
  obbCorners,
  projectObbToSnapshot,
  resizeObbFace,
  type BoxFace,
  type SelectionCenters,
  type SelectionClassification,
} from "../utils/boxEdit";
import type { ViewSnapshot } from "./ViewSnapshot";
import { ManualSurfaceBrush, type ManualSurfaceBrushSource } from "./ManualSurfaceBrush.ts";
import type { SplatMesh } from "@sparkjsdev/spark";
import { ManualSelectionHighlight } from "./ManualSelectionHighlight.ts";

/**
 * Interactive manual box editing for one annotation. The session only owns a
 * *draft* box: nothing in the annotation changes until Apply, so Cancel (or
 * Escape) always restores the previous bounds by simply discarding the draft.
 *
 * Face handles move one face along its own axis with the opposite face fixed.
 * The draft is also projected into the saved Front/Side/Top captures through
 * their frozen camera matrices, and the current Gaussian selection is classified
 * against the draft so the splats an explicit "keep selected splats inside box"
 * would drop can be previewed before applying it.
 */

export interface BoxEditCaptureView {
  readonly title: string;
  readonly snapshot: ViewSnapshot;
}

export interface BoxEditResult {
  /** The corrected box, at the object's original pose. */
  readonly obb: OBB;
  /** Exact reviewed membership to commit; null when the annotation has no exact index selection. */
  readonly selectedIndices: Uint32Array | null;
  /** Exact prior membership used to validate the guarded commit. */
  readonly expectedIndices: Uint32Array | null;
  /** Approved new indices included in selectedIndices. */
  readonly addedIndices: Uint32Array;
  readonly surfacePoints?: readonly THREE.Vector3[];
}

export interface BoxEditCandidates {
  readonly indices: Uint32Array;
  /** World-space centres aligned with indices. */
  readonly positions: Float32Array;
}

export interface BoxEditSessionOptions {
  scene: THREE.Scene;
  camera: THREE.Camera;
  domElement: HTMLElement;
  label: string;
  applyLabel?: string;
  dimensionUnit?: string;
  surfaceBrush?: ManualSurfaceBrushSource;
  previewSplat?: SplatMesh;
  /** The annotation's current box. Editing happens at this pose. */
  obb: OBB;
  color: THREE.ColorRepresentation;
  captures: readonly BoxEditCaptureView[];
  /** World centres of the splats currently moving with the object; null when there is no exact selection. */
  selection: SelectionCenters | null;
  /** Present only for a live, supported exact-index selection. */
  scanCandidates?: (draft: OBB, start: OBB) => Promise<BoxEditCandidates>;
  /** True when the object has been moved or rotated; editing is gated behind Reset pose. */
  poseBlocked: boolean;
  /** Called with true while a handle is being dragged (camera controls must not move), false afterwards. */
  setControlsLocked(locked: boolean): void;
  /** Reset the object's transform. The session then calls its own `unblock` with the restored box. */
  onResetPose(): OBB | null;
  onApply(result: BoxEditResult): void;
  onCancel(): void;
}

const PICK_RADIUS_PX = 18;
const HANDLE_RADIUS_PX = 7;
const SELECTED_COLOR = new THREE.Color(0.25, 0.85, 1);
const DROPPED_COLOR = new THREE.Color(1, 0.3, 0.18);
const ADDITION_COLOR = new THREE.Color(0.72, 0.48, 1);
const REJECTED_ADDITION_COLOR = new THREE.Color(0.45, 0.48, 0.52);
const AXIS_COLORS = [new THREE.Color(0xff5a5a), new THREE.Color(0x5ee68a), new THREE.Color(0x5aa0ff)] as const;
const SVG_NS = "http://www.w3.org/2000/svg";

const CSS = `
.box-edit{position:fixed;right:16px;top:50%;transform:translateY(-50%);z-index:2500;width:min(400px,94vw);max-height:92vh;overflow:auto;padding:12px 14px;border-radius:14px;background:rgba(10,13,18,.9);border:1px solid rgba(255,255,255,.2);color:#f4f7fb;font:13px/1.35 system-ui,-apple-system,Segoe UI,sans-serif;backdrop-filter:blur(10px);box-shadow:0 12px 40px rgba(0,0,0,.5)}
.box-edit *{box-sizing:border-box}
.box-edit__title{font-weight:700;font-size:14px}
.box-edit__hint{color:#9fb0c2;font-size:12px;margin-top:2px}
.box-edit__dims{margin:8px 0;font-variant-numeric:tabular-nums;font-size:15px;font-weight:650}
.box-edit__dims span{color:#9fb0c2;font-weight:500;font-size:12px;margin-left:6px}
.box-edit__row{display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin:6px 0}
.box-edit__btn{font:inherit;font-weight:600;color:#f4f7fb;background:#2a3a52;border:1px solid rgba(255,255,255,.22);border-radius:8px;padding:6px 12px;cursor:pointer}
.box-edit__btn:hover:not(:disabled){background:#355075}
.box-edit__btn:disabled{opacity:.45;cursor:not-allowed}
.box-edit__btn--primary{background:#1769d2;border-color:#79b5ff}
.box-edit__btn--toggle[aria-pressed=true]{background:#7a3a1f;border-color:#ff9a6a}
.box-edit__btn--scan{background:#46346b;border-color:#ae8cff}
.box-edit__status{color:#c8d5e2;font-size:12px;font-variant-numeric:tabular-nums}
.box-edit__status.is-warn{color:#ffcf83}
.box-edit__status.is-error{color:#ff8c82}
.box-edit__gate{padding:8px 10px;border-radius:8px;background:rgba(255,209,102,.14);border:1px solid rgba(255,209,102,.45);color:#ffe3a6;margin:8px 0}
.box-edit__views{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:8px;margin-top:8px}
.box-edit__view-title{font-size:11px;font-weight:700;color:#c8d5e2;margin-bottom:3px}
.box-edit__view-wrap{position:relative;line-height:0;background:#080b10;border-radius:5px;overflow:hidden}
.box-edit__view-wrap img{width:100%;height:auto;display:block}
.box-edit__view-wrap svg{position:absolute;inset:0;width:100%;height:100%;overflow:hidden}
.box-edit__view-note{font-size:11px;color:#ffcf83;margin-top:2px;min-height:14px}
.box-edit__actions{display:flex;justify-content:flex-end;gap:8px;margin-top:10px}
@media(max-width:700px){.box-edit{right:50%;top:auto;bottom:12px;transform:translateX(50%)}}
`;

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className?: string, text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

interface DragState {
  readonly face: BoxFace;
  readonly start: OBB;
  readonly origin: THREE.Vector3;
  readonly direction: THREE.Vector3;
  readonly startParameter: number;
  readonly pointerId: number;
}

interface PreviewView {
  readonly snapshot: ViewSnapshot;
  readonly svg: SVGSVGElement;
  readonly lines: SVGLineElement[];
  readonly note: HTMLElement;
}

export class BoxEditSession {
  /** Scene content (draft wireframe, handles, selection points); hidden during snapshot captures. */
  readonly group = new THREE.Group();
  private readonly options: BoxEditSessionOptions;
  private draftObb: OBB;
  private readonly startObb: OBB;
  private poseBlocked: boolean;
  private keepSelected = false;
  private showSelection = true;
  private disposed = false;
  private drag: DragState | null = null;
  private hoverFace: BoxFace | null = null;
  private dirty = true;
  private classification: SelectionClassification | null = null;
  private draftRevision = 0;
  private scanSequence = 0;
  private scanRunning = false;
  private candidates: BoxEditCandidates | null = null;
  private readonly rejectedAdditions = new Set<number>();
  private applying = false;
  private surfaceBrush: ManualSurfaceBrush | null = null;
  private surfacePoints?: readonly THREE.Vector3[];
  private surfaceHighlight?: ManualSelectionHighlight;
  private highlightedBox?: OBB;
  private refitFromBrush = false;
  private readonly brushButton = el("button", "box-edit__btn", "Refine with brush");
  private readonly editPanel = el("div");

  private readonly wire: THREE.LineSegments;
  private readonly handles = new Map<BoxFace["id"], THREE.Mesh>();
  private readonly handleGroup = new THREE.Group();
  private readonly points: THREE.Points | null;
  private readonly pointColors: Float32Array | null;
  private readonly additionPoints: THREE.Points;
  private additionPointColors: Float32Array;
  private readonly raycaster = new THREE.Raycaster();

  private readonly style = el("style");
  private readonly panel = el("section", "box-edit");
  private readonly dimsText = el("div", "box-edit__dims");
  private readonly dimsValue = el("b");
  private readonly gate = el("div", "box-edit__gate");
  private readonly keepButton = el("button", "box-edit__btn box-edit__btn--toggle", "Keep selected splats inside box");
  private readonly selectionStatus = el("span", "box-edit__status");
  private readonly membershipStatus = el("div", "box-edit__status");
  private readonly previewMessage = el("div", "box-edit__status");
  private readonly addButton = el("button", "box-edit__btn", "Add splats inside box");
  private readonly applyButton = el("button", "box-edit__btn box-edit__btn--primary", "Apply");
  private readonly cancelButton = el("button", "box-edit__btn", "Cancel");
  private readonly controlsRow = el("div", "box-edit__row");
  private readonly views: PreviewView[] = [];

  constructor(options: BoxEditSessionOptions) {
    this.surfacePoints = options.surfaceBrush?.points;
    this.options = options;
    this.startObb = new OBB(options.obb);
    this.draftObb = new OBB(options.obb);
    this.poseBlocked = options.poseBlocked;
    if (options.previewSplat) {
      this.surfaceHighlight = new ManualSelectionHighlight(options.previewSplat, () => {
        this.surfaceHighlight = undefined;
        this.surfaceBrush?.showSampleMarkers();
        this.setError("Splat highlighting is unavailable for this scene.");
      });
    }
    this.group.name = "box-edit-session";

    const edgePositions = new Float32Array(BOX_EDGE_INDICES.length * 2 * 3);
    const wireGeometry = new THREE.BufferGeometry();
    wireGeometry.setAttribute("position", new THREE.BufferAttribute(edgePositions, 3));
    this.wire = new THREE.LineSegments(
      wireGeometry,
      new THREE.LineBasicMaterial({ color: options.color, depthTest: false, transparent: true }),
    );
    this.wire.renderOrder = 998;
    this.wire.frustumCulled = false;
    this.group.add(this.wire);

    const handleGeometry = new THREE.SphereGeometry(1, 16, 12);
    for (const face of BOX_FACES) {
      const material = new THREE.MeshBasicMaterial({ color: AXIS_COLORS[face.axis], depthTest: false, transparent: true });
      const handle = new THREE.Mesh(handleGeometry, material);
      handle.renderOrder = 1000;
      handle.frustumCulled = false;
      handle.name = `box-edit-handle-${face.id}`;
      this.handles.set(face.id, handle);
      this.handleGroup.add(handle);
    }
    this.group.add(this.handleGroup);

    if (options.selection && options.selection.indices.length > 0) {
      const count = options.selection.indices.length;
      const geometry = new THREE.BufferGeometry();
      geometry.setAttribute("position", new THREE.BufferAttribute(options.selection.positions, 3));
      this.pointColors = new Float32Array(count * 3);
      geometry.setAttribute("color", new THREE.BufferAttribute(this.pointColors, 3));
      this.points = new THREE.Points(
        geometry,
        new THREE.PointsMaterial({ size: 3, sizeAttenuation: false, vertexColors: true, depthTest: false, transparent: true, opacity: 0.85 }),
      );
      this.points.renderOrder = 997;
      this.points.frustumCulled = false;
      this.group.add(this.points);
    } else {
      this.points = null;
      this.pointColors = null;
    }

    const candidateGeometry = new THREE.BufferGeometry();
    const empty = new Float32Array(0);
    candidateGeometry.setAttribute("position", new THREE.BufferAttribute(empty, 3));
    this.additionPointColors = new Float32Array(0);
    candidateGeometry.setAttribute("color", new THREE.BufferAttribute(this.additionPointColors, 3));
    this.additionPoints = new THREE.Points(
      candidateGeometry,
      new THREE.PointsMaterial({ size: 5, sizeAttenuation: false, vertexColors: true, depthTest: false, transparent: true, opacity: 0.95 }),
    );
    this.additionPoints.renderOrder = 999;
    this.additionPoints.frustumCulled = false;
    this.additionPoints.visible = false;
    this.group.add(this.additionPoints);

    options.scene.add(this.group);
    this.buildPanel();
    this.applyBlockedState();
    this.refresh();

    options.domElement.addEventListener("pointerdown", this.onPointerDown, { capture: true });
    window.addEventListener("pointermove", this.onPointerMove);
    window.addEventListener("pointerup", this.onPointerUp);
    window.addEventListener("pointercancel", this.onPointerUp);
    window.addEventListener("keydown", this.onKeyDown);
  }

  get draft(): OBB {
    return new OBB(this.draftObb);
  }

  get isDisposed(): boolean {
    return this.disposed;
  }

  /** True while the user is dragging a handle. */
  get isDragging(): boolean {
    return this.drag !== null;
  }

  /** Keep the editor open and visibly locked while the guarded mask update is pending. */
  setApplying(applying: boolean): void {
    if (this.disposed) return;
    this.applying = applying;
    this.cancelButton.disabled = applying;
    this.refreshSelection();
  }

  /** Present commit or scan errors in the editor so the user can refresh or retry. */
  setError(message: string): void {
    if (this.disposed) return;
    this.previewMessage.textContent = message;
    this.previewMessage.classList.add("is-error");
    this.refreshSelection();
  }

  /** Hide the 3D parts while a snapshot is being rendered so they never reach a capture. */
  setHiddenForCapture(hidden: boolean): void {
    this.group.visible = !hidden;
  }

  /** The object's pose was reset elsewhere; editing may begin from the restored box. */
  unblock(restored: OBB): void {
    if (this.disposed) return;
    this.poseBlocked = false;
    this.draftObb = new OBB(restored);
    this.startObb.position.copy(restored.position);
    this.startObb.quaternion.copy(restored.quaternion);
    this.startObb.size.copy(restored.size);
    this.draftRevision++;
    this.invalidateCandidates("Box changed; scan again to preview additions.");
    this.applyBlockedState();
    this.dirty = true;
    this.refresh();
  }

  /** Per-frame hook: keeps handles a constant size on screen and flushes pending recomputation. */
  update(): void {
    if (this.disposed) return;
    const camera = this.options.camera;
    const rect = this.options.domElement.getBoundingClientRect();
    const cameraPosition = camera.getWorldPosition(new THREE.Vector3());
    const verticalFov = camera instanceof THREE.PerspectiveCamera ? THREE.MathUtils.degToRad(camera.fov) : 1;
    for (const face of BOX_FACES) {
      const handle = this.handles.get(face.id)!;
      const center = faceCenter(this.draftObb, face);
      handle.position.copy(center);
      const unitsPerPixel = (2 * Math.tan(verticalFov / 2) * cameraPosition.distanceTo(center)) / Math.max(1, rect.height);
      const hot = this.hoverFace?.id === face.id || this.drag?.face.id === face.id;
      handle.scale.setScalar(unitsPerPixel * HANDLE_RADIUS_PX * (hot ? 1.5 : 1));
      (handle.material as THREE.MeshBasicMaterial).color
        .copy(AXIS_COLORS[face.axis])
        .lerp(new THREE.Color(1, 1, 1), hot ? 0.55 : 0);
    }
    if (this.dirty) {
      this.dirty = false;
      this.refresh();
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.surfaceBrush?.dispose();
    this.surfaceBrush = null;
    this.surfaceHighlight?.dispose();
    this.options.domElement.removeEventListener("pointerdown", this.onPointerDown, { capture: true });
    window.removeEventListener("pointermove", this.onPointerMove);
    window.removeEventListener("pointerup", this.onPointerUp);
    window.removeEventListener("pointercancel", this.onPointerUp);
    window.removeEventListener("keydown", this.onKeyDown);
    this.options.domElement.style.cursor = "";
    this.drag = null;
    this.group.removeFromParent();
    this.wire.geometry.dispose();
    (this.wire.material as THREE.Material).dispose();
    const sphere = this.handles.values().next().value as THREE.Mesh | undefined;
    sphere?.geometry.dispose();
    for (const handle of this.handles.values()) (handle.material as THREE.Material).dispose();
    if (this.points) {
      this.points.geometry.dispose();
      (this.points.material as THREE.Material).dispose();
    }
    this.additionPoints.geometry.dispose();
    (this.additionPoints.material as THREE.Material).dispose();
    this.panel.remove();
    this.style.remove();
    this.options.setControlsLocked(false);
  }

  // ------------------------------------------------------------------ panel

  private buildPanel(): void {
    const { options } = this;
    this.style.textContent = CSS;
    this.panel.setAttribute("role", "dialog");
    this.panel.setAttribute("aria-label", `Edit box for ${options.label}`);
    for (const type of ["pointerdown", "mousedown", "wheel", "click"] as const) {
      this.panel.addEventListener(type, (event) => event.stopPropagation());
    }

    const title = el("div", "box-edit__title");
    title.textContent = `Edit box · ${options.label}`;
    const hint = el("div", "box-edit__hint", "Drag a face handle to move that face; the opposite face stays put. Esc cancels.");
    const dimsUnit = el("span", undefined, "W · H · D");
    this.dimsText.append(this.dimsValue, dimsUnit);

    this.gate.append(el("div", undefined, "This object has been moved or rotated. Box editing works at the original pose."));
    const resetPose = el("button", "box-edit__btn", "Reset pose");
    resetPose.type = "button";
    resetPose.style.marginTop = "6px";
    resetPose.addEventListener("click", () => {
      const restored = options.onResetPose();
      if (restored) this.unblock(restored);
    });
    this.gate.append(resetPose);

    this.keepButton.type = "button";
    this.keepButton.setAttribute("aria-pressed", "false");
    this.keepButton.addEventListener("click", () => {
      this.keepSelected = !this.keepSelected;
      this.keepButton.setAttribute("aria-pressed", String(this.keepSelected));
      this.dirty = true;
      this.refresh();
    });
    this.controlsRow.append(this.keepButton, this.selectionStatus);
    this.addButton.type = "button";
    this.addButton.classList.add("box-edit__btn--scan");
    this.addButton.addEventListener("click", () => void this.scanForAdditions());
    if (!options.selection || options.selection.indices.length === 0) {
      this.keepButton.disabled = true;
      this.selectionStatus.textContent = "No exact splat selection to adjust.";
    } else {
      const toggle = el("label", "box-edit__status");
      const checkbox = el("input");
      checkbox.type = "checkbox";
      checkbox.checked = true;
      checkbox.addEventListener("change", () => {
        this.showSelection = checkbox.checked;
        if (this.points) this.points.visible = this.showSelection;
        this.additionPoints.visible = this.showSelection && this.candidates !== null;
      });
      toggle.append(checkbox, document.createTextNode(" Show selection"));
      this.controlsRow.append(toggle);
    }

    const viewsRow = el("div", "box-edit__views");
    for (const capture of options.captures) {
      const cell = el("div");
      cell.append(el("div", "box-edit__view-title", capture.title));
      const wrap = el("div", "box-edit__view-wrap");
      const image = el("img");
      image.src = capture.snapshot.image.dataUrl;
      image.alt = `${capture.title} capture with the draft box`;
      const svg = document.createElementNS(SVG_NS, "svg");
      svg.setAttribute("viewBox", "0 0 1 1");
      svg.setAttribute("preserveAspectRatio", "none");
      svg.setAttribute("aria-hidden", "true");
      const lines = BOX_EDGE_INDICES.map(() => {
        const line = document.createElementNS(SVG_NS, "line");
        line.setAttribute("stroke", `#${new THREE.Color(options.color).getHexString()}`);
        line.setAttribute("stroke-width", "2");
        line.setAttribute("vector-effect", "non-scaling-stroke");
        line.setAttribute("visibility", "hidden");
        svg.append(line);
        return line;
      });
      wrap.append(image, svg);
      const note = el("div", "box-edit__view-note");
      cell.append(wrap, note);
      viewsRow.append(cell);
      this.views.push({ snapshot: capture.snapshot, svg, lines, note });
    }

    this.applyButton.type = "button";
    this.applyButton.textContent = options.applyLabel ?? "Apply";
    this.cancelButton.type = "button";
    this.applyButton.addEventListener("click", () => this.apply());
    this.cancelButton.addEventListener("click", () => this.cancel());
    const actions = el("div", "box-edit__actions");
    if (options.surfaceBrush) {
      this.brushButton.type = "button";
      this.brushButton.addEventListener("click", () => this.openSurfaceBrush());
      actions.append(this.brushButton);
    }
    actions.append(this.cancelButton, this.applyButton);

    this.editPanel.append(title, hint, this.gate, this.dimsText, this.controlsRow);
    this.editPanel.append(this.addButton, this.previewMessage, this.membershipStatus);
    if (options.captures.length > 0) this.editPanel.append(viewsRow);
    this.editPanel.append(actions);
    this.panel.append(this.editPanel);
    document.head.append(this.style);
    document.body.append(this.panel);
  }

  private openSurfaceBrush(): void {
    const source = this.options.surfaceBrush;
    if (!source || this.surfaceBrush || this.applying || this.drag || this.poseBlocked) return;
    this.editPanel.hidden = true;
    this.handleGroup.visible = false;
    this.hoverFace = null;
    this.options.domElement.style.cursor = "";
    this.surfaceBrush = new ManualSurfaceBrush({
      ...source,
      points: this.surfacePoints,
      parent: this.panel,
      group: this.group,
      canvas: this.options.domElement,
      camera: this.options.camera,
      box: this.draft,
      setControlsLocked: this.options.setControlsLocked,
      onPreview: this.surfaceHighlight && ((points) => this.surfaceHighlight?.update(this.draftObb, points)),
      onCancel: () => this.closeSurfaceBrush(),
      onRefit: (box, points) => {
        this.draftObb = box;
        this.surfacePoints = points;
        this.refitFromBrush = true;
        this.closeSurfaceBrush();
        this.refresh();
      },
    });
  }

  private closeSurfaceBrush(): void {
    this.surfaceBrush?.dispose();
    this.surfaceBrush = null;
    this.editPanel.hidden = false;
    this.handleGroup.visible = !this.poseBlocked;
    this.highlightedBox = undefined;
    this.dirty = true;
    this.brushButton.focus({ preventScroll: true });
  }

  private applyBlockedState(): void {
    this.gate.style.display = this.poseBlocked ? "" : "none";
    this.handleGroup.visible = !this.poseBlocked;
    this.wire.visible = !this.poseBlocked;
    this.controlsRow.style.display = this.poseBlocked || !this.options.selection ? "none" : "";
    this.applyButton.disabled = this.poseBlocked;
    this.addButton.disabled = this.poseBlocked || !this.options.scanCandidates;
  }

  /** Re-derive everything shown from the current draft. */
  private refresh(): void {
    if (this.disposed) return;
    const obb = this.draftObb;
    if (!this.surfaceBrush && this.surfaceHighlight && this.highlightedBox !== obb) {
      this.highlightedBox = obb;
      this.surfaceHighlight.update(obb, this.refitFromBrush ? this.surfacePoints : undefined, true);
    }

    const positions = this.wire.geometry.getAttribute("position") as THREE.BufferAttribute;
    const corners = obbCorners(obb);
    BOX_EDGE_INDICES.forEach(([a, b], i) => {
      positions.setXYZ(i * 2, corners[a].x, corners[a].y, corners[a].z);
      positions.setXYZ(i * 2 + 1, corners[b].x, corners[b].y, corners[b].z);
    });
    positions.needsUpdate = true;

    const format = (value: number) => `${value.toFixed(2)} ${this.options.dimensionUnit ?? "m"}`;
    this.dimsValue.textContent = `${format(obb.size.x)} × ${format(obb.size.y)} × ${format(obb.size.z)}`;

    this.refreshSelection();
    this.refreshPreviews();
  }

  private refreshSelection(): void {
    const selection = this.options.selection;
    const extending = obbAddsVolume(this.startObb, this.draftObb);
    this.addButton.hidden = !this.options.scanCandidates || !extending || this.poseBlocked;
    this.addButton.disabled = this.scanRunning || this.applying || this.poseBlocked;
    this.addButton.textContent = this.scanRunning
      ? "Scanning splats…"
      : this.candidates ? "Refresh preview" : "Add splats inside box";
    if (!selection || selection.indices.length === 0 || !this.points || !this.pointColors) {
      this.applyButton.disabled = this.poseBlocked || this.applying || this.scanRunning;
      return;
    }

    this.classification = classifyCentersAgainstObb(selection.positions, this.draftObb);
    const { inside, keptCount, droppedCount } = this.classification;
    const total = selection.indices.length;
    for (let i = 0; i < total; i++) {
      const color = this.keepSelected && !inside[i] ? DROPPED_COLOR : SELECTED_COLOR;
      this.pointColors[i * 3] = color.r;
      this.pointColors[i * 3 + 1] = color.g;
      this.pointColors[i * 3 + 2] = color.b;
    }
    (this.points.geometry.getAttribute("color") as THREE.BufferAttribute).needsUpdate = true;

    const preview = composeBoxMembershipPreview(
      selection.indices,
      selection,
      this.candidates?.indices ?? new Uint32Array(0),
      this.rejectedAdditions,
      this.draftObb,
      this.keepSelected,
    );
    const proposed = this.candidates?.indices.length ?? 0;
    this.selectionStatus.textContent = this.keepSelected
      ? `Keeps ${keptCount.toLocaleString()} of ${total.toLocaleString()} · drops ${droppedCount.toLocaleString()}`
      : droppedCount > 0
        ? `${droppedCount.toLocaleString()} selected splats are outside the box; membership is preserved.`
        : `All ${total.toLocaleString()} selected splats are inside the box.`;
    const scanNote = this.candidates ? "" : extending ? " · additions not scanned" : "";
    this.membershipStatus.textContent = `Adds ${preview.addedIndices.length.toLocaleString()} of ${proposed.toLocaleString()} proposed · removes ${preview.removedIndices.length.toLocaleString()} · resulting selection ${preview.selectedIndices.length.toLocaleString()}${scanNote}`;
    const empty = preview.selectedIndices.length === 0;
    this.selectionStatus.classList.toggle("is-warn", empty && (this.keepSelected || proposed > 0));
    if (this.candidates) this.refreshCandidateColors();
    this.additionPoints.visible = this.showSelection && this.candidates !== null;
    this.applyButton.disabled = this.poseBlocked || this.applying || this.scanRunning || empty;
  }

  private refreshCandidateColors(): void {
    const candidates = this.candidates;
    if (!candidates) return;
    this.additionPointColors = new Float32Array(candidates.indices.length * 3);
    for (let i = 0; i < candidates.indices.length; i++) {
      const color = this.rejectedAdditions.has(candidates.indices[i]) ? REJECTED_ADDITION_COLOR : ADDITION_COLOR;
      this.additionPointColors[i * 3] = color.r;
      this.additionPointColors[i * 3 + 1] = color.g;
      this.additionPointColors[i * 3 + 2] = color.b;
    }
    this.additionPoints.geometry.setAttribute("position", new THREE.BufferAttribute(candidates.positions, 3));
    this.additionPoints.geometry.setAttribute("color", new THREE.BufferAttribute(this.additionPointColors, 3));
  }

  private invalidateCandidates(message: string): void {
    this.scanSequence++;
    this.scanRunning = false;
    this.candidates = null;
    this.rejectedAdditions.clear();
    this.additionPoints.visible = false;
    this.additionPoints.geometry.setAttribute("position", new THREE.BufferAttribute(new Float32Array(0), 3));
    this.additionPoints.geometry.setAttribute("color", new THREE.BufferAttribute(new Float32Array(0), 3));
    if (this.options.scanCandidates) this.previewMessage.textContent = message;
    this.previewMessage.classList.remove("is-error");
  }

  private async scanForAdditions(): Promise<void> {
    if (this.disposed || this.applying || this.poseBlocked || this.scanRunning || !this.options.scanCandidates) return;
    if (!obbAddsVolume(this.startObb, this.draftObb)) return;
    const scan = this.options.scanCandidates;
    const sequence = ++this.scanSequence;
    const revision = this.draftRevision;
    const draft = new OBB(this.draftObb);
    const start = new OBB(this.startObb);
    this.scanRunning = true;
    this.previewMessage.textContent = "Scanning splats in the newly enclosed volume…";
    this.previewMessage.classList.remove("is-error");
    this.refreshSelection();
    try {
      const result = await scan(draft, start);
      if (this.disposed || sequence !== this.scanSequence || revision !== this.draftRevision) return;
      if (result.indices.length * 3 !== result.positions.length) {
        throw new Error("The candidate scan returned mismatched indices and centres.");
      }
      this.candidates = { indices: result.indices.slice(), positions: result.positions.slice() };
      this.rejectedAdditions.clear();
      this.previewMessage.textContent = result.indices.length > 0
        ? "Purple points are proposed additions. Click a point to reject it or restore it before Apply."
        : "No unclaimed splats were found in the newly enclosed volume.";
      this.previewMessage.classList.remove("is-error");
    } catch (error) {
      if (this.disposed || sequence !== this.scanSequence || revision !== this.draftRevision) return;
      const detail = error instanceof Error ? error.message : String(error);
      this.setError(`Could not scan splats: ${detail}`);
    } finally {
      if (!this.disposed && sequence === this.scanSequence && revision === this.draftRevision) {
        this.scanRunning = false;
        this.refresh();
      }
    }
  }

  private toggleCandidateAt(event: PointerEvent): boolean {
    const candidates = this.candidates;
    if (!candidates || candidates.indices.length === 0 || !this.showSelection) return false;
    const rect = this.options.domElement.getBoundingClientRect();
    let nearest = -1;
    let nearestDistance = 11;
    const point = new THREE.Vector3();
    for (let i = 0; i < candidates.indices.length; i++) {
      point.fromArray(candidates.positions, i * 3).project(this.options.camera);
      if (point.z < -1 || point.z > 1) continue;
      const x = rect.left + (point.x * 0.5 + 0.5) * rect.width;
      const y = rect.top + (-point.y * 0.5 + 0.5) * rect.height;
      const distance = Math.hypot(event.clientX - x, event.clientY - y);
      if (distance < nearestDistance) {
        nearest = i;
        nearestDistance = distance;
      }
    }
    if (nearest < 0) return false;
    const id = candidates.indices[nearest];
    if (this.rejectedAdditions.has(id)) this.rejectedAdditions.delete(id);
    else this.rejectedAdditions.add(id);
    this.previewMessage.textContent = this.rejectedAdditions.has(id)
      ? `Splat ${id} excluded from this draft. Apply to commit the remaining preview.`
      : `Splat ${id} restored to the proposed additions.`;
    this.previewMessage.classList.remove("is-error");
    this.refreshSelection();
    return true;
  }

  private refreshPreviews(): void {
    for (const view of this.views) {
      const projected = projectObbToSnapshot(view.snapshot, this.draftObb);
      view.lines.forEach((line, i) => {
        const segment = projected.edges[i];
        if (!segment) {
          line.setAttribute("visibility", "hidden");
          return;
        }
        line.setAttribute("x1", String(segment.from.u));
        line.setAttribute("y1", String(segment.from.v));
        line.setAttribute("x2", String(segment.to.u));
        line.setAttribute("y2", String(segment.to.v));
        line.setAttribute("visibility", "visible");
      });
      const bounds = projected.bounds;
      const outside = !bounds || bounds.uMax < 0 || bounds.uMin > 1 || bounds.vMax < 0 || bounds.vMin > 1;
      view.note.textContent = outside
        ? "Box is outside this view."
        : projected.partial ? "Box extends behind this camera." : "";
    }
  }

  // --------------------------------------------------------------- actions

  private apply(): void {
    if (this.disposed || this.surfaceBrush || this.poseBlocked || this.applyButton.disabled) return;
    const selection = this.options.selection;
    const membership = selection
      ? composeBoxMembershipPreview(
        selection.indices,
        selection,
        this.candidates?.indices ?? new Uint32Array(0),
        this.rejectedAdditions,
        this.draftObb,
        this.keepSelected,
      )
      : null;
    if (membership && membership.selectedIndices.length === 0) return;
    this.options.onApply({
      obb: new OBB(this.draftObb),
      selectedIndices: membership?.selectedIndices ?? null,
      expectedIndices: selection?.indices.slice() ?? null,
      addedIndices: membership?.addedIndices ?? new Uint32Array(0),
      surfacePoints: this.surfacePoints,
    });
  }

  private cancel(): void {
    if (this.disposed) return;
    this.options.onCancel();
  }

  // ---------------------------------------------------------------- pointer

  private pointerRay(event: PointerEvent): THREE.Ray {
    const rect = this.options.domElement.getBoundingClientRect();
    const ndc = new THREE.Vector2(
      ((event.clientX - rect.left) / rect.width) * 2 - 1,
      -(((event.clientY - rect.top) / rect.height) * 2 - 1),
    );
    this.raycaster.setFromCamera(ndc, this.options.camera);
    return this.raycaster.ray.clone();
  }

  /** The handle nearest the pointer in screen space, within the pick radius. */
  private pickFace(event: PointerEvent): BoxFace | null {
    if (this.surfaceBrush || this.poseBlocked || this.applying) return null;
    const rect = this.options.domElement.getBoundingClientRect();
    let best: { face: BoxFace; distance: number } | null = null;
    for (const face of BOX_FACES) {
      const projected = faceCenter(this.draftObb, face).project(this.options.camera);
      if (projected.z > 1 || projected.z < -1) continue;
      const x = rect.left + (projected.x * 0.5 + 0.5) * rect.width;
      const y = rect.top + (-projected.y * 0.5 + 0.5) * rect.height;
      const distance = Math.hypot(event.clientX - x, event.clientY - y);
      if (distance <= PICK_RADIUS_PX && (!best || distance < best.distance)) best = { face, distance };
    }
    return best?.face ?? null;
  }

  private readonly onPointerDown = (event: PointerEvent): void => {
    if (this.disposed || this.surfaceBrush || event.button !== 0) return;
    const face = this.pickFace(event);
    if (!face) {
      if (this.toggleCandidateAt(event)) {
        event.preventDefault();
        event.stopImmediatePropagation();
      }
      return;
    }
    const origin = faceCenter(this.draftObb, face);
    const direction = faceNormal(this.draftObb, face);
    const parameter = axisParameterFromRay(origin, direction, this.pointerRay(event));
    if (parameter === null) return;
    // Take the gesture away from camera controls and scene clicks.
    event.preventDefault();
    event.stopImmediatePropagation();
    this.drag = {
      face,
      start: new OBB(this.draftObb),
      origin,
      direction,
      startParameter: parameter,
      pointerId: event.pointerId,
    };
    this.options.setControlsLocked(true);
    try { this.options.domElement.setPointerCapture(event.pointerId); } catch { /* synthetic pointers have no capture */ }
    this.options.domElement.style.cursor = "grabbing";
  };

  private readonly onPointerMove = (event: PointerEvent): void => {
    if (this.disposed || this.surfaceBrush) return;
    const drag = this.drag;
    if (!drag) {
      const face = this.pickFace(event);
      if (face?.id !== this.hoverFace?.id) {
        this.hoverFace = face;
        this.options.domElement.style.cursor = face ? "grab" : "";
      }
      return;
    }
    if (event.pointerId !== drag.pointerId) return;
    const parameter = axisParameterFromRay(drag.origin, drag.direction, this.pointerRay(event));
    if (parameter === null) return;
    this.draftObb = resizeObbFace(drag.start, drag.face, parameter - drag.startParameter);
    this.draftRevision++;
    this.invalidateCandidates("Box changed; scan again to preview additions.");
    this.dirty = true;
  };

  private readonly onPointerUp = (event: PointerEvent): void => {
    const drag = this.drag;
    if (!drag || event.pointerId !== drag.pointerId) return;
    this.drag = null;
    this.options.setControlsLocked(false);
    try { this.options.domElement.releasePointerCapture(event.pointerId); } catch { /* already released */ }
    this.options.domElement.style.cursor = this.hoverFace ? "grab" : "";
    this.dirty = true;
  };

  private readonly onKeyDown = (event: KeyboardEvent): void => {
    if (this.disposed || this.surfaceBrush || event.repeat || event.ctrlKey || event.metaKey || event.altKey) return;
    const target = event.target;
    if (target instanceof HTMLElement && target.closest("input, textarea, button, [contenteditable='true']")) {
      if (event.key === "Escape") { event.preventDefault(); this.cancel(); }
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      this.cancel();
    } else if (event.key === "Enter") {
      event.preventDefault();
      this.apply();
    }
  };
}
