import * as THREE from "three";

export type TransformGizmoMode = "translate" | "rotate" | null;

export interface SelectedObjectInfo {
  label: string;
  dimensionsMeters: readonly [number, number, number];
  description?: string;
}

export interface FloatingObjectPillCallbacks {
  onModeChange: (mode: TransformGizmoMode) => void;
  onReset: () => void;
  onClose: () => void;
  /** Toggle the shader highlight and return its new visibility. */
  onToggleHighlight?: () => boolean;
  /** Opens manual box editing. Omit when the annotation has no editable box. */
  onEditBox?: () => void;
  /** Opens the non-destructive subtract brush. */
  onSubtractBrush?: () => void;
  /** Opens the non-destructive addition brush. */
  onAddBrush?: () => void;
  /** Opens opt-in Gaussian diagnostics. Omit outside development builds. */
  onDiagnostics?: () => void;
  onVisualQa?: () => void;
}

const ICONS = {
  move: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 9l-3 3 3 3M9 5l3-3 3 3M15 19l-3 3-3-3M19 9l3 3-3 3M2 12h20M12 2v20"/></svg>',
  rotate: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M21 12a9 9 0 1 1-3-6.7L21 8"/><path d="M21 3v5h-5"/></svg>',
  reset: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/></svg>',
  editBox: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="5" y="5" width="14" height="14" rx="1"/><path d="M3 5h4M3 19h4M17 5h4M17 19h4M5 3v4M19 3v4M5 17v4M19 17v4"/></svg>',
  info: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 16v-4M12 8h.01"/></svg>',
  visible: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12Z"/><circle cx="12" cy="12" r="3"/></svg>',
  hidden: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m3 3 18 18M10.5 5.1 12 5c6.5 0 10 7 10 7a19 19 0 0 1-3.5 4.3M6.2 6.8A20 20 0 0 0 2 12s3.5 7 10 7c1.3 0 2.5-.3 3.6-.8M10 10a3 3 0 0 0 4 4"/></svg>',
  diagnostics: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 19V5M4 19h16"/><path d="m7 15 4-4 3 2 5-7"/><circle cx="7" cy="15" r=".7"/><circle cx="11" cy="11" r=".7"/><circle cx="14" cy="13" r=".7"/><circle cx="19" cy="6" r=".7"/></svg>',
  close: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M18 6 6 18M6 6l12 12"/></svg>',
} as const;

function makeButton(action: string, tooltip: string, label: string, icon: string): HTMLButtonElement {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "spatial-pill-btn";
  button.dataset.action = action;
  button.dataset.tooltip = tooltip;
  button.setAttribute("aria-label", label);
  button.innerHTML = icon;
  return button;
}

/** A viewport anchored action pill for the currently selected 3D annotation. */
export class FloatingObjectPill {
  readonly root: HTMLDivElement;
  private readonly stack: HTMLDivElement;
  private readonly nameEl: HTMLDivElement;
  private readonly dimsEl: HTMLSpanElement;
  private readonly descEl: HTMLParagraphElement;
  private readonly moveBtn: HTMLButtonElement;
  private readonly rotateBtn: HTMLButtonElement;
  private readonly resetBtn: HTMLButtonElement;
  private readonly editBtn: HTMLButtonElement;
  private readonly brushBtn: HTMLButtonElement;
  private readonly addBrushBtn: HTMLButtonElement;
  private readonly infoBtn: HTMLButtonElement;
  private readonly visibilityBtn: HTMLButtonElement;
  private readonly qaBtn: HTMLButtonElement;
  private readonly diagnosticsBtn: HTMLButtonElement;
  private readonly closeBtn: HTMLButtonElement;
  private readonly callbacks: FloatingObjectPillCallbacks;
  private readonly projected = new THREE.Vector3();
  private visible = false;
  private infoOpen = false;
  private mode: TransformGizmoMode = null;
  private dirty = false;
  private highlightVisible = true;

