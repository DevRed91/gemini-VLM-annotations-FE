import { decodeRle } from "../segmentation/maskAnalysis.ts";
import type { DecodedMask, PeerViewObservation, ViewObservation } from "../segmentation/multiViewGaussianLifter.ts";
import type { ViewSnapshot } from "../viewer/ViewSnapshot.ts";
import type { MultiViewObservation, SelectedMultiViewObject } from "./multiViewDetection.ts";
import type { PresentationCapture } from "./presentationCaptures.ts";

/** Decode a parsed mask only when it aligns pixel-for-pixel with the frozen capture. */
export function resolveObservationMask(observation: MultiViewObservation | null, snapshot: ViewSnapshot): DecodedMask | null {
  const mask = observation?.mask;
  if (!observation?.visible || !mask || mask.width !== snapshot.image.width || mask.height !== snapshot.image.height) return null;
  return { width: mask.width, height: mask.height, data: decodeRle(mask) };
}

function buildLifterView(observations: readonly MultiViewObservation[], capture: PresentationCapture): ViewObservation {
  const observation = observations.find((entry) => entry.view === capture.slot) ?? null;
  const box = observation?.visible ? observation.box : null;
  const mask = resolveObservationMask(observation, capture.snapshot);
  return {
    view: capture.slot,
    snapshot: capture.snapshot,
    visible: Boolean(box),
    ...(box ? { bboxNormalized: [box.yMin, box.xMin, box.yMax, box.xMax] as const } : {}),
    ...(mask ? { mask } : {}),
  };
}

/** Convert the confirmed Gemini observations into frozen-camera inputs for the lifter. */
export function buildLifterViewsFromSelection(selected: SelectedMultiViewObject): ViewObservation[] {
  return selected.captures.map((capture) => buildLifterView(selected.observations, capture));
}

/** Map sibling detections through the exact snapshots retained by the selection. */
export function buildPeerLifterViewsFromSelection(selected: SelectedMultiViewObject): PeerViewObservation[] {
  return selected.peerDetections.flatMap((peer) => selected.captures.map((capture) => ({
    objectId: peer.id,
    ...buildLifterView(peer.observations, capture),
  })));
}
