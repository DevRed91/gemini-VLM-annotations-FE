import * as THREE from "three";
import { MAX_MANUAL_SURFACE_SAMPLES } from "../spatial/AnnotationMetadataStore.ts";
import { obbCorners } from "../utils/boxEdit.ts";
import type { OBB } from "../utils/obb.ts";
import { pointSegmentDistanceSquared } from "../utils/subtractBrush.ts";
import { boxContainsSurface, refitSurfaceBox, type OutlinePoint } from "./manualAnnotationGeometry.ts";

export interface ManualSurfaceBrushSource {
  readonly points?: readonly THREE.Vector3[];
  hitSurface(x: number, y: number): THREE.Vector3 | null;
}

interface BrushOptions extends ManualSurfaceBrushSource {
  readonly parent: HTMLElement;
  readonly group: THREE.Group;
  readonly canvas: HTMLElement;
  readonly camera: THREE.Camera;
  readonly box: OBB;
  setControlsLocked(locked: boolean): void;
  onPreview?(points: readonly THREE.Vector3[]): void;
  onRefit(box: OBB, points: readonly THREE.Vector3[]): void;
  onCancel(): void;
}

type Mode = "add" | "erase" | "move";

function brushButton(label: string, action: () => void): HTMLButtonElement {
  const button = document.createElement("button");
  button.type = "button";
  button.textContent = label;
  button.className = "box-edit__btn";
  button.onclick = action;
  return button;
}

function strokeDistanceSquared(point: OutlinePoint, path: readonly OutlinePoint[]): number {
  let best = Infinity;
  for (let i = 0; i < path.length; i++) {
    const start = path[Math.max(0, i - 1)];
    const end = path[i];
    best = Math.min(best, pointSegmentDistanceSquared(point.x, point.y, start.x, start.y, end.x, end.y));
  }
  return best;
}

/** Sample across a swept disk with a bounded number of depth rays per stroke. */
function strokeSamples(path: readonly OutlinePoint[], radius: number): OutlinePoint[] {
  const lengths = path.slice(1).map((point, i) => Math.hypot(point.x - path[i].x, point.y - path[i].y));
  const length = lengths.reduce((sum, segment) => sum + segment, 0);
  const centers = [path[0]];
  const spacing = Math.max(4, radius * 0.5, length / 60);
  let next = spacing;
  let offset = 0;
  for (const [i, segment] of lengths.entries()) {
    while (segment > 0 && next < offset + segment) {
      const t = (next - offset) / segment;
      const { x, y } = path[i];
      centers.push({ x: x + t * (path[i + 1].x - x), y: y + t * (path[i + 1].y - y) });
      next += spacing;
    }
    offset += segment;
  }
  if (path.length > 1) centers.push(path[path.length - 1]);
  return centers.flatMap(({ x, y }) => [
    { x, y },
    ...Array.from({ length: 6 }, (_, i) => {
      const angle = i * Math.PI / 3;
      return { x: x + radius * 0.8 * Math.cos(angle), y: y + radius * 0.8 * Math.sin(angle) };
    }),
  ]);
}

export class ManualSurfaceBrush {
  private readonly panel = document.createElement("div");
  private readonly cursor = document.createElement("div");
  private readonly status = document.createElement("div");
  private readonly radiusControl = document.createElement("input");
  private readonly modeButtons: Record<Mode, HTMLButtonElement>;
  private readonly undo: HTMLButtonElement;
  private readonly refit: HTMLButtonElement;
  private readonly sample: HTMLButtonElement;
  private readonly marks: THREE.Points<THREE.BufferGeometry, THREE.PointsMaterial>;
  private readonly history: (readonly THREE.Vector3[])[] = [];
  private points: readonly THREE.Vector3[];
  private previewedPoints?: readonly THREE.Vector3[];
  private radius = 24;
  private mode: Mode = "add";
  private stroke: { id: number; path: OutlinePoint[]; radius: number } | null = null;
  private busy = false;
  private disposed = false;

