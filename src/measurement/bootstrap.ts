import type { SplatViewer } from "../script.ts";
import { SurfaceMeasurement } from "./SurfaceMeasurement.ts";
import "./surfaceMeasurement.css";

export function installSurfaceMeasurement(viewer: SplatViewer): void {
  if (!import.meta.env.DEV) throw new Error("Surface Measurement is development-only");
  viewer.installSurfaceMeasurement((host) => new SurfaceMeasurement(host));
}
