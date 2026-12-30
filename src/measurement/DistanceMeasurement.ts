import * as THREE from "three";

interface DistanceHost {
  camera: THREE.Camera;
  canvas: HTMLCanvasElement;
  scene: THREE.Scene;
  pick: (x: number, y: number) => THREE.Vector3 | null;
  acquire: () => boolean;
}

type Mode = "measure" | "scale" | "check";
interface Reference {
  points: THREE.Vector3[];
  length: number;
  distance: number;
}

export class DistanceMeasurement {
  active = false;
  private mode: Mode = "measure";
  private points: THREE.Vector3[] = [];
  private scale: Reference | null = null;
  private check: Reference | null = null;
  private readonly group = new THREE.Group();
  private readonly panel = document.createElement("section");
  private readonly toggle = document.createElement("button");
  private readonly status = document.createElement("output");
  private readonly form = document.createElement("form");
  private readonly input = document.createElement("input");
  private readonly buttons = new Map<Mode, HTMLButtonElement>();
  private readonly overlay = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  private animation = 0;
  private startOverlay: () => void = () => {};
  private press: { x: number; y: number } | null = null;
  private message = "";

  constructor(host: DistanceHost) {
    this.group.name = "distance-measurement";
    host.scene.add(this.group);
    this.overlay.setAttribute("aria-hidden", "true");
    Object.assign(this.overlay.style, {
      position: "fixed", pointerEvents: "none", zIndex: "50", overflow: "hidden",
    });
    document.body.append(this.overlay);
    const updateOverlay = () => {
      if (this.active) {
        this.projectOverlay(host);
        this.animation = requestAnimationFrame(updateOverlay);
      } else {
        this.overlay.replaceChildren();
        this.animation = 0;
      }
    };
    this.overlay.dataset.running = "false";
    this.startOverlay = () => {
      if (!this.animation) this.animation = requestAnimationFrame(updateOverlay);
    };
    this.panel.className = "distance-measurement";
    this.panel.setAttribute("aria-label", "Distance measurement");
    this.toggle.type = "button";
    this.toggle.onclick = () => {
      if (this.active) this.close();
      else if (host.acquire()) {
        this.active = true;
        this.startOverlay();
        this.start("measure");
      } else this.toggle.title = "Load a scene and close other editing tools first.";
    };
    const actions = document.createElement("div");
    for (const [mode, label] of [["measure", "Measure"], ["scale", "Set scale"], ["check", "Check scale"]] as const) {
      const button = this.button(label, () => this.start(mode));
      this.buttons.set(mode, button);
      actions.append(button);
    }
    const clear = this.button("Clear scale", () => {
      this.scale = this.check = null;
      this.start("measure");
    });
    clear.dataset.clearScale = "true";
    const label = document.createElement("label");
    label.append("Known distance (mm) ", this.input);
    this.input.type = "number";
    this.input.min = "0";
    this.input.step = "any";
    this.input.required = true;
    const apply = document.createElement("button");
    apply.type = "submit";
    apply.textContent = "Apply reference";
    this.form.append(label, apply);
    this.form.onsubmit = event => {
      event.preventDefault();
      const length = this.input.valueAsNumber;
      const distance = this.distance();
      if (!distance || !Number.isFinite(length) || length <= 0 || !Number.isFinite(length / distance)) return;
      const reference = { points: this.points.map(p => p.clone()), length, distance };
      if (this.mode === "scale") {
        this.scale = reference;
        this.check = null;
      } else if (this.mode === "check" && this.scale) {
        const span = this.scale;
        const near = (a: THREE.Vector3, b: THREE.Vector3) => a.distanceTo(b) < Math.min(distance, span.distance) * 0.01;
        if ((near(this.points[0], span.points[0]) && near(this.points[1], span.points[1])) ||
            (near(this.points[0], span.points[1]) && near(this.points[1], span.points[0]))) {
          this.message = "Choose a separate span for the scale check.";
          this.render();
          return;
        }
        this.check = reference;
      }
      this.start("measure");
    };
    this.status.setAttribute("aria-live", "polite");
    this.panel.append(this.toggle, actions, this.status, this.form,
      this.button("Pick again", () => this.start(this.mode)), clear);
    document.body.append(this.panel);
    const style = document.createElement("style");
    style.textContent = `
      .distance-measurement {position:fixed;right:16px;bottom:16px;z-index:55;background:#101c25;color:#e5fbff;border:1px solid #4b6b75;border-radius:9px;padding:10px;font:14px/1.4 system-ui;max-width:min(360px,92vw)}
      .distance-measurement button {background:#1b3944;color:inherit;border:1px solid #51757f;border-radius:5px;padding:6px 9px;margin:3px;cursor:pointer}
      .distance-measurement button[aria-pressed=true] {border-color:#6ff4ff}
      .distance-measurement button:disabled {opacity:.45;cursor:default}
      .distance-measurement output {display:block;white-space:pre-line;padding:6px}
      .distance-measurement input {width:8em}
      .distance-measurement [hidden] {display:none!important}
    `;
    document.head.append(style);
    host.canvas.addEventListener("pointerdown", event => {
      if (this.active && event.button === 0) this.press = { x: event.clientX, y: event.clientY };
    }, true);
    host.canvas.addEventListener("pointerup", event => {
      const press = this.press;
      this.press = null;
      if (!this.active || !press || Math.hypot(event.clientX - press.x, event.clientY - press.y) > 4 || this.points.length === 2) return;
      const rect = host.canvas.getBoundingClientRect();
      try {
        const point = host.pick((event.clientX - rect.left) / rect.width, (event.clientY - rect.top) / rect.height);
        if (!point || (this.points.length && point.distanceTo(this.points[0]) < 1e-8)) {
          this.message = "Pick a distinct visible splat surface.";
        } else {
          this.points.push(point.clone());
          this.message = "";
          this.draw();
        }
      } catch {
        this.message = "Scene unavailable. Wait for it to load and try again.";
      }
      this.render();
    }, true);
    window.addEventListener("keydown", event => {
      if (event.key === "Escape" && this.active) this.close();
    });
    this.render();
  }

