import * as THREE from "three";
import type { SplatMesh } from "@sparkjsdev/spark";

import { generateSnapshotRay, type SnapshotVector3, type ViewSnapshot } from "../viewer/ViewSnapshot.ts";
import type { LiveWorldState } from "../viewer/SnapshotBinding.ts";
import { assertNonLodSplat } from "../utils/gaussianIndexSupport.ts";
import { fitOBB, type OBBFitResult } from "../utils/obbFit.ts";
import { assertCaptureCurrent, createSplatCaster, type CastFn } from "./geometry.ts";

export type LiftView = "front" | "side" | "top";

/** Decoded binary foreground mask: row-major, one byte per pixel, 1 = foreground (see `decodeRle`). */
export interface DecodedMask {
  readonly width: number;
  readonly height: number;
  readonly data: Uint8Array;
}

export interface ViewObservation {
  readonly view: LiftView;
  /** Frozen capture this observation was made in. Validated against the live world before use. */
  readonly snapshot: ViewSnapshot;
  /** False when the product was not verified visible in this view; the view is skipped entirely. */
  readonly visible: boolean;
  readonly mask?: DecodedMask | null;
  /** Gemini-convention [ymin, xmin, ymax, xmax] fractions; used as a rectangular mask only when no usable mask exists. */
  readonly bboxNormalized?: readonly [number, number, number, number];
}

/** One peer object's observation in one of the same frozen capture views. */
export interface PeerViewObservation extends ViewObservation {
  readonly objectId: string;
}

export interface MultiViewLiftOptions {
  /** Opt-in storage indices to trace. Empty or omitted disables all trace storage. */
  diagnosticSplatIds?: readonly number[] | Uint32Array;
  /** Max mask-constrained probe rays per view (target and each peer). Default 40. Each ray costs ~35 ms on a large splat. */
  raysPerView?: number;
  /** Search-volume padding as a fraction of the largest surface-hit extent. Default 0.15. */
  bboxPaddingRatio?: number;
  /** Inclusive minimum Gaussian opacity for candidacy. Default 0.05. */
  minOpacity?: number;
  /** A Gaussian more than this (scene units, along the view axis) behind the visible surface abstains. Default 0.25. */
  depthToleranceSceneUnits?: number;
  /**
   * Inset each side of a rectangular box mask (target and peers) before Stage A sampling. Default 0.025:
   * a larger inset leaves the rim of a wide flat surface (tabletop corners) without nearby probes.
   */
  boxInsetRatio?: number;
  /** Estimate per-view tolerance from Stage A depth IQR; zero-variance samples use depthToleranceSceneUnits. Default true. */
  useAdaptiveDepthTolerance?: boolean;
  /** Peer must be nearer by more than this scene-unit margin to own a candidate. Default 0. */
  peerOwnershipMargin?: number;
  /** Positive (foreground, unoccluded) votes required. Default 1. */
  minPositiveVotes?: number;
  /**
   * A peer whose mask has IoU >= this with the target's mask in every shared view is treated as a duplicate
   * or parent label ("table" vs "dining table") and ignored. One-sided containment is deliberately not used:
   * a tissue box on a table is fully contained in the table's mask and must stay a competing peer. Default 0.7.
   */
  duplicatePeerIoU?: number;
  /**
   * A view's peers may claim at most this fraction of that view's Stage A target hits; the claims with the
   * weakest depth advantage are returned to the target. 1 disables the cap. Default 0.85.
   */
  maxPeerHitConsumptionRatio?: number;
  /**
   * Nearest-sample surface lookups ignore samples farther than this many mean sample spacings in UV
   * (spacing = sqrt(mask area / raysPerView)), so sparse rays cannot match across gaps. Default 5, wide
   * enough that the outer rim of a box-masked surface still resolves a local surface depth.
   */
  uvLookupSpacingFactor?: number;
  /**
   * Fit the upright OBB to the densest horizontal layer only. Off by default: it collapses multi-part
   * objects (sofa seat + backrest, shelving) to a slab. Default false.
   */
  dominantLayer?: boolean;
  /**
   * Stage B selection rule. `"unanimous"` (default): any background vote vetoes and peers win on a strict
   * majority of votes. `"scored"`: opacity/depth-weighted soft evidence (`scoreCandidate`) decides, so one
   * grazing view cannot veto a Gaussian that the other views see strongly. Shadow counters are reported in both modes.
   */
  consensus?: "unanimous" | "scored";
  /**
   * After Stage B, admit unclaimed all-abstain candidates (hidden behind the visible shell in every view) that sit
   * within a few primitive radii of an accepted seed and inside the seeds' AABB. Default true.
   */
  expandInterior?: boolean;
  /** Background-score prior for the `"scored"` rule: faint Gaussians must out-score it. Default 0.05. */
  scoredBackgroundPrior?: number;
}

export interface MultiViewLiftInput {
  readonly splat: SplatMesh;
  /** Current world generation of the viewer; snapshots from any other generation are excluded. */
  readonly worldGeneration: number;
  readonly views: readonly ViewObservation[];
  /** Sibling detections from the same Gemini response, mapped to the same captures. */
  readonly peerObjects?: readonly PeerViewObservation[];
  readonly options?: MultiViewLiftOptions;
  /** Override the splat raycaster (tests). Defaults to `createSplatCaster(splat)`. */
  readonly cast?: CastFn;
}

export interface ExcludedView {
  readonly view: LiftView;
  readonly reason: string;
}

export interface MultiViewLiftDiagnostics {
  /** Present only when diagnosticSplatIds contains at least one valid requested ID. */
  readonly splatTraces?: SplatDiagnosticTrace[];
  /** Requested IDs rejected as malformed before scanning. */
  readonly invalidDiagnosticSplatIds?: readonly number[];
  /** Views that took part in Stage B voting. */
  readonly viewsUsed: readonly LiftView[];
  readonly excludedViews: readonly ExcludedView[];
  /** Raw splat hits per view from Stage A (before outlier filtering). */
  readonly sparseHitsPerView: Readonly<Partial<Record<LiftView, number>>>;
  /** Views whose foreground came from `bboxNormalized` instead of a SAM mask. */
  readonly bboxFallbackViews: readonly LiftView[];
  readonly outlierHitsRemoved: number;
  readonly surfacePointCount: number;
  readonly searchVolume: { readonly min: SnapshotVector3; readonly max: SnapshotVector3 } | null;
  /** Splats scanned in Stage A. */
  readonly scannedCount: number;
  /** Gaussians inside the padded AABB with opacity >= minOpacity. */
  readonly candidateCount: number;
  readonly acceptedCount: number;
  /** Candidates with at least one unoccluded view that placed them on background. */
  readonly rejectedBackgroundCount: number;
  /** Candidate centers owned by a nearer/closer peer object's surface. */
  readonly rejectedPeerCount: number;
  /** Candidate primitives above the robust scene-relative scale fence (upper-slab primitives are exempt). */
  readonly rejectedScaleCount: number;
  /** Wide flat primitives at the bottom of the search box, below a distinct upper support slab (floor under a table). */
  readonly rejectedFloorCount: number;
  /** Thin horizontal primitives on the upper support slab spared from the scale fence that it would otherwise have rejected. */
  readonly slabScaleExemptCount: number;
  /** Estimated upper horizontal support plane (75th-percentile Stage A hit Y), or null with no hits. */
  readonly upperSurfaceY: number | null;
  /** Lowest Stage A inlier hit Y, or null with no hits. */
  readonly minHitY: number | null;
  /** Target Stage A hits removed because a peer surface was nearer or co-surface in the same view. */
  readonly peerSurfaceHitsRemoved: number;
  /** Peer views skipped for invisibility, stale snapshots, or unusable masks. */
  readonly excludedPeerViews: number;
  /** Peer object ids ignored as duplicate/parent labels of the target (mask IoU >= duplicatePeerIoU in every shared view). */
  readonly duplicatePeerIds: readonly string[];
  /** Peer object ids skipped because they enclose the target (>= 0.8 of its pixels in every shared view, >= 2.5x its area): a sofa around a pillow. */
  readonly containerPeerIds: readonly string[];
  /** Gaussians admitted by the local 3D interior/back-shell expansion after Stage B (hidden behind the visible shell in every view). */
  readonly expandedCount: number;
  /** Gaussians recovered because a peer's box/surface claimed them although their colour clearly matches the target's seeds. */
  readonly colorRescuedCount: number;
  /** Views where the peer-consumption cap returned some peer-claimed hits to the target. */
  readonly peerOwnershipCappedViews: readonly LiftView[];
  /** Effective per-view Stage B depth thresholds (scene units). */
  readonly depthToleranceByView: Readonly<Partial<Record<LiftView, number>>>;
  /** Candidates (not already background-rejected) that ended below minPositiveVotes. */
  readonly rejectedInsufficientVotesCount: number;
  /** Candidates for which at least one view abstained because the Gaussian lies behind a target or peer surface. */
  readonly abstainedOccludedCount: number;
  /** Candidates the soft `scoreCandidate` accepts (diagnostic under `consensus: "unanimous"`, the selection under `"scored"`). */
  readonly shadowScoredAcceptedCount: number;
  /** Shadow only: candidates unanimous rejected for background/insufficient votes that the scorer would accept. */
  readonly shadowWouldRescueCount: number;
  /** Shadow only: candidates unanimous accepted that the scorer would reject. */
  readonly shadowWouldRejectCount: number;
  readonly durationMs: number;
}

export type SplatMembershipSource = "stageB" | "colourRescue" | "expandInterior" | "rejected";
export type StageBRejectionBucket = "accepted" | "peer" | "background" | "insufficient";
export interface SplatDiagnosticTrace {
  readonly splatId: number;
  foundInSource: boolean;
  /** False when the lifting pipeline exited before its source scan could establish presence. */
  sourceScanPerformed: boolean;
  preStageB?: {
    opacity: number | null;
    passedMinOpacity: boolean | null;
    inSearchVolume: boolean | null;
    reachedStageB: boolean;
    stageAGate: "passed" | "rejected-invalid-geometry" | "rejected-opacity" | "rejected-aabb" | "rejected-scale" | "rejected-floor" | "rejected-other";
  };
  stageB?: {
    views: readonly { view: LiftView; status: CandidateVoteStatus; maskCoverage: number | null; targetDepthResidual: number | null; peerDepthResidual: number | null; depthTolerance: number | null }[];
    scoreTarget: number | null;
    scoreBackground: number | null;
    scorePeerMax: number | null;
    maxScorePeerId: string | null;
    rejectingPeerIds: string[];
    peerComparisons: readonly { peerId: string; peerScore: number; sharedViewTargetScore: number; rejected: boolean }[];
    rejectionBucket: StageBRejectionBucket;
  };
  recovery?: {
    colourRescue?: { evaluated: boolean; accepted: boolean };
    expandInterior?: { evaluated: boolean; accepted: boolean };
  };
  membershipSource: SplatMembershipSource;
  finalMember: boolean;
}

export interface MultiViewLiftResult {
  /** Ascending, unique storage indices into the non-LOD splat. */
  readonly indices: Uint32Array;
  /** OBB fitted to the fused visible-surface hits (hidden back sides are not sampled), or null with no hits. */
  readonly obb: OBBFitResult | null;
  /** Inlier surface hits used to fit `obb`; retained for a point-only annotation fallback. */
  readonly surfacePoints: readonly SnapshotVector3[];
  readonly diagnostics: MultiViewLiftDiagnostics;
}

interface ResolvedOptions {
  raysPerView: number;
  bboxPaddingRatio: number;
  minOpacity: number;
  depthToleranceSceneUnits: number;
  boxInsetRatio: number;
  useAdaptiveDepthTolerance: boolean;
  peerOwnershipMargin: number;
  minPositiveVotes: number;
  duplicatePeerIoU: number;
  maxPeerHitConsumptionRatio: number;
  uvLookupSpacingFactor: number;
  dominantLayer: boolean;
  consensus: "unanimous" | "scored";
  scoredBackgroundPrior: number;
  expandInterior: boolean;
}

