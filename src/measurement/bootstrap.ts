import type { SplatViewer } from "../script.ts";
import { makeWallDetector } from "./requestWallRegion.ts";
import { SurfaceMeasurement } from "./SurfaceMeasurement.ts";
import "./surfaceMeasurement.css";

export function installSurfaceMeasurement(viewer: SplatViewer, annotateEndpoint: string, bypassTunnelReminder: boolean): void {
  if (!import.meta.env.DEV) throw new Error("Surface Measurement is development-only");
  const detectWall = makeWallDetector(annotateEndpoint, bypassTunnelReminder);
  viewer.installSurfaceMeasurement((host) => new SurfaceMeasurement(host, detectWall));
}
