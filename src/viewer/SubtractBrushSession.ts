import * as THREE from "three";
import { pointSegmentDistanceSquared, projectBrushCenters, type BrushProjection } from "../utils/subtractBrush";

const STYLE = `
.subtract-brush{position:fixed;z-index:10030;left:50%;bottom:22px;transform:translateX(-50%);width:min(640px,calc(100vw - 28px));box-sizing:border-box;padding:14px 16px;color:#f4f7fb;background:rgba(18,27,40,.97);border:1px solid rgba(255,255,255,.2);border-radius:14px;box-shadow:0 16px 48px #0008;font:13px/1.4 system-ui,sans-serif}
.subtract-brush__title{font-size:15px;font-weight:700}.subtract-brush__hint{color:#c1ccda;margin:3px 0 10px}.subtract-brush__row{display:flex;align-items:center;gap:9px;flex-wrap:wrap}.subtract-brush__row+ .subtract-brush__row{margin-top:9px}.subtract-brush__radius{flex:1;min-width:130px}.subtract-brush__btn{font:inherit;font-weight:600;color:#f4f7fb;background:#2a3a52;border:1px solid #ffffff38;border-radius:8px;padding:6px 12px;cursor:pointer}.subtract-brush__btn:disabled{opacity:.45;cursor:not-allowed}.subtract-brush__btn--primary{background:#bd3650;border-color:#f0798c}.subtract-brush__stats{color:#e4eaf2}.subtract-brush__error{color:#ff9dab}
.subtract-brush__cursor{position:fixed;z-index:10029;pointer-events:none;box-sizing:border-box;border:1.5px solid #fff;background:#ff405033;border-radius:50%;transform:translate(-50%,-50%);display:none;box-shadow:0 0 0 1px #0007}
`;

export interface SubtractBrushApplyResult {
  readonly selectedIndices: Uint32Array;
  readonly expectedIndices: Uint32Array;
}

export interface AdditionBrushApplyResult {
  readonly addedIndices: Uint32Array;
  readonly expectedIndices: Uint32Array;
}

export interface BrushCandidates {
  /** World-space centers, already transformed by splat.matrixWorld. */
  readonly ids: Uint32Array;
  readonly worldCenters: Float32Array;
  readonly scannedCount?: number;
  readonly scanDurationMs?: number;
}

export interface SubtractBrushSessionOptions {
  readonly scene: THREE.Scene;
  readonly camera: THREE.Camera;
  readonly domElement: HTMLElement;
  readonly label: string;
  readonly mode?: "subtract" | "add";
  readonly committedIds: Uint32Array;
  readonly ids: Uint32Array;
  readonly localCenters: Float32Array;
  readonly labelDelta: THREE.Matrix4;
  readonly splatWorld: THREE.Matrix4;
  readonly getCurrentLabelDelta: () => THREE.Matrix4 | null;
  readonly getCurrentSplatWorld: () => THREE.Matrix4;
  readonly isCurrent: () => boolean;
  readonly onApply: (result: SubtractBrushApplyResult, validate: () => boolean) => void;
  readonly onApplyAdd?: (result: AdditionBrushApplyResult, validate: () => boolean) => void;
  readonly onRefreshCandidates?: (margin: number) => Promise<BrushCandidates>;
  readonly onCancel: () => void;
  readonly setControlsLocked: (locked: boolean) => void;
}

interface Stroke { readonly ids: number[] }
type CandidateState = "unscanned" | "scanning" | "ready" | "empty" | "failed";