function resolveOptions(options: MultiViewLiftOptions = {}): ResolvedOptions {
  const resolved = {
    raysPerView: options.raysPerView ?? 40,
    bboxPaddingRatio: options.bboxPaddingRatio ?? 0.15,
    minOpacity: options.minOpacity ?? 0.05,
    depthToleranceSceneUnits: options.depthToleranceSceneUnits ?? 0.25,
    boxInsetRatio: options.boxInsetRatio ?? 0.025,
    useAdaptiveDepthTolerance: options.useAdaptiveDepthTolerance ?? true,
    peerOwnershipMargin: options.peerOwnershipMargin ?? 0,
    minPositiveVotes: options.minPositiveVotes ?? 1,
    duplicatePeerIoU: options.duplicatePeerIoU ?? 0.7,
    maxPeerHitConsumptionRatio: options.maxPeerHitConsumptionRatio ?? 0.85,
    uvLookupSpacingFactor: options.uvLookupSpacingFactor ?? 5,
    dominantLayer: options.dominantLayer ?? false,
    consensus: options.consensus ?? "unanimous",
    expandInterior: options.expandInterior ?? true,
    scoredBackgroundPrior: options.scoredBackgroundPrior ?? DEFAULT_SCORED_BACKGROUND_PRIOR,
  };
  if (!Number.isInteger(resolved.raysPerView) || resolved.raysPerView < 1) {
    throw new RangeError("raysPerView must be a positive integer");
  }
  if (!Number.isFinite(resolved.bboxPaddingRatio) || resolved.bboxPaddingRatio < 0) {
    throw new RangeError("bboxPaddingRatio must be a finite, non-negative number");
  }
  if (!Number.isFinite(resolved.minOpacity) || resolved.minOpacity < 0 || resolved.minOpacity > 1) {
    throw new RangeError("minOpacity must be a finite number in [0, 1]");
  }
  if (!Number.isFinite(resolved.depthToleranceSceneUnits) || resolved.depthToleranceSceneUnits < 0) {
    throw new RangeError("depthToleranceSceneUnits must be a finite, non-negative number");
  }
  if (!Number.isFinite(resolved.boxInsetRatio) || resolved.boxInsetRatio < 0 || resolved.boxInsetRatio >= 0.5) {
    throw new RangeError("boxInsetRatio must be finite and in [0, 0.5)");
  }
  if (typeof resolved.useAdaptiveDepthTolerance !== "boolean") {
    throw new TypeError("useAdaptiveDepthTolerance must be a boolean");
  }
  if (!Number.isFinite(resolved.peerOwnershipMargin) || resolved.peerOwnershipMargin < 0) {
    throw new RangeError("peerOwnershipMargin must be finite and non-negative");
  }
  if (!Number.isInteger(resolved.minPositiveVotes) || resolved.minPositiveVotes < 1) {
    throw new RangeError("minPositiveVotes must be a positive integer");
  }
  if (!Number.isFinite(resolved.duplicatePeerIoU) || resolved.duplicatePeerIoU <= 0 || resolved.duplicatePeerIoU > 1) {
    throw new RangeError("duplicatePeerIoU must be finite and in (0, 1]");
  }
  if (!Number.isFinite(resolved.maxPeerHitConsumptionRatio) || resolved.maxPeerHitConsumptionRatio < 0 || resolved.maxPeerHitConsumptionRatio > 1) {
    throw new RangeError("maxPeerHitConsumptionRatio must be finite and in [0, 1]");
  }
  if (!Number.isFinite(resolved.uvLookupSpacingFactor) || resolved.uvLookupSpacingFactor <= 0) {
    throw new RangeError("uvLookupSpacingFactor must be finite and positive");
  }
  if (typeof resolved.dominantLayer !== "boolean") throw new TypeError("dominantLayer must be a boolean");
  if (resolved.consensus !== "unanimous" && resolved.consensus !== "scored") {
    throw new TypeError('consensus must be "unanimous" or "scored"');
  }
  if (!Number.isFinite(resolved.scoredBackgroundPrior) || resolved.scoredBackgroundPrior < 0) {
    throw new RangeError("scoredBackgroundPrior must be finite and non-negative");
  }
  return resolved;
}

// ------------------------------------------------------------------- masks

const BBOX_MASK_RESOLUTION = 128;

function validateMask(mask: DecodedMask): void {
  if (
    !Number.isInteger(mask.width) || !Number.isInteger(mask.height) ||
    mask.width <= 0 || mask.height <= 0 ||
    !mask.data || mask.data.length !== mask.width * mask.height
  ) {
    throw new RangeError("mask data length must equal width * height");
  }
}

function hasForeground(mask: DecodedMask): boolean {
  for (let i = 0; i < mask.data.length; i++) if (mask.data[i]) return true;
  return false;
}

/** Rectangular stand-in mask from a Gemini-convention box. Coarse; only used when no SAM mask exists. */
function maskFromBox(box: readonly number[], insetRatio = 0): DecodedMask {
  if (box.length !== 4 || !box.every((v) => Number.isFinite(v) && v >= 0 && v <= 1) || !(box[0] < box[2]) || !(box[1] < box[3])) {
    throw new RangeError("bboxNormalized must be [ymin, xmin, ymax, xmax] fractions with min < max");
  }
  const n = BBOX_MASK_RESOLUTION;
  const data = new Uint8Array(n * n);
  const [rawYMin, rawXMin, rawYMax, rawXMax] = box;
  const insetX = (rawXMax - rawXMin) * insetRatio;
  const insetY = (rawYMax - rawYMin) * insetRatio;
  const ymin = rawYMin + insetY;
  const xmin = rawXMin + insetX;
  const ymax = rawYMax - insetY;
  const xmax = rawXMax - insetX;
  for (let y = 0; y < n; y++) {
    const v = (y + 0.5) / n;
    if (v < ymin || v > ymax) continue;
    for (let x = 0; x < n; x++) {
      const u = (x + 0.5) / n;
      if (u >= xmin && u <= xmax) data[y * n + x] = 1;
    }
  }
  return { width: n, height: n, data };
}

/** Is the normalized top-left point (u, v) on a foreground pixel? */
function maskAt(mask: DecodedMask, u: number, v: number): boolean {
  const x = Math.min(mask.width - 1, Math.floor(u * mask.width));
  const y = Math.min(mask.height - 1, Math.floor(v * mask.height));
  return mask.data[y * mask.width + x] === 1;
}

/** Chessboard distance to the nearest background pixel (image border counts as background). */
function interiorDistance(mask: DecodedMask): Uint16Array {
  const { width: w, height: h, data } = mask;
  const dist = new Uint16Array(w * h);
  const at = (x: number, y: number) => (x < 0 || y < 0 || x >= w || y >= h ? 0 : dist[y * w + x]);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (!data[y * w + x]) continue;
      dist[y * w + x] = 1 + Math.min(at(x - 1, y), at(x, y - 1), at(x - 1, y - 1), at(x + 1, y - 1));
    }
  }
  for (let y = h - 1; y >= 0; y--) {
    for (let x = w - 1; x >= 0; x--) {
      const i = y * w + x;
      if (!data[i]) continue;
      dist[i] = Math.min(dist[i], 1 + Math.min(at(x + 1, y), at(x, y + 1), at(x + 1, y + 1), at(x - 1, y + 1)));
    }
  }
  return dist;
}

const INTERIOR_FRACTION = 0.2;
const MAX_SAMPLING_POOL = 20000;

/**
 * Deterministic foreground samples that cover the mask's extent while staying
 * off its boundary: the pool is every pixel at least 20% of the mask's
 * inscribed radius from the edge (edge pixels are where SAM noise and
 * background grazing live), then farthest-point sampling spreads `count`
 * probes across the pool, starting from its deepest pixel. Spreading matters:
 * the probes' 3D hits define the search volume, so probes bunched in the
 * middle would shrink it inside the object.
 */
export function sampleMaskInterior(mask: DecodedMask, count: number): Array<{ u: number; v: number }> {
  validateMask(mask);
  const dist = interiorDistance(mask);
  let maxDist = 0;
  let deepest = -1;
  for (let i = 0; i < dist.length; i++) {
    if (dist[i] > maxDist) {
      maxDist = dist[i];
      deepest = i;
    }
  }
  if (deepest < 0) return [];

  const pick = (minDist: number): number[] => {
    const out: number[] = [];
    for (let i = 0; i < dist.length; i++) if (dist[i] >= minDist) out.push(i);
    return out;
  };
  let pool = pick(Math.max(1, Math.ceil(maxDist * INTERIOR_FRACTION)));
  if (pool.length < count) pool = pick(1);
  if (pool.length > MAX_SAMPLING_POOL) {
    const stride = pool.length / MAX_SAMPLING_POOL;
    pool = Array.from({ length: MAX_SAMPLING_POOL }, (_, k) => pool[Math.floor(k * stride)]);
    if (!pool.includes(deepest)) pool.push(deepest);
  }

  const px = (i: number) => i % mask.width;
  const py = (i: number) => Math.floor(i / mask.width);
  let chosen: number[];
  if (pool.length <= count) {
    chosen = pool;
  } else {
    chosen = [deepest];
    const gap = new Float64Array(pool.length).fill(Infinity);
    while (chosen.length < count) {
      const last = chosen[chosen.length - 1];
      let bestK = 0;
      let bestGap = -1;
      for (let k = 0; k < pool.length; k++) {
        const d = (px(pool[k]) - px(last)) ** 2 + (py(pool[k]) - py(last)) ** 2;
        if (d < gap[k]) gap[k] = d;
        if (gap[k] > bestGap) {
          bestGap = gap[k];
          bestK = k;
        }
      }
      chosen.push(pool[bestK]);
    }
  }
  return chosen.map((i) => ({ u: (px(i) + 0.5) / mask.width, v: (py(i) + 0.5) / mask.height }));
}

// ------------------------------------------------------------------ helpers

const median = (values: number[]): number => {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
};

/** Drop hits far from the component-wise median (median + 4 robust sigma, never tighter than 1.5x median spread). */
function inlierMask(points: readonly SnapshotVector3[]): boolean[] {
  if (points.length < 4) return points.map(() => true);
  const c = {
    x: median(points.map((p) => p.x)),
    y: median(points.map((p) => p.y)),
    z: median(points.map((p) => p.z)),
  };
  const d = points.map((p) => Math.hypot(p.x - c.x, p.y - c.y, p.z - c.z));
  const med = median(d);
  const mad = median(d.map((x) => Math.abs(x - med)));
  const limit = Math.max(med + 4 * Math.max(1.4826 * mad, 1e-6), 1.5 * med);
  return d.map((x) => x <= limit);
}

interface DepthSample {
  readonly u: number;
  readonly v: number;
  /** Depth along the capture camera's viewing axis, scene units. */
  readonly depth: number;
  readonly point: SnapshotVector3;
}

/** Column-major 4x4 (THREE / snapshot layout) applied to a point; returns [x, y, z, w]. */
function apply(m: readonly number[], x: number, y: number, z: number): [number, number, number, number] {
  return [
    m[0] * x + m[4] * y + m[8] * z + m[12],
    m[1] * x + m[5] * y + m[9] * z + m[13],
    m[2] * x + m[6] * y + m[10] * z + m[14],
    m[3] * x + m[7] * y + m[11] * z + m[15],
  ];
}

interface ViewState {
  readonly view: LiftView;
  readonly snapshot: ViewSnapshot;
  readonly mask: DecodedMask;
  readonly viewportClipped: boolean;
  samples: DepthSample[];
  rawHits: number;
  /** Mean UV spacing of this view's successful Stage A hits: sqrt(mask area / hits). Set after sampling. */
  spacing: number;
  /** Max UV distance for nearest-sample surface lookups (see `uvLookupSpacingFactor`). Set after sampling. */
  lookupRadius: number;
  depthTolerance: number;
  /** Foreground area as a fraction of the image. */
  readonly areaFraction: number;
  /** Stage A hits that ended up claimed by a peer (after the consumption cap). */
  peerOwnedRemoved: number;
}

interface PeerState extends ViewState {
  readonly objectId: string;
}

interface GaussianCandidate {
  readonly index: number;
  readonly center: SnapshotVector3;
  readonly covarianceWorld: readonly number[];
  /** Longest transformed one-sigma axis, in world units. */
  readonly maxScale: number;
  /** One-sigma extent along world +Y. */
  readonly verticalScale: number;
  /** Largest one-sigma extent within the world XZ plane. */
  readonly horizontalScale: number;
  /** Splat opacity as reported by the scan (already >= minOpacity). */
  readonly opacity: number;
  /** DC colour (linear sh0 as Spark decodes it) when the scan provides one. */
  readonly color: readonly [number, number, number] | null;
}

export type CandidateVoteStatus = "positive" | "background" | "peer" | "abstain";

/** One view's judgement of one Gaussian candidate. */
export interface CandidateViewVote {
  /** View that cast this vote (used to compare against a peer over its shared views). */
  readonly view?: LiftView;
  readonly status: CandidateVoteStatus;
  /** Target-mask coverage under the Gaussian's footprint in this view (0 when not evaluated). */
  readonly maskCoverage: number;
  /** Candidate depth minus the local visible-surface depth that decided this vote (0 when unknown). */
  readonly depthResidual: number;
  /** Depth tolerance in force for this view (scene units). */
  readonly depthTolerance: number;
  /** For `peer` votes: every peer that owned the candidate in this view, with its mask coverage. */
  readonly peerCoverages?: readonly { readonly objectId: string; readonly coverage: number }[];
  /** Diagnostic-only provenance, set only for inspected candidates; never read by scoring. null = not evaluated. */
  readonly diagnosticEvidence?: {
    readonly coverageEvaluated: boolean;
    readonly targetResidual: number | null;
    readonly peerResidual: number | null;
  };
}

export interface CandidateVotes {
  readonly opacity: number;
  readonly views: readonly CandidateViewVote[];
}

export interface CandidateDecisionOptions {
  readonly minPositiveVotes: number;
}

export interface CandidateDecision {
  readonly outcome: "accept" | "peer" | "background" | "insufficient";
  readonly positive: number;
  readonly penalties: number;
  readonly peerVotes: number;
}

