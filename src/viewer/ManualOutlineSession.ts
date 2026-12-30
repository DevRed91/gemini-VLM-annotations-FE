import { pointInOutline, type OutlinePoint } from "./manualAnnotationGeometry.ts";

interface ManualOutlineOptions {
  readonly canvas: HTMLCanvasElement;
  setControlsLocked(locked: boolean): void;
  onOutline(outline: readonly OutlinePoint[], aspect: number): void;
  onCancel(): void;
}

const DRAW_HINT = "Trace around the object, then release to fit its box.";
const SVG_NS = "http://www.w3.org/2000/svg";

export class ManualOutlineSession {
  private readonly overlay = document.createElementNS(SVG_NS, "svg");
  private readonly polygon = document.createElementNS(SVG_NS, "polygon");
  private readonly panel = document.createElement("div");
  private readonly status = document.createElement("span");
  private readonly redraw = document.createElement("button");
  private readonly useLargest = document.createElement("button");
  private outline: OutlinePoint[] = [];
  private rect: DOMRect | null = null;
  private pointerId: number | null = null;
  private phase: "draw" | "fit" | "choose" = "draw";
  private onSeed: ((point: OutlinePoint) => void) | null = null;

  constructor(private readonly options: ManualOutlineOptions) {
    this.overlay.classList.add("manual-outline");
    this.overlay.setAttribute("aria-hidden", "true");
    this.polygon.setAttribute("fill-rule", "evenodd");
    this.overlay.append(this.polygon);
    this.panel.className = "manual-outline-tools";
    this.status.setAttribute("role", "status");
    this.status.textContent = DRAW_HINT;
    this.redraw.type = "button";
    this.redraw.className = "toolbar-btn";
    this.redraw.textContent = "Redraw";
    this.redraw.hidden = true;
    this.redraw.onclick = () => this.retry();
    this.useLargest.type = "button";
    this.useLargest.className = "toolbar-btn";
    this.useLargest.textContent = "Use largest group";
    this.useLargest.hidden = true;
    const cancel = document.createElement("button");
    cancel.type = "button";
    cancel.className = "toolbar-btn";
    cancel.textContent = "Cancel";
    cancel.onclick = options.onCancel;
    this.panel.append(this.status, this.useLargest, this.redraw, cancel);
    document.body.append(this.overlay, this.panel);
    document.body.classList.add("manual-outline-active");
    for (const [type, listener] of this.pointerListeners()) options.canvas.addEventListener(type, listener, true);
    window.addEventListener("keydown", this.onKeyDown, true);
  }

  chooseCluster(onSeed: (point: OutlinePoint) => void, useLargest: () => void): void {
    this.phase = "choose";
    this.onSeed = onSeed;
    this.status.textContent = "Several groups found. Click the object inside the outline.";
    this.redraw.hidden = false;
    this.useLargest.hidden = false;
    this.useLargest.onclick = useLargest;
  }

  setStatus(message: string): void {
    this.status.textContent = message;
  }

  retry(message = DRAW_HINT): void {
    this.releasePointer();
    this.phase = "draw";
    this.onSeed = null;
    this.outline = [];
    this.rect = null;
    this.polygon.removeAttribute("points");
    this.redraw.hidden = true;
    this.useLargest.hidden = true;
    this.useLargest.onclick = null;
    this.setStatus(message);
    this.options.setControlsLocked(false);
  }

  dispose(): void {
    for (const [type, listener] of this.pointerListeners()) this.options.canvas.removeEventListener(type, listener, true);
    window.removeEventListener("keydown", this.onKeyDown, true);
    this.releasePointer();
    this.options.setControlsLocked(false);
    this.overlay.remove();
    this.panel.remove();
    document.body.classList.remove("manual-outline-active");
  }

  private pointerListeners() {
    return [
      ["pointerdown", this.onPointerDown],
      ["pointermove", this.onPointerMove],
      ["pointerup", this.onPointerUp],
      ["pointercancel", this.onPointerCancel],
      ["lostpointercapture", this.onPointerCancel],
    ] as const;
  }

  private point(event: PointerEvent, rect: DOMRect): OutlinePoint {
    return {
      x: Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width)),
      y: Math.min(1, Math.max(0, (event.clientY - rect.top) / rect.height)),
    };
  }

  private releasePointer(): void {
    const id = this.pointerId;
    this.pointerId = null;
    if (id !== null && this.options.canvas.hasPointerCapture(id)) this.options.canvas.releasePointerCapture(id);
  }

  private drawPoint(event: PointerEvent): void {
    const rect = this.rect!;
    const point = this.point(event, rect);
    const last = this.outline.at(-1);
    if (last && Math.hypot((point.x - last.x) * rect.width, (point.y - last.y) * rect.height) < 3) return;
    this.outline.push(point);
    this.polygon.setAttribute("points", this.outline.map(({ x, y }) => `${x * rect.width},${y * rect.height}`).join(" "));
  }

  private readonly onPointerDown = (event: PointerEvent): void => {
    if (event.button !== 0) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    if (this.phase === "fit" || this.pointerId !== null) return;
    if (this.phase === "choose" && this.rect) {
      const point = this.point(event, this.rect);
      if (pointInOutline(point, this.outline)) this.onSeed?.(point);
      else this.setStatus("Click inside the outline to select the object, or redraw.");
      return;
    }
    const rect = this.options.canvas.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    this.rect = rect;
    this.overlay.style.setProperty("left", `${rect.left}px`);
    this.overlay.style.setProperty("top", `${rect.top}px`);
    this.overlay.setAttribute("width", String(rect.width));
    this.overlay.setAttribute("height", String(rect.height));
    this.pointerId = event.pointerId;
    this.options.setControlsLocked(true);
    this.options.canvas.setPointerCapture(event.pointerId);
    this.drawPoint(event);
  };

  private readonly onPointerMove = (event: PointerEvent): void => {
    if (event.pointerId !== this.pointerId) return;
    event.stopImmediatePropagation();
    this.drawPoint(event);
  };

  private readonly onPointerUp = (event: PointerEvent): void => {
    if (event.pointerId !== this.pointerId || !this.rect) return;
    event.stopImmediatePropagation();
    this.drawPoint(event);
    this.releasePointer();
    const xs = this.outline.map(({ x }) => x);
    const ys = this.outline.map(({ y }) => y);
    const width = (Math.max(...xs) - Math.min(...xs)) * this.rect.width;
    const height = (Math.max(...ys) - Math.min(...ys)) * this.rect.height;
    if (this.outline.length < 3 || width < 12 || height < 12) {
      this.retry("Draw a wider outline around the object, then release.");
      return;
    }
    this.phase = "fit";
    this.setStatus("Fitting box…");
    this.options.onOutline(this.outline, this.rect.width / this.rect.height);
  };

  private readonly onPointerCancel = (event: PointerEvent): void => {
    if (event.pointerId === this.pointerId) this.retry();
  };

  private readonly onKeyDown = (event: KeyboardEvent): void => {
    if (event.key !== "Escape") return;
    event.preventDefault();
    event.stopImmediatePropagation();
    this.options.onCancel();
  };
}