  constructor(private readonly options: BrushOptions) {
    this.points = options.points ?? [];
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute("position", new THREE.BufferAttribute(new Float32Array(MAX_MANUAL_SURFACE_SAMPLES * 3), 3));
    this.marks = new THREE.Points(geometry, new THREE.PointsMaterial({
      color: 0x39dcf6, size: 4, sizeAttenuation: false, depthWrite: false, transparent: true, opacity: 0.85,
    }));
    this.marks.frustumCulled = false;
    this.marks.renderOrder = 1001;
    this.marks.visible = !options.onPreview;
    options.group.add(this.marks);

    this.panel.className = "box-edit__surface-brush";
    const title = document.createElement("div");
    title.className = "box-edit__title";
    title.textContent = "Refine selection";
    const hint = document.createElement("div");
    hint.className = "box-edit__hint";
    hint.textContent = "Paint visible surfaces. Use Move view to reach the sides and back.";
    const modes = document.createElement("div");
    modes.className = "box-edit__row";
    this.modeButtons = {
      add: brushButton("Add", () => this.setMode("add")),
      erase: brushButton("Erase", () => this.setMode("erase")),
      move: brushButton("Move view", () => this.setMode("move")),
    };
    modes.append(...Object.values(this.modeButtons));
    const sizeLabel = document.createElement("label");
    sizeLabel.className = "box-edit__row";
    this.radiusControl.type = "range";
    this.radiusControl.min = "6";
    this.radiusControl.max = "72";
    this.radiusControl.value = String(this.radius);
    this.radiusControl.oninput = () => {
      this.radius = Number(this.radiusControl.value);
      radiusValue.value = `${this.radius} px`;
      this.resizeCursor();
    };
    const radiusValue = document.createElement("output");
    radiusValue.value = `${this.radius} px`;
    sizeLabel.append("Brush radius", this.radiusControl, radiusValue);
    this.status.className = "box-edit__status";
    this.status.setAttribute("role", "status");
    const actions = document.createElement("div");
    actions.className = "box-edit__row";
    this.sample = brushButton("Sample box", () => void this.seedFromBox());
    this.undo = brushButton("Undo stroke", () => {
      this.points = this.history.pop() ?? this.points;
      this.refresh();
    });
    this.refit = brushButton("Refit box", () => {
      const fitted = refitSurfaceBox(options.box, this.points);
      if (fitted) options.onRefit(fitted, this.points);
      else this.refresh("Add points on more of the object before refitting.");
    });
    this.refit.classList.add("box-edit__btn--primary");
    actions.append(this.sample, this.undo, brushButton("Cancel brush", options.onCancel), this.refit);
    this.panel.append(title, hint, modes, sizeLabel, this.status, actions);
    options.parent.append(this.panel);
    this.cursor.className = "box-edit__brush-cursor";
    this.cursor.hidden = true;
    document.body.append(this.cursor);
    this.resizeCursor();
    this.setMode("add");
    options.canvas.addEventListener("pointerdown", this.onPointerDown, true);
    options.canvas.addEventListener("pointermove", this.onPointerMove, true);
    options.canvas.addEventListener("pointerleave", this.hideCursor);
    options.canvas.addEventListener("pointerup", this.onPointerUp, true);
    options.canvas.addEventListener("pointercancel", this.cancelStroke);
    options.canvas.addEventListener("lostpointercapture", this.cancelStroke);
    window.addEventListener("blur", this.cancelStroke);
    window.addEventListener("keydown", this.onKeyDown, true);
    if (!options.points?.length) void this.seedFromBox();
  }

  dispose(): void {
    this.disposed = true;
    this.cancelStroke();
    const { canvas } = this.options;
    canvas.removeEventListener("pointerdown", this.onPointerDown, true);
    canvas.removeEventListener("pointermove", this.onPointerMove, true);
    canvas.removeEventListener("pointerleave", this.hideCursor);
    canvas.removeEventListener("pointerup", this.onPointerUp, true);
    canvas.removeEventListener("pointercancel", this.cancelStroke);
    canvas.removeEventListener("lostpointercapture", this.cancelStroke);
    window.removeEventListener("blur", this.cancelStroke);
    window.removeEventListener("keydown", this.onKeyDown, true);
    this.options.setControlsLocked(false);
    document.body.classList.remove("manual-surface-brush-active");
    this.panel.remove();
    this.cursor.remove();
    this.marks.removeFromParent();
    this.marks.geometry.dispose();
    this.marks.material.dispose();
  }

  showSampleMarkers(): void {
    this.marks.visible = true;
  }

  private setMode(mode: Mode): void {
    this.mode = mode;
    document.body.classList.toggle("manual-surface-brush-active", mode !== "move");
    this.cursor.classList.toggle("is-erase", mode === "erase");
    this.hideCursor();
    this.options.setControlsLocked(mode !== "move");
    this.refresh();
  }