  private button(label: string, action: () => void): HTMLButtonElement {
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = label;
    button.onclick = action;
    return button;
  }

  private distance(): number | null {
    return this.points.length === 2 ? this.points[0].distanceTo(this.points[1]) : null;
  }

  private start(mode: Mode): void {
    this.mode = mode;
    this.points = [];
    this.message = "";
    this.input.value = "";
    this.draw();
    this.render();
  }

  private close(): void {
    this.active = false;
    this.press = null;
    this.start("measure");
  }

  clearWorld(): void {
    this.scale = this.check = null;
    this.close();
  }

  private draw(): void {
    this.overlay.replaceChildren();
  }

  private projectOverlay(host: DistanceHost): void {
    const rect = host.canvas.getBoundingClientRect();
    Object.assign(this.overlay.style, {
      left: `${rect.left}px`, top: `${rect.top}px`,
      width: `${rect.width}px`, height: `${rect.height}px`,
    });
    this.overlay.setAttribute("viewBox", `0 0 ${rect.width} ${rect.height}`);
    host.camera.updateWorldMatrix(true, false);
    const points = this.points.map(point => {
      const projected = point.clone().project(host.camera);
      return projected.z < -1 || projected.z > 1 ? null : {
        x: (projected.x + 1) * rect.width / 2,
        y: (1 - projected.y) * rect.height / 2,
      };
    });
    const ns = "http://www.w3.org/2000/svg";
    const elements: SVGElement[] = [];
    if (points.length === 2 && points[0] && points[1]) {
      for (const [color, width] of [["#10202c", "6"], ["#50e2ff", "3"]]) {
        const line = document.createElementNS(ns, "line");
        for (const [key, value] of Object.entries({
          x1: points[0].x, y1: points[0].y, x2: points[1].x, y2: points[1].y,
          stroke: color, "stroke-width": width,
        })) line.setAttribute(key, String(value));
        elements.push(line);
      }
    }
    points.forEach((point, index) => {
      if (!point) return;
      const circle = document.createElementNS(ns, "circle");
      for (const [key, value] of Object.entries({
        cx: point.x, cy: point.y, r: 7, fill: "#50e2ff", stroke: "#10202c", "stroke-width": 3,
      })) circle.setAttribute(key, String(value));
      elements.push(circle);
      const label = document.createElementNS(ns, "text");
      label.setAttribute("x", String(point.x + 12));
      label.setAttribute("y", String(point.y - 10));
      label.setAttribute("fill", "white");
      label.setAttribute("stroke", "#10202c");
      label.setAttribute("stroke-width", "3");
      label.setAttribute("paint-order", "stroke");
      label.setAttribute("font-size", "14");
      label.textContent = String(index + 1);
      elements.push(label);
    });
    this.overlay.replaceChildren(...elements);
  }

  private render(): void {
    this.toggle.textContent = this.active ? "Close measurement" : "Measure distance";
    this.toggle.setAttribute("aria-pressed", String(this.active));
    this.form.hidden = !this.active || this.mode === "measure" || this.points.length !== 2;
    for (const [mode, button] of this.buttons) {
      button.hidden = !this.active;
      button.disabled = mode === "check" && !this.scale;
      button.setAttribute("aria-pressed", String(mode === this.mode));
    }
    this.panel.querySelector<HTMLButtonElement>("[data-clear-scale]")!.hidden = !this.active || !this.scale;
    this.status.hidden = !this.active;
    this.form.previousElementSibling?.setAttribute("aria-live", "polite");
    const distance = this.distance();
    const factor = this.scale ? this.scale.length / this.scale.distance : null;
    const format = (n: number) => n.toLocaleString(undefined, { maximumSignificantDigits: 5 });
    const result = distance === null ? `Pick point ${this.points.length + 1} on the splat.`
      : this.mode === "measure" && factor !== null ? `Estimated distance ${format(distance * factor)} mm`
      : `Picked distance ${format(distance)} scene units`;
    const checkError = this.check && factor !== null ? this.check.distance * factor - this.check.length : null;
    this.status.textContent = [result, this.message, !this.scale ? "Scale unknown" :
      checkError === null ? "Scale set · Check pending" :
      `Scale check difference ${checkError >= 0 ? "+" : ""}${format(checkError)} mm (splat − site)`].filter(Boolean).join("\n");
  }
}