  constructor(container: HTMLElement, callbacks: FloatingObjectPillCallbacks) {
    this.callbacks = callbacks;
    this.root = document.createElement("div");
    this.root.className = "spatial-pill-anchor";
    this.root.dataset.hidden = "true";

    this.stack = document.createElement("div");
    this.stack.className = "spatial-pill-stack";
    this.stack.dataset.infoOpen = "false";

    const popover = document.createElement("div");
    popover.className = "spatial-info-popover spatial-glass";
    popover.setAttribute("role", "dialog");
    popover.setAttribute("aria-label", "Object details");
    const header = document.createElement("div");
    header.className = "spatial-info-header";
    this.nameEl = document.createElement("div");
    this.nameEl.className = "spatial-info-name";
    header.append(this.nameEl);
    const dimensions = document.createElement("div");
    dimensions.className = "spatial-info-dims";
    this.dimsEl = document.createElement("span");
    dimensions.append(this.dimsEl);
    const units = document.createElement("span");
    units.className = "spatial-info-dims-unit";
    units.textContent = "(W · H · D)";
    dimensions.append(units);
    this.descEl = document.createElement("p");
    this.descEl.className = "spatial-info-desc";
    popover.append(header, dimensions, this.descEl);

    const bar = document.createElement("div");
    bar.className = "spatial-pill-bar spatial-glass";
    bar.setAttribute("role", "toolbar");
    bar.setAttribute("aria-label", "Object actions");
    this.moveBtn = makeButton("move", "Move (T)", "Move object", ICONS.move);
    this.rotateBtn = makeButton("rotate", "Rotate (R)", "Rotate object", ICONS.rotate);
    this.resetBtn = makeButton("reset", "Reset transform", "Reset transform", ICONS.reset);
    this.editBtn = makeButton("edit-box", "Edit box (E)", "Edit box", ICONS.editBox);
    this.editBtn.hidden = !callbacks.onEditBox;
    this.brushBtn = makeButton("subtract-brush", "Subtract brush (B)", "Subtract brush", '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="10" cy="10" r="6"/><path d="m14.5 14.5 5 5M7 10h6"/></svg>');
    this.brushBtn.hidden = !callbacks.onSubtractBrush;
    this.addBrushBtn = makeButton("add-brush", "Add Gaussians (A)", "Add Gaussians", '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="10" cy="10" r="6"/><path d="m14.5 14.5 5 5M10 7v6M7 10h6"/></svg>');
    this.addBrushBtn.hidden = !callbacks.onAddBrush;
    this.infoBtn = makeButton("info", "Details (I)", "Object details", ICONS.info);
    this.visibilityBtn = makeButton("visibility", "Hide highlight", "Hide highlight", ICONS.visible);
    this.visibilityBtn.hidden = !callbacks.onToggleHighlight;
    this.qaBtn = makeButton("visual-qa", "Visual QA", "Visual QA", ICONS.diagnostics);
    this.qaBtn.hidden = !callbacks.onVisualQa;
    this.diagnosticsBtn = makeButton("diagnostics", "Gaussian diagnostics", "Gaussian diagnostics", ICONS.diagnostics);
    this.diagnosticsBtn.hidden = !callbacks.onDiagnostics;
    this.closeBtn = makeButton("close", "Close (Esc)", "Close object controls", ICONS.close);
    this.resetBtn.disabled = true;
    const divider = document.createElement("div");
    divider.className = "spatial-pill-divider";
    divider.setAttribute("aria-hidden", "true");
    bar.append(this.moveBtn, this.rotateBtn, this.resetBtn, this.editBtn, this.brushBtn, this.addBrushBtn, this.visibilityBtn, this.infoBtn, this.qaBtn, this.diagnosticsBtn, divider, this.closeBtn);

    const stem = document.createElement("div");
    stem.className = "spatial-pill-stem";
    stem.setAttribute("aria-hidden", "true");
    this.stack.append(popover, bar, stem);
    this.root.append(this.stack);
    container.append(this.root);
    this.bindEvents();
    this.syncUI();
  }

  show(info: SelectedObjectInfo, options: { mode?: TransformGizmoMode; dirty?: boolean; highlightVisible?: boolean } = {}): void {
    const [width, height, depth] = info.dimensionsMeters;
    this.nameEl.textContent = info.label;
    this.dimsEl.textContent = `${width.toFixed(2)}m × ${height.toFixed(2)}m × ${depth.toFixed(2)}m`;
    this.descEl.textContent = info.description ?? "";
    this.descEl.hidden = !info.description;
    this.visible = true;
    this.infoOpen = false;
    this.mode = options.mode ?? "translate";
    this.dirty = options.dirty ?? false;
    this.highlightVisible = options.highlightVisible ?? true;
    this.root.dataset.hidden = "false";
    this.syncUI();
  }

  hide(): void {
    this.visible = false;
    this.infoOpen = false;
    this.root.dataset.hidden = "true";
    this.syncUI();
  }

  setMode(mode: TransformGizmoMode): void {
    this.mode = mode;
    this.syncUI();
    this.callbacks.onModeChange(mode);
  }

  setDirty(dirty: boolean): void {
    this.dirty = dirty;
    this.syncUI();
  }