  private resizeCursor(): void {
    this.cursor.style.width = this.cursor.style.height = `${this.radius * 2}px`;
  }

  private refresh(message?: string): void {
    const working = this.busy || this.stroke !== null;
    for (const [mode, button] of Object.entries(this.modeButtons)) {
      button.setAttribute("aria-pressed", String(mode === this.mode));
      button.disabled = working;
    }
    this.radiusControl.disabled = working || this.mode === "move";
    this.undo.disabled = working || this.history.length === 0;
    this.refit.disabled = working || this.history.length === 0 || !refitSurfaceBox(this.options.box, this.points);
    this.sample.hidden = Boolean(this.options.points?.length || this.history.length);
    this.sample.disabled = working || this.mode === "move";
    this.status.textContent = message ?? `${this.points.length} surface samples selected.`;
    if (this.previewedPoints === this.points) return;
    this.previewedPoints = this.points;
    this.options.onPreview?.(this.points);
    const positions = this.marks.geometry.getAttribute("position");
    for (const [i, point] of this.points.entries()) positions.setXYZ(i, point.x, point.y, point.z);
    positions.needsUpdate = true;
    this.marks.geometry.setDrawRange(0, this.points.length);
  }

  private readonly hideCursor = (): void => { this.cursor.hidden = true; };

  private readonly onPointerDown = (event: PointerEvent): void => {
    if (this.mode === "move") return;
    event.preventDefault();
    event.stopImmediatePropagation();
    if (this.busy || this.stroke || event.button !== 0) return;
    this.stroke = { id: event.pointerId, path: [{ x: event.clientX, y: event.clientY }], radius: this.radius };
    this.options.canvas.setPointerCapture(event.pointerId);
    this.refresh("Release to apply the stroke.");
  };

  private readonly onPointerMove = (event: PointerEvent): void => {
    if (this.mode === "move" || this.busy) return;
    this.cursor.style.left = `${event.clientX}px`;
    this.cursor.style.top = `${event.clientY}px`;
    this.cursor.hidden = false;
    const stroke = this.stroke;
    if (stroke?.id !== event.pointerId) return;
    event.stopImmediatePropagation();
    const last = stroke.path[stroke.path.length - 1];
    if (Math.hypot(last.x - event.clientX, last.y - event.clientY) >= 3) {
      stroke.path.push({ x: event.clientX, y: event.clientY });
    }
  };

  private readonly onPointerUp = (event: PointerEvent): void => {
    const stroke = this.stroke;
    if (stroke?.id !== event.pointerId) return;
    event.stopImmediatePropagation();
    this.releaseStroke();
    const last = stroke.path[stroke.path.length - 1];
    if (last.x !== event.clientX || last.y !== event.clientY) stroke.path.push({ x: event.clientX, y: event.clientY });
    this.hideCursor();
    void this.paint(stroke.path, stroke.radius);
  };

  private releaseStroke(): void {
    const id = this.stroke?.id;
    this.stroke = null;
    if (id !== undefined && this.options.canvas.hasPointerCapture(id)) this.options.canvas.releasePointerCapture(id);
  }

  private readonly cancelStroke = (): void => {
    if (!this.stroke) return;
    this.releaseStroke();
    this.hideCursor();
    if (!this.disposed) this.refresh();
  };

  private readonly onKeyDown = (event: KeyboardEvent): void => {
    if (event.key !== "Escape") return;
    event.preventDefault();
    event.stopImmediatePropagation();
    if (this.stroke) this.cancelStroke();
    else this.options.onCancel();
  };

  private async seedFromBox(): Promise<void> {
    await this.scan("Sampling visible surfaces inside the box…", async (view) => {
      const corners = obbCorners(this.options.box).map((corner) => corner.project(this.options.camera));
      const crossesNearPlane = corners.some((corner) => corner.z < -1 || corner.z > 1);
      const clamp = (n: number) => THREE.MathUtils.clamp(n, 0, 1);
      const left = crossesNearPlane ? 0 : clamp(Math.min(...corners.map((corner) => corner.x * 0.5 + 0.5)));
      const right = crossesNearPlane ? 1 : clamp(Math.max(...corners.map((corner) => corner.x * 0.5 + 0.5)));
      const top = crossesNearPlane ? 0 : clamp(Math.min(...corners.map((corner) => 0.5 - corner.y * 0.5)));
      const bottom = crossesNearPlane ? 1 : clamp(Math.max(...corners.map((corner) => 0.5 - corner.y * 0.5)));
      const points: THREE.Vector3[] = [];
      const steps = 22;
      if (right > left && bottom > top) {
        for (let y = 0; y < steps; y++) {
          for (let x = 0; x < steps; x++) {
            if (view.shouldYield() && !await view.checkpoint()) return;
            const point = this.options.hitSurface(left + (right - left) * (x + 0.5) / steps,
              top + (bottom - top) * (y + 0.5) / steps);
            if (point && boxContainsSurface(this.options.box, point)) points.push(point);
          }
        }
      }
      if (!view.current()) return;
      this.points = points;
      return points.length
        ? `Sampled ${points.length} visible points. Add hidden sides from a clearer view before refitting.`
        : "No surfaces sampled. Move to a clearer view, then use Sample box or paint with Add.";
    });
  }