/**
 * Unanimous Stage B acceptance. Peer ownership wins on a strict majority of
 * the votes cast; otherwise any background vote vetoes; otherwise the
 * candidate needs `minPositiveVotes` positive views. Abstentions are ignored.
 */
export function decideCandidate(votes: CandidateVotes, options: CandidateDecisionOptions): CandidateDecision {
  let positive = 0;
  let penalties = 0;
  let peerVotes = 0;
  for (const view of votes.views) {
    if (view.status === "positive") positive++;
    else if (view.status === "background") penalties++;
    else if (view.status === "peer") peerVotes++;
  }
  let outcome: CandidateDecision["outcome"];
  if (peerVotes > positive) outcome = "peer";
  else if (penalties > 0) outcome = "background";
  else if (positive < options.minPositiveVotes) outcome = "insufficient";
  else outcome = "accept";
  return { outcome, positive, penalties, peerVotes };
}

export interface CandidateScore {
  readonly scoreTarget: number;
  readonly scoreBackground: number;
  readonly scorePeerMax: number;
  readonly maxScorePeerId: string | null;
  readonly rejectingPeerIds: readonly string[];
  readonly peerComparisons: readonly { peerId: string; peerScore: number; sharedViewTargetScore: number; rejected: boolean }[];
  readonly accept: boolean;
}

const NO_PEER_COMPARISONS: readonly { peerId: string; peerScore: number; sharedViewTargetScore: number; rejected: boolean }[] = [];

const DEFAULT_SCORED_BACKGROUND_PRIOR = 0.05;

/**
 * Soft scorer: opacity- and depth-residual-weighted evidence summed over unoccluded views.
 * - positive view: `w * maskCoverage` supports the target. The uncovered remainder is NOT counted
 *   against it (a Gaussian grazing a mask edge is not background evidence).
 * - background view: `w * (1 - maskCoverage)` counts against the target.
 * - peer view: each owning peer accumulates `w * coverage`; the target earns nothing.
 * `scoreBackground` starts at `scoredBackgroundPrior`, which breaks opacity scale invariance: a faint
 * Gaussian with weak coverage cannot cancel its own score against itself and must clear the prior.
 * Accepts when `scoreTarget > scoreBackground && scoreTarget >= scorePeerMax`.
 */
export function scoreCandidate(
  votes: CandidateVotes,
  options: {
    readonly scoredBackgroundPrior?: number;
    /**
     * Views each peer was detected in. When given, a peer is compared against the target over those
     * shared views only (target evidence from views the peer never observed, e.g. a Top view that a
     * tabletop occludes, cannot outvote it). `scoreTarget > scoreBackground` stays on the full sum.
     */
    readonly peerViews?: ReadonlyMap<string, ReadonlySet<LiftView>>;
    /** Enables per-peer comparison records only for an explicitly inspected candidate. */
    readonly collectPeerComparisons?: boolean;
  } = {},
): CandidateScore {
  let scoreTarget = 0;
  let scoreBackground = options.scoredBackgroundPrior ?? DEFAULT_SCORED_BACKGROUND_PRIOR;
  const peerSums = new Map<string, number>();
  const targetByView: Array<{ view: LiftView | undefined; value: number }> = [];
  for (const view of votes.views) {
    if (view.status === "abstain") continue;
    const weight = votes.opacity * Math.exp(-Math.max(0, view.depthResidual) / Math.max(view.depthTolerance, 1e-4));
    if (view.status === "positive") {
      const value = weight * view.maskCoverage;
      scoreTarget += value;
      targetByView.push({ view: view.view, value });
    } else if (view.status === "background") {
      scoreBackground += weight * (1 - view.maskCoverage);
    } else {
      // Peer-owned view: evidence belongs to the owning peer(s) only; the target earns nothing here.
      for (const peer of view.peerCoverages ?? []) {
        peerSums.set(peer.objectId, (peerSums.get(peer.objectId) ?? 0) + weight * peer.coverage);
      }
    }
  }
  let scorePeerMax = 0;
  let maxScorePeerId: string | null = null;
  const rejectingPeerIds: string[] = [];
  const peerComparisons = options.collectPeerComparisons
    ? [] as Array<{ peerId: string; peerScore: number; sharedViewTargetScore: number; rejected: boolean }>
    : null;
  let peerWins = false;
  for (const [objectId, sum] of peerSums) {
    if (sum > scorePeerMax) { scorePeerMax = sum; maxScorePeerId = objectId; }
    const shared = options.peerViews?.get(objectId);
    const targetShared = shared
      ? targetByView.reduce((acc, entry) => (entry.view !== undefined && shared.has(entry.view) ? acc + entry.value : acc), 0)
      : scoreTarget;
    const rejected = sum > targetShared;
    peerComparisons?.push({ peerId: objectId, peerScore: sum, sharedViewTargetScore: targetShared, rejected });
    if (rejected) { peerWins = true; rejectingPeerIds.push(objectId); }
  }
  return {
    scoreTarget,
    scoreBackground,
    scorePeerMax,
    maxScorePeerId,
    rejectingPeerIds,
    peerComparisons: peerComparisons ?? NO_PEER_COMPARISONS,
    accept: scoreTarget > scoreBackground && !peerWins,
  };
}

function quantile(values: readonly number[], q: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.floor(q * sorted.length)))];
}

/**
 * Per-view Stage B depth tolerance, scene units:
 *   max(sceneNoiseFloor, 0.5 * IQR + localGradientAllowance)
 * - IQR is the spread of Stage A hit depths. A sloped surface (tabletop seen from
 *   a low angle) legitimately spans depth, and a nearest-sample surface lookup is
 *   off by a large fraction of that spread, so half the IQR is allowed.
 * - localGradientAllowance = median nearest-neighbour depth slope (depth per UV)
 *   times the probe spacing, capped at the IQR: the extra error a lookup makes
 *   when the nearest probe is a spacing away on a steep surface.
 * - sceneNoiseFloor = max(1e-4, 0.5% of the median depth, 2% of the hit extent):
 *   ray jitter that scales with how far away and how big the scene is. The lifter
 *   additionally floors the result at 2.5x the median candidate primitive size.
 * When the spread is within that floor the hits are effectively flat, which says
 * nothing about primitive thickness, so the configured `fallback` is used.
 */
function adaptiveDepthTolerance(samples: readonly DepthSample[], fallback: number, spacing: number): number {
  const depths = samples.map((sample) => sample.depth);
  const centerDepth = median(depths);
  let extent = 0;
  for (const a of samples) for (const b of samples) extent = Math.max(extent, distance3(a.point, b.point));
  const noiseFloor = Math.max(1e-4, centerDepth * 0.005, extent * 0.02);
  const iqr = quantile(depths, 0.75) - quantile(depths, 0.25);
  if (iqr <= noiseFloor) return fallback;
  const slopes: number[] = [];
  for (const a of samples) {
    let best = Infinity;
    let slope = 0;
    for (const b of samples) {
      if (a === b) continue;
      const d = Math.hypot(a.u - b.u, a.v - b.v);
      if (d > 0 && d < best) {
        best = d;
        slope = Math.abs(a.depth - b.depth) / d;
      }
    }
    if (best < Infinity) slopes.push(slope);
  }
  const gradientAllowance = slopes.length > 0 ? Math.min(iqr, median(slopes) * spacing) : 0;
  return Math.max(noiseFloor, 0.5 * iqr + gradientAllowance);
}

/** Nearest Stage A sample in UV, or null when none lies within `maxUvDistance` (no local surface to judge by). */
function sampleNearest(samples: readonly DepthSample[], u: number, v: number, maxUvDistance: number): DepthSample | null {
  let nearest: DepthSample | null = null;
  let best = maxUvDistance * maxUvDistance;
  for (const sample of samples) {
    const distance = (sample.u - u) ** 2 + (sample.v - v) ** 2;
    if (distance <= best) {
      best = distance;
      nearest = sample;
    }
  }
  return nearest;
}

/**
 * Front-most Stage A sample within `maxUvDistance`, or null. Used for a peer's local surface: its mask
 * also contains background seen through gaps (chair legs, openings), so the UV-nearest hit can be a far
 * background hit; the peer's visible surface is the nearest layer in the neighbourhood.
 */
function sampleFrontMost(samples: readonly DepthSample[], u: number, v: number, maxUvDistance: number): DepthSample | null {
  let front: DepthSample | null = null;
  const limit = maxUvDistance * maxUvDistance;
  for (const sample of samples) {
    if ((sample.u - u) ** 2 + (sample.v - v) ** 2 > limit) continue;
    if (!front || sample.depth < front.depth) front = sample;
  }
  return front;
}

/**
 * Multiples of the median candidate primitive size granted as depth slack (see Stage B tolerance floor).
 * 2.5 rather than ~1 radius: on a surface seen at a grazing angle the nearest-sample lookup is off by
 * several primitive radii along the view axis, and a tighter floor makes those views abstain.
 */
const PRIMITIVE_DEPTH_SLACK = 2.5;

// Support-slab heuristics. All distances are fractions of the largest Stage A hit extent so they track scene scale.
/** Half-thickness of the "on the upper support plane" band. */
const SLAB_TOLERANCE_FRACTION = 0.04;
/** A primitive is flat/horizontal when its vertical sigma is at most this fraction of its horizontal sigma. */
const FLAT_PRIMITIVE_RATIO = 0.35;
/** Slab primitives may be this fraction of the horizontal hit extent wide (the normal fence stops at 0.25 of the extent). */
const SLAB_MAX_HORIZONTAL_SCALE_FRACTION = 0.5;
/** Height above the lowest hit that counts as "the floor band". */
const FLOOR_MARGIN_FRACTION = 0.05;
/** The floor band is only filtered when the upper slab sits at least this many floor margins above the lowest hit. */
const FLOOR_SEPARATION_MARGINS = 3;
/** Flat primitives wider than this fraction of the hit extent are "wide" for floor rejection. */
const FLOOR_WIDE_EXTENT_FRACTION = 0.04;

const OVERLAP_GRID = 64;
/** A peer is a container (not a competitor) when it covers this fraction of the target's pixels in every shared view... */
const CONTAINER_ENCLOSURE_FRACTION = 0.8;
/** ...and is at least this many times the target's area. */
const CONTAINER_MIN_AREA_RATIO = 2.5;
/** Absolute floor (scene units) of the max-axis primitive scale fence so compact objects keep their own body Gaussians. */
const MIN_SCALE_FENCE = 0.15;
/** Each interior-expansion hop reaches at most this many median primitive radii from a frontier centre. */
const EXPANSION_RADIUS_FACTOR = 1.8;
/** Interior expansion is a bounded breadth-first growth of at most this many hops from the accepted seeds. */
const EXPANSION_MAX_HOPS = 4;
/** The support-plane cutoff sits this many median primitive radii below the lowest Stage A surface hit. */
const EXPANSION_FLOOR_SLACK = 0.5;
/** The evidence box (seeds + colour-rescued splats) is grown by this many median primitive radii to bound the expansion. */
const EXPANSION_BOX_SLACK = 0.5;
/** An expansion candidate whose DC colour is farther than this (RGB distance) from the seed it grows from is not admitted. */
const EXPANSION_COLOR_VETO = 0.45;
/**
 * A splat inside a peer's box is not owned/hidden by that peer when its DC colour is closer to the target's accepted
 * seed colours than to the peer's surface colours by more than this RGB margin.
 */
const PEER_COLOR_MARGIN = 0.15;
/** A peer surface hit takes the colour of the nearest splat within this many median primitive radii. */
const PEER_HIT_COLOR_RADIUS_FACTOR = 4;
/** Colour palettes (target seeds, peer hits) are deduplicated on this RGB grid. */
const COLOR_PALETTE_QUANTUM = 0.04;
/** A target seed colour bin must hold at least this share of the coloured seeds to define the palette or grow the expansion. */
const MIN_SEED_PALETTE_SHARE = 0.05;
/** Upper bound on splats retained near peer surface hits for colour lookup. */
const MAX_PEER_PROBES = 250_000;

type Rgb = readonly [number, number, number];

const rgbDistance = (a: Rgb, b: Rgb): number => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);

/** Smallest RGB distance from `color` to any palette entry (Infinity for an empty palette). */
function paletteDistance(color: Rgb, palette: readonly Rgb[]): number {
  let best = Infinity;
  for (const entry of palette) best = Math.min(best, rgbDistance(color, entry));
  return best;
}

const colorBinKey = (color: Rgb): string => color.map((channel) => Math.round(channel / COLOR_PALETTE_QUANTUM)).join(",");

/**
 * Deduplicate colours on a coarse grid so per-candidate palette lookups stay cheap. With `minShare` > 0, bins
 * holding less than that fraction of the colours are dropped (a few padded-mask neighbours that leaked into the
 * seeds must not define what the target looks like).
 */