function matrixEquals(a: THREE.Matrix4, b: THREE.Matrix4): boolean {
  return a.elements.every((value, index) => Math.abs(value - b.elements[index]) <= 1e-6);
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className?: string, text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

function createPreviewGeometry(count: number): THREE.BufferGeometry {
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute("position", new THREE.BufferAttribute(new Float32Array(count * 3), 3).setUsage(THREE.DynamicDrawUsage));
  geometry.setDrawRange(0, 0);
  return geometry;
}

/** Shared draft-only brush UI. Add and subtract still commit as separate transactions. */
export class SubtractBrushSession {
  readonly group = new THREE.Group();
  private readonly options: SubtractBrushSessionOptions;
  private readonly expected: Uint32Array;
  private ids: Uint32Array;
  private centers: Float32Array;
  private readonly mode: "subtract" | "add";
  private readonly pending = new Set<number>();
  private readonly strokes: Stroke[] = [];
  private readonly style = el("style");
  private readonly panel = el("section", "subtract-brush");
  private readonly cursor = el("div", "subtract-brush__cursor");
  private readonly radiusInput = el("input", "subtract-brush__radius");
  private readonly radiusValue = el("span");
  private readonly marginInput = el("input");
  private readonly marginValue = el("span");
  private readonly refreshButton = el("button", "subtract-brush__btn", "Refresh Candidates");
  private readonly stats = el("div", "subtract-brush__stats");
  private readonly message = el("div", "subtract-brush__hint");
  private readonly applyButton = el("button", "subtract-brush__btn subtract-brush__btn--primary", "Apply");
  private readonly undoButton = el("button", "subtract-brush__btn", "Undo last stroke");
  private readonly cancelButton = el("button", "subtract-brush__btn", "Cancel");
  private readonly points: THREE.Points;
  private projection: BrushProjection;
  private readonly startLabelDelta: THREE.Matrix4;
  private readonly startSplatWorld: THREE.Matrix4;
  private readonly previousCursor: string;
  private initialCamera = new THREE.Matrix4();
  private radius = 32;
  private margin = 0;
  private candidateState: CandidateState = "unscanned";
  private pointer: { id: number; x: number; y: number; viewport: string; camera: THREE.Matrix4; projection: THREE.Matrix4 } | null = null;
  private cursorPositionKnown = false;
  private applying = false;
  private disposed = false;

  constructor(options: SubtractBrushSessionOptions) {
    this.options = options;
    this.mode = options.mode ?? "subtract";
    this.expected = options.committedIds.slice();
    this.ids = options.ids.slice();
    this.centers = options.localCenters.slice();
    this.startLabelDelta = options.labelDelta.clone();
    this.startSplatWorld = options.splatWorld.clone();
    this.previousCursor = options.domElement.style.cursor;
    this.group.name = `${this.mode}-brush-preview`;
    this.points = new THREE.Points(createPreviewGeometry(this.ids.length), new THREE.PointsMaterial({
      color: 0xffb52e, size: 11, sizeAttenuation: false, depthTest: false, transparent: true, opacity: 0.95,
    }));
    this.points.renderOrder = 1001;
    this.points.frustumCulled = false;
    this.group.add(this.points);
    options.scene.add(this.group);

    this.style.textContent = STYLE;
    this.panel.setAttribute("role", "dialog");
    this.panel.setAttribute("aria-label", `${this.mode === "add" ? "Add" : "Subtract"} Gaussians for ${options.label}`);
    this.message.textContent = this.mode === "add"
      ? "Candidates have yet to be scanned."
      : "Subtract · Through selection. Centers only, with no occlusion test. Footprints whose centers are outside are not hit. Markers are draft-only; removing a claim can reveal another owner's tint or transform, while hidden peer claims remain.";
    if (this.mode === "add") this.message.setAttribute("role", "status");
    this.radiusInput.type = "range";
    this.radiusInput.min = "6";
    this.radiusInput.max = "120";
    this.radiusInput.step = "1";
    this.radiusInput.value = String(this.radius);
    this.radiusInput.setAttribute("aria-label", "Brush radius in CSS pixels");
    const updateRadius = () => {
      this.radius = Number(this.radiusInput.value);
      this.radiusValue.textContent = `${this.radius}px`;
      this.cursor.style.width = this.cursor.style.height = `${this.radius * 2}px`;
    };
    updateRadius();
    this.radiusInput.addEventListener("input", updateRadius);
    const radiusRow = el("div", "subtract-brush__row");
    radiusRow.append(el("label", undefined, "Radius"), this.radiusInput, this.radiusValue);
    const marginRow = el("div", "subtract-brush__row");
    this.marginInput.type = "range";
    this.marginInput.min = "0";
    this.marginInput.max = "1";
    this.marginInput.step = "0.01";
    this.marginInput.value = "0";
    this.marginInput.className = "subtract-brush__radius";
    this.marginInput.setAttribute("aria-label", "OBB expansion margin in world units");
    this.marginValue.textContent = "0 world units";
    this.marginInput.addEventListener("input", () => {
      this.margin = Number(this.marginInput.value);
      this.marginValue.textContent = `${this.margin.toFixed(2)} world units`;
    });
    marginRow.append(el("label", undefined, "OBB margin"), this.marginInput, this.marginValue);
    this.refreshButton.type = "button";
    this.refreshButton.addEventListener("click", () => void this.refreshCandidates());
    marginRow.append(this.refreshButton);
    const actionRow = el("div", "subtract-brush__row");
    this.undoButton.type = this.applyButton.type = this.cancelButton.type = "button";
    this.undoButton.addEventListener("click", () => this.undo());
    this.applyButton.addEventListener("click", () => this.apply());
    this.cancelButton.addEventListener("click", () => options.onCancel());
    actionRow.append(this.undoButton, this.applyButton, this.cancelButton);
    for (const type of ["pointerdown", "mousedown", "wheel", "click"] as const) {
      this.panel.addEventListener(type, (event) => event.stopPropagation());
    }
    this.panel.append(el("div", "subtract-brush__title", `${this.mode === "add" ? "Add" : "Subtract"} · ${options.label}`),
      ...(this.mode === "add" ? [el("div", "subtract-brush__hint",
        "Through selection by center, with no occlusion test. Refresh after changing the OBB margin.")] : []), this.message,
      ...(this.mode === "add" ? [marginRow] : []), radiusRow, this.stats, actionRow);
    document.head.append(this.style);
    document.body.append(this.panel, this.cursor);

    this.projection = this.project();
    this.captureViewState();
    options.setControlsLocked(true);
    options.domElement.addEventListener("pointerenter", this.onPointerMove);
    options.domElement.addEventListener("pointerleave", this.onPointerLeave);
    options.domElement.addEventListener("pointerdown", this.onPointerDown, true);
    window.addEventListener("pointermove", this.onPointerMove);
    window.addEventListener("pointerup", this.onPointerUp);
    window.addEventListener("pointercancel", this.onPointerCancel);
    options.domElement.addEventListener("lostpointercapture", this.onLostPointerCapture);
    window.addEventListener("blur", this.onBlur);
    window.addEventListener("keydown", this.onKeyDown);
    this.refresh();
    if (this.mode === "add") void this.refreshCandidates();
  }

  get isDisposed(): boolean { return this.disposed; }
  get isDrawing(): boolean { return this.pointer !== null; }

  /** Called each render frame to detect external pose changes. */
  update(): void {
    if (this.disposed) return;
    const currentLabelDelta = this.options.getCurrentLabelDelta();
    if (!currentLabelDelta || !matrixEquals(this.startLabelDelta, currentLabelDelta) ||
      !matrixEquals(this.startSplatWorld, this.options.getCurrentSplatWorld())) {
      this.message.textContent = "The selection or object transform changed. Reopen the brush to continue.";
      this.message.classList.add("subtract-brush__error");
      this.abortStroke();
      this.options.onCancel();
      return;
    }
    const view = this.viewSignature();
    if (this.pointer && (view !== this.pointer.viewport || !matrixEquals(this.initialCamera, this.pointer.camera) ||
      !matrixEquals(this.options.camera.projectionMatrix, this.pointer.projection))) {
      this.abortStroke();
      this.initialCamera.copy(this.options.camera.matrixWorld);
      this.reproject();
    }
  }

  /** Validate again inside updateIndicesPreservingOwnership's serialized commit callback. */
  validateCommit(): boolean {
    if (this.disposed || !this.options.isCurrent()) return false;
    const labelDelta = this.options.getCurrentLabelDelta();
    return Boolean(labelDelta && matrixEquals(this.startLabelDelta, labelDelta) &&
      matrixEquals(this.startSplatWorld, this.options.getCurrentSplatWorld()));
  }

  setError(text: string): void {
    if (this.disposed) return;
    this.message.textContent = text;
    this.message.classList.add("subtract-brush__error");
    this.applying = false;
    this.refresh();
  }

  setApplying(value: boolean): void {
    if (this.disposed) return;
    this.applying = value;
    this.refresh();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.abortStroke();
    const { domElement } = this.options;
    domElement.removeEventListener("pointerenter", this.onPointerMove);
    domElement.removeEventListener("pointerleave", this.onPointerLeave);
    domElement.removeEventListener("pointerdown", this.onPointerDown, true);
    window.removeEventListener("pointermove", this.onPointerMove);
    window.removeEventListener("pointerup", this.onPointerUp);
    window.removeEventListener("pointercancel", this.onPointerCancel);
    domElement.removeEventListener("lostpointercapture", this.onLostPointerCapture);
    window.removeEventListener("blur", this.onBlur);
    window.removeEventListener("keydown", this.onKeyDown);
    domElement.style.cursor = this.previousCursor;
    this.cursor.remove();
    this.panel.remove();
    this.style.remove();
    this.group.removeFromParent();
    this.points.geometry.dispose();
    (this.points.material as THREE.Material).dispose();
    this.options.setControlsLocked(false);
  }

  private project(centers = this.centers): BrushProjection {
    this.options.camera.updateMatrixWorld(true);
    if (this.mode === "add") {
      // Candidate centers are world-space already; identity matrices prevent applying splatWorld twice.
      return projectBrushCenters(centers, new THREE.Matrix4(), new THREE.Matrix4(),
        this.options.camera, this.options.domElement.getBoundingClientRect());
    }
    return projectBrushCenters(centers, this.startLabelDelta, this.startSplatWorld,
      this.options.camera, this.options.domElement.getBoundingClientRect());
  }

  private async refreshCandidates(): Promise<void> {
    if (this.mode !== "add" || !this.options.onRefreshCandidates || this.disposed || this.applying ||
      this.pointer || this.candidateState === "scanning") return;
    const margin = this.margin;
    this.candidateState = "scanning";
    this.message.classList.remove("subtract-brush__error");
    this.message.textContent = "Scanning candidates…";
    this.refresh();
    try {
      // Let the browser render the scanning status before starting the synchronous scene traversal.
      await new Promise<void>((resolve) => window.requestAnimationFrame(() => window.setTimeout(resolve, 0)));
      if (this.disposed) return;
      const candidates = await this.options.onRefreshCandidates(margin);
      if (this.disposed) return;
      if (candidates.worldCenters.length !== candidates.ids.length * 3) {
        throw new Error("Candidate IDs and centers are misaligned.");
      }
      const ids = candidates.ids.slice();
      const centers = candidates.worldCenters.slice();
      const projection = this.project(centers);
      const geometry = this.points.geometry;
      if (geometry.getAttribute("position").count !== ids.length) {
        this.points.geometry = createPreviewGeometry(ids.length);
        geometry.dispose();
      }
      this.ids = ids;
      this.centers = centers;
      this.projection = projection;
      this.pending.clear();
      this.strokes.length = 0;
      this.candidateState = ids.length > 0 ? "ready" : "empty";
      const scanSummary = candidates.scanDurationMs === undefined ? "" :
        ` · scanned ${candidates.scannedCount ?? "?"} in ${candidates.scanDurationMs.toFixed(1)} ms`;
      this.message.textContent = ids.length > 0
        ? `Candidates ready${scanSummary}. Draw to mark additions.`
        : `No eligible candidates${scanSummary}.`;
    } catch (error) {
      if (!this.disposed) {
        this.candidateState = "failed";
        const detail = error instanceof Error ? error.message : String(error);
        const retained = this.ids.length > 0 ? " Previous candidates and draft retained." : "";
        this.message.textContent = `Candidate scan failed. ${detail}${retained}`;
        this.message.classList.add("subtract-brush__error");
      }
    } finally {
      if (!this.disposed) this.refresh();
    }
  }

  private viewSignature(): string {
    const r = this.options.domElement.getBoundingClientRect();
    return `${r.left},${r.top},${r.width},${r.height}`;
  }

  private captureViewState(): void {
    this.options.camera.updateMatrixWorld(true);
    this.initialCamera.copy(this.options.camera.matrixWorld);
  }

  private reproject(): void {
    // Replacing typed arrays is limited to stroke boundaries, never pointer moves.
    this.projection = this.project();
  }

  private refresh(): void {
    const position = this.points.geometry.getAttribute("position");
    const previewPositions = position.array;
    let count = 0;
    for (let i = 0; i < this.ids.length; i++) {
      const id = this.ids[i];
      if (!this.pending.has(id)) continue;
      previewPositions[count * 3] = this.projection.world[i * 3];
      previewPositions[count * 3 + 1] = this.projection.world[i * 3 + 1];
      previewPositions[count * 3 + 2] = this.projection.world[i * 3 + 2];
      count++;
    }
    this.points.geometry.setDrawRange(0, count);
    position.needsUpdate = true;
    const scanning = this.candidateState === "scanning";
    this.undoButton.disabled = this.applying || scanning || this.strokes.length === 0;
    this.applyButton.disabled = this.applying || scanning || this.pending.size === 0 ||
      (this.mode === "subtract" && (this.expected.length <= this.pending.size || this.ids.length <= this.pending.size));
    this.refreshButton.disabled = this.applying || scanning;
    this.cancelButton.disabled = this.applying;
    if (this.mode === "add") {
      const hasCandidateCount = this.ids.length > 0 || this.candidateState === "empty";
      this.stats.textContent = hasCandidateCount
        ? `${this.ids.length} candidate${this.ids.length === 1 ? "" : "s"} · ${this.pending.size} pending addition${this.pending.size === 1 ? "" : "s"} · ${this.expected.length + this.pending.size} resulting members`
        : `${this.expected.length} committed members`;
    } else {
      this.stats.textContent = `${this.pending.size} pending removal${this.pending.size === 1 ? "" : "s"} · ${this.expected.length - this.pending.size} resulting members · ${this.ids.length - this.pending.size} effective`;
    }
    this.group.visible = this.pending.size > 0;
    this.refreshCursor();
  }

  private get canPaint(): boolean {
    return !this.applying && (this.mode === "subtract" || (this.candidateState !== "scanning" && this.ids.length > 0));
  }

  private refreshCursor(): void {
    const visible = this.cursorPositionKnown && this.canPaint;
    this.cursor.style.display = visible ? "block" : "none";
    this.options.domElement.style.cursor = visible ? "none" : this.previousCursor;
  }

  private moveCursor(event: PointerEvent): void {
    this.cursorPositionKnown = true;
    this.cursor.style.left = `${event.clientX}px`;
    this.cursor.style.top = `${event.clientY}px`;
    this.refreshCursor();
  }

  private hideCursor(): void {
    this.cursorPositionKnown = false;
    this.refreshCursor();
  }

  private onPointerLeave = (): void => {
    if (!this.pointer) this.hideCursor();
  };

  private onPointerDown = (event: PointerEvent): void => {
    if (this.disposed || this.pointer || !this.canPaint || event.button !== 0) return;
    if (!this.validateCommit()) {
      this.message.textContent = "The selection changed. Reopen the brush to continue.";
      this.message.classList.add("subtract-brush__error");
      this.options.onCancel();
      return;
    }
    this.captureViewState();
    this.reproject();
    event.preventDefault();
    event.stopImmediatePropagation();
    const stroke: Stroke = { ids: [] };
    this.pointer = {
      id: event.pointerId, x: event.clientX, y: event.clientY, viewport: this.viewSignature(),
      camera: this.options.camera.matrixWorld.clone(), projection: this.options.camera.projectionMatrix.clone(),
    };
    this.activeStroke = stroke;
    this.strokes.push(stroke);
    this.options.domElement.setPointerCapture?.(event.pointerId);
    this.moveCursor(event);
    this.mark(event.clientX, event.clientY, event.clientX, event.clientY);
  };

  private activeStroke: Stroke | null = null;

  private onPointerMove = (event: PointerEvent): void => {
    if (this.disposed) return;
    if (!this.pointer) {
      if (event.pointerType !== "touch" && event.target === this.options.domElement) this.moveCursor(event);
      return;
    }
    if (event.pointerId !== this.pointer.id) return;
    if (this.viewSignature() !== this.pointer.viewport || !matrixEquals(this.pointer.camera, this.options.camera.matrixWorld) ||
      !matrixEquals(this.pointer.projection, this.options.camera.projectionMatrix)) {
      this.abortStroke();
      this.reproject();
      return;
    }
    this.moveCursor(event);
    event.preventDefault();
    event.stopImmediatePropagation();
    this.mark(this.pointer.x, this.pointer.y, event.clientX, event.clientY);
    this.pointer.x = event.clientX;
    this.pointer.y = event.clientY;
  };

  private mark(ax: number, ay: number, bx: number, by: number): void {
    if (!this.activeStroke) return;
    const radiusSquared = this.radius * this.radius;
    let added = false;
    for (let i = 0; i < this.ids.length; i++) {
      const id = this.ids[i];
      if (this.pending.has(id) || !this.projection.valid[i]) continue;
      if (pointSegmentDistanceSquared(this.projection.screen[i * 2], this.projection.screen[i * 2 + 1], ax, ay, bx, by) <= radiusSquared) {
        this.pending.add(id);
        this.activeStroke.ids.push(id);
        added = true;
      }
    }
    if (added) this.refresh();
  }

  private onPointerUp = (event: PointerEvent): void => {
    if (!this.pointer || event.pointerId !== this.pointer.id) return;
    if (this.viewSignature() !== this.pointer.viewport || !matrixEquals(this.pointer.camera, this.options.camera.matrixWorld) ||
      !matrixEquals(this.pointer.projection, this.options.camera.projectionMatrix)) {
      this.abortStroke();
      this.reproject();
      return;
    }
    event.preventDefault();
    event.stopImmediatePropagation();
    this.finishStroke();
    // Pointer capture keeps the event target on the canvas even after dragging onto UI.
    if (event.pointerType !== "touch" && document.elementFromPoint(event.clientX, event.clientY) === this.options.domElement) {
      this.moveCursor(event);
    } else {
      this.hideCursor();
    }
  };

  private onPointerCancel = (event: PointerEvent): void => {
    if (this.pointer && event.pointerId === this.pointer.id) this.abortStroke();
  };

  private onLostPointerCapture = (event: PointerEvent): void => {
    if (this.pointer && event.pointerId === this.pointer.id) this.abortStroke();
  };

  private onBlur = (): void => {
    this.abortStroke();
    this.hideCursor();
  };

  private finishStroke(): void {
    if (this.activeStroke?.ids.length === 0) {
      const index = this.strokes.indexOf(this.activeStroke);
      if (index >= 0) this.strokes.splice(index, 1);
    }
    this.pointer = null;
    this.activeStroke = null;
    this.captureViewState();
  }

  private abortStroke(): void {
    if (!this.pointer) return;
    const stroke = this.activeStroke;
    const pointerId = this.pointer.id;
    this.pointer = null;
    this.activeStroke = null;
    this.hideCursor();
    if (stroke) {
      for (const id of stroke.ids) this.pending.delete(id);
      const index = this.strokes.indexOf(stroke);
      if (index >= 0) this.strokes.splice(index, 1);
      this.refresh();
    }
    this.captureViewState();
    try {
      if (this.options.domElement.hasPointerCapture?.(pointerId)) this.options.domElement.releasePointerCapture(pointerId);
    } catch { /* the browser may already have released capture */ }
  }

  private undo(): void {
    if (this.undoButton.disabled || this.pointer) return;
    const stroke = this.strokes.pop();
    if (!stroke) return;
    for (const id of stroke.ids) this.pending.delete(id);
    this.refresh();
  }

  private apply(): void {
    if (this.applyButton.disabled) return;
    if (!this.validateCommit()) {
      this.message.textContent = "The selection changed. Reopen the brush to continue.";
      this.message.classList.add("subtract-brush__error");
      this.options.onCancel();
      return;
    }
    if (this.mode === "add") {
      const addedIndices = Uint32Array.from(this.pending).sort();
      if (!addedIndices.length || !this.options.onApplyAdd) return;
      this.applying = true;
      this.refresh();
      this.options.onApplyAdd({ addedIndices, expectedIndices: this.expected.slice() }, () => this.validateCommit());
      return;
    }
    const selectedIndices = new Uint32Array(this.expected.length - this.pending.size);
    let write = 0;
    for (const id of this.expected) if (!this.pending.has(id)) selectedIndices[write++] = id;
    if (selectedIndices.length === 0 || this.pending.size === 0 || this.ids.length <= this.pending.size) return;
    this.applying = true;
    this.refresh();
    this.options.onApply({ selectedIndices, expectedIndices: this.expected.slice() }, () => this.validateCommit());
  }

  private onKeyDown = (event: KeyboardEvent): void => {
    if (event.repeat || event.ctrlKey || event.metaKey || event.altKey) return;
    const target = event.target;
    if (target instanceof HTMLElement && target.closest("input, textarea, [contenteditable='true']")) {
      if (event.key !== "Escape") return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      this.options.onCancel();
    }
  };
}