  private async paint(path: readonly OutlinePoint[], radius: number): Promise<void> {
    const mode = this.mode;
    await this.scan("Checking surface depth…", async (view) => {
      const { rect } = view;
      const hit = ({ x, y }: OutlinePoint) => {
        const u = (x - rect.left) / rect.width;
        const v = (y - rect.top) / rect.height;
        return u >= 0 && u <= 1 && v >= 0 && v <= 1 ? this.options.hitSurface(u, v) : null;
      };
      const span = Math.max(...this.options.box.size.toArray());
      const next = mode === "erase" ? [] : [...this.points];
      if (mode === "add") {
        const spacingSquared = (span * 0.006) ** 2;
        for (const sample of strokeSamples(path, radius)) {
          if (next.length >= MAX_MANUAL_SURFACE_SAMPLES) break;
          if (view.shouldYield() && !await view.checkpoint()) return;
          const point = hit(sample);
          if (point && !next.some((existing) => point.distanceToSquared(existing) < spacingSquared)) next.push(point);
        }
      } else {
        const toleranceSquared = (span * 0.012) ** 2;
        const projected = new THREE.Vector3();
        for (const point of this.points) {
          projected.copy(point).project(this.options.camera);
          const pixel = { x: rect.left + (projected.x * 0.5 + 0.5) * rect.width,
            y: rect.top + (0.5 - projected.y * 0.5) * rect.height };
          if (projected.z >= -1 && projected.z <= 1 && strokeDistanceSquared(pixel, path) <= radius ** 2) {
            if (view.shouldYield() && !await view.checkpoint()) return;
            const surface = hit(pixel);
            if (surface && surface.distanceToSquared(point) <= toleranceSquared) continue;
          }
          next.push(point);
        }
      }
      if (!view.current()) return;
      const changed = next.length - this.points.length;
      if (changed) {
        if (this.history.length === 24) this.history.shift();
        this.history.push(this.points);
        this.points = next;
      }
      if (next.length >= MAX_MANUAL_SURFACE_SAMPLES) return "Sample limit reached. Erase unwanted samples to make room.";
      if (!changed) return "No visible samples changed in that stroke.";
      return `${Math.abs(changed)} ${changed > 0 ? "added" : "erased"} · ${next.length} selected.`;
    });
  }

  private async scan(message: string, run: (view: BrushView) => Promise<string | undefined>): Promise<void> {
    const { camera, canvas } = this.options;
    camera.updateWorldMatrix(true, false);
    const rect = canvas.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const pose = camera.matrixWorld.clone();
    const projection = camera.projectionMatrix.clone();
    const current = () => {
      if (this.disposed || !pose.equals(camera.matrixWorld) || !projection.equals(camera.projectionMatrix)) return false;
      const live = canvas.getBoundingClientRect();
      return rect.width === live.width && rect.height === live.height && rect.left === live.left && rect.top === live.top;
    };
    let deadline = performance.now() + 8;
    this.busy = true;
    this.refresh(message);
    let result: string | undefined;
    try {
      result = await run({ rect, current, shouldYield: () => performance.now() >= deadline, checkpoint: async () => {
        await new Promise(requestAnimationFrame);
        deadline = performance.now() + 8;
        return current();
      } });
    } catch (error) {
      console.error("[manual-brush] Surface sampling failed", error);
      result = "Could not sample the scene. Try again.";
    } finally {
      this.busy = false;
      if (!this.disposed) this.refresh(result ?? "The view changed. Try again from the current view.");
    }
  }
}

interface BrushView {
  readonly rect: DOMRect;
  current(): boolean;
  shouldYield(): boolean;
  checkpoint(): Promise<boolean>;
}