function quantizePalette(colors: readonly Rgb[], minShare = 0): Rgb[] {
  const bins = new Map<string, { color: Rgb; count: number }>();
  for (const color of colors) {
    const key = colorBinKey(color);
    const bin = bins.get(key);
    if (bin) bin.count++; else bins.set(key, { color, count: 1 });
  }
  return [...bins.values()].filter((bin) => bin.count >= minShare * colors.length).map((bin) => bin.color);
}

/** Inward reach of a tucked-in peer's ownership envelope under the target's overhang, as a fraction of target extent. */
const UNDERHANG_REACH_FRACTION = 0.1;
/** Vertical half-thickness of the under-hang envelope, in slab tolerances; laterally it spans the inward reach (covers sparse Stage A peer-hit spacing). */
const UNDERHANG_ENVELOPE_RADIUS_SLABS = 1.5;
/** Footprint coverage a sub-tabletop boundary splat needs to count as target when below-slab peers exist. */
const UNDERHANG_MIN_COVERAGE = 0.5;

/** Enclosure of `target` by `peer` on the shared grid: fraction of target pixels the peer covers, and the peer/target area ratio. */
function maskEnclosure(target: DecodedMask, peer: DecodedMask): { covered: number; areaRatio: number } {
  let targetCount = 0;
  let peerCount = 0;
  let both = 0;
  for (let y = 0; y < OVERLAP_GRID; y++) {
    const v = (y + 0.5) / OVERLAP_GRID;
    for (let x = 0; x < OVERLAP_GRID; x++) {
      const u = (x + 0.5) / OVERLAP_GRID;
      const inTarget = maskAt(target, u, v);
      const inPeer = maskAt(peer, u, v);
      if (inTarget) targetCount++;
      if (inPeer) peerCount++;
      if (inTarget && inPeer) both++;
    }
  }
  return targetCount === 0
    ? { covered: 0, areaRatio: 0 }
    : { covered: both / targetCount, areaRatio: peerCount / targetCount };
}

/** Foreground IoU of two masks compared on a common normalized grid (resolutions may differ). */
function maskIoU(a: DecodedMask, b: DecodedMask): number {
  let intersection = 0;
  let union = 0;
  for (let y = 0; y < OVERLAP_GRID; y++) {
    const v = (y + 0.5) / OVERLAP_GRID;
    for (let x = 0; x < OVERLAP_GRID; x++) {
      const u = (x + 0.5) / OVERLAP_GRID;
      const inA = maskAt(a, u, v);
      const inB = maskAt(b, u, v);
      if (inA && inB) intersection++;
      if (inA || inB) union++;
    }
  }
  return union === 0 ? 0 : intersection / union;
}

function maskAreaFraction(mask: DecodedMask): number {
  let count = 0;
  for (let i = 0; i < mask.data.length; i++) if (mask.data[i] === 1) count++;
  return count / mask.data.length;
}

function maskTouchesViewport(mask: DecodedMask): boolean {
  const { width, height, data } = mask;
  for (let x = 0; x < width; x++) {
    if (data[x] > 0 || data[(height - 1) * width + x] > 0) return true;
  }
  for (let y = 1; y < height - 1; y++) {
    if (data[y * width] > 0 || data[y * width + width - 1] > 0) return true;
  }
  return false;
}

function makeViewState(observation: ViewObservation, options: ResolvedOptions): ViewState | null {
  const { view, snapshot, bboxNormalized } = observation;
  let mask = observation.mask ?? null;
  let viewportClipped = false;
  if (mask) {
    validateMask(mask);
    viewportClipped = maskTouchesViewport(mask);
    if (!hasForeground(mask)) mask = null;
  }
  if (bboxNormalized) {
    const [yMin, xMin, yMax, xMax] = bboxNormalized;
    viewportClipped ||= xMin <= 1e-3 || yMin <= 1e-3 || xMax >= 1 - 1e-3 || yMax >= 1 - 1e-3;
    mask ??= maskFromBox(bboxNormalized, options.boxInsetRatio);
  }
  if (!mask) return null;
  const areaFraction = maskAreaFraction(mask);
  const spacing = Math.sqrt(areaFraction / options.raysPerView);
  return {
    view,
    snapshot,
    mask,
    viewportClipped,
    samples: [],
    rawHits: 0,
    areaFraction,
    spacing,
    lookupRadius: spacing * options.uvLookupSpacingFactor,
    depthTolerance: options.depthToleranceSceneUnits,
    peerOwnedRemoved: 0,
  };
}

function projectIntoView(state: ViewState, { x, y, z }: SnapshotVector3) {
  const { camera } = state.snapshot;
  const [viewX, viewY, viewZ] = apply(camera.inverseWorldMatrix, x, y, z);
  if (!(viewZ < 0)) return null;
  const clip = apply(camera.projectionMatrix, viewX, viewY, viewZ);
  if (!(clip[3] > 0)) return null;
  const u = 0.5 + (clip[0] / clip[3]) * 0.5;
  const v = 0.5 - (clip[1] / clip[3]) * 0.5;
  return { u, v, depth: -viewZ, clip, outside: u < 0 || u > 1 || v < 0 || v > 1 };
}

/** Real hit density, not probe density: rays that miss the splat leave gaps the lookup must not bridge. */
function finalizeSpacing(state: ViewState, options: ResolvedOptions): void {
  state.spacing = Math.sqrt(state.areaFraction / Math.max(1, state.rawHits));
  state.lookupRadius = state.spacing * options.uvLookupSpacingFactor;
}

function distanceSq3(a: SnapshotVector3, b: SnapshotVector3): number {
  return (a.x - b.x) ** 2 + (a.y - b.y) ** 2 + (a.z - b.z) ** 2;
}

function distance3(a: SnapshotVector3, b: SnapshotVector3): number {
  return Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
}

/** World covariance = L R diag(scale²) Rᵀ Lᵀ (row-major 3x3). */
function gaussianWorldCovariance(
  scales: THREE.Vector3,
  quaternion: THREE.Quaternion,
  world: THREE.Matrix4,
): { covariance: number[]; maxScale: number } {
  const q = quaternion;
  const x = q.x, y = q.y, z = q.z, w = q.w;
  const rotation = [
    1 - 2 * (y * y + z * z), 2 * (x * y - z * w), 2 * (x * z + y * w),
    2 * (x * y + z * w), 1 - 2 * (x * x + z * z), 2 * (y * z - x * w),
    2 * (x * z - y * w), 2 * (y * z + x * w), 1 - 2 * (x * x + y * y),
  ];
  const e = world.elements;
  const linear = [e[0], e[4], e[8], e[1], e[5], e[9], e[2], e[6], e[10]];
  const axes = new Array<number>(9).fill(0);
  for (let r = 0; r < 3; r++) for (let c = 0; c < 3; c++) {
    for (let k = 0; k < 3; k++) axes[r * 3 + c] += linear[r * 3 + k] * rotation[k * 3 + c];
  }
  const size = [Math.abs(scales.x), Math.abs(scales.y), Math.abs(scales.z)];
  const covariance = new Array<number>(9).fill(0);
  let maxScale = 0;
  for (let c = 0; c < 3; c++) {
    let axisLength = 0;
    for (let r = 0; r < 3; r++) axisLength += axes[r * 3 + c] ** 2;
    maxScale = Math.max(maxScale, Math.sqrt(axisLength) * size[c]);
    for (let r = 0; r < 3; r++) for (let k = 0; k < 3; k++) {
      covariance[r * 3 + k] += axes[r * 3 + c] * axes[k * 3 + c] * size[c] ** 2;
    }
  }
  return { covariance, maxScale };
}

/** One-sigma extents of a row-major world covariance along +Y and within the XZ plane. */
function verticalHorizontalSigma(covariance: readonly number[]): { vertical: number; horizontal: number } {
  const xx = covariance[0], xz = covariance[2], zz = covariance[8];
  const mean = (xx + zz) / 2;
  const largest = mean + Math.sqrt(((xx - zz) / 2) ** 2 + xz * xz);
  return { vertical: Math.sqrt(Math.max(0, covariance[4])), horizontal: Math.sqrt(Math.max(0, largest)) };
}

function transformCovariance(covariance: readonly number[], matrix: readonly number[]): number[] {
  const linear = [matrix[0], matrix[4], matrix[8], matrix[1], matrix[5], matrix[9], matrix[2], matrix[6], matrix[10]];
  const first = new Array<number>(9).fill(0);
  const result = new Array<number>(9).fill(0);
  for (let r = 0; r < 3; r++) for (let c = 0; c < 3; c++) {
    for (let k = 0; k < 3; k++) first[r * 3 + c] += linear[r * 3 + k] * covariance[k * 3 + c];
  }
  for (let r = 0; r < 3; r++) for (let c = 0; c < 3; c++) {
    for (let k = 0; k < 3; k++) result[r * 3 + c] += first[r * 3 + k] * linear[c * 3 + k];
  }
  return result;
}

/** Approximate normalized-image one-sigma footprint using the perspective Jacobian. */
function projectedSigma(
  state: ViewState,
  covarianceWorld: readonly number[],
  clip: readonly [number, number, number, number],
): { u: number; v: number } {
  const covarianceView = transformCovariance(covarianceWorld, state.snapshot.camera.inverseWorldMatrix);
  const [x, y, , w] = clip;
  if (!(w > 0)) return { u: 0, v: 0 };
  const p = state.snapshot.camera.projectionMatrix;
  const jU = [
    0.5 * (p[0] * w - x * p[3]) / (w * w),
    0.5 * (p[4] * w - x * p[7]) / (w * w),
    0.5 * (p[8] * w - x * p[11]) / (w * w),
  ];
  const jV = [
    -0.5 * (p[1] * w - y * p[3]) / (w * w),
    -0.5 * (p[5] * w - y * p[7]) / (w * w),
    -0.5 * (p[9] * w - y * p[11]) / (w * w),
  ];
  const variance = (j: number[]) => {
    let total = 0;
    for (let r = 0; r < 3; r++) for (let c = 0; c < 3; c++) total += j[r] * covarianceView[r * 3 + c] * j[c];
    return Math.max(0, total);
  };
  return { u: Math.sqrt(variance(jU)), v: Math.sqrt(variance(jV)) };
}

/** Fraction of a small deterministic Gaussian footprint that falls on foreground. */
function maskCoverage(mask: DecodedMask, u: number, v: number, sigmaU: number, sigmaV: number): number {
  const offsets: readonly [number, number][] = [
    [0, 0], [1, 0], [-1, 0], [0, 1], [0, -1],
    [0.7, 0.7], [0.7, -0.7], [-0.7, 0.7], [-0.7, -0.7],
  ];
  let foreground = 0;
  for (const [du, dv] of offsets) {
    if (maskAt(mask, u + du * sigmaU, v + dv * sigmaV)) foreground++;
  }
  return foreground / offsets.length;
}

// ------------------------------------------------------------------- lifter

/**
 * Resolve the Gaussian storage indices belonging to one verified product from
 * several snapshot views. Prune in 3D first (sparse mask-constrained raycasts
 * give a padded AABB), then vote in 2D (each candidate is projected into every
 * view; a Gaussian behind that view's visible surface abstains, otherwise the
 * view votes by the mask pixel it lands on).
 *
 * Depth convention: depths are measured along each capture camera's viewing
 * axis (view-space -z), for both the Gaussian and the ray-hit surface samples.
 * Unlike Euclidean camera distance this is constant across a fronto-parallel
 * surface, so the nearest-sample surface lookup is not biased by ray angle.
 *
 * Limitation: only surfaces seen by some view are sampled, so the AABB (and the
 * OBB) cover what the views can see, padded by `bboxPaddingRatio`.
 */