  updatePosition(worldAnchor: THREE.Vector3, camera: THREE.Camera, viewport: DOMRect): void {
    if (!this.visible) return;
    this.projected.copy(worldAnchor).project(camera);
    if (this.projected.z > 1 || this.projected.z < -1) {
      this.root.dataset.hidden = "true";
      return;
    }
    const marginX = Math.min(170, viewport.width / 2);
    const minY = this.infoOpen ? 220 : 76;
    const x = Math.min(Math.max((this.projected.x * 0.5 + 0.5) * viewport.width, marginX), viewport.width - marginX);
    const y = Math.min(Math.max((-this.projected.y * 0.5 + 0.5) * viewport.height, minY), viewport.height - 24);
    this.root.dataset.hidden = "false";
    this.root.style.transform = `translate3d(${(viewport.left + x).toFixed(1)}px, ${(viewport.top + y).toFixed(1)}px, 0)`;
  }

  dispose(): void {
    window.removeEventListener("keydown", this.handleKeyDown);
    this.root.remove();
  }

  private bindEvents(): void {
    const stop = (event: Event) => event.stopPropagation();
    for (const surface of [this.root.querySelector(".spatial-pill-bar")!, this.root.querySelector(".spatial-info-popover")!]) {
      surface.addEventListener("pointerdown", stop);
      surface.addEventListener("mousedown", stop);
      surface.addEventListener("wheel", stop, { passive: true });
    }
    this.moveBtn.addEventListener("click", () => this.toggleMode("translate"));
    this.rotateBtn.addEventListener("click", () => this.toggleMode("rotate"));
    this.resetBtn.addEventListener("click", () => {
      if (this.dirty) this.callbacks.onReset();
    });
    this.editBtn.addEventListener("click", () => this.callbacks.onEditBox?.());
    this.brushBtn.addEventListener("click", () => this.callbacks.onSubtractBrush?.());
    this.addBrushBtn.addEventListener("click", () => this.callbacks.onAddBrush?.());
    this.infoBtn.addEventListener("click", () => {
      this.infoOpen = !this.infoOpen;
      this.syncUI();
    });
    this.visibilityBtn.addEventListener("click", () => {
      if (!this.callbacks.onToggleHighlight) return;
      this.highlightVisible = this.callbacks.onToggleHighlight();
      this.syncUI();
    });
    this.qaBtn.addEventListener("click", () => this.callbacks.onVisualQa?.());
    this.diagnosticsBtn.addEventListener("click", () => this.callbacks.onDiagnostics?.());
    this.closeBtn.addEventListener("click", () => this.callbacks.onClose());
    window.addEventListener("keydown", this.handleKeyDown);
  }

  private toggleMode(mode: "translate" | "rotate"): void {
    this.mode = this.mode === mode ? null : mode;
    this.syncUI();
    this.callbacks.onModeChange(this.mode);
  }

  private syncUI(): void {
    this.moveBtn.dataset.active = String(this.mode === "translate");
    this.rotateBtn.dataset.active = String(this.mode === "rotate");
    this.infoBtn.dataset.active = String(this.infoOpen);
    const visibilityLabel = this.highlightVisible ? "Hide highlight" : "Unhide highlight";
    this.visibilityBtn.innerHTML = this.highlightVisible ? ICONS.visible : ICONS.hidden;
    this.visibilityBtn.dataset.tooltip = visibilityLabel;
    this.visibilityBtn.setAttribute("aria-label", visibilityLabel);
    this.resetBtn.disabled = !this.dirty;
    this.addBrushBtn.disabled = this.dirty;
    this.stack.dataset.infoOpen = String(this.infoOpen);
  }

  private readonly handleKeyDown = (event: KeyboardEvent): void => {
    if (!this.visible || event.repeat) return;
    const target = event.target;
    if (target instanceof HTMLElement && (target.isContentEditable || target.closest("input, textarea, [contenteditable='true']"))) return;
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    const key = event.key.toLowerCase();
    if (event.shiftKey && key === "t") return; // handled by the viewer's Shift+T shortcut
    if (key === "t" || key === "r") {
      event.preventDefault();
      this.toggleMode(key === "t" ? "translate" : "rotate");
    } else if (key === "e" && this.callbacks.onEditBox) {
      event.preventDefault();
      this.callbacks.onEditBox();
    } else if (key === "b" && this.callbacks.onSubtractBrush) {
      event.preventDefault();
      this.callbacks.onSubtractBrush();
    } else if (key === "a" && this.callbacks.onAddBrush) {
      event.preventDefault();
      this.callbacks.onAddBrush();
    } else if (key === "i") {
      event.preventDefault();
      this.infoOpen = !this.infoOpen;
      this.syncUI();
    } else if (key === "escape") {
      event.preventDefault();
      this.callbacks.onClose();
    }
  };
}
