import * as THREE from "three";
import type { OBB } from "../utils/obb";

export interface VisualSelectionQaReport {
  annotationId: string;
  model: string;
  latencyMs: number;
  target_visible: boolean;
  leakage_detected: boolean;
  leaked_into_objects: string[];
  missing_target_parts: boolean;
  missing_details: string;
  obb_misaligned: boolean;
  needs_additional_viewpoint: boolean;
  confidence: "high" | "medium" | "low";
  evidence_summary: string;
}

/** Crop the rendered canvas using the projected box corners and 20 percent padding. */
export function cropSelection(canvas: HTMLCanvasElement, camera: THREE.Camera, obb: OBB): string | undefined {
  const points: THREE.Vector3[] = [];
  for (const x of [-0.5, 0.5]) for (const y of [-0.5, 0.5]) for (const z of [-0.5, 0.5]) {
    const p = new THREE.Vector3(x, y, z).multiply(obb.size).applyQuaternion(obb.quaternion).add(obb.position);
    const view = p.clone().applyMatrix4(camera.matrixWorldInverse);
    if (view.z >= 0) return undefined;
    points.push(p.project(camera));
  }
  const xs = points.map(p => (p.x + 1) * canvas.width / 2);
  const ys = points.map(p => (1 - p.y) * canvas.height / 2);
  const left = Math.min(...xs), right = Math.max(...xs), top = Math.min(...ys), bottom = Math.max(...ys);
  const x = Math.max(0, Math.floor(left - (right - left) * 0.2));
  const y = Math.max(0, Math.floor(top - (bottom - top) * 0.2));
  const w = Math.min(canvas.width, Math.ceil(right + (right - left) * 0.2)) - x;
  const h = Math.min(canvas.height, Math.ceil(bottom + (bottom - top) * 0.2)) - y;
  if (w <= 0 || h <= 0) return undefined;
  const crop = document.createElement("canvas");
  crop.width = w; crop.height = h;
  const ctx = crop.getContext("2d");
  if (!ctx) return undefined;
  ctx.drawImage(canvas, x, y, w, h, 0, 0, w, h);
  return crop.toDataURL("image/png");
}

export async function requestVisualQa(base: string, payload: {
  annotationId: string; targetLabel: string; highlightColor: string;
  selectedRenderBase64: string; croppedSelectedRenderBase64?: string;
}, bypass = false): Promise<VisualSelectionQaReport> {
  const root = base.replace(/\/+$/, "").replace(/\/annotate$/, "");
  const endpoint = root.endsWith("/api") ? root + "/qa/visual-selection" : root + "/api/qa/visual-selection";
  const response = await fetch(endpoint, { method: "POST",
    headers: { "Content-Type": "application/json", ...(bypass ? { "bypass-tunnel-reminder": "true" } : {}) },
    body: JSON.stringify(payload), signal: AbortSignal.timeout(125000) });
  if (!response.ok) throw new Error("Visual QA unavailable (" + response.status + ")");
  return await response.json() as VisualSelectionQaReport;
}