export async function liftMultiViewGaussians(input: MultiViewLiftInput): Promise<MultiViewLiftResult> {
  const { splat, worldGeneration, views } = input;
  const options = resolveOptions(input.options);
  await splat.initialized;
  assertNonLodSplat(splat, "Multi-view Gaussian lifting");
  const numSplats = splat.numSplats;
  if (!Number.isSafeInteger(numSplats) || numSplats < 0) {
    throw new RangeError("splat.numSplats must be a non-negative safe integer");
  }
  const requestedDiagnostics = input.options?.diagnosticSplatIds;
  const diagnosticEnabled = Boolean(requestedDiagnostics && requestedDiagnostics.length > 0);
  const invalidDiagnosticSplatIds: number[] | null = diagnosticEnabled ? [] : null;
  const diagnosticTraces = diagnosticEnabled ? new Map<number, SplatDiagnosticTrace>() : null;
  if (requestedDiagnostics && diagnosticTraces) {
    for (const splatId of requestedDiagnostics) {
      if (!Number.isSafeInteger(splatId) || splatId < 0 || splatId >= numSplats) {
        invalidDiagnosticSplatIds?.push(splatId);
      } else if (!diagnosticTraces.has(splatId)) {
        diagnosticTraces.set(splatId, {
          splatId, foundInSource: false, sourceScanPerformed: false, membershipSource: "rejected", finalMember: false,
        });
      }
    }
  }
  const seen = new Set<LiftView>();
  for (const observation of views) {
    if (seen.has(observation.view)) throw new RangeError(`Duplicate observation for view "${observation.view}"`);
    seen.add(observation.view);
  }

  const start = performance.now();
  const live: LiveWorldState = { worldGeneration, splat, splatLoaded: true };
  const excluded: ExcludedView[] = [];
  const bboxFallbackViews: LiftView[] = [];
  const states: ViewState[] = [];
  const peerStates: PeerState[] = [];
  let excludedPeerViews = 0;

  // ---- snapshot validation: exclude, never mix coordinate frames
  for (const observation of views) {
    if (!observation.visible) {
      excluded.push({ view: observation.view, reason: "not visible" });
      continue;
    }
    try {
      assertCaptureCurrent(observation.snapshot, live);
    } catch (error) {
      excluded.push({ view: observation.view, reason: error instanceof Error ? error.message : String(error) });
      continue;
    }
    let state: ViewState | null;
    try {
      state = makeViewState(observation, options);
    } catch (error) {
      excluded.push({ view: observation.view, reason: error instanceof Error ? error.message : String(error) });
      continue;
    }
    if (!state) {
      excluded.push({ view: observation.view, reason: "no foreground mask or bbox" });
      continue;
    }
    if (state.mask !== observation.mask) bboxFallbackViews.push(observation.view);
    states.push(state);
  }

  const seenPeerViews = new Set<string>();
  for (const observation of input.peerObjects ?? []) {
    const key = `${observation.objectId}\u0000${observation.view}`;
    if (!observation.objectId || seenPeerViews.has(key)) {
      excludedPeerViews++;
      continue;
    }
    seenPeerViews.add(key);
    if (!observation.visible) {
      excludedPeerViews++;
      continue;
    }
    try {
      assertCaptureCurrent(observation.snapshot, live);
    } catch {
      excludedPeerViews++;
      continue;
    }
    const matchingTarget = states.find((state) => state.view === observation.view);
    if (!matchingTarget || matchingTarget.snapshot.id !== observation.snapshot.id) {
      excludedPeerViews++;
      continue;
    }
    let state: ViewState | null;
    try {
      state = makeViewState(observation, options);
    } catch {
      excludedPeerViews++;
      continue;
    }
    if (!state) {
      excludedPeerViews++;
      continue;
    }
    peerStates.push({
      ...state,
      objectId: observation.objectId,
    });
  }

  // ---- duplicate / parent peer guard: a peer whose mask matches the target's in
  // every shared view is the same object under another label; it must not claim
  // the target's own surface.
  const duplicatePeerIds: string[] = [];
  {
    const byObject = new Map<string, PeerState[]>();
    for (const peer of peerStates) byObject.set(peer.objectId, [...(byObject.get(peer.objectId) ?? []), peer]);
    for (const [objectId, group] of byObject) {
      const isDuplicate = group.every((peer) => {
        const target = states.find((state) => state.view === peer.view)!;
        return maskIoU(target.mask, peer.mask) >= options.duplicatePeerIoU;
      });
      if (isDuplicate) duplicatePeerIds.push(objectId);
    }
    if (duplicatePeerIds.length > 0) {
      const skip = new Set(duplicatePeerIds);
      for (let i = peerStates.length - 1; i >= 0; i--) if (skip.has(peerStates[i].objectId)) peerStates.splice(i, 1);
    }
  }

  // ---- enclosing container guard: a much larger peer whose mask swallows the
  // target in every shared view (a sofa around a pillow) co-surfaces with the
  // target's seams and would steal them. Adjacent siblings (a second pillow)
  // do not enclose the target and stay active to carve the shared boundary.
  const containerPeerIds: string[] = [];
  {
    const byObject = new Map<string, PeerState[]>();
    for (const peer of peerStates) byObject.set(peer.objectId, [...(byObject.get(peer.objectId) ?? []), peer]);
    for (const [objectId, group] of byObject) {
      const encloses = group.every((peer) => {
        const target = states.find((state) => state.view === peer.view)!;
        const { covered, areaRatio } = maskEnclosure(target.mask, peer.mask);
        return covered >= CONTAINER_ENCLOSURE_FRACTION && areaRatio >= CONTAINER_MIN_AREA_RATIO;
      });
      if (encloses) containerPeerIds.push(objectId);
    }
    if (containerPeerIds.length > 0) {
      const skip = new Set(containerPeerIds);
      for (let i = peerStates.length - 1; i >= 0; i--) if (skip.has(peerStates[i].objectId)) peerStates.splice(i, 1);
    }
  }

  // ---- Stage A: sparse mask-constrained raycasts
  const cast = input.cast ?? createSplatCaster(splat);
  const hitOwner: Array<{ state: ViewState; sample: DepthSample }> = [];
  const sampleState = (state: ViewState) => {
    const { snapshot } = state;
    for (const { u, v } of sampleMaskInterior(state.mask, options.raysPerView)) {
      const ray = generateSnapshotRay(snapshot, u, v, worldGeneration);
      const hit = cast(ray.origin, ray.direction)[0];
      if (!hit) continue;
      const view = apply(snapshot.camera.inverseWorldMatrix, hit.point.x, hit.point.y, hit.point.z);
      const depth = -view[2];
      if (!(depth > 0) || !Number.isFinite(depth)) continue;
      state.rawHits++;
      const point = { x: hit.point.x, y: hit.point.y, z: hit.point.z };
      const sample = { u, v, depth, point };
      if ("objectId" in state) state.samples.push(sample);
      else {
        hitOwner.push({ state, sample });
      }
    }
  };
  for (const state of states) sampleState(state);
  for (const state of peerStates) sampleState(state);
  for (const state of [...states, ...peerStates]) finalizeSpacing(state, options);

  // A target-box ray that lands on a peer's nearer visible surface is not a
  // target surface sample and must not inflate either the search AABB or OBB.
  // Returns the peer's depth advantage (>= 0) when a peer owns the hit, else null.
  const peerAdvantage = (state: ViewState, sample: DepthSample): number | null => {
    for (const peer of peerStates) {
      if (peer.view !== state.view || peer.samples.length === 0 || !maskAt(peer.mask, sample.u, sample.v)) continue;
      const peerSample = sampleFrontMost(peer.samples, sample.u, sample.v, peer.lookupRadius);
      if (!peerSample) continue;
      // A target hit within the scene noise floor of the peer's local surface
      // (same depth layer, in either direction) is ambiguous and goes to the peer:
      // two rays on one splat surface differ by sub-splat depth jitter. Beyond
      // that, the peer must be strictly nearer. Target hits clearly nearer than
      // the peer stay with the target.
      const tieTolerance = Math.max(options.peerOwnershipMargin, 1e-4, sample.depth * 0.005);
      const advantage = sample.depth - peerSample.depth;
      if (Math.abs(advantage) <= tieTolerance) return 0;
      if (advantage > options.peerOwnershipMargin) return advantage;
    }
    return null;
  };
  const peerOwned = new Set<{ state: ViewState; sample: DepthSample }>();
  const peerOwnershipCappedViews: LiftView[] = [];
  for (const state of states) {
    const hits = hitOwner.filter((hit) => hit.state === state);
    const owned = hits
      .map((hit) => ({ hit, advantage: peerAdvantage(state, hit.sample) }))
      .filter((entry): entry is { hit: typeof entry.hit; advantage: number } => entry.advantage !== null);
    // Peers may not consume more than the cap of this view's hits; return the
    // claims with the weakest depth advantage (most likely noise) to the target.
    const allowed = Math.floor(options.maxPeerHitConsumptionRatio * hits.length);
    if (owned.length > allowed) {
      owned.sort((x, y) => x.advantage - y.advantage);
      owned.splice(0, owned.length - allowed);
      peerOwnershipCappedViews.push(state.view);
    }
    for (const entry of owned) peerOwned.add(entry.hit);
    state.peerOwnedRemoved = owned.length;
  }
  const depthToleranceFor = (state: ViewState, samples: DepthSample[]) => options.useAdaptiveDepthTolerance
    ? adaptiveDepthTolerance(samples, options.depthToleranceSceneUnits, state.spacing)
    : options.depthToleranceSceneUnits;
  const peerFilteredHits = hitOwner.filter((hit) => !peerOwned.has(hit));
  let eligibleHits = peerFilteredHits;
  // Use the same pre-prune samples for every hit so an occlusion lookup cannot
  // change as earlier hits are rejected.
  const unclippedViews = new Map<ViewState, DepthSample[]>();
  for (const { state, sample } of peerFilteredHits) {
    if (state.viewportClipped) continue;
    let samples = unclippedViews.get(state);
    if (!samples) {
      samples = [];
      unclippedViews.set(state, samples);
    }
    samples.push(sample);
  }
  if (unclippedViews.size >= 2) {
    for (const [state, samples] of unclippedViews) state.depthTolerance = depthToleranceFor(state, samples);
    const prunedHits = peerFilteredHits.filter(({ state, sample }) => {
      for (const [other, samples] of unclippedViews) {
        if (other === state) continue;
        const projection = projectIntoView(other, sample.point);
        if (!projection) continue;
        if (projection.outside) return false;
        const { u, v, depth } = projection;
        if (maskAt(other.mask, u, v)) continue;
        const surface = sampleNearest(samples, u, v, other.lookupRadius);
        if (surface && depth - surface.depth > other.depthTolerance) continue;
        const behindPeer = peerStates.some((peer) => {
          if (peer.view !== other.view || !maskAt(peer.mask, u, v)) return false;
          const peerSurface = sampleFrontMost(peer.samples, u, v, peer.lookupRadius);
          return peerSurface !== null && depth - peerSurface.depth > other.depthTolerance;
        });
        if (!behindPeer) return false;
      }
      return true;
    });
    if (prunedHits.length >= 4) eligibleHits = prunedHits;
  }

  const sparseHitsPerView: Partial<Record<LiftView, number>> = {};
  for (const state of states) sparseHitsPerView[state.view] = state.rawHits;

  const keep = inlierMask(eligibleHits.map(({ sample }) => sample.point));
  const inliers: THREE.Vector3[] = [];
  keep.forEach((ok, i) => {
    if (!ok) return;
    const { state, sample } = eligibleHits[i];
    inliers.push(new THREE.Vector3(sample.point.x, sample.point.y, sample.point.z));
    state.samples.push(sample);
  });
  const peerSurfaceHitsRemoved = hitOwner.length - peerFilteredHits.length;
  const outlierHitsRemoved = eligibleHits.length - inliers.length;
  const voting = states.filter((s) => s.samples.length > 0);
  const depthToleranceByView: Partial<Record<LiftView, number>> = {};
  for (const state of voting) {
    state.depthTolerance = depthToleranceFor(state, state.samples);
    depthToleranceByView[state.view] = state.depthTolerance;
  }
  for (const state of states) {
    if (state.samples.length === 0) {
      excluded.push({
        view: state.view,
        reason: state.peerOwnedRemoved > 0 && state.peerOwnedRemoved === state.rawHits
          ? "all hits peer-owned"
          : "no splat surface hits inside the mask",
      });
    }
  }

  const finish = (
    indices: Uint32Array,
    obb: OBBFitResult | null,
    extra: Partial<MultiViewLiftDiagnostics>,
  ): MultiViewLiftResult => ({
    indices,
    obb,
    surfacePoints: inliers.map((point) => ({ x: point.x, y: point.y, z: point.z })),
    diagnostics: {
      viewsUsed: voting.map((s) => s.view),
      excludedViews: excluded,
      sparseHitsPerView,
      bboxFallbackViews,
      outlierHitsRemoved,
      surfacePointCount: inliers.length,
      searchVolume: null,
      scannedCount: 0,
      candidateCount: 0,
      acceptedCount: indices.length,
      rejectedBackgroundCount: 0,
      rejectedPeerCount: 0,
      rejectedScaleCount: 0,
      rejectedFloorCount: 0,
      slabScaleExemptCount: 0,
      upperSurfaceY: null,
      minHitY: null,
      peerSurfaceHitsRemoved,
      excludedPeerViews,
      duplicatePeerIds,
      containerPeerIds,
      expandedCount: 0,
      colorRescuedCount: 0,
      peerOwnershipCappedViews,
      depthToleranceByView,
      rejectedInsufficientVotesCount: 0,
      abstainedOccludedCount: 0,
      shadowScoredAcceptedCount: 0,
      shadowWouldRescueCount: 0,
      shadowWouldRejectCount: 0,
      durationMs: performance.now() - start,
      ...(diagnosticTraces ? {
        splatTraces: [...diagnosticTraces.values()],
        ...(invalidDiagnosticSplatIds?.length ? { invalidDiagnosticSplatIds: [...new Set(invalidDiagnosticSplatIds)] } : {}),
      } : {}),
      ...extra,
    },
  });

  if (voting.length === 0 || inliers.length === 0) return finish(new Uint32Array(0), null, {});

  const box = new THREE.Box3().setFromPoints(inliers);
  const size = box.getSize(new THREE.Vector3());
  const pad = Math.max(options.bboxPaddingRatio * Math.max(size.x, size.y, size.z), 1e-6);
  box.expandByScalar(pad);
  const searchVolume = {
    min: { x: box.min.x, y: box.min.y, z: box.min.z },
    max: { x: box.max.x, y: box.max.y, z: box.max.z },
  };

  // ---- Stage A (cont.): one scan of Gaussian centres inside the padded AABB
  splat.updateWorldMatrix(true, false);
  const world = splat.matrixWorld;
  const centre = new THREE.Vector3();
  const candidates: GaussianCandidate[] = [];
  let scannedCount = 0;
  // Splats near each peer's surface hits keep their DC colour so the peer's palette can be read off later
  // (peer hits are raycast points and carry no colour of their own). Peer boxes may reach outside the target box.
  const peerHitBoxes: THREE.Box3[] = [];
  {
    const byPeer = new Map<string, THREE.Vector3[]>();
    for (const peer of peerStates) {
      const points = byPeer.get(peer.objectId) ?? [];
      for (const sample of peer.samples) points.push(new THREE.Vector3(sample.point.x, sample.point.y, sample.point.z));
      byPeer.set(peer.objectId, points);
    }
    for (const points of byPeer.values()) {
      if (points.length === 0) continue;
      const peerBox = new THREE.Box3().setFromPoints(points);
      const peerSize = peerBox.getSize(new THREE.Vector3());
      peerBox.expandByScalar(Math.max(options.bboxPaddingRatio * Math.max(peerSize.x, peerSize.y, peerSize.z), pad));
      peerHitBoxes.push(peerBox);
    }
  }
  const peerProbes: Array<{ x: number; y: number; z: number; color: Rgb }> = [];
  if (diagnosticTraces) for (const trace of diagnosticTraces.values()) trace.sourceScanPerformed = true;
  splat.forEachSplat((index, center, scales, quaternion, opacity, splatColor) => {
    scannedCount++;
    // Spark reuses callback objects between invocations: copy immediately.
    centre.copy(center).applyMatrix4(world);
    const alpha = opacity;
    const trace = diagnosticTraces && Number.isSafeInteger(index) ? diagnosticTraces.get(index) : undefined;
    if (trace) trace.foundInSource = true;
    if (!Number.isSafeInteger(index) || index < 0 || index >= numSplats) return;
    if (!Number.isFinite(centre.x) || !Number.isFinite(centre.y) || !Number.isFinite(centre.z)) {
      if (trace) trace.preStageB = { opacity: Number.isFinite(alpha) ? alpha : null, passedMinOpacity: null, inSearchVolume: null, reachedStageB: false, stageAGate: "rejected-invalid-geometry" };
      return;
    }
    const passedMinOpacity = alpha >= options.minOpacity;
    if (!passedMinOpacity) {
      if (trace) trace.preStageB = { opacity: Number.isFinite(alpha) ? alpha : null, passedMinOpacity: false, inSearchVolume: null, reachedStageB: false, stageAGate: "rejected-opacity" };
      return;
    }
    if (
      peerHitBoxes.length > 0 && peerProbes.length < MAX_PEER_PROBES && splatColor &&
      [splatColor.r, splatColor.g, splatColor.b].every(Number.isFinite) &&
      peerHitBoxes.some((peerBox) => peerBox.containsPoint(centre))
    ) {
      peerProbes.push({ x: centre.x, y: centre.y, z: centre.z, color: [splatColor.r, splatColor.g, splatColor.b] });
    }
    const inSearchVolume = box.containsPoint(centre);
    if (!inSearchVolume) {
      if (trace) trace.preStageB = { opacity: alpha, passedMinOpacity: true, inSearchVolume: false, reachedStageB: false, stageAGate: "rejected-aabb" };
      return;
    }
    // Cheap rejects are done: only now pay for copying the reused callback objects.
    const scale = scales.clone();
    const orientation = quaternion.clone();
    if (![scale.x, scale.y, scale.z, orientation.x, orientation.y, orientation.z, orientation.w].every(Number.isFinite)) {
      if (trace) trace.preStageB = { opacity: alpha, passedMinOpacity: true, inSearchVolume: true, reachedStageB: false, stageAGate: "rejected-invalid-geometry" };
      return;
    }
    const primitive = gaussianWorldCovariance(scale, orientation, world);
    if (!Number.isFinite(primitive.maxScale)) {
      if (trace) trace.preStageB = { opacity: alpha, passedMinOpacity: true, inSearchVolume: true, reachedStageB: false, stageAGate: "rejected-invalid-geometry" };
      return;
    }
    const sigma = verticalHorizontalSigma(primitive.covariance);
    candidates.push({
      index,
      center: { x: centre.x, y: centre.y, z: centre.z },
      covarianceWorld: primitive.covariance,
      maxScale: primitive.maxScale,
      verticalScale: sigma.vertical,
      horizontalScale: sigma.horizontal,
      opacity: alpha,
      color: splatColor && [splatColor.r, splatColor.g, splatColor.b].every(Number.isFinite)
        ? [splatColor.r, splatColor.g, splatColor.b]
        : null,
    });
    if (trace) trace.preStageB = { opacity: alpha, passedMinOpacity: true, inSearchVolume: true, reachedStageB: false, stageAGate: "passed" };
  });

  // Support-slab geometry from the Stage A inlier hits. The upper support plane
  // is the 75th-percentile hit height: a tabletop is seen by the top view and by
  // the low band of every oblique view, so it holds the upper quartile even
  // when many oblique rays land on legs or floor beneath it.
  const hitYs = inliers.map((point) => point.y);
  const upperSurfaceY = quantile(hitYs, 0.75);
  const minHitY = Math.min(...hitYs);
  const maxExtent = Math.max(size.x, size.y, size.z);
  const slabTolerance = SLAB_TOLERANCE_FRACTION * maxExtent;
  const floorMargin = FLOOR_MARGIN_FRACTION * maxExtent;
  const onUpperSlab = (y: number) => Math.abs(y - upperSurfaceY) <= slabTolerance;
  const isFlat = (candidate: GaussianCandidate) =>
    candidate.verticalScale <= FLAT_PRIMITIVE_RATIO * candidate.horizontalScale;
  // Only when the slab is clearly above the lowest hit is there a "below the
  // slab" floor band to clean; an object that sits on the floor itself (rug,
  // mat) has no separation and its own wide flat splats must survive.
  const filterFloorBand = upperSurfaceY - minHitY >= FLOOR_SEPARATION_MARGINS * floorMargin;
  const floorWideScale = FLOOR_WIDE_EXTENT_FRACTION * maxExtent;
  const isGrazingFloorSplat = (candidate: GaussianCandidate) =>
    filterFloorBand && candidate.center.y <= minHitY + floorMargin &&
    isFlat(candidate) && candidate.horizontalScale > floorWideScale;
  const slabMaxHorizontalScale = SLAB_MAX_HORIZONTAL_SCALE_FRACTION * Math.max(size.x, size.z);
  const isUpperSlabPrimitive = (candidate: GaussianCandidate) =>
    onUpperSlab(candidate.center.y) && isFlat(candidate) && candidate.horizontalScale <= slabMaxHorizontalScale;

  // Wide grazing floor splats under the object are removed first so they cannot
  // inflate the scale distribution that the fence below is derived from.
  const floorRejected = candidates.filter(isGrazingFloorSplat);
  const rejectedFloor = floorRejected.length;
  const floorRejectedSet = new Set(floorRejected);
  if (diagnosticTraces) for (const candidate of floorRejected) {
    const trace = diagnosticTraces.get(candidate.index);
    if (trace?.preStageB) trace.preStageB = { ...trace.preStageB, reachedStageB: false, stageAGate: "rejected-floor" };
  }
  const floorKept = rejectedFloor === 0 ? candidates : candidates.filter((candidate) => !floorRejectedSet.has(candidate));

  // A robust candidate-relative upper fence removes exceptionally broad floor
  // and wall primitives. The object-relative floor avoids rejecting a valid
  // anisotropic surface splat solely because its long in-plane axes exceed the
  // compact bulk distribution. Thin horizontal primitives on the upper support
  // slab are exempt (up to half the horizontal hit extent): low-texture white
  // tabletops are reconstructed with a few very wide flat ellipsoids that the
  // fence would otherwise prune, leaving holes in the surface.
  const scaleQ1 = quantile(floorKept.map((candidate) => candidate.maxScale), 0.25);
  const scaleQ3 = quantile(floorKept.map((candidate) => candidate.maxScale), 0.75);
  const scaleIqr = scaleQ3 - scaleQ1;
  const scaleFence = Math.max(
    scaleQ3 + 3 * Math.max(scaleIqr, scaleQ3 * 0.25, 1e-6),
    MIN_SCALE_FENCE,
    maxExtent * 0.25,
  );
  let slabScaleExempt = 0;
  const scaleEligible = floorKept.filter((candidate) => {
    if (candidate.maxScale <= scaleFence) return true;
    if (!isUpperSlabPrimitive(candidate)) return false;
    slabScaleExempt++;
    return true;
  });
  const rejectedScale = floorKept.length - scaleEligible.length;
  if (diagnosticTraces) for (const candidate of floorKept) {
    if (candidate.maxScale <= scaleFence || isUpperSlabPrimitive(candidate)) continue;
    const trace = diagnosticTraces.get(candidate.index);
    if (trace?.preStageB) trace.preStageB = { ...trace.preStageB, reachedStageB: false, stageAGate: "rejected-scale" };
  }
  if (diagnosticTraces) for (const candidate of scaleEligible) {
    const trace = diagnosticTraces.get(candidate.index);
    if (trace?.preStageB) trace.preStageB = { ...trace.preStageB, reachedStageB: true, stageAGate: "passed" };
  }
  // Primitive-thickness floor for the adaptive tolerance: a Gaussian's centre can sit
  // about one primitive radius behind the surface its own probe ray reported, so a
  // tolerance below the typical primitive size would call every surface splat
  // "occluded". Applied only to adaptive tolerances (a fixed tolerance is the caller's).
  if (options.useAdaptiveDepthTolerance && scaleEligible.length > 0) {
    const primitiveFloor = PRIMITIVE_DEPTH_SLACK * median(scaleEligible.map((candidate) => candidate.maxScale));
    for (const state of voting) {
      state.depthTolerance = Math.max(state.depthTolerance, primitiveFloor);
      depthToleranceByView[state.view] = state.depthTolerance;
    }
  }
  const nearestTargetSurfaceDistanceSq = (point: SnapshotVector3): number => {
    let nearest = Infinity;
    for (const surface of inliers) nearest = Math.min(nearest, distanceSq3(point, surface));
    return nearest;
  };
  const peersByView = new Map<LiftView, PeerState[]>();
  const peerCloud = new Map<string, SnapshotVector3[]>();
  for (const peer of peerStates) {
    if (peer.samples.length === 0) continue;
    peerCloud.set(peer.objectId, [...(peerCloud.get(peer.objectId) ?? []), ...peer.samples.map((sample) => sample.point)]);
    peersByView.set(peer.view, [...(peersByView.get(peer.view) ?? []), peer]);
  }
  // Peers whose own surface lies below the upper support plane. Hits on the plane
  // itself are ambiguous (a peer's 2D box overlapping the tabletop collects
  // tabletop hits), so only off-plane hits classify a peer: below-plane hits
  // (seat, legs) must outnumber above-plane hits (a chair back, or a box on the
  // table). A peer with no off-plane hits (a flat placemat) stays an ordinary peer.
  const peersBelowSlab = new Set<string>();
  for (const [objectId, points] of peerCloud) {
    let below = 0;
    let above = 0;
    for (const point of points) {
      if (point.y < upperSurfaceY - slabTolerance) below++;
      else if (point.y > upperSurfaceY + slabTolerance) above++;
    }
    if (below > above) peersBelowSlab.add(objectId);
  }
  // Below-slab peers whose 2D box overlaps the target's in at least one view may be tucked under the
  // target's overhang; their ownership envelope reaches inward toward the target's horizontal centre.
  const peerViews = new Map<string, Set<LiftView>>();
  const underhangPeers = new Set<string>();
  for (const peer of peerStates) {
    if (peer.samples.length === 0) continue;
    const detected = peerViews.get(peer.objectId) ?? new Set<LiftView>();
    detected.add(peer.view);
    peerViews.set(peer.objectId, detected);
    if (!peersBelowSlab.has(peer.objectId)) continue;
    if (voting.some((state) => state.view === peer.view && maskIoU(state.mask, peer.mask) > 0)) {
      underhangPeers.add(peer.objectId);
    }
  }
  const targetCentreX = inliers.reduce((sum, point) => sum + point.x, 0) / inliers.length;
  const targetCentreZ = inliers.reduce((sum, point) => sum + point.z, 0) / inliers.length;
  const hitXs = inliers.map((point) => point.x);
  const hitZs = inliers.map((point) => point.z);
  const footprint = { minX: Math.min(...hitXs), maxX: Math.max(...hitXs), minZ: Math.min(...hitZs), maxZ: Math.max(...hitZs) };
  const underTargetFootprint = (point: SnapshotVector3) =>
    point.x >= footprint.minX && point.x <= footprint.maxX && point.z >= footprint.minZ && point.z <= footprint.maxZ;
  const underhangReach = UNDERHANG_REACH_FRACTION * maxExtent;
  const underhangEnvelopes = new Map<string, { minX: number; maxX: number; minZ: number; maxZ: number; minY: number }>();
  for (const objectId of underhangPeers) {
    const points = peerCloud.get(objectId) ?? [];
    if (points.length === 0) continue;
    const xs = points.map((point) => point.x);
    const zs = points.map((point) => point.z);
    const margin = UNDERHANG_ENVELOPE_RADIUS_SLABS * slabTolerance; // sparse hits under-sample the footprint rim
    const box = { minX: Math.min(...xs) - margin, maxX: Math.max(...xs) + margin, minZ: Math.min(...zs) - margin, maxZ: Math.max(...zs) + margin };
    if (targetCentreX < box.minX) box.minX -= underhangReach; else if (targetCentreX > box.maxX) box.maxX += underhangReach;
    if (targetCentreZ < box.minZ) box.minZ -= underhangReach; else if (targetCentreZ > box.maxZ) box.maxZ += underhangReach;
    underhangEnvelopes.set(objectId, { ...box, minY: Math.min(...points.map((point) => point.y)) - UNDERHANG_ENVELOPE_RADIUS_SLABS * slabTolerance });
  }
  const underhangBelowY = upperSurfaceY - slabTolerance;

  // ---- Stage B: projective mask + occlusion + peer-ownership consensus
  const accepted: number[] = [];
  const acceptedCenters: THREE.Vector3[] = [];
  const counts = { peer: 0, background: 0, insufficient: 0 };
  let abstainedOccluded = 0;
  let scoredAccepted = 0;
  let shadowWouldRescue = 0;
  let shadowWouldReject = 0;
  type VoteCategory = "accepted" | "peer" | "background" | "insufficient";

  /**
   * Judge one candidate in every voting view. `ignorePeer`, when given, is consulted only for a peer that would
   * hide or claim the candidate; returning true makes that peer abstain from it (colour-aware ownership guard).
   */
  const evaluate = (candidate: GaussianCandidate, ignorePeer: ((objectId: string) => boolean) | null) => {
    const { x, y, z } = candidate.center;
    const views: CandidateViewVote[] = [];
    let occluded = false;
    let hiddenByPeer = false;
    let peerTouched = false; // some peer hid or claimed this candidate in some view
    let guardFired = false; // `ignorePeer` overrode at least one such peer
    // Strictly |y - upperSurfaceY| <= slabTolerance: anything lower is never shielded from peers.
    const candidateOnUpperSlab = onUpperSlab(y);
    const candidateUnderhang = y < underhangBelowY;
    // Candidate-to-surface distances are view-independent (target and each peer's
    // surface points pooled over all views): compute each once per candidate, lazily.
    let targetDistanceSq = -1;
    let targetDistance = -1;
    const peerDistanceSq = new Map<string, number>();
    const closerToPeerThanTarget = (objectId: string): boolean => {
      if (targetDistanceSq < 0) {
        targetDistanceSq = nearestTargetSurfaceDistanceSq(candidate.center);
        targetDistance = Math.sqrt(targetDistanceSq);
      }
      let peerSq = peerDistanceSq.get(objectId);
      if (peerSq === undefined) {
        peerSq = Infinity;
        const reachInward = candidateUnderhang && underhangPeers.has(objectId);
        for (const point of peerCloud.get(objectId) ?? []) {
          peerSq = Math.min(peerSq, distanceSq3(candidate.center, point));
          if (reachInward) {
            const dx = targetCentreX - point.x;
            const dz = targetCentreZ - point.z;
            const len = Math.hypot(dx, dz);
            if (len > 1e-9) {
              const step = Math.min(underhangReach, len) / len;
              peerSq = Math.min(peerSq, distanceSq3(candidate.center, { x: point.x + dx * step, y: point.y, z: point.z + dz * step }));
            }
          }
        }
        peerDistanceSq.set(objectId, peerSq);
      }
      const margin = options.peerOwnershipMargin;
      return margin === 0 ? peerSq < targetDistanceSq : targetDistance > margin && peerSq < (targetDistance - margin) ** 2;
    };
    // Under-hang envelope: a below-slab peer overlapping the target also owns splats inside its surface-hit
    // footprint (XZ box, extended inward toward the target's horizontal centre by `underhangReach`), below the
    // slab and not far beneath its lowest hit, regardless of its (possibly occluded) 2D mask. Sparse peer rays
    // therefore cannot leave a seat lip tucked under the tabletop to the target.
    const inUnderhangEnvelope = (objectId: string): boolean => {
      if (!candidateUnderhang) return false;
      const envelope = underhangEnvelopes.get(objectId);
      return envelope !== undefined && x >= envelope.minX && x <= envelope.maxX && z >= envelope.minZ && z <= envelope.maxZ &&
        y >= envelope.minY;
    };
    const traced = diagnosticTraces?.has(candidate.index) ?? false;
    const evidence = (coverageEvaluated: boolean, targetResidual: number | null, peerResidual: number | null = null) =>
      traced ? { diagnosticEvidence: { coverageEvaluated, targetResidual, peerResidual } } : {};
    for (const state of voting) {
      const projection = projectIntoView(state, candidate.center);
      if (!projection) continue; // behind the camera: this view cannot judge it
      const { u, v, depth, clip } = projection;
      const tolerance = state.depthTolerance;
      if (projection.outside) {
        if (!state.viewportClipped) {
          views.push({ view: state.view, status: "background", maskCoverage: 0, depthResidual: 0, depthTolerance: tolerance, ...evidence(false, null) });
        }
        continue;
      }

      // The candidate's own view-axis depth is compared with the local surface of
      // the target and of each peer at the candidate's pixel.
      const nearest = sampleNearest(state.samples, u, v, state.lookupRadius);
      const targetResidual = nearest ? depth - nearest.depth : 0;
      if (nearest && targetResidual > tolerance) {
        occluded = true; // behind this view's visible target surface: abstain
        views.push({ view: state.view, status: "abstain", maskCoverage: 0, depthResidual: targetResidual, depthTolerance: tolerance, ...evidence(false, targetResidual) });
        continue;
      }
      const sigma = projectedSigma(state, candidate.covarianceWorld, clip);

      let behindPeer = false;
      let touchesUnderhangPeer = false;
      const owningPeers: { objectId: string; coverage: number }[] = [];
      let peerResidual = 0;
      let peerResidualKnown = false;
      for (const peer of peersByView.get(state.view) ?? []) {
        const peerCoverage = maskCoverage(peer.mask, u, v, sigma.u, sigma.v);
        if (candidateUnderhang && underhangPeers.has(peer.objectId) && peerCoverage > 0) touchesUnderhangPeer = true;
        if (inUnderhangEnvelope(peer.objectId)) {
          peerTouched = true;
          if (ignorePeer?.(peer.objectId)) {
            guardFired = true;
            continue;
          }
          if (!owningPeers.some((owner) => owner.objectId === peer.objectId)) {
            if (owningPeers.length === 0) { peerResidual = 0; peerResidualKnown = false; }
            owningPeers.push({ objectId: peer.objectId, coverage: Math.max(peerCoverage, 1) });
          }
          continue;
        }
        if (peerCoverage < 0.25) continue;
        const peerSurface = sampleFrontMost(peer.samples, u, v, peer.lookupRadius);
        if (!peerSurface) continue;
        // A peer whose surface lies below the upper support plane (a tucked-in chair
        // seat) neither hides nor owns a candidate sitting on that plane, even where
        // the two 2D boxes overlap: the overlap is a projection artefact.
        if (candidateOnUpperSlab && peersBelowSlab.has(peer.objectId)) continue;
        const hidesCandidate = depth - peerSurface.depth > tolerance;
        const ownsCandidate = !hidesCandidate && Math.abs(depth - peerSurface.depth) <= tolerance &&
          closerToPeerThanTarget(peer.objectId);
        if (!hidesCandidate && !ownsCandidate) continue;
        peerTouched = true;
        // Colour-aware ownership guard: where the peer's 2D box merely overlaps a splat whose colour clearly
        // belongs to the target, the peer neither hides nor claims it.
        if (ignorePeer?.(peer.objectId)) {
          guardFired = true;
          continue;
        }
        if (hidesCandidate) behindPeer = true; // hidden by the peer in this view
        else {
          if (owningPeers.length === 0) { peerResidual = depth - peerSurface.depth; peerResidualKnown = true; }
          owningPeers.push({ objectId: peer.objectId, coverage: peerCoverage });
        }
      }
      if (behindPeer) {
        hiddenByPeer = true;
        occluded = true; // occlusion by a peer is not evidence either way: abstain
        views.push({ view: state.view, status: "abstain", maskCoverage: 0, depthResidual: targetResidual, depthTolerance: tolerance, ...evidence(false, nearest ? targetResidual : null) });
        continue;
      }
      const targetCoverage = maskCoverage(state.mask, u, v, sigma.u, sigma.v);
      if (owningPeers.length > 0) {
        views.push({
          view: state.view,
          status: "peer",
          maskCoverage: targetCoverage,
          depthResidual: peerResidual,
          depthTolerance: tolerance,
          peerCoverages: owningPeers,
          ...evidence(true, nearest ? targetResidual : null, peerResidualKnown ? peerResidual : null),
        });
        continue;
      }

      if (!nearest) {
        // No target probe within the UV cap: visibility cannot be verified, so a
        // foreground landing abstains; a background landing still counts against it.
        views.push({
          view: state.view,
          status: targetCoverage >= 0.25 ? "abstain" : "background",
          maskCoverage: targetCoverage,
          depthResidual: 0,
          depthTolerance: tolerance,
          ...evidence(true, null),
        });
        continue;
      }
      // Sub-tabletop boundary splats need stronger footprint coverage when tucked-in peers exist.
      const minCoverage = options.consensus === "scored" && touchesUnderhangPeer && underTargetFootprint(candidate.center) ? UNDERHANG_MIN_COVERAGE : 0.25;
      views.push({
          view: state.view,
        status: targetCoverage >= minCoverage ? "positive" : "background",
        maskCoverage: targetCoverage,
        depthResidual: targetResidual,
        depthTolerance: tolerance,
        ...evidence(true, targetResidual),
      });
    }
    // Peer ownership is decided per view and only wins on a strict majority of
    // the votes cast, so one noisy peer view cannot override the other views.
    const votes: CandidateVotes = { opacity: candidate.opacity, views };
    const decision = decideCandidate(votes, options);
    const scored = scoreCandidate(votes, { ...options, peerViews, collectPeerComparisons: diagnosticTraces?.has(candidate.index) ?? false });
    const accepting = options.consensus === "scored" ? scored.accept : decision.outcome === "accept";
    return { views, occluded, hiddenByPeer, peerTouched, guardFired, decision, scored, accepting };
  };
  type Evaluation = ReturnType<typeof evaluate>;
  const categorize = (e: Evaluation): VoteCategory => {
    if (e.accepting) return "accepted";
    if (options.consensus === "scored") {
      if (e.views.some((view) => view.status === "peer") && e.scored.scorePeerMax > 0) return "peer";
      return e.decision.penalties > 0 ? "background" : "insufficient";
    }
    return e.decision.outcome === "accept" ? "accepted" : e.decision.outcome;
  };
  // Candidates no view contradicted: never background, never peer-owned or peer-hidden.
  const isUnclaimed = (e: Evaluation) =>
    !e.accepting && !e.hiddenByPeer && !e.views.some((view) => view.status === "background" || view.status === "peer");
  // Unclaimed candidates (hidden behind the visible shell in every view) feed the interior expansion; the
  // category records which rejection counter each one is currently counted in.
  const expansionPool: Array<{ candidate: GaussianCandidate; category: Exclude<VoteCategory, "accepted"> }> = [];
  // Rejected candidates that a peer hid or claimed: the colour-aware guard may return them to the target.
  const contested: typeof expansionPool = [];
  const accept = (candidate: GaussianCandidate) => {
    accepted.push(candidate.index);
    acceptedCenters.push(new THREE.Vector3(candidate.center.x, candidate.center.y, candidate.center.z));
  };
  for (const candidate of scaleEligible) {
    const e = evaluate(candidate, null);
    if (e.occluded) abstainedOccluded++;
    if (e.scored.accept) scoredAccepted++;
    // Shadow counters compare the two rules and are reported whichever one selects.
    if (e.scored.accept && (e.decision.outcome === "background" || e.decision.outcome === "insufficient")) shadowWouldRescue++;
    else if (!e.scored.accept && e.decision.outcome === "accept") shadowWouldReject++;
    const category = categorize(e);
    if (diagnosticTraces) {
      const trace = diagnosticTraces.get(candidate.index);
      if (trace) {
        trace.stageB = {
          views: e.views.flatMap((vote) => vote.view === undefined ? [] : [{
            view: vote.view,
            status: vote.status,
            maskCoverage: vote.diagnosticEvidence && vote.diagnosticEvidence.coverageEvaluated && Number.isFinite(vote.maskCoverage) ? vote.maskCoverage : null,
            targetDepthResidual: vote.diagnosticEvidence?.targetResidual ?? null,
            peerDepthResidual: vote.diagnosticEvidence?.peerResidual ?? null,
            depthTolerance: Number.isFinite(vote.depthTolerance) ? vote.depthTolerance : null,
          }]),
          scoreTarget: e.scored ? e.scored.scoreTarget : null,
          scoreBackground: e.scored ? e.scored.scoreBackground : null,
          scorePeerMax: e.scored ? e.scored.scorePeerMax : null,
          maxScorePeerId: e.scored?.maxScorePeerId ?? null,
          rejectingPeerIds: [...(e.scored?.rejectingPeerIds ?? [])],
          peerComparisons: e.scored?.peerComparisons.map((comparison) => ({ ...comparison })) ?? [],
          rejectionBucket: category,
        };
        trace.recovery = {
          colourRescue: { evaluated: false, accepted: false },
          expandInterior: { evaluated: false, accepted: false },
        };
        trace.membershipSource = category === "accepted" ? "stageB" : "rejected";
      }
    }
    if (category === "accepted") {
      accept(candidate);
      continue;
    }
    counts[category]++;
    if (isUnclaimed(e)) expansionPool.push({ candidate, category });
    else if (e.peerTouched) contested.push({ candidate, category });
  }

  // ---- colour profiles. The accepted Stage B seeds say what the target looks like; each active peer's Stage A
  // surface hits say what that peer looks like. Peer hits are raycast points, so each takes the colour of the
  // nearest splat; a hit whose colour is nearer the target palette than the peer's own median colour landed on the
  // target (the peer's 2D box overlaps it) and is not allowed to describe the peer.
  const primitiveRadius = scaleEligible.length > 0 ? median(scaleEligible.map((candidate) => candidate.maxScale)) : 0;
  const colorByIndex = new Map(scaleEligible.map((candidate) => [candidate.index, candidate.color] as const));
  // Local support floor: just under the lowest Stage A surface hit. A seat or floor that the padded mask leaked
  // into the seeds lies below it and must not define the target's colours nor grow the expansion.
  const supportFloorY = minHitY - EXPANSION_FLOOR_SLACK * primitiveRadius;
  const seedColors = accepted.flatMap((index, i) => {
    const color = colorByIndex.get(index);
    return color && acceptedCenters[i].y >= supportFloorY ? [color] : [];
  });
  const targetPalette = quantizePalette(seedColors, MIN_SEED_PALETTE_SHARE);
  const dominantBins = new Set(targetPalette.map(colorBinKey));
  const peerPalettes = new Map<string, Rgb[]>();
  if (targetPalette.length > 0 && peerProbes.length > 0 && primitiveRadius > 0) {
    const hitColorRadiusSq = (PEER_HIT_COLOR_RADIUS_FACTOR * primitiveRadius) ** 2;
    for (const [objectId, points] of peerCloud) {
      const hitColors: Rgb[] = [];
      for (const point of points) {
        let nearest: Rgb | null = null;
        let best = hitColorRadiusSq;
        for (const probe of peerProbes) {
          const d = distanceSq3(point, probe);
          if (d <= best) {
            best = d;
            nearest = probe.color;
          }
        }
        if (nearest) hitColors.push(nearest);
      }
      if (hitColors.length === 0) continue;
      const peerMedian: Rgb = [median(hitColors.map((c) => c[0])), median(hitColors.map((c) => c[1])), median(hitColors.map((c) => c[2]))];
      const own = hitColors.filter((color) => rgbDistance(color, peerMedian) <= paletteDistance(color, targetPalette));
      if (own.length > 0) peerPalettes.set(objectId, quantizePalette(own));
    }
  }
  const colorFavorsTarget = (color: Rgb | null, objectId: string): boolean => {
    const palette = peerPalettes.get(objectId);
    if (!color || !palette) return false;
    return paletteDistance(color, targetPalette) + PEER_COLOR_MARGIN < paletteDistance(color, palette);
  };

  // ---- colour-rescue pass: re-judge the candidates a peer hid or claimed with the guard on. A splat the peer's
  // box merely overlaps, whose colour is clearly the target's, is accepted (or, when its views stay silent,
  // handed to the interior expansion as unclaimed).
  let colorRescued = 0;
  // Unclaimed splats the guard freed from a peer (their views stayed silent): evidence of the target's extent.
  const colorFreed: GaussianCandidate[] = [];
  if (peerPalettes.size > 0) {
    for (const entry of contested) {
      const e = evaluate(entry.candidate, (objectId) => colorFavorsTarget(entry.candidate.color, objectId));
      const trace = diagnosticTraces?.get(entry.candidate.index);
      if (trace) trace.recovery = { ...trace.recovery, colourRescue: { evaluated: true, accepted: Boolean(e.guardFired && e.accepting) } };
      if (!e.guardFired) continue;
      if (e.accepting) {
        counts[entry.category]--;
        accept(entry.candidate);
        colorRescued++;
        if (trace) trace.membershipSource = "colourRescue";
      } else if (isUnclaimed(e)) {
        expansionPool.push(entry);
        colorFreed.push(entry.candidate);
      }
    }
  }

  // ---- local 3D interior / back-shell expansion. The three views see a resting object from one hemisphere, so its
  // underside and back sit behind the visible shell in every view and only ever abstain; when a seed set covers only
  // part of the object (a neighbour's box stole the rest) the unseeded part needs the same growth. Bounded
  // breadth-first growth (<= EXPANSION_MAX_HOPS hops of <= EXPANSION_RADIUS_FACTOR primitive radii) from the accepted
  // seeds into unclaimed candidates. A neighbour is admitted only when it
  //   - projects inside the target's own 2D mask in at least one view and outside it in none (stops growth onto the
  //     sofa or back wall),
  //   - is colour-continuous with the seed its chain started from and nearer the target palette than any active
  //     peer palette,
  //   - stays above the local support floor (just under the lowest Stage A surface hit, so a seat or floor that the
  //     padded mask leaked into the seeds neither grows nor is grown into),
  //   - stays inside the evidence box: the accepted seeds plus the colour-freed splats, grown by half a primitive
  //     radius. Unlike a seeds-only box it spans a lobe whose visible shell a neighbour's box had claimed, yet it
  //     still keeps a wall or sofa back that merely sits behind the object out.
  let expandedCount = 0;
  if (options.expandInterior && acceptedCenters.length > 0 && expansionPool.length > 0) {
    const radius = EXPANSION_RADIUS_FACTOR * primitiveRadius;
    if (radius > 0 && Number.isFinite(radius)) {
      const cellKey = (cx: number, cy: number, cz: number) => `${cx},${cy},${cz}`;
      const cellOf = (value: number) => Math.floor(value / radius);
      const poolGrid = new Map<string, number[]>();
      expansionPool.forEach(({ candidate }, i) => {
        const key = cellKey(cellOf(candidate.center.x), cellOf(candidate.center.y), cellOf(candidate.center.z));
        const bucket = poolGrid.get(key);
        if (bucket) bucket.push(i); else poolGrid.set(key, [i]);
      });
      // View-independent admission tests, evaluated lazily once per pool member: 0 unknown, 1 pass, 2 fail.
      const staticVerdict = new Uint8Array(expansionPool.length);
      const expansionEvaluated = diagnosticTraces ? new Uint8Array(expansionPool.length) : null;
      const passesStatic = (i: number): boolean => {
        if (expansionEvaluated) expansionEvaluated[i] = 1;
        if (staticVerdict[i] === 0) {
          const { candidate } = expansionPool[i];
          // Inside the target's silhouette in at least one view and never clearly outside it in a view that
          // sees the candidate: a hidden interior splat lies inside every silhouette, a wall or sofa seat just
          // behind the object leaves at least one of them.
          const inSilhouette = () => {
            let inside = false;
            for (const state of voting) {
              const projection = projectIntoView(state, candidate.center);
              if (!projection || projection.outside) continue;
              const sigma = projectedSigma(state, candidate.covarianceWorld, projection.clip);
              if (maskCoverage(state.mask, projection.u, projection.v, sigma.u, sigma.v) < 0.25) return false;
              inside = true;
            }
            return inside;
          };
          const nearerTarget = () => {
            if (!candidate.color || targetPalette.length === 0) return true;
            const targetDistance = paletteDistance(candidate.color, targetPalette);
            for (const palette of peerPalettes.values()) if (paletteDistance(candidate.color, palette) < targetDistance) return false;
            return true;
          };
          staticVerdict[i] = candidate.center.y >= supportFloorY && evidenceBox.containsPoint(centre.set(candidate.center.x, candidate.center.y, candidate.center.z)) &&
            nearerTarget() && inSilhouette() ? 1 : 2;
        }
        return staticVerdict[i] === 1;
      };
      const radiusSq = radius * radius;
      // acceptedCenters and accepted are pushed together, in the same (pre-sort) order.
      type Frontier = { x: number; y: number; z: number; anchor: Rgb | null };
      let frontier: Frontier[] = [];
      const evidence: THREE.Vector3[] = colorFreed.map((c) => new THREE.Vector3(c.center.x, c.center.y, c.center.z));
      acceptedCenters.forEach((seed, i) => {
        const anchor = colorByIndex.get(accepted[i]) ?? null;
        // A seed below the support floor or whose colour is a rare outlier among the seeds does not grow the object.
        if (seed.y < supportFloorY) return;
        if (anchor && dominantBins.size > 0 && !dominantBins.has(colorBinKey(anchor))) return;
        frontier.push({ x: seed.x, y: seed.y, z: seed.z, anchor });
        evidence.push(seed);
      });
      const evidenceBox = new THREE.Box3().setFromPoints(evidence).expandByScalar(EXPANSION_BOX_SLACK * primitiveRadius);
      const admittedFlag = new Uint8Array(expansionPool.length);
      const admitted: number[] = [];
      for (let hop = 0; hop < EXPANSION_MAX_HOPS && frontier.length > 0; hop++) {
        const next: Frontier[] = [];
        for (const source of frontier) {
          const cx = cellOf(source.x);
          const cy = cellOf(source.y);
          const cz = cellOf(source.z);
          for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) for (let dz = -1; dz <= 1; dz++) {
            for (const i of poolGrid.get(cellKey(cx + dx, cy + dy, cz + dz)) ?? []) {
              if (admittedFlag[i]) continue;
              const { candidate } = expansionPool[i];
              const { x, y, z } = candidate.center;
              if ((source.x - x) ** 2 + (source.y - y) ** 2 + (source.z - z) ** 2 > radiusSq) continue;
              if (candidate.color && source.anchor && rgbDistance(candidate.color, source.anchor) > EXPANSION_COLOR_VETO) continue;
              if (!passesStatic(i)) continue;
              admittedFlag[i] = 1;
              admitted.push(i);
              next.push({ x, y, z, anchor: source.anchor });
            }
          }
        }
        frontier = next;
      }
      for (const i of admitted) {
        const { candidate, category } = expansionPool[i];
        accept(candidate);
        const trace = diagnosticTraces?.get(candidate.index);
        if (trace) { trace.recovery = { ...trace.recovery, expandInterior: { evaluated: true, accepted: true } }; trace.membershipSource = "expandInterior"; }
        // Pool members were counted in a rejection bucket; keep the counts a partition of the candidates.
        counts[category]--;
      }
      if (diagnosticTraces && expansionEvaluated) for (let i = 0; i < expansionPool.length; i++) {
        const trace = diagnosticTraces.get(expansionPool[i].candidate.index);
        if (trace && expansionEvaluated[i] && !admittedFlag[i]) {
          trace.recovery = { ...trace.recovery, expandInterior: { evaluated: true, accepted: false } };
        }
      }
      expandedCount = admitted.length;
    }
  }

  accepted.sort((a, b) => a - b);
  const indices = Uint32Array.from(new Set(accepted));
  if (diagnosticTraces) {
    const members = new Set(indices);
    for (const trace of diagnosticTraces.values()) trace.finalMember = members.has(trace.splatId);
  }
  // Fit to the accepted Gaussian centres so the box spans the lifted object, not
  // the inset Stage A probe cloud; fall back to the surface hits with no members.
  const obbPoints = acceptedCenters.length > 0 ? acceptedCenters : inliers;
  return finish(indices, fitOBB(obbPoints, { mode: "upright", dominantLayer: options.dominantLayer }), {
    searchVolume,
    scannedCount,
    candidateCount: candidates.length,
    rejectedBackgroundCount: counts.background,
    rejectedPeerCount: counts.peer,
    rejectedScaleCount: rejectedScale,
    rejectedFloorCount: rejectedFloor,
    slabScaleExemptCount: slabScaleExempt,
    upperSurfaceY,
    minHitY,
    peerSurfaceHitsRemoved,
    excludedPeerViews,
    rejectedInsufficientVotesCount: counts.insufficient,
    abstainedOccludedCount: abstainedOccluded,
    shadowScoredAcceptedCount: scoredAccepted,
    shadowWouldRescueCount: shadowWouldRescue,
    shadowWouldRejectCount: shadowWouldReject,
    expandedCount,
    colorRescuedCount: colorRescued,
    depthToleranceByView,
  });
}
