/// <reference types="vite/client" />

import * as THREE from "three";
import { LineMaterial } from "three/addons/lines/LineMaterial.js";
import { LineSegments2 } from "three/addons/lines/LineSegments2.js";
import { LineSegmentsGeometry } from "three/addons/lines/LineSegmentsGeometry.js";
import { TransformControls } from "three/addons/controls/TransformControls.js";
import {
  SparkControls,
  SparkRenderer,
  SplatMesh,
  dyno,
} from "@sparkjsdev/spark";
import {
  getMobileInput,
  getMobileLook,
  initMobileControls,
  isMobileDevice,
} from "./utils/mobileJoystick";
import { HoverTint, OBB } from "./utils/hoverTint";
import {
  fitOBB,
  obbFloorBaseCenter,
  obbTopSurfaceCenter,
  obbWorldToLocal,
  transformObb,
} from "./utils/obbFit";
import { SpatialObjectRegistry } from "./utils/spatialObjectRegistry";
import { carrySupportedDelta, relativeWorldDelta, supportedDescendantIds } from "./utils/supportGraph";
import { searchObjects } from "./spatial/ObjectMatcher";
import type { SearchOptions, SearchQuery } from "./spatial/types";
import {
  ANNOTATION_METADATA_SCHEMA_VERSION,
  parseAnnotationMetadata,
  type AnnotationMetadata,
} from "./spatial/AnnotationMetadata";
import {
  createSceneAnnotationMetadataStore,
  createSceneAnnotationRecord,
  type SceneAnnotationMetadataStore,
  type SceneAnnotationRecord,
} from "./spatial/AnnotationMetadataStore";
import { ChatController } from "./chat/ChatController";
import { ChatPanel } from "./chat/ChatPanel";
import { ChatAnnotationSelection } from "./viewer/ChatAnnotationSelection";
import { captureViewSnapshot, type ViewSnapshot } from "./viewer/ViewSnapshot";
import {
  StaleSnapshotError,
  assertBindingCurrent,
  assertImageSpaceBox,
  assertPoseUnchanged,
  bindSnapshot,
  snapshotSplatRay,
  type LiveWorldState,
  type SnapshotBinding,
} from "./viewer/SnapshotBinding";
import { deriveSearchAttributes } from "./chat/LocalQueryParser";
import GeometricContextManager from "./GeometricContextManager/GeometricContextManager";
import type { DBSCANClusterReport } from "./GeometricContextManager/GeometricContextManager";
import { AnnotationDiagnostics } from "./diagnostics/AnnotationDiagnostics";
import type { DetectionRecorder } from "./diagnostics/AnnotationDiagnostics";
import type { SampleCellProbe } from "./diagnostics/records";
import type { NormalizedBox } from "./diagnostics/types";
import { GaussianObjectHighlighter } from "./utils/gaussianObjectHighlighter";
import { liftCluster } from "./utils/clusterLifter";
import { defaultGaussianMaskColor, GaussianMaskManager } from "./utils/gaussianMaskManager";
import { isNonLodSplat, nonLodSplatRejectionReason } from "./utils/gaussianIndexSupport";
import { dispatchGeminiInference, isDemoInferenceSuppressed } from "./utils/inferenceSuppression";
import type { SelectedMultiViewObject } from "./demo/multiViewDetection.ts";
import { FloatingObjectPill, type TransformGizmoMode } from "./viewer/FloatingObjectPill.ts";
import { BoxEditSession, type BoxEditCaptureView, type BoxEditResult } from "./viewer/BoxEditSession.ts";
import { ManualOutlineSession } from "./viewer/ManualOutlineSession.ts";
import { sampleManualDepthSeeds } from "./viewer/manualDepthSeeds.ts";
import { openManualAnnotationDetails, type ManualObjectDetails } from "./viewer/ManualAnnotationDetails.ts";
import {
  boxContainsSurface,
  clusterAtSurface,
  clusterOutlineHits,
  fitOutlineBox,
  outlineSamplePoints,
  type OutlinePoint,
} from "./viewer/manualAnnotationGeometry.ts";
import { collectSelectionCenters, type SelectionCenters } from "./utils/boxEdit.ts";
import { collectBrushLocalCenters } from "./utils/subtractBrush.ts";
import { SubtractBrushSession, type AdditionBrushApplyResult, type SubtractBrushApplyResult } from "./viewer/SubtractBrushSession.ts";
import { filterAdditionBrushCandidates } from "./utils/additionBrush.ts";
import { DiagnosticSession, classifyOwnership, recordObservedLabelChanges, resolveCommitStatus, runDiagnosticCapture } from "./diagnostics/ownershipDiagnostics.ts";
import {
  inspectGaussianMembership,
  sampleGaussianCandidates,
  type GaussianCandidateOptions,
  type MembershipInspectionOptions,
} from "./diagnostics/sceneInvestigation.ts";

const API_BASE_URL =
  (import.meta.env.VITE_API_BASE_URL as string | undefined)?.replace(/\/+$/, "") ||
  "/api";
const BYPASS_TUNNEL_REMINDER =
  (import.meta.env.VITE_BYPASS_TUNNEL_REMINDER as string | undefined) === "true";
// Experimental Gaussian tinting is opt-in.
const ENABLE_GAUSSIAN_HIGHLIGHTING =
  (import.meta.env.VITE_ENABLE_GAUSSIAN_HIGHLIGHTING as string | undefined) === "true";

// Dev-only opt-in inspection state. Records are cleared on world changes and capped.
const diagnosticSession = new DiagnosticSession();
let diagnosticRunSequence = 0;
let diagnosticCommitSequence = 0;

function showSplatDiagnosticsDialog(getCurrentLabels: () => unknown): void {
  let dialog = document.querySelector<HTMLDialogElement>("#splat-diagnostics-dialog");
  if (!dialog) {
    dialog = document.createElement("dialog");
    dialog.id = "splat-diagnostics-dialog";
    dialog.className = "spatial-diagnostics-dialog spatial-glass";
    dialog.setAttribute("aria-labelledby", "splat-diagnostics-title");
    dialog.innerHTML = `
      <header class="spatial-diagnostics-header">
        <div>
          <h2 id="splat-diagnostics-title">Gaussian diagnostics</h2>
          <p class="spatial-diagnostics-summary"></p>
        </div>
        <div class="spatial-diagnostics-actions">
          <button type="button" data-diagnostics-action="refresh">Refresh</button>
          <button type="button" data-diagnostics-action="copy">Copy JSON</button>
          <button type="button" data-diagnostics-action="close" aria-label="Close diagnostics">×</button>
        </div>
      </header>
      <pre class="spatial-diagnostics-output"></pre>`;
    document.body.append(dialog);
  }

  const summary = dialog.querySelector<HTMLElement>(".spatial-diagnostics-summary")!;
  const output = dialog.querySelector<HTMLPreElement>(".spatial-diagnostics-output")!;
  const render = () => {
    const data = {
      trackedSplatIds: diagnosticSession.ids,
      reports: diagnosticSession.reports,
      currentLabels: getCurrentLabels(),
    };
    const diagnosticSplatIds = diagnosticSession.ids;
    const splatDiagnosticReports = diagnosticSession.reports;
    summary.textContent = diagnosticSplatIds.length === 0
      ? "No splats are being tracked. Set IDs with __sl.setDiagnosticSplatIds([...]) in the DevTools console."
      : splatDiagnosticReports.length === 0
        ? `${diagnosticSplatIds.length} splat${diagnosticSplatIds.length === 1 ? "" : "s"} armed. Complete a multi-view annotation to capture a report.`
        : `${splatDiagnosticReports.length} captured run${splatDiagnosticReports.length === 1 ? "" : "s"} · ${diagnosticSplatIds.length} tracked splat${diagnosticSplatIds.length === 1 ? "" : "s"}`;
    output.textContent = JSON.stringify(data, null, 2);
  };
  const refresh = dialog.querySelector<HTMLButtonElement>('[data-diagnostics-action="refresh"]')!;
  const copy = dialog.querySelector<HTMLButtonElement>('[data-diagnostics-action="copy"]')!;
  const close = dialog.querySelector<HTMLButtonElement>('[data-diagnostics-action="close"]')!;
  refresh.onclick = render;
  copy.onclick = () => {
    void navigator.clipboard?.writeText(output.textContent ?? "");
  };
  close.onclick = () => dialog?.close();
  render();
  if (!dialog.open) dialog.showModal();
}

function buildAnnotateEndpoint(baseUrl: string): string {
  const normalized = baseUrl.replace(/\/+$/, "");

  if (normalized.endsWith("/annotate")) {
    return normalized;
  }
  if (normalized.endsWith("/api")) {
    return `${normalized}/annotate`;
  }
  if (normalized.startsWith("http")) {
    return `${normalized}/api/annotate`;
  }
  return `${normalized}/annotate`;
}

/**
 * Screen-space sample-grid resolution for a sanitized detection box.
 * Unchanged production formula (was inline in samplePointsFromBox); extracted
 * so the dev diagnostics can report the same value the sampler used.
 */
function computeSampleGridSize(box: AnnotationDetection["box"], nonLod: boolean): number {
  const [ymin, xmin, ymax, xmax] = box;
  const area = (xmax - xmin) * (ymax - ymin);
  const minGridSize = 6;
  const maxGridSize = nonLod ? 25 : 6;
  return Math.max(
    minGridSize,
    Math.min(maxGridSize, Math.round(minGridSize + (maxGridSize - minGridSize) * Math.sqrt(area))),
  );
}

interface AnnotationDetection {
  label: string;
  description?: string;
  metadata?: unknown;
  box: [ymin: number, xmin: number, ymax: number, xmax: number];
}

interface DimensionSet {
  width: number;
  height: number;
  depth: number;
}

interface ViewerAnnotation {
  element: HTMLElement;
  position: THREE.Vector3;
  apartmentId: string;
  worldObb?: OBB;
  helper?: LineSegments2;
  fallbackTint?: HoverTint;
  selectionOwner?: GaussianObjectHighlighter;
  selectionId?: number;
  transformObjectId?: string;
  liftedIndices?: Uint32Array;
  initialObb?: OBB;
  currentObb?: OBB;
  initialPivotMatrixInverse?: THREE.Matrix4;
  transformControls?: TransformControls;
  transformHelper?: THREE.Object3D;
  transformPivot?: THREE.Group;
  transformCleanup?: () => void;
  pill?: FloatingObjectPill;
  transformMode?: TransformGizmoMode;
  transformDirty?: boolean;
  sourceObjectId?: string;
  sourceResponseId?: number;
  helperBaseColor?: THREE.Color;
  label?: string;
  description?: string;
  metadata?: AnnotationMetadata;
  /** The box was hand-edited; a later detection must not replace it silently. */
  manualBox?: boolean;
  surfacePoints?: readonly THREE.Vector3[];
  manualSelectionIds?: Uint32Array;
  cardElement?: HTMLElement;
  dimensionsElement?: HTMLElement;
  manualCard?: { label: HTMLButtonElement; title: HTMLElement; details: HTMLElement };
  worldGeneration: number;
  surfaceViews?: import("./segmentation/multiViewGaussianLifter.ts").ViewObservation[];
  surfaceInput?: {
    ids: Uint32Array; centers: Float32Array; scales: Float32Array;
    quaternions: Float32Array; opacities: Float32Array;
    splatWorldMatrix: Float64Array; sceneGeneration: number;
    observations: import("./segmentation/multiViewGaussianLifter.ts").ViewObservation[];
    obb?: OBB;
  };
  surfaceSeedOverlay?: THREE.Points<THREE.BufferGeometry, THREE.PointsMaterial>;
  surfaceSeedsVisible?: boolean;
  clearManualSurfacePreview?: () => void;
}

interface SupportedTransformMember {
  annotation: ViewerAnnotation;
  startDelta: THREE.Matrix4;
}

export class SplatViewer {
  private scene: THREE.Scene;
  private camera: THREE.PerspectiveCamera;
  private renderer: THREE.WebGLRenderer;
  private spark: SparkRenderer;
  private controls: SparkControls;
  private cube!: THREE.Mesh;
  private currentSplat: SplatMesh | null = null;
  private isMobile: boolean = isMobileDevice();
  private cameraRig = new THREE.Group();
  private animateT = dyno.dynoFloat(0);
  private baseTime = 0;
  private splatLoaded = false;
  /** URL of the loaded world; null until a load completes. Read by the demo presentation label. */
  public currentWorldUrl: string | null = null;
  private annotations: ViewerAnnotation[] = [];
  private isSelecting = false;
  // Keep the existing Gemini capture workflow available for the demo and its validators.
  private readonly legacyAnnotationTool = new URLSearchParams(window.location.search).get("annotationMode") === "gemini" ||
    (import.meta.env.DEV && new URLSearchParams(window.location.search).get("demo") === "1");
  private manualOutline: ManualOutlineSession | null = null;
  private manualBoxReview: BoxEditSession | null = null;
  private manualDetailsDialog: HTMLDialogElement | null = null;
  private manualDetailsPreview: LineSegments2 | null = null;
  private releaseManualDialogControls: (() => void) | null = null;
  private openedManualAnnotation: ViewerAnnotation | null = null;
  private manualScenePointer: { id: number; x: number; y: number; moved: boolean } | null = null;
  private annotationCameraLocks = 0;
  // Read synchronously before scene clicks are possible; production defaults on.
  private readonly geminiInferenceEnabled = !isDemoInferenceSuppressed(
    window.location.search,
    import.meta.env.DEV,
  );
  private annotationLoadingEl: HTMLElement | null = null;
  private objectHighlighter: GaussianObjectHighlighter | null = null;
  private activeTransformAnnotation: ViewerAnnotation | null = null;
  private selectedTransformAnnotation: ViewerAnnotation | null = null;
  private worldGeneration = 0;
  private multiViewClearGeneration = 0;
  private annotationSequence = 0;
  private boxEditSession: BoxEditSession | null = null;
  private brushSession: SubtractBrushSession | null = null;
  private brushAnnotation: ViewerAnnotation | null = null;
  private boxEditAnnotation: ViewerAnnotation | null = null;
  private boxEditHelperWasVisible: boolean | undefined;
  private boxEditApplying = false;
  /**
   * Saved Front/Side/Top captures the draft box is projected into while editing.
   * Installed by the demo harness; null means the edit panel has no preview strip.
   */
  public boxEditCaptureSource: (() => readonly BoxEditCaptureView[]) | null = null;
  /**
   * Per-world semantic inventory (Phase 0, registry integration). Created with
   * each successful `loadWorld`, dropped with the world's resources; see
   * `docs/chat-object-search-phase-0-registry.md` for the data contract.
   */
  private spatialRegistry: SpatialObjectRegistry | null = null;
  private annotationMetadataStore: SceneAnnotationMetadataStore | null = null;
  /**
   * Task 1 development-only pipeline diagnostics (dev builds only). Null in
   * production, so every stage call below is skipped. Never feeds back into
   * the annotation pipeline; see src/diagnostics/AnnotationDiagnostics.ts.
   */
  private annotationDiagnostics: AnnotationDiagnostics | null = null;
  private chatController: ChatController | null = null;
  private readonly chatAnnotationSelection = new ChatAnnotationSelection();
  private cameraOrientTarget: THREE.Quaternion | null = null;
  private readonly disposedSplats = new WeakSet<SplatMesh>();
  private readonly geometricContext = new GeometricContextManager();
  private apartments: { id: string; obb: OBB; source?: THREE.Object3D; geomSize?: THREE.Vector3 }[] = [];
  private readonly shaderErrors: string[] = [];
  private static readonly CHAT_SELECTED_COLOR = new THREE.Color(0x38bdf8);

  public lastClusterFit: {
    world: OBB;
    local: OBB;
    points: THREE.Vector3[];
    method: string;
    objectId?: number;
  } | null = null;

  constructor() {
    this.scene = new THREE.Scene();
    this.camera = new THREE.PerspectiveCamera(
      60,
      window.innerWidth / window.innerHeight,
      0.01,
      1000,
    );
    this.cameraRig = new THREE.Group();
    this.cameraRig.add(this.camera);
    this.cameraRig.position.set(0, 0, -3);
    this.cameraRig.rotateY(Math.PI);
    this.scene.add(this.cameraRig);

    this.renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, preserveDrawingBuffer: true });
    if (import.meta.env.DEV) {
      this.renderer.debug.onShaderError = (gl, program, vertexShader, fragmentShader) => {
        this.shaderErrors.push([
          gl.getProgramInfoLog(program),
          gl.getShaderInfoLog(vertexShader),
          gl.getShaderInfoLog(fragmentShader),
        ].filter(Boolean).join("\n"));
      };
    }
    this.renderer.setSize(window.innerWidth, window.innerHeight);
    this.renderer.setPixelRatio(window.devicePixelRatio);
    document.body.appendChild(this.renderer.domElement);
    this.controls = new SparkControls({ canvas: this.renderer.domElement });

    this.spark = new SparkRenderer({ renderer: this.renderer });
    this.scene.add(this.spark);
    if (import.meta.env.DEV) {
      // Task 2.1C: camera + canvas let the diagnostics freeze full click-time
      // camera/viewport state for coordinate validation.
      this.annotationDiagnostics = new AnnotationDiagnostics(
        this.scene,
        this.camera,
        this.renderer.domElement,
      );
    }
    this.cube = this.addBox();
    this.addGroundPlane();
    // Transform, scale, and rotation gizmo disabled for now.
    // this.transformControls = new TransformControls(
    //   this.camera,
    //   this.renderer.domElement,
    // );
    // this.transformControls.attach(this.cube);
    // this.scene.add(this.transformControls.getHelper());
    // this.transformControls.addEventListener("dragging-changed", (event) => {
    //   this.controls.pointerControls.enable = !event.value;
    // });
    this.setMobileControls();
    this.setupEventListeners();
    this.setupAnnotationUI();
    this.setupChatUI();
    // this.setupSelectionBox();
    this.setupClickInteraction();
    this.setupLoadingUI();
    // Demo: treat the green box as an apartment unit. Replace with real OBBs.
    this.registerApartment("demo-cube", this.cube, new THREE.Vector3(0.13, 1, 0.1));
    this.startAnimationLoop();
  }

  private setupLoadingUI() {
    const loadingEl = document.createElement("div");
    loadingEl.className = "annotation-loading hidden";
    loadingEl.innerHTML = `
      <div class="annotation-loading__spinner"></div>
      <span>Fetching annotation...</span>
    `;
    document.body.appendChild(loadingEl);
    this.annotationLoadingEl = loadingEl;
  }

  private setAnnotationLoading(isLoading: boolean) {
    if (!this.annotationLoadingEl) return;
    this.annotationLoadingEl.classList.toggle("hidden", !isLoading);
  }

  private setupEventListeners() {
    window.addEventListener("resize", () => this.onWindowResize());
    window.addEventListener("keydown", (event) => {
      if (this.brushSession || this.manualOutline || this.manualBoxReview || this.manualDetailsDialog) return;
      if (event.repeat || event.ctrlKey || event.metaKey || event.altKey) return;
      const target = event.target;
      const typing = target instanceof HTMLElement &&
        Boolean(target.closest("input, textarea, [contenteditable='true']"));
      if (event.shiftKey && event.key.toLowerCase() === "t") {
        const annotation = this.selectedTransformAnnotation;
        if (typing || !annotation) return;
        if (annotation.pill) annotation.pill.setMode("translate");
        else if (!annotation.transformCleanup) this.attachAnnotationTransform(annotation);
        event.preventDefault();
        return;
      }
      if (event.shiftKey) return;

      if (event.key === "Enter") {
        console.log("Cube position:", this.cube.position.toArray());
        console.log("Cube scale:", this.cube.scale.toArray());
      }
      // Annotation TransformControls installs its T/R mode shortcuts only while active.
    });
  }

  private onWindowResize() {
    if (this.manualOutline) this.closeManualOutline();
    this.camera.aspect = window.innerWidth / window.innerHeight;
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(window.innerWidth, window.innerHeight);
  }

  private startAnimationLoop() {
    let lastTime = performance.now();
    this.renderer.setAnimationLoop((time) => {
      this.controls.update(this.cameraRig);
      if (this.annotationCameraLocks === 0) this.stepCameraOrient();
      this.camera.updateMatrixWorld();
      // this.lockCameraHeightToGround();
      const MOVE_SPEED = 2.0;
      const deltaTime = (time - lastTime) / 1000;
      lastTime = time;
      if (this.splatLoaded) {
        this.baseTime += 1 / 60;
        this.animateT.value = this.baseTime;
      } else {
        this.animateT.value = 0;
      }

      if (!this.activeTransformAnnotation && !this.brushSession && this.annotationCameraLocks === 0) {
        this.updateMobileControls(deltaTime, MOVE_SPEED);
      }
      this.updateAnnotationLabels();
      this.boxEditSession?.update();
      this.manualBoxReview?.update();
      this.brushSession?.update();
      this.renderer.render(this.scene, this.camera);
    });
  }

  private setupClickInteraction() {
    const canvas = this.renderer.domElement;
    canvas.addEventListener("pointerdown", (event) => {
      this.manualScenePointer = event.button === 0
        ? { id: event.pointerId, x: event.clientX, y: event.clientY, moved: false }
        : null;
    });
    window.addEventListener("pointermove", (event) => {
      const pointer = this.manualScenePointer;
      if (pointer?.id === event.pointerId && Math.hypot(event.clientX - pointer.x, event.clientY - pointer.y) > 6) {
        pointer.moved = true;
      }
    }, true);
    window.addEventListener("pointercancel", () => { this.manualScenePointer = null; });
    canvas.addEventListener("click", (e) => {
      const pointer = this.manualScenePointer;
      this.manualScenePointer = null;
      if (this.boxEditSession || this.brushSession || this.manualOutline || this.manualBoxReview || this.manualDetailsDialog) return;

      const rect = canvas.getBoundingClientRect();
      const x = (e.clientX - rect.left) / rect.width;
      const y = (e.clientY - rect.top) / rect.height;
      if (!this.isSelecting) {
        if (pointer && !pointer.moved && Math.hypot(e.clientX - pointer.x, e.clientY - pointer.y) <= 6) {
          this.openManualAnnotationAt(x, y);
        }
        return;
      }
      if (!this.legacyAnnotationTool) return;
      // Freeze the view synchronously, before any await, so the image sent to
      // Gemini, the click hit, and later sampling rays share one camera pose.
      const poseAtClick = Array.from(this.camera.matrixWorld.elements);
      let binding: SnapshotBinding;
      try {
        binding = this.captureBoundSnapshot();
        assertPoseUnchanged(poseAtClick, binding.snapshot);
      } catch (error) {
        console.warn("Annotation request rejected: could not capture a consistent view snapshot.", error);
        return;
      }
      const clickCast = snapshotSplatRay(binding, this.liveWorldState(), x, y);
      const clickWorldPos = clickCast.intersection?.point ?? null;

      console.log(`User clicked at: x=${x.toFixed(2)}, y=${y.toFixed(2)}`);
      this.annotationDiagnostics?.recordClick({
        normalizedX: x,
        normalizedY: y,
        clientX: e.clientX,
        clientY: e.clientY,
        cameraPosition: this.camera.getWorldPosition(new THREE.Vector3()),
        cameraQuaternion: this.camera.getWorldQuaternion(new THREE.Quaternion()),
        ray: clickCast.ray,
        intersection: clickCast.intersection,
      });

      // Trigger the new coordinate-based request
      void this.requestAnnotationFromGemini(x, y, clickWorldPos, binding);
    });
  }

  /** Register an apartment OBB. Pass a source object to keep the OBB synced to it. */
  public registerApartment(id: string, source: THREE.Object3D, geomSize: THREE.Vector3): void;
  public registerApartment(id: string, obb: OBB): void;
  public registerApartment(id: string, a: THREE.Object3D | OBB, geomSize?: THREE.Vector3) {
    if (a instanceof OBB) {
      this.apartments.push({ id, obb: a });
    } else {
      this.apartments.push({ id, obb: OBB.fromObject3D(a, geomSize!), source: a, geomSize });
    }
  }

  private setupAnnotationUI() {
    const btn = document.querySelector<HTMLButtonElement>("#annotationToolButton");
    btn?.setAttribute("aria-pressed", "false");
    if (btn && !this.legacyAnnotationTool) btn.disabled = true;
    btn?.addEventListener("click", () => {
      if (this.legacyAnnotationTool) this.setAnnotationToolActive(!this.isSelecting);
      else if (this.manualOutline) this.closeManualOutline();
      else this.beginManualOutline();
    });
  }

  private setAnnotationToolActive(active: boolean): void {
    this.isSelecting = active;
    const button = document.getElementById("annotationToolButton");
    button?.classList.toggle("active", active);
    button?.setAttribute("aria-pressed", String(active));
  }

  private setManualAnnotationToolReady(ready: boolean): void {
    if (this.legacyAnnotationTool) return;
    const button = document.querySelector<HTMLButtonElement>("#annotationToolButton");
    if (button) button.disabled = !ready;
  }

  private createAnnotationCameraLock(): (locked: boolean) => void {
    let controls: { pointer: boolean; movement: boolean } | null = null;
    return (locked) => {
      if (locked && !controls) {
        controls = { pointer: this.controls.pointerControls.enable, movement: this.controls.fpsMovement.enable };
        this.annotationCameraLocks++;
        this.cameraOrientTarget = null;
        this.controls.pointerControls.enable = false;
        this.controls.fpsMovement.enable = false;
      } else if (!locked && controls) {
        this.controls.pointerControls.enable = controls.pointer;
        this.controls.fpsMovement.enable = controls.movement;
        controls = null;
        this.annotationCameraLocks--;
      }
    };
  }

  private beginManualOutline(): void {
    if (!this.splatLoaded || this.brushSession || this.boxEditSession ||
      this.manualBoxReview || this.manualDetailsDialog) return;
    this.closeManualAnnotationCard();
    if (this.selectedTransformAnnotation) {
      this.selectedTransformAnnotation.pill?.hide();
      this.stopAnnotationTransform(this.selectedTransformAnnotation);
      this.selectedTransformAnnotation = null;
    }
    this.manualScenePointer = null;
    const session = new ManualOutlineSession({
      canvas: this.renderer.domElement,
      setControlsLocked: this.createAnnotationCameraLock(),
      onOutline: (outline, aspect) => void this.fitManualOutline(session, outline, aspect),
      onCancel: () => this.closeManualOutline(),
    });
    this.manualOutline = session;
    this.setAnnotationToolActive(true);
  }

  private closeManualOutline(): void {
    if (!this.manualOutline) return;
    this.manualOutline.dispose();
    this.manualOutline = null;
    this.setAnnotationToolActive(false);
  }

  private async fitManualOutline(
    session: ManualOutlineSession,
    outline: readonly OutlinePoint[],
    aspect: number,
  ): Promise<void> {
    const retry = () => session.retry("Too few connected surface points. Try a tighter outline or a clearer view.");
    try {
      const samples = outlineSamplePoints(outline, aspect);
      const binding = this.captureBoundSnapshot();
      const hits: THREE.Vector3[] = [];
      let nextYield = 0;
      for (const sample of samples) {
        if (performance.now() >= nextYield) {
          await new Promise(requestAnimationFrame);
          if (this.manualOutline !== session) return;
          nextYield = performance.now() + 16;
        }
        const hit = this.getAnnotationPosition(binding, sample.x, sample.y);
        if (hit) hits.push(hit);
      }
      if (this.manualOutline !== session) return;
      const clusters = clusterOutlineHits(this.geometricContext, hits);
      const review = (cluster: readonly THREE.Vector3[]) => {
        const obb = fitOutlineBox(cluster);
        if (!obb) {
          retry();
          return;
        }
        this.closeManualOutline();
        this.reviewManualBox(obb, cluster);
      };
      if (clusters.length === 0) retry();
      else if (clusters.length > 1) {
        session.chooseCluster((seed) => {
          const hit = this.getAnnotationPosition(binding, seed.x, seed.y);
          const cluster = hit && clusterAtSurface(clusters, hit);
          if (cluster) review(cluster);
          else session.setStatus("No surface hit. Click another part of the object, or redraw.");
        }, () => review(clusters[0]));
      } else review(clusters[0]);
    } catch (error) {
      if (this.manualOutline !== session) return;
      console.error("[manual-annotation] Could not fit the outline:", error);
      session.retry("Could not fit the outline. Try drawing it again.");
    }
  }

  private reviewManualBox(obb: OBB, points?: readonly THREE.Vector3[], details?: ManualObjectDetails): void {
    this.manualBoxReview = new BoxEditSession({
      scene: this.scene,
      camera: this.camera,
      domElement: this.renderer.domElement,
      label: details?.name || "New object",
      applyLabel: "Next",
      dimensionUnit: "units",
      obb,
      color: SplatViewer.CHAT_SELECTED_COLOR,
      captures: [],
      selection: null,
      previewSplat: this.currentSplat && isNonLodSplat(this.currentSplat) ? this.currentSplat : undefined,
      poseBlocked: false,
      setControlsLocked: this.createAnnotationCameraLock(),
      onResetPose: () => null,
      onApply: ({ obb: reviewed }) => {
        this.closeManualBoxReview();
        this.enterManualObjectDetails(reviewed, points, details);
      },
      onCancel: () => this.closeManualBoxReview(),
    });
  }

  private closeManualBoxReview(): void {
    this.manualBoxReview?.dispose();
    this.manualBoxReview = null;
  }

  private enterManualObjectDetails(obb: OBB, points?: readonly THREE.Vector3[], initial?: ManualObjectDetails): void {
    const preview = this.createAnnotationWireframe(obb, SplatViewer.CHAT_SELECTED_COLOR);
    this.scene.add(preview);
    this.manualDetailsPreview = preview;
    this.showManualDialog(openManualAnnotationDetails({
      initial,
      dimensions: SplatViewer.formatManualDimensions(obb),
      onBack: (details) => {
        this.closeManualDialog();
        this.reviewManualBox(obb, points, details);
      },
      onSave: (details) => this.saveManualAnnotation(obb, details, points),
      onCancel: () => this.closeManualDialog(),
    }));
  }

  private showManualDialog(dialog: HTMLDialogElement): void {
    const setControlsLocked = this.createAnnotationCameraLock();
    setControlsLocked(true);
    this.releaseManualDialogControls = () => setControlsLocked(false);
    this.manualDetailsDialog = dialog;
    document.body.append(dialog);
    dialog.showModal();
  }

  private closeManualDialog(): void {
    this.manualDetailsDialog?.close();
    this.manualDetailsDialog?.remove();
    this.manualDetailsDialog = null;
    this.releaseManualDialogControls?.();
    this.releaseManualDialogControls = null;
    const preview = this.manualDetailsPreview;
    if (preview) {
      preview.removeFromParent();
      preview.geometry.dispose();
      preview.material.dispose();
      this.manualDetailsPreview = null;
    }
  }

  private static manualMetadata(details: ManualObjectDetails): AnnotationMetadata {
    return {
      schemaVersion: ANNOTATION_METADATA_SCHEMA_VERSION,
      category: details.category || undefined,
      description: details.description || undefined,
      attributes: details.location ? { location: details.location } : {},
      provenance: { source: "manual" },
    };
  }

  private static dimensionsOf(obb: OBB): DimensionSet {
    return { width: obb.size.x, height: obb.size.y, depth: obb.size.z };
  }

  private static formatManualDimensions(obb: OBB): string {
    const { width, height, depth } = SplatViewer.dimensionsOf(obb);
    const dimensions = [width, height, depth].map((value) => value.toFixed(2)).join(" × ");
    return `${dimensions} scene units (W × H × D)`;
  }

  private saveManualAnnotation(obb: OBB, details: ManualObjectDetails, surfacePoints?: readonly THREE.Vector3[]): boolean {
    const splat = this.currentSplat;
    const store = this.annotationMetadataStore;
    if (!splat || !this.splatLoaded || !store) return false;
    let annotationId: string;
    let localObb: OBB;
    try {
      localObb = obbWorldToLocal(obb, splat);
      annotationId = `annotation-${Math.max(this.annotationSequence, store.maxAnnotationSequence()) + 1}`;
    } catch (error) {
      console.error("[manual-annotation] Could not prepare the object for saving:", error);
      return false;
    }
    const position = obbTopSurfaceCenter(obb);
    const dimensions = SplatViewer.dimensionsOf(obb);
    const metadata = SplatViewer.manualMetadata(details);
    const manualBox = true;
    if (!this.persistAnnotationMetadata({ apartmentId: annotationId, position, worldObb: obb, manualBox, surfacePoints },
      details.name, metadata.description, metadata, dimensions)) return false;
    const annotation = this.createAnnotationElement(position, details.name, {
      annotationId, worldObb: obb, localObb, dimensions, metadata, description: metadata.description,
      manualBox, surfacePoints, persistMetadata: false,
    });
    this.closeManualDialog();
    this.openManualAnnotationCard(annotation);
    return true;
  }

  private openManualAnnotationAt(x: number, y: number): void {
    const manual = this.annotations.filter((annotation) => annotation.manualCard && annotation.worldObb);
    if (!this.splatLoaded || manual.length === 0) return;
    this.camera.updateWorldMatrix(true, false);
    const point = this.splatRay(x, y)?.intersection?.point;
    const hits = point ? manual.filter((annotation) => boxContainsSurface(annotation.worldObb!, point)) : [];
    if (hits.length === 1) this.openManualAnnotationCard(hits[0]);
    else {
      this.closeManualAnnotationCard();
      if (hits.length > 1) this.chooseManualAnnotation(hits);
    }
  }

  private chooseManualAnnotation(annotations: readonly ViewerAnnotation[]): void {
    const dialog = document.createElement("dialog");
    dialog.className = "manual-object-dialog";
    dialog.setAttribute("aria-label", "Choose an object");
    const title = document.createElement("h2");
    title.textContent = "Choose an object";
    dialog.append(title);
    for (const annotation of annotations) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "toolbar-btn";
      const location = annotation.metadata?.attributes.location;
      button.textContent = location ? `${annotation.label} · ${location}` : annotation.label ?? "Object";
      button.onclick = () => {
        this.closeManualDialog();
        this.openManualAnnotationCard(annotation);
      };
      dialog.append(button);
    }
    const cancel = document.createElement("button");
    cancel.type = "button";
    cancel.className = "toolbar-btn";
    cancel.textContent = "Cancel";
    cancel.onclick = () => this.closeManualDialog();
    dialog.append(cancel);
    dialog.oncancel = (event) => {
      event.preventDefault();
      this.closeManualDialog();
    };
    this.showManualDialog(dialog);
  }

  private openManualAnnotationCard(annotation: ViewerAnnotation): void {
    if (!annotation.manualCard || !this.annotations.includes(annotation)) return;
    if (this.openedManualAnnotation !== annotation) this.closeManualAnnotationCard();
    if (this.selectedTransformAnnotation) {
      this.selectedTransformAnnotation.pill?.hide();
      this.stopAnnotationTransform(this.selectedTransformAnnotation);
      this.selectedTransformAnnotation = null;
    }
    this.openedManualAnnotation = annotation;
    annotation.manualCard.label.setAttribute("aria-expanded", "true");
    if (annotation.cardElement) annotation.cardElement.style.display = "block";
    if (annotation.helper) annotation.helper.visible = true;
  }

  private closeManualAnnotationCard(): void {
    const annotation = this.openedManualAnnotation;
    if (!annotation) return;
    annotation.clearManualSurfacePreview?.();
    annotation.manualCard?.label.setAttribute("aria-expanded", "false");
    if (annotation.cardElement) annotation.cardElement.style.display = "none";
    if (annotation.helper) annotation.helper.visible = false;
    this.openedManualAnnotation = null;
  }

  private addManualSurfaceAction(annotation: ViewerAnnotation, card: HTMLElement, closeButton: HTMLButtonElement): void {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "close-btn";
    button.textContent = "Extract Surface";
    const status = document.createElement("p");
    status.className = "surface-extraction-preview";
    status.setAttribute("role", "status");
    status.hidden = true;
    const seedButton = document.createElement("button");
    seedButton.type = "button";
    seedButton.className = "close-btn";
    seedButton.textContent = "Preview Depth Seeds";
    seedButton.hidden = true;
    const seedStatus = document.createElement("p");
    seedStatus.className = "surface-extraction-preview";
    seedStatus.setAttribute("role", "status");
    seedStatus.hidden = true;
    const brushButtons = (["add", "subtract"] as const).map((mode) => {
      const control = document.createElement("button");
      control.type = "button";
      control.className = "close-btn";
      control.textContent = mode === "add" ? "Add Gaussians" : "Subtract Gaussians";
      control.hidden = true;
      control.addEventListener("click", (event) => {
        event.stopPropagation();
        const error = this.beginManualSelectionBrush(annotation, mode, () => button.click());
        if (error) status.textContent = error;
      });
      return control;
    });
    let revision = 0;
    let preview: GaussianMaskManager | undefined;

    const clearSeeds = () => {
      const points = annotation.surfaceSeedOverlay;
      points?.removeFromParent();
      points?.geometry.dispose();
      points?.material.dispose();
      annotation.surfaceSeedOverlay = undefined;
    };
    const clear = () => {
      revision++;
      clearSeeds();
      preview?.dispose();
      preview = undefined;
      annotation.surfaceInput = undefined;
      button.disabled = false;
      status.hidden = true;
      seedButton.disabled = false;
      seedButton.hidden = true;
      seedStatus.hidden = true;
      for (const control of brushButtons) {
        control.disabled = false;
        control.hidden = true;
      }
    };
    annotation.clearManualSurfacePreview = clear;

    button.addEventListener("click", async (event) => {
      event.stopPropagation();
      clear();
      const request = revision;
      const splat = this.currentSplat;
      const box = annotation.worldObb;
      const current = () => request === revision && this.openedManualAnnotation === annotation &&
        this.currentSplat === splat && annotation.worldGeneration === this.worldGeneration;
      status.hidden = false;
      if (!splat || !box || !current()) {
        status.textContent = "Extraction unavailable. Open a saved annotation with a fitted box in the current scene.";
        return;
      }
      const unsupported = nonLodSplatRejectionReason(splat);
      if (unsupported) {
        status.textContent = `Extraction unavailable: ${unsupported}.`;
        return;
      }

      button.disabled = true;
      status.textContent = "Resolving Gaussians inside the annotation box…";
      const obb = new OBB(box);
      try {
        // The box initializes the selection until a brush commits exact membership.
        const indices = annotation.manualSelectionIds ??
          (await liftCluster(splat, obb, { minOpacity: 0.05 })).indices;
        if (!current()) return;
        const candidates = new Set(indices);
        const ids: number[] = [];
        const centers = new Float32Array(indices.length * 3);
        const scales = new Float32Array(indices.length * 3);
        const quaternions = new Float32Array(indices.length * 4);
        const opacities = new Float32Array(indices.length);
        if (candidates.size) splat.forEachSplat((id, center, scale, quaternion, opacity) => {
          if (!candidates.delete(id)) return;
          const index = ids.length;
          ids.push(id);
          center.toArray(centers, index * 3);
          scale.toArray(scales, index * 3);
          quaternion.toArray(quaternions, index * 4);
          opacities[index] = opacity;
        });
        if (!ids.length) {
          status.textContent = "Resolved 0 Gaussians. Adjust the annotation box and try again.";
          return;
        }

        const mask = await GaussianMaskManager.create(splat, { strength: 0.58 });
        if (!current()) {
          mask.dispose();
          return;
        }
        preview = mask;
        mask.setLabelColor(1, [0.02, 0.72, 0.94]);
        mask.replaceLabel(1, ids);
        annotation.surfaceInput = {
          ids: Uint32Array.from(ids),
          centers: centers.subarray(0, ids.length * 3),
          scales: scales.subarray(0, ids.length * 3),
          quaternions: quaternions.subarray(0, ids.length * 4),
          opacities: opacities.subarray(0, ids.length),
          splatWorldMatrix: new Float64Array(splat.matrixWorld.elements),
          sceneGeneration: annotation.worldGeneration,
          observations: [],
          obb,
        };
        status.textContent = `Resolved ${ids.length.toLocaleString()} Gaussians. Selection shown in cyan.`;
        seedButton.hidden = false;
        for (const control of brushButtons) control.hidden = false;
      } catch (error) {
        if (!current()) return;
        preview?.dispose();
        preview = undefined;
        console.error("[manual-surface] Could not preview the selection:", error);
        status.textContent = "Could not preview the Gaussian selection. Try Extract Surface again.";
      } finally {
        if (current()) button.disabled = false;
      }
    });

    seedButton.addEventListener("click", async (event) => {
      event.stopPropagation();
      const splat = this.currentSplat;
      const input = annotation.surfaceInput;
      const box = input?.obb;
      if (!splat || !box || input.sceneGeneration !== this.worldGeneration ||
          this.openedManualAnnotation !== annotation) return;
      const request = revision;
      const current = () => request === revision && this.currentSplat === splat &&
        this.worldGeneration === input.sceneGeneration && this.openedManualAnnotation === annotation;

      clearSeeds();
      seedButton.disabled = true;
      for (const control of brushButtons) control.disabled = true;
      seedStatus.hidden = false;
      seedStatus.textContent = "Sampling depth from the current camera…";
      try {
        // Preserve the click-time pose while raycasts yield between batches.
        this.camera.updateWorldMatrix(true, false);
        const camera = this.camera.clone(false);
        this.camera.matrixWorld.decompose(camera.position, camera.quaternion, camera.scale);
        camera.updateMatrixWorld(true);
        splat.updateWorldMatrix(true, false);
        const result = await sampleManualDepthSeeds(box, camera,
          (u, v) => this.splatRay(u, v, camera)?.intersection?.point ?? null, current);
        if (!result || !current()) return;

        const { points, sampled, missed, rejected } = result;
        if (points.length) {
          const toLocal = splat.matrixWorld.clone().invert();
          const geometry = new THREE.BufferGeometry().setFromPoints(points.map((point) => point.applyMatrix4(toLocal)));
          const material = new THREE.PointsMaterial({
            color: 0xff3bd4, size: 6, sizeAttenuation: false,
            transparent: true, depthTest: false, depthWrite: false,
          });
          const overlay = new THREE.Points(geometry, material);
          overlay.name = "manual-depth-seeds";
          overlay.renderOrder = 1000;
          splat.add(overlay);
          annotation.surfaceSeedOverlay = overlay;
        }
        const detail = points.length ? "Seeds shown in magenta." : "Aim at the tabletop and preview again.";
        seedStatus.textContent = `Accepted ${points.length} of ${sampled} rays · ${missed} missed · ${rejected} outside box. ${detail}`;
      } catch (error) {
        if (!current()) return;
        console.error("[manual-surface] Could not preview depth seeds:", error);
        seedStatus.textContent = "Could not preview depth seeds. Try again.";
      } finally {
        if (current()) {
          seedButton.disabled = false;
          for (const control of brushButtons) control.disabled = false;
        }
      }
    });

    card.insertBefore(button, closeButton);
    for (const control of brushButtons) card.insertBefore(control, closeButton);
    card.insertBefore(seedButton, closeButton);
    card.appendChild(status);
    card.appendChild(seedStatus);
  }

  private beginManualSelectionBrush(
    annotation: ViewerAnnotation,
    mode: "add" | "subtract",
    refreshPreview: () => void,
  ): string | undefined {
    const splat = this.currentSplat;
    const input = annotation.surfaceInput;
    const box = input?.obb;
    const card = annotation.cardElement;
    const current = () => this.currentSplat === splat && this.worldGeneration === input?.sceneGeneration &&
      this.openedManualAnnotation === annotation && annotation.surfaceInput === input;
    if (!splat || !input || !box || !card || !current() || this.brushSession || this.boxEditSession ||
      this.manualOutline || this.manualBoxReview || this.manualDetailsDialog) {
      return "Open the manual annotation and run Extract Surface before brushing.";
    }
    if (splat.worldModifiers?.length || splat.skinning || splat.covSplats ||
      (splat as SplatMesh & { rgbaDisplaceEdits?: unknown }).rgbaDisplaceEdits) {
      return "Brushing requires unmodified Gaussian centers.";
    }
    const canvas = this.renderer.domElement;
    const viewport = canvas.getBoundingClientRect();
    if (viewport.width <= 0 || viewport.height <= 0 ||
      Math.abs(this.camera.aspect - viewport.width / viewport.height) > 1e-3) {
      return "Brushing requires the camera projection to match the canvas.";
    }
    const identity = new THREE.Matrix4();
    const getWorld = () => {
      splat.updateWorldMatrix(true, false);
      return splat.matrixWorld;
    };
    const capturedWorld = getWorld().clone();
    const hasClaim = (id: number) => (this.objectHighlighter?.mask.getClaimingLabels(id).length ?? 0) > 0;
    const apply = (ids: Uint32Array, validate: () => boolean) => {
      if (!validate() || this.brushSession !== session) {
        session.setError("The selection changed. Reopen the brush and try again.");
        return;
      }
      annotation.manualSelectionIds = ids;
      this.endBrush(annotation, { reopen: true });
      refreshPreview();
    };
    const session = new SubtractBrushSession({
      scene: this.scene,
      camera: this.camera,
      domElement: canvas,
      label: annotation.label ?? "Object",
      mode,
      committedIds: input.ids,
      ids: mode === "subtract" ? input.ids : new Uint32Array(),
      localCenters: mode === "subtract" ? input.centers : new Float32Array(),
      labelDelta: identity,
      splatWorld: capturedWorld,
      getCurrentLabelDelta: () => identity,
      getCurrentSplatWorld: getWorld,
      isCurrent: current,
      setControlsLocked: this.createAnnotationCameraLock(),
      onApply: (result, validate) => apply(result.selectedIndices, validate),
      onApplyAdd: (result, validate) => {
        if (result.addedIndices.some(hasClaim)) {
          session.setError("Another annotation claimed a pending addition. Refresh candidates and try again.");
          return;
        }
        const ids = new Uint32Array(result.expectedIndices.length + result.addedIndices.length);
        ids.set(result.expectedIndices);
        ids.set(result.addedIndices, result.expectedIndices.length);
        apply(ids.sort(), validate);
      },
      onRefreshCandidates: async (margin) => {
        if (!current()) throw new Error("The selection changed. Reopen the brush.");
        const lifted = await liftCluster(splat, box, { margin, minOpacity: 0.05, includePositions: true });
        if (!current() || !capturedWorld.equals(getWorld())) throw new Error("The scene changed during candidate refresh.");
        return filterAdditionBrushCandidates(lifted, input.ids, hasClaim);
      },
      onCancel: () => this.endBrush(annotation, { reopen: true }),
    });
    this.brushSession = session;
    this.brushAnnotation = annotation;
    card.style.display = "none";
  }

  private editManualAnnotationDetails(annotation: ViewerAnnotation): void {
    const { worldObb } = annotation;
    if (!worldObb || !annotation.manualCard || this.manualDetailsDialog || this.boxEditSession || this.brushSession) return;
    this.showManualDialog(openManualAnnotationDetails({
      initial: {
        name: annotation.label ?? "",
        category: annotation.metadata?.category ?? "",
        location: String(annotation.metadata?.attributes.location ?? ""),
        description: annotation.description ?? "",
      },
      dimensions: SplatViewer.formatManualDimensions(worldObb),
      onCancel: () => this.closeManualDialog(),
      onSave: (details) => {
        if (!this.annotations.includes(annotation) || !this.annotationMetadataStore) return false;
        const metadata = SplatViewer.manualMetadata(details);
        if (!this.persistAnnotationMetadata(annotation, details.name, metadata.description, metadata,
          SplatViewer.dimensionsOf(worldObb))) return false;
        annotation.label = details.name;
        annotation.description = metadata.description;
        annotation.metadata = metadata;
        this.updateManualCardDetails(annotation);
        if (this.spatialRegistry?.has(annotation.apartmentId)) {
          this.spatialRegistry.update(annotation.apartmentId, {
            semanticLabel: details.name,
            metadata,
            attributes: this.annotationSearchAttributes(details.name, metadata.description, metadata, true),
          });
          this.chatController?.inventoryChanged();
        }
        this.closeManualDialog();
        return true;
      },
    }));
  }

  private updateManualCardDetails(annotation: ViewerAnnotation): void {
    const card = annotation.manualCard;
    if (!card) return;
    card.label.textContent = annotation.label ?? "";
    card.title.textContent = annotation.label ?? "";
    card.details.replaceChildren();
    const location = annotation.metadata?.attributes.location;
    const category = annotation.metadata?.category;
    if (location || category) {
      const list = document.createElement("dl");
      for (const [label, value] of [["Category", category], ["Location", location]] as const) {
        if (typeof value !== "string" || !value) continue;
        const term = document.createElement("dt");
        term.textContent = label;
        const description = document.createElement("dd");
        description.textContent = String(value);
        list.append(term, description);
      }
      card.details.append(list);
    }
    if (annotation.description) {
      const description = document.createElement("p");
      description.textContent = annotation.description;
      card.details.append(description);
    }
  }

  private setupChatUI(): void {
    const panel = new ChatPanel(
      (message) => { void this.chatController?.submitQuery(message); },
      () => this.chatController?.clearConversation(),
      (annotationId, messageId) => {
        this.chatController?.selectAnnotation(annotationId, messageId);
        if (this.chatAnnotationSelection.has(annotationId)) this.orientCameraToAnnotation(annotationId);
      },
      (annotationIds, messageId) => this.chatController?.selectAnnotations(annotationIds, messageId),
      () => this.chatController?.clearSelection(),
    );
    this.chatController = new ChatController(
      () => this.spatialRegistry?.list() ?? null,
      (state) => panel.render(state),
      (inventory, query) => searchObjects(inventory, query, {
        relations: query.relation ? this.spatialRegistry?.listRelations() : undefined,
      }),
      () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())),
      {
        setChatSelection: (annotationIds) => this.setChatSelection(annotationIds),
        clearChatSelection: () => this.clearChatSelection(),
      },
    );
  }
  private updateAnnotationLabels() {
    const viewport = this.renderer.domElement.getBoundingClientRect();
    this.annotations.forEach((ann) => {
      // Check if element exists
      if (!ann.element) return;

      // Project 3D point to NDC
      const pos = ann.position.clone().project(this.camera);

      // Hide if behind camera (pos.z > 1) or out of frustum
      if (ann.manualCard) {
        const offscreen = pos.z < -1 || pos.z > 1 || Math.abs(pos.x) > 1 || Math.abs(pos.y) > 1;
        ann.element.classList.toggle("annotation-container--offscreen", offscreen);
        ann.element.style.display = offscreen && this.openedManualAnnotation !== ann ? "none" : "block";
        ann.element.style.left = `${viewport.left + (pos.x * 0.5 + 0.5) * viewport.width}px`;
        ann.element.style.top = `${viewport.top + (-pos.y * 0.5 + 0.5) * viewport.height}px`;
      } else if (pos.z > 1) {
        ann.element.style.display = "none";
      } else {
        ann.element.style.display = "block";
        // Convert NDC (-1 to 1) to screen pixels
        const x = (pos.x * 0.5 + 0.5) * window.innerWidth;
        const y = (-pos.y * 0.5 + 0.5) * window.innerHeight;
        ann.element.style.left = `${x}px`;
        ann.element.style.top = `${y}px`;
      }
      ann.pill?.updatePosition(ann.position, this.camera, viewport);
    });
  }

  private updateMobileControls(deltaTime: number, moveSpeed: number) {
    if (!this.isMobile) {
      return;
    }

    const input = getMobileInput();
    const look = getMobileLook();
    const LOOK_SPEED = 0.005;

    if (look.x !== 0 || look.y !== 0) {
      this.cameraRig.rotateY(-look.x * LOOK_SPEED);
      this.camera.rotateX(-look.y * LOOK_SPEED);

      const maxPitch = Math.PI / 2.1;
      this.camera.rotation.x = Math.max(
        -maxPitch,
        Math.min(maxPitch, this.camera.rotation.x),
      );
    }

    if (input.x !== 0 || input.y !== 0) {
      const move = new THREE.Vector3(input.x, 0, input.y);
      move.multiplyScalar(moveSpeed * deltaTime);
      move.applyQuaternion(this.cameraRig.quaternion);
      move.y = 0; // Stay grounded — don't let pitch affect vertical position
      this.cameraRig.position.add(move);
    }
  }

  private setMobileControls() {
    // const info = document.getElementById('info');

    if (this.isMobile) {
      initMobileControls({
        joystickSize: 140,
        knobSize: 60,
        marginLeft: 40,
        marginBottom: 40,
      });
    }
  }

  private addGroundPlane() {
    const geometry = new THREE.PlaneGeometry(100, 100);
    const material = new THREE.MeshStandardMaterial({
      color: 0xffffff,
      roughness: 0.8,
      metalness: 0.1,
      side: THREE.DoubleSide,
    });

    const plane = new THREE.Mesh(geometry, material);
    plane.name = "GroundPlane";
    plane.rotation.x = -Math.PI / 2; // horizontal floor
    plane.position.set(0, -1.7, 0);
    plane.visible = true;
    plane.receiveShadow = false;

    this.scene.add(plane);
  }

  private addBox(): THREE.Mesh {
    const geometry = new THREE.BoxGeometry(0.13, 1, 0.1);
    const material = new THREE.MeshBasicMaterial({
      color: 0x00ff00,
      transparent: true,
      opacity: 0,
      depthWrite: false,
    });
    const box = new THREE.Mesh(geometry, material);
    box.name = "GreenBox";
    box.position.set(-0.6797355047276763, -1.108790598191884, -1.3153952040011012);
    box.scale.set(-2.8098998190647926, 0.25, 2.6582629401302826);
    this.scene.add(box);
    return box;
  }

  private disposeSplat(splat: SplatMesh): void {
    if (this.disposedSplats.has(splat)) return;
    this.disposedSplats.add(splat);
    splat.removeFromParent();
    splat.dispose();
  }

  private removeAnnotationVisual(
    annotation: ViewerAnnotation,
    options: { removeMetadata?: boolean; notifyInventory?: boolean } = {},
  ): void {
    if (this.openedManualAnnotation === annotation) {
      this.closeManualDialog();
      this.closeManualAnnotationCard();
    }
    if (this.boxEditAnnotation === annotation) this.endBoxEdit(annotation, { reopen: false });
    if (this.brushAnnotation === annotation) this.endBrush(annotation, { reopen: false });
    this.stopAnnotationTransform(annotation);
    if (this.selectedTransformAnnotation === annotation) this.selectedTransformAnnotation = null;
    const removeMetadata = options.removeMetadata ?? true;
    this.removeChatSelectionId(annotation.apartmentId);
    // Unregister happens here so single deletes, clear-all, and world switches
    // all leave the registry without the removed annotation's spatial object.
    this.spatialRegistry?.remove(annotation.apartmentId);
    if (removeMetadata) {
      try {
        this.annotationMetadataStore?.remove(annotation.apartmentId);
      } catch (error) {
        console.error(`[annotation-metadata] Failed to remove ${annotation.apartmentId}:`, error);
      }
    }
    if (options.notifyInventory !== false) this.chatController?.inventoryChanged();
    annotation.element.remove();
    annotation.surfaceSeedOverlay?.removeFromParent();
    annotation.surfaceSeedOverlay?.geometry.dispose();
    annotation.surfaceSeedOverlay?.material.dispose();
    annotation.surfaceSeedOverlay = undefined;
    annotation.pill?.dispose();
    this.apartments = this.apartments.filter((item) => item.id !== annotation.apartmentId);
    // Dev diagnostics: drop this annotation's 3D diagnostic objects (records stay).
    this.annotationDiagnostics?.detachAnnotation(annotation.apartmentId);
    if (annotation.helper) {
      annotation.helper.removeFromParent();
      annotation.helper.geometry.dispose();
      const materials = Array.isArray(annotation.helper.material)
        ? annotation.helper.material
        : [annotation.helper.material];
      for (const material of materials) material.dispose();
      annotation.helper = undefined;
    }
    annotation.fallbackTint?.dispose();
    annotation.fallbackTint = undefined;
  }

  private clearAnnotationVisuals(options: { removeMetadata?: boolean } = {}): void {
    for (const annotation of this.annotations) this.removeAnnotationVisual(annotation, options);
    this.annotations = [];
  }

  private clearWorldResources(): void {
    this.setManualAnnotationToolReady(false);
    this.closeManualOutline();
    this.closeManualBoxReview();
    this.closeManualDialog();
    if (import.meta.env.DEV) diagnosticSession.onSceneChange();
    if (this.boxEditAnnotation) this.endBoxEdit(this.boxEditAnnotation, { reopen: false });
    if (this.brushAnnotation) this.endBrush(this.brushAnnotation, { reopen: false });
    this.clearChatSelection();
    // Dev diagnostics: worlds never share records or visualization objects.
    this.annotationDiagnostics?.clear();
    this.annotationDiagnostics?.setSplat(null);
    // Annotations unregister (while the registry is still alive) one by one,
    // then the per-world registry itself is dropped with the world. Persisted
    // records stay scene-keyed so the same scene can be restored on reload.
    this.clearAnnotationVisuals({ removeMetadata: false });
    this.spatialRegistry = null;
    this.annotationMetadataStore = null;
    this.objectHighlighter?.dispose();
    this.objectHighlighter = null;
    if (this.currentSplat) this.disposeSplat(this.currentSplat);
    this.currentSplat = null;
    this.splatLoaded = false;
    this.currentWorldUrl = null;
    this.lastClusterFit = null;
  }

  public async clearAllSelections(): Promise<void> {
    this.closeManualOutline();
    this.closeManualBoxReview();
    this.closeManualDialog();
    this.multiViewClearGeneration++;
    this.clearChatSelection();
    const owner = this.objectHighlighter;
    this.clearAnnotationVisuals({ removeMetadata: true });
    this.lastClusterFit = null;
    await owner?.clearAll();
  }

  public setChatSelection(annotationIds: readonly string[]): void {
    const validIds = new Set(this.annotations.map((annotation) => annotation.apartmentId));
    this.chatAnnotationSelection.set(annotationIds, validIds);
    this.updateChatSelectionVisuals();
  }

  /** Smoothly turns the camera (in place) to face an annotation's tag. */
  public orientCameraToAnnotation(annotationId: string): void {
    const annotation = this.annotations.find((a) => a.apartmentId === annotationId);
    if (!annotation) return;
    this.cameraRig.updateMatrixWorld(true);
    const eye = new THREE.Vector3();
    this.camera.getWorldPosition(eye);
    const dir = annotation.position.clone().sub(eye);
    const horizontal = Math.hypot(dir.x, dir.z);
    if (dir.lengthSq() < 1e-8) return;
    const yaw = Math.atan2(-dir.x, -dir.z);
    const pitch = Math.atan2(dir.y, horizontal);
    // SparkControls stores yaw+pitch on the rig quaternion (YXZ order).
    this.cameraOrientTarget = new THREE.Quaternion().setFromEuler(
      new THREE.Euler(pitch, yaw, 0, "YXZ"),
    );
  }

  private stepCameraOrient(): void {
    const target = this.cameraOrientTarget;
    if (!target) return;
    this.cameraRig.quaternion.slerp(target, 0.15);
    if (this.cameraRig.quaternion.angleTo(target) < 1e-3) {
      this.cameraRig.quaternion.copy(target);
      this.cameraOrientTarget = null;
    }
  }

  public clearChatSelection(): void {
    if (!this.chatAnnotationSelection.clear()) return;
    this.updateChatSelectionVisuals();
  }

  public getChatSelection(): string[] {
    return this.chatAnnotationSelection.getSelectedIds();
  }

  private removeChatSelectionId(annotationId: string): void {
    if (!this.chatAnnotationSelection.remove(annotationId)) return;
    this.updateChatSelectionVisuals();
  }

  private updateChatSelectionVisuals(): void {
    for (const annotation of this.annotations) {
      const selected = this.chatAnnotationSelection.has(annotation.apartmentId);
      annotation.element.classList.toggle("annotation-container--chat-selected", selected);
      if (!annotation.helper) continue;

      if (!annotation.helperBaseColor) {
        const material = annotation.helper.material as LineMaterial;
        annotation.helperBaseColor = material.color.clone();
      }
      const material = annotation.helper.material as LineMaterial;
      material.color.copy(selected
        ? SplatViewer.CHAT_SELECTED_COLOR
        : annotation.helperBaseColor);
    }
  }

  private detachAnnotation(
    annotation: ViewerAnnotation,
    options?: { removeMetadata?: boolean; notifyInventory?: boolean },
  ): boolean {
    const index = this.annotations.indexOf(annotation);
    if (index < 0) return false;
    this.annotations.splice(index, 1);
    this.removeAnnotationVisual(annotation, options);
    return true;
  }

  public async removeAnnotation(annotation: ViewerAnnotation): Promise<void> {
    if (!this.detachAnnotation(annotation)) return;
    if (annotation.selectionOwner && annotation.selectionId !== undefined) {
      await annotation.selectionOwner.clear(annotation.selectionId);
    }
  }

  public async loadWorld(url: string): Promise<boolean> {
    const generation = ++this.worldGeneration;
    this.chatController?.setSceneStatus("loading");
    this.clearWorldResources();

    const splat = new SplatMesh({ url });
    splat.quaternion.set(1, 0, 0, 0);
    splat.position.set(0, -1.5, 0);
    this.currentSplat = splat;
    this.scene.add(splat);
    // Dev diagnostics: freeze the splat's world transform into click snapshots.
    this.annotationDiagnostics?.setSplat(splat);

    try {
      await splat.initialized;
      if (generation !== this.worldGeneration) {
        this.disposeSplat(splat);
        return false;
      }

      const highlighter = ENABLE_GAUSSIAN_HIGHLIGHTING && isNonLodSplat(splat)
        ? await GaussianObjectHighlighter.create(splat)
        : null;
      if (generation !== this.worldGeneration) {
        highlighter?.dispose();
        this.disposeSplat(splat);
        return false;
      }

      this.objectHighlighter = highlighter;
      // Fresh scene inventory per world. Semantic metadata is loaded from the
      // scene-keyed JSON store after the world is ready, so another world can
      // never leak into this registry.
      this.spatialRegistry = new SpatialObjectRegistry();
      this.annotationMetadataStore = this.createAnnotationMetadataStore(url);
      const storedAnnotations = this.loadStoredAnnotations();
      // Restoring each record advances the annotation sequence using its ID.
      for (const record of storedAnnotations) this.restoreStoredAnnotation(record);
      this.splatLoaded = true;
      this.currentWorldUrl = url;
      this.setManualAnnotationToolReady(true);
      this.chatController?.setSceneStatus("ready");
      return true;
    } catch (error) {
      if (generation !== this.worldGeneration) {
        this.disposeSplat(splat);
        return false;
      }
      if (this.currentSplat === splat) this.clearWorldResources();
      else this.disposeSplat(splat);
      if (generation === this.worldGeneration) this.chatController?.setSceneStatus("unavailable");
      throw error;
    }
  }
  /**
   * Live-camera splat raycast for picking saved objects and comparing the
   * current view with the frozen rays used during annotation creation.
   */
  public splatRay(
    normalizedX: number,
    normalizedY: number,
    camera: THREE.PerspectiveCamera = this.camera,
  ): { ray: THREE.Ray; intersection: THREE.Intersection | null } | null {
    // 1. Convert normalized 0-1 to NDC (-1 to 1)
    const ndcX = normalizedX * 2 - 1;
    const ndcY = -(normalizedY * 2 - 1);

    const raycaster = new THREE.Raycaster();
    raycaster.setFromCamera(new THREE.Vector2(ndcX, ndcY), camera);

    // 2. Intersect with the SplatMesh
    if (this.currentSplat) {
      const intersects = raycaster.intersectObject(this.currentSplat, false);
      return {
        ray: raycaster.ray,
        intersection: intersects.length > 0 ? intersects[0] : null,
      };
    }
    return null;
  }

  /** DEV presentation handoff: lift the confirmed boxes through their frozen cameras, then tag the fused 3D result. */
  public async annotateMultiViewObject(
    selected: SelectedMultiViewObject,
    isCurrent: () => boolean = () => true,
    options: { replaceAnnotationId?: string } = {},
  ): Promise<ViewerAnnotation | null> {
    const { responseId, objectId, label } = selected;
    const replacement = () => this.findMultiViewAnnotation(responseId, objectId) ??
      this.findManualAnnotation(responseId, objectId, label);
    const previous = replacement();
    const confirmed = () => (previous?.manualBox ? previous.apartmentId : undefined) === options.replaceAnnotationId;
    const splat = this.currentSplat;
    const generation = this.worldGeneration;
    const clearGeneration = this.multiViewClearGeneration;
    const diagnosticToken = diagnosticSession.begin();
    const inspectedIds = import.meta.env.DEV ? diagnosticToken.ids : [];
    const sameWorld = () => generation === this.worldGeneration && splat === this.currentSplat && this.splatLoaded;
    const current = () => isCurrent() && sameWorld() && clearGeneration === this.multiViewClearGeneration &&
      replacement() === previous && confirmed();
    if (!splat || !this.splatLoaded || !current()) return null;

    // These paths stay dynamically imported so the dev-only multi-view
    // implementation does not join the production annotation bundle.
    const [{ liftMultiViewGaussians }, { buildLifterViewsFromSelection, buildPeerLifterViewsFromSelection }] = await Promise.all([
      import("./segmentation/multiViewGaussianLifter.ts"),
      import("./demo/multiViewToLifterViews.ts"),
    ]);
    const frozenViews = buildLifterViewsFromSelection(selected);
    if (!current()) return null;
    const lift = await liftMultiViewGaussians({
      splat,
      worldGeneration: generation,
      views: frozenViews,
      peerObjects: buildPeerLifterViewsFromSelection(selected),
      options: {
        consensus: "scored",
        ...(inspectedIds.length ? { diagnosticSplatIds: inspectedIds } : {}),
      },
    });
    if (!current()) return null;

    const fitted = lift.obb?.obb;
    const worldObb = fitted && fitted.size.toArray().every((size) => Number.isFinite(size) && size > 1e-4) &&
      fitted.position.toArray().every(Number.isFinite) && fitted.quaternion.toArray().every(Number.isFinite)
      ? new OBB(fitted)
      : undefined;
    const localObb = worldObb ? obbWorldToLocal(worldObb, splat) : undefined;
    let anchor: THREE.Vector3 | undefined;
    if (worldObb) {
      anchor = obbTopSurfaceCenter(worldObb);
    } else if (!previous?.worldObb && lift.surfacePoints.length > 0) {
      anchor = new THREE.Vector3();
      for (const point of lift.surfacePoints) {
        anchor.x += point.x;
        anchor.y += point.y;
        anchor.z += point.z;
      }
      anchor.multiplyScalar(1 / lift.surfacePoints.length);
    }
    if (anchor && !anchor.toArray().every(Number.isFinite)) anchor = undefined;

    const selectionKey = `multi-view:${JSON.stringify([responseId, objectId])}`;
    const dimensions = worldObb
      ? { width: worldObb.size.x, height: worldObb.size.y, depth: worldObb.size.z }
      : undefined;
    let annotation: ViewerAnnotation | null = null;
    let retiredSelection: Promise<unknown> | undefined;
    const place = (owner?: GaussianObjectHighlighter, labelId?: number, indices?: Uint32Array): boolean => {
      if (!anchor || !current()) return false;
      const next = this.createAnnotationElement(anchor, label, {
        description: selected.description,
        dimensions,
        worldObb,
        localObb,
        selectionOwner: owner,
        selectionId: labelId,
        ...(owner ? { liftedIndices: indices, transformObjectId: selectionKey, initialObb: worldObb } : {}),
        sourceObjectId: objectId,
        sourceResponseId: responseId,
        ...(owner ? { surfaceViews: frozenViews } : {}),
        suppressHighlight: true,
        persistMetadata: !previous,
        notifyInventory: false,
      });
      if (previous) {
        if (!this.persistAnnotationMetadata(next, label, selected.description, undefined, dimensions, previous.apartmentId)) {
          this.detachAnnotation(next, { removeMetadata: false, notifyInventory: false });
          return false;
        }
        this.detachAnnotation(previous, { removeMetadata: false, notifyInventory: false });
        if (previous.selectionOwner && previous.selectionId !== undefined &&
            (previous.selectionOwner !== owner || previous.selectionId !== labelId)) {
          retiredSelection = previous.selectionOwner.clear(previous.selectionId);
        }
      }
      annotation = next;
      return true;
    };

    let committedLabelId: number | null = null;
    if (anchor && worldObb && lift.indices.length > 0 && isNonLodSplat(splat)) {
      let owner = this.objectHighlighter;
      if (!owner) {
        const created = await GaussianObjectHighlighter.create(splat, { tinted: ENABLE_GAUSSIAN_HIGHLIGHTING });
        if (!current() || this.objectHighlighter) created.dispose();
        if (!current()) return null;
        owner = this.objectHighlighter ??= created;
      }
      const activeOwner = owner;
      const update = await activeOwner.selectIndices(selectionKey, lift.indices, {
        tinted: ENABLE_GAUSSIAN_HIGHLIGHTING,
        resetTransform: true,
        beforeCommit: (labelId, indices) => place(activeOwner, labelId, indices),
      });
      committedLabelId = update?.labelId ?? null;
    } else if (!previous?.selectionOwner) {
      place();
    }
    await retiredSelection;
    if (!sameWorld() || clearGeneration !== this.multiViewClearGeneration ||
        (annotation && !this.annotations.includes(annotation))) return null;
    if (annotation) this.chatController?.inventoryChanged();

    const splatTraces = lift.diagnostics.splatTraces;
    if (import.meta.env.DEV && diagnosticSession.isCurrent(diagnosticToken) && inspectedIds.length > 0 && splatTraces) {
      runDiagnosticCapture(() => {
      const runId = `mv-${++diagnosticRunSequence}`;
      const owner = this.objectHighlighter;
      const intendedLabelId = owner?.getLabelForObject(selectionKey) ?? null;
      const commitStatus = resolveCommitStatus(committedLabelId !== null, Boolean(worldObb), lift.indices.length);
      const labels = owner ? owner.getLabelsForIndices(splatTraces.map((trace) => trace.splatId)) : [];
      const ownership = splatTraces.map((trace, i) => {
        const label = labels[i] ?? { splatId: trace.splatId, labelId: null, objectId: null };
        const status = classifyOwnership(commitStatus, trace.finalMember, label.labelId, committedLabelId);
        return { ...label, finalMember: trace.finalMember, intendedLabelId, expectedLabelId: committedLabelId, effectiveCpuLabelId: label.labelId, ownershipStatus: status };
      });
      const commitSequence = ++diagnosticCommitSequence;
      recordObservedLabelChanges(diagnosticSession.reports, ownership, commitSequence);
      const report = {
        diagnosticRunId: runId,
        commitSequence,
        source: `${this.currentWorldUrl ?? "unknown"}#${generation}:${splat.numSplats}`,
        targetObjectId: selected.objectId,
        intendedLabelId,
        commitStatus,
        expectedLabelId: committedLabelId,
        effectiveCpuLabelsReflectGpuUpload: false,
        splatTraces: splatTraces,
        ownership,
        ownershipHistory: [],
        invalidDiagnosticSplatIds: lift.diagnostics.invalidDiagnosticSplatIds ?? [],
      };
      diagnosticSession.push(report);
      console.table(splatTraces.map((trace) => {
        const own = ownership.find((entry) => entry.splatId === trace.splatId);
        return {
          runId, targetObjectId: selected.objectId, splatId: trace.splatId,
          foundInSource: trace.foundInSource, stageAGate: trace.preStageB?.stageAGate,
          reachedStageB: trace.preStageB?.reachedStageB,
          scoreTarget: trace.stageB?.scoreTarget, scoreBackground: trace.stageB?.scoreBackground,
          scorePeerMax: trace.stageB?.scorePeerMax, maxScorePeerId: trace.stageB?.maxScorePeerId,
          rejectingPeerIds: trace.stageB?.rejectingPeerIds,
          rejectionBucket: trace.stageB?.rejectionBucket, membershipSource: trace.membershipSource,
          finalMember: trace.finalMember, expectedLabelId: committedLabelId,
          effectiveCpuLabelId: own?.effectiveCpuLabelId, ownershipStatus: own?.ownershipStatus,
        };
      }));
      }, (error) => console.warn("Gaussian diagnostics capture failed", error));
    }

    return annotation;
  }

  private findMultiViewAnnotation(responseId: number, objectId: string): ViewerAnnotation | undefined {
    return this.annotations.find((entry) =>
      entry.sourceResponseId === responseId && entry.sourceObjectId === objectId);
  }

  public findManualAnnotation(responseId: number, objectId: string, label: string): ViewerAnnotation | null {
    const exact = this.findMultiViewAnnotation(responseId, objectId);
    if (exact) return exact.manualBox ? exact : null;

    // A previous response or a restored record has no shared detection identity.
    // Offer a label-based replacement only when there is a single candidate.
    const normalizedLabel = label.trim().toLowerCase();
    if (!normalizedLabel) return null;
    const candidates = this.annotations.filter((entry) =>
      entry.manualBox && !entry.manualCard &&
      entry.sourceResponseId !== responseId && entry.label?.trim().toLowerCase() === normalizedLabel);
    return candidates.length === 1 ? candidates[0] : null;
  }

  // Create a simple UI helper function
  // private createAnnotationElement(position: THREE.Vector3, label: string) {
  //   const div = document.createElement("div");
  //   div.className = "annotation-label";
  //   div.innerText = label;
  //   div.style.position = "absolute";
  //   div.style.zIndex = "1000"; // Ensure it's on top of canvas
  //   div.style.pointerEvents = "none"; // So clicks pass through
  //   div.style.backgroundColor = "rgba(0,0,0,0.6)";
  //   div.style.color = "white";
  //   div.style.padding = "4px 8px";
  //   div.style.borderRadius = "4px";
  //   document.body.appendChild(div);

  //   this.annotations.push({ element: div, position });
  // }
  private createAnnotationElement(
    position: THREE.Vector3,
    label: string,
    options: {
      annotationId?: string;
      description?: string;
      metadata?: AnnotationMetadata;
      dimensions?: DimensionSet;
      worldObb?: OBB;
      localObb?: OBB;
      selectionOwner?: GaussianObjectHighlighter;
      selectionId?: number;
      transformObjectId?: string;
      liftedIndices?: Uint32Array;
      initialObb?: OBB;
      sourceObjectId?: string;
      sourceResponseId?: number;
      suppressHighlight?: boolean;
      persistMetadata?: boolean;
      notifyInventory?: boolean;
      manualBox?: boolean;
      surfacePoints?: readonly THREE.Vector3[];
    } = {},
  ): ViewerAnnotation {
    const container = document.createElement("div");
    container.className = "annotation-container";
    const manual = options.metadata?.provenance?.source === "manual";
    const pin = document.createElement("div");
    pin.className = "annotation-pin";
    const labelButton = document.createElement("button");
    labelButton.type = "button";
    labelButton.className = "annotation-label";
    labelButton.textContent = label;

    const card = document.createElement("div");
    card.className = "annotation-card";
    if (manual) {
      card.classList.add("annotation-card--manual");
      labelButton.setAttribute("aria-expanded", "false");
      container.classList.add("annotation-container--manual");
    }
    card.style.display = "none";
    const title = document.createElement("h3");
    title.textContent = label;
    card.appendChild(title);
    let dimensionsElement: HTMLElement | undefined;
    if (options.dimensions) {
      const dimensions = document.createElement("h2");
      dimensions.textContent = manual && options.worldObb
        ? SplatViewer.formatManualDimensions(options.worldObb)
        : SplatViewer.formatDimensions(options.dimensions);
      card.appendChild(dimensions);
      dimensionsElement = dimensions;
    }
    let manualDetails: HTMLElement | undefined;
    if (manual) {
      manualDetails = document.createElement("div");
      manualDetails.className = "manual-card-details";
      card.appendChild(manualDetails);
    } else if (options.description) {
      const description = document.createElement("p");
      description.textContent = options.description;
      card.appendChild(description);
    }
    const canMove = Boolean(
      options.selectionOwner && options.transformObjectId && options.initialObb &&
      options.liftedIndices && options.liftedIndices.length > 0,
    );
    const closeBtn = document.createElement("button");
    closeBtn.type = "button";
    closeBtn.className = "close-btn";
    closeBtn.textContent = "Close";
    const editableBox = Boolean(options.worldObb && options.localObb);
    const cardEditDetailsBtn = manual ? document.createElement("button") : undefined;
    if (cardEditDetailsBtn) {
      cardEditDetailsBtn.type = "button";
      cardEditDetailsBtn.className = "close-btn";
      cardEditDetailsBtn.textContent = "Edit details";
      card.appendChild(cardEditDetailsBtn);
    }
    let cardEditBtn: HTMLButtonElement | undefined;
    if (editableBox && !canMove) {
      // No move toolbar for this annotation (for example after a reload): keep box editing reachable from the card.
      cardEditBtn = document.createElement("button");
      cardEditBtn.type = "button";
      cardEditBtn.className = "close-btn";
      cardEditBtn.style.marginRight = "6px";
      cardEditBtn.textContent = "Edit box";
      card.appendChild(cardEditBtn);
    }
    card.appendChild(closeBtn);

    container.append(pin, labelButton, card);

    const requestedAnnotationId = options.annotationId?.trim();
    if (requestedAnnotationId && !/^annotation-\d+$/.test(requestedAnnotationId)) {
      throw new TypeError(`Invalid persisted annotation ID: ${requestedAnnotationId}`);
    }
    if (requestedAnnotationId) {
      const sequence = Number(/annotation-(\d+)$/.exec(requestedAnnotationId)?.[1]);
      if (Number.isFinite(sequence)) {
        this.annotationSequence = Math.max(this.annotationSequence, sequence);
      }
    } else {
      this.annotationSequence += 1;
    }
    const annotation: ViewerAnnotation = {
      element: container,
      position: position.clone(),
      apartmentId: requestedAnnotationId ?? `annotation-${this.annotationSequence}`,
      selectionOwner: options.selectionOwner,
      selectionId: options.selectionId,
      transformObjectId: options.transformObjectId,
      ...(canMove ? {
        liftedIndices: options.liftedIndices!.slice(),
        initialObb: new OBB(options.initialObb!),
        currentObb: new OBB(options.initialObb!),
      } : {}),
      sourceObjectId: options.sourceObjectId,
      sourceResponseId: options.sourceResponseId,
      label,
      description: options.description ?? options.metadata?.description,
      metadata: options.metadata,
      manualBox: options.manualBox === true ? true : undefined,
      surfacePoints: options.surfacePoints,
      cardElement: card,
      dimensionsElement,
      ...(manualDetails ? { manualCard: { label: labelButton, title, details: manualDetails } } : {}),
      worldGeneration: this.worldGeneration,
    };
    if (import.meta.env.DEV && manual && options.worldObb) {
      this.addManualSurfaceAction(annotation, card, closeBtn);
    }
    if (import.meta.env.DEV && annotation.surfaceViews) {
      const extractButton = document.createElement("button");
      extractButton.type = "button";
      extractButton.className = "close-btn";
      extractButton.textContent = "Extract Surface";
      extractButton.style.marginRight = "6px";
      const preview = document.createElement("p");
      preview.className = "surface-extraction-preview";
      preview.style.cssText = "margin:8px 0 0;font-size:12px;white-space:pre-line";
      const seedButton = document.createElement("button");
      seedButton.type = "button";
      seedButton.className = "close-btn";
      seedButton.textContent = "Generate Depth Seeds";
      seedButton.style.marginRight = "6px";
      const overlayButton = document.createElement("button");
      overlayButton.type = "button";
      overlayButton.className = "close-btn";
      overlayButton.textContent = "Show Seeds";
      overlayButton.style.marginRight = "6px";
      const seedBudget = document.createElement("input");
      seedBudget.type = "number";
      seedBudget.min = "1";
      seedBudget.max = "16";
      seedBudget.step = "1";
      seedBudget.value = "8";
      seedBudget.title = "Depth seed rays per usable view (1–16)";
      seedBudget.setAttribute("aria-label", "Depth seed rays per view");
      seedBudget.style.cssText = "width:42px;margin-right:6px";
      extractButton.addEventListener("click", (event) => {
        event.stopPropagation();
        const splat = this.currentSplat;
        if (!splat || annotation.worldGeneration !== this.worldGeneration) {
          preview.textContent = "Extraction unavailable: annotation belongs to a stale scene.";
          annotation.surfaceInput = undefined;
          return;
        }
        const unsupported = nonLodSplatRejectionReason(splat);
        if (unsupported) {
          preview.textContent = `Extraction unavailable: ${unsupported}.`;
          annotation.surfaceInput = undefined;
          return;
        }
        const ids = annotation.liftedIndices?.slice() ?? new Uint32Array();
        if (!ids.length || !annotation.worldObb || !annotation.surfaceViews?.length) {
          preview.textContent = "Extraction unavailable: no usable Gaussian membership, fitted OBB, or frozen views.";
          annotation.surfaceInput = undefined;
          return;
        }
        const lookup = new Map<number, number>();
        ids.forEach((id, index) => lookup.set(id, index));
        const centers = new Float32Array(ids.length * 3);
        const scales = new Float32Array(ids.length * 3);
        const quaternions = new Float32Array(ids.length * 4);
        const opacities = new Float32Array(ids.length);
        const found = new Uint8Array(ids.length);
        splat.forEachSplat((id, center, scale, quaternion, opacity) => {
          const index = lookup.get(id);
          if (index === undefined) return;
          centers.set([center.x, center.y, center.z], index * 3);
          scales.set([scale.x, scale.y, scale.z], index * 3);
          quaternions.set([quaternion.x, quaternion.y, quaternion.z, quaternion.w], index * 4);
          opacities[index] = opacity;
          found[index] = 1;
        });
        const resolved = found.reduce((sum, value) => sum + value, 0);
        if (!resolved) {
          preview.textContent = "Extraction unavailable: none of the committed storage IDs resolve in this splat.";
          annotation.surfaceInput = undefined;
          return;
        }
        splat.updateMatrixWorld(true);
        annotation.surfaceInput = {
          ids, centers, scales, quaternions, opacities,
          splatWorldMatrix: new Float64Array(splat.matrixWorld.elements),
          sceneGeneration: this.worldGeneration,
          observations: annotation.surfaceViews,
          obb: annotation.worldObb,
        };
        const views = annotation.surfaceViews.filter((view) => view.visible && (view.mask || view.bboxNormalized));
        preview.textContent = `Selected ${ids.length} · resolved ${resolved}\nViews: ${views.map((view) => `${view.view}${view.mask ? " (mask)" : " (box)"}`).join(", ") || "none"}`;
      });
      seedButton.addEventListener("click", async (event) => {
        event.stopPropagation();
        const input = annotation.surfaceInput;
        const splat = this.currentSplat;
        if (!input || !splat || input.sceneGeneration !== this.worldGeneration || annotation.worldGeneration !== this.worldGeneration) {
          preview.textContent = "Run Extract Surface first; its input must belong to the current scene.";
          return;
        }
        const ids = annotation.liftedIndices;
        const capturedIds = input.ids;
        const idsMatch = () => Boolean(ids && ids.length === capturedIds.length && ids.every((id, i) => id === capturedIds[i]));
        const current = () => this.annotations.includes(annotation) && this.currentSplat === splat &&
          this.worldGeneration === input.sceneGeneration && annotation.surfaceInput === input && idsMatch();
        seedButton.disabled = true;
        preview.textContent = "Casting bounded depth seed rays…";
        const { generateDepthSeeds } = await import("./segmentation/depthSeeds.ts");
        const requestedBudget = Number(seedBudget.value);
        const perView = Number.isFinite(requestedBudget) ? Math.max(1, Math.min(16, Math.floor(requestedBudget))) : 8;
        seedBudget.value = String(perView);
        const result = await generateDepthSeeds(splat, input.observations, input.obb!, this.worldGeneration, { perView, isCurrent: current });
        if (!current()) { seedButton.disabled = false; return; }
        annotation.surfaceSeedOverlay?.removeFromParent();
        annotation.surfaceSeedOverlay?.geometry.dispose();
        annotation.surfaceSeedOverlay?.material.dispose();
        const geometry = new THREE.BufferGeometry();
        geometry.setAttribute("position", new THREE.Float32BufferAttribute(result.seeds.flatMap((seed) => [seed.localPosition.x, seed.localPosition.y, seed.localPosition.z]), 3));
        const points = new THREE.Points(geometry, new THREE.PointsMaterial({ color: 0xff3bd4, size: 0.045, sizeAttenuation: true, depthTest: false }));
        points.name = "dev-depth-seeds";
        points.renderOrder = 1000;
        splat.add(points);
        points.visible = false;
        annotation.surfaceSeedOverlay = points;
        annotation.surfaceSeedsVisible = false;
        overlayButton.textContent = "Show Seeds";
        preview.textContent = result.views.map((view) => `${view.view} (${view.confidence}): sampled ${view.sampled}, accepted ${view.accepted}, missed ${view.missed}, rejected ${view.rejected}`).join("\n") || "No usable frozen views.";
        seedButton.disabled = false;
      });
      overlayButton.addEventListener("click", (event) => {
        event.stopPropagation();
        const points = annotation.surfaceSeedOverlay;
        if (!points) return;
        points.visible = !points.visible;
        annotation.surfaceSeedsVisible = points.visible;
        overlayButton.textContent = points.visible ? "Hide Seeds" : "Show Seeds";
      });
      card.insertBefore(extractButton, closeBtn);
      card.insertBefore(seedButton, closeBtn);
      card.insertBefore(overlayButton, closeBtn);
      card.insertBefore(seedBudget, closeBtn);
      card.appendChild(preview);
    }
    cardEditBtn?.addEventListener("click", (event) => {
      event.stopPropagation();
      this.beginBoxEdit(annotation);
    });
    cardEditDetailsBtn?.addEventListener("click", (event) => {
      event.stopPropagation();
      this.editManualAnnotationDetails(annotation);
    });
    if (manual) this.updateManualCardDetails(annotation);
    if (canMove) {
      annotation.pill = new FloatingObjectPill(document.body, {
        onModeChange: (mode) => this.setAnnotationTransformMode(annotation, mode),
        onReset: () => this.resetAnnotationTransform(annotation),
        onToggleHighlight: () => {
          const owner = annotation.selectionOwner!;
          const id = annotation.transformObjectId!;
          const visible = !owner.isHighlightVisible(id);
          return owner.setHighlightVisible(id, visible) ? visible : owner.isHighlightVisible(id);
        },
        ...(editableBox ? { onEditBox: () => this.beginBoxEdit(annotation) } : {}),
        ...(annotation.selectionOwner && annotation.transformObjectId ? {
          onSubtractBrush: () => this.beginSubtractBrush(annotation),
          onAddBrush: () => this.beginAddBrush(annotation),
        } : {}),
        ...(import.meta.env.DEV ? {
          onDiagnostics: () => showSplatDiagnosticsDialog(() => {
            const owner = this.objectHighlighter;
            const ids = owner
              ? diagnosticSession.ids.filter((id) => Number.isSafeInteger(id) && id >= 0 && id < owner.mask.numSplats)
              : [];
            return owner && ids.length ? owner.getLabelsForIndices(ids) : [];
          }),
        } : {}),
        onClose: () => {
          annotation.pill?.hide();
          if (this.selectedTransformAnnotation === annotation) this.selectedTransformAnnotation = null;
          this.stopAnnotationTransform(annotation);
        },
      });
    }
    const toggleCard = (event: MouseEvent) => {
      event.stopPropagation();
      if (this.brushSession || this.manualOutline || this.manualBoxReview || this.manualDetailsDialog) return;
      if (manual) {
        if (this.boxEditSession) return;
        if (this.openedManualAnnotation === annotation) this.closeManualAnnotationCard();
        else this.openManualAnnotationCard(annotation);
        return;
      }
      this.closeManualAnnotationCard();
      if (canMove) {
        const pill = annotation.pill;
        if (!pill) return;
        if (this.selectedTransformAnnotation === annotation) {
          pill.hide();
          this.selectedTransformAnnotation = null;
          this.stopAnnotationTransform(annotation);
          return;
        }
        const previous = this.activeTransformAnnotation;
        if (previous && previous !== annotation) this.stopAnnotationTransform(previous);
        this.selectedTransformAnnotation?.pill?.hide();
        this.selectedTransformAnnotation = annotation;
        this.showAnnotationPill(annotation);
        this.setAnnotationTransformMode(annotation, "translate");
        return;
      }
      const willOpen = card.style.display === "none";
      card.style.display = willOpen ? "block" : "none";
      if (willOpen) {
        if (this.activeTransformAnnotation && this.activeTransformAnnotation !== annotation) {
          this.stopAnnotationTransform(this.activeTransformAnnotation);
        }
      } else {
        if (this.selectedTransformAnnotation === annotation) this.selectedTransformAnnotation = null;
        this.stopAnnotationTransform(annotation);
      }
    };
    pin.onclick = toggleCard;
    labelButton.onclick = toggleCard;
    // Close only hides the card; the annotation and its data stay in the scene.
    closeBtn.addEventListener("click", (event) => {
      event.stopPropagation();
      if (manual) {
        this.closeManualAnnotationCard();
        return;
      }
      card.style.display = "none";
      if (this.selectedTransformAnnotation === annotation) this.selectedTransformAnnotation = null;
      this.stopAnnotationTransform(annotation);
    });

    if (options.worldObb && options.localObb) {
      const colorId = ((options.selectionId ?? this.annotationSequence) - 1) % 255 + 1;
      const color = defaultGaussianMaskColor(colorId);
      annotation.worldObb = new OBB(options.worldObb);
      this.registerApartment(annotation.apartmentId, annotation.worldObb);

      if (this.currentSplat) {
        const helper = this.createAnnotationWireframe(options.localObb,
          manual ? SplatViewer.CHAT_SELECTED_COLOR : new THREE.Color().setRGB(...color));
        helper.visible = !manual;
        this.currentSplat.add(helper);
        annotation.helper = helper;
        annotation.helperBaseColor = helper.material.color.clone();

        if (ENABLE_GAUSSIAN_HIGHLIGHTING && !manual && !options.selectionOwner && !options.suppressHighlight) {
          const fallback = new HoverTint(this.currentSplat, {
            space: "splat",
            color,
            strength: 0.65,
            feather: 0,
          });
          fallback.setHovered(options.localObb);
          annotation.fallbackTint = fallback;
        }
      }
    }

    document.body.appendChild(container);
    this.annotations.push(annotation);
    const effectiveDescription = options.description ?? options.metadata?.description;
    this.registerAnnotation(annotation, {
      label,
      description: effectiveDescription,
      metadata: options.metadata,
      clusterObb: Boolean(annotation.worldObb),
    });
    if (options.persistMetadata !== false) {
      this.persistAnnotationMetadata(annotation, label, effectiveDescription, options.metadata, options.dimensions);
    }
    if (options.notifyInventory !== false) this.chatController?.inventoryChanged();
    return annotation;
  }

  private createAnnotationWireframe(obb: OBB, color: THREE.Color): LineSegments2 {
    const box = new THREE.BoxGeometry(obb.size.x, obb.size.y, obb.size.z);
    const edges = new THREE.EdgesGeometry(box);
    box.dispose();
    const geometry = new LineSegmentsGeometry().fromEdgesGeometry(edges);
    edges.dispose();
    const helper = new LineSegments2(geometry, new LineMaterial({ color, linewidth: 4 }));
    helper.position.copy(obb.position);
    helper.quaternion.copy(obb.quaternion);
    return helper;
  }

  private static formatDimensions(dimensions: DimensionSet): string {
    return [dimensions.width, dimensions.height, dimensions.depth].map((value) => `${value.toFixed(2)}m`).join(" × ");
  }

  private showAnnotationPill(annotation: ViewerAnnotation): void {
    const pill = annotation.pill;
    const obb = annotation.worldObb ?? annotation.currentObb ?? annotation.initialObb;
    if (!pill || !obb) return;
    pill.show({
      label: annotation.label ?? "",
      dimensionsMeters: [obb.size.x, obb.size.y, obb.size.z],
      description: annotation.description,
    }, {
      mode: "translate",
      dirty: annotation.transformDirty,
      highlightVisible: annotation.selectionOwner && annotation.transformObjectId
        ? annotation.selectionOwner.isHighlightVisible(annotation.transformObjectId) : true,
    });
  }

  /** Start a non-destructive draft over the active label's committed, effective centers. */
  public beginSubtractBrush(annotation: ViewerAnnotation): boolean {
    if (this.manualOutline || this.manualBoxReview || this.manualDetailsDialog) return false;
    const splat = this.currentSplat;
    const owner = annotation.selectionOwner;
    const objectId = annotation.transformObjectId;
    if (!splat || !owner || !objectId || annotation.worldGeneration !== this.worldGeneration ||
      !this.annotations.includes(annotation) || !isNonLodSplat(splat)) return false;
    const unsupported = splat.worldModifiers?.length || splat.skinning || splat.covSplats ||
      (splat as SplatMesh & { rgbaDisplaceEdits?: unknown }).rgbaDisplaceEdits;
    if (unsupported) {
      console.warn("[subtract-brush] Brushing is unavailable while additional world or skinning modifiers affect splat centers.");
      return false;
    }
    const viewport = this.renderer.domElement.getBoundingClientRect();
    if (viewport.width <= 0 || viewport.height <= 0 ||
      Math.abs(this.camera.aspect - viewport.width / viewport.height) > 1e-3) {
      console.warn("[subtract-brush] The active camera projection does not match the rendered canvas viewport.");
      return false;
    }
    if (this.boxEditSession) this.endBoxEdit(this.boxEditAnnotation!, { reopen: false });
    if (this.brushSession) this.endBrush(this.brushAnnotation!, { reopen: false });

    const selection = owner.getIndexSelection(objectId);
    const label = owner.getLabelForObject(objectId);
    const labelDelta = owner.getTransform(objectId);
    if (!selection || !label || !labelDelta || selection.selectedIds.length === 0) return false;
    const expected = selection.selectedIds.slice();
    const effective = new Uint32Array(expected.length);
    let effectiveCount = 0;
    for (const id of expected) if (owner.mask.getLabelAt(id) === label) effective[effectiveCount++] = id;
    if (effectiveCount === 0) {
      console.warn("[subtract-brush] This annotation has no effective Gaussians to brush.");
      return false;
    }
    const effectiveIds = effective.slice(0, effectiveCount);

    const equalIds = (a: Uint32Array, b: Uint32Array) => a.length === b.length && a.every((id, index) => id === b[index]);
    const stateIsCurrent = () => {
      if (this.currentSplat !== splat || this.worldGeneration !== annotation.worldGeneration ||
        owner.isDisposed || !this.annotations.includes(annotation)) return false;
      const current = owner.getIndexSelection(objectId);
      if (!current || !equalIds(current.selectedIds, expected)) return false;
      let effectiveIndex = 0;
      for (const id of expected) {
        const isOwned = owner.mask.getLabelAt(id) === label;
        if (isOwned) {
          if (effectiveIndex >= effectiveIds.length || effectiveIds[effectiveIndex] !== id) return false;
          effectiveIndex++;
        }
      }
      return effectiveIndex === effectiveIds.length;
    };

    let centers;
    try {
      centers = collectBrushLocalCenters(splat, effectiveIds);
    } catch (error) {
      console.warn("[subtract-brush] Could not read source Gaussian centers.", error);
      return false;
    }
    if (centers.ids.length !== effectiveIds.length) {
      console.warn("[subtract-brush] Some effective membership IDs do not resolve to source centers.");
      return false;
    }
    if (this.activeTransformAnnotation) this.stopAnnotationTransform(this.activeTransformAnnotation);
    for (const other of this.annotations) if (other !== annotation) other.pill?.hide();
    this.selectedTransformAnnotation = annotation;
    splat.updateWorldMatrix(true, false);
    const capturedWorld = splat.matrixWorld.clone();
    const capturedDelta = labelDelta.clone();
    this.stopAnnotationTransform(annotation);
    annotation.pill?.hide();
    if (annotation.cardElement) annotation.cardElement.style.display = "none";

    let capturedControls: { pointer: boolean; movement: boolean } | null = null;
    const setControlsLocked = (locked: boolean) => {
      if (locked) {
        capturedControls ??= { pointer: this.controls.pointerControls.enable, movement: this.controls.fpsMovement.enable };
        this.controls.pointerControls.enable = false;
        this.controls.fpsMovement.enable = false;
      } else if (capturedControls) {
        this.controls.pointerControls.enable = capturedControls.pointer;
        this.controls.fpsMovement.enable = capturedControls.movement;
        capturedControls = null;
      }
    };
    const getWorld = () => {
      splat.updateWorldMatrix(true, false);
      return splat.matrixWorld;
    };
    const session = new SubtractBrushSession({
      scene: this.scene,
      camera: this.camera,
      domElement: this.renderer.domElement,
      label: annotation.label ?? "Object",
      committedIds: expected,
      ids: effectiveIds,
      localCenters: centers.positions,
      labelDelta: capturedDelta,
      splatWorld: capturedWorld,
      getCurrentLabelDelta: () => owner.getTransform(objectId) ?? null,
      getCurrentSplatWorld: getWorld,
      isCurrent: stateIsCurrent,
      setControlsLocked,
      onApply: (result, validate) => void this.applySubtractBrush(annotation, result, validate),
      onCancel: () => this.endBrush(annotation, { reopen: true }),
    });
    this.brushSession = session;
    this.brushAnnotation = annotation;
    return true;
  }

  public beginAddBrush(annotation: ViewerAnnotation): boolean {
    if (this.manualOutline || this.manualBoxReview || this.manualDetailsDialog) return false;
    const splat = this.currentSplat;
    const owner = annotation.selectionOwner;
    const objectId = annotation.transformObjectId;
    const obb = annotation.worldObb ?? annotation.currentObb ?? annotation.initialObb;
    if (!splat || !owner || !objectId || !obb || annotation.transformDirty ||
      annotation.worldGeneration !== this.worldGeneration || !this.annotations.includes(annotation) || !isNonLodSplat(splat)) return false;
    const unsupported = splat.worldModifiers?.length || splat.skinning || splat.covSplats ||
      (splat as SplatMesh & { rgbaDisplaceEdits?: unknown }).rgbaDisplaceEdits;
    if (unsupported) {
      console.warn("[addition-brush] Brushing is unavailable while additional world or skinning modifiers affect splat centers.");
      return false;
    }
    const viewport = this.renderer.domElement.getBoundingClientRect();
    if (viewport.width <= 0 || viewport.height <= 0 ||
      Math.abs(this.camera.aspect - viewport.width / viewport.height) > 1e-3) return false;
    const label = owner.getLabelForObject(objectId);
    const labelDelta = owner.getTransform(objectId);
    const identity = new THREE.Matrix4();
    if (!label || !labelDelta || !labelDelta.elements.every((value, i) => Math.abs(value - identity.elements[i]) <= 1e-6)) {
      console.warn("[addition-brush] Reset the annotation pose before adding Gaussians.");
      return false;
    }
    if (this.boxEditSession) this.endBoxEdit(this.boxEditAnnotation!, { reopen: false });
    if (this.brushSession) this.endBrush(this.brushAnnotation!, { reopen: false });
    const selection = owner.getIndexSelection(objectId);
    if (!selection || selection.selectedIds.length === 0) return false;
    const expected = selection.selectedIds.slice();
    const equalIds = (a: Uint32Array, b: Uint32Array) => a.length === b.length && a.every((id, i) => id === b[i]);
    const stateIsCurrent = () => {
      if (this.currentSplat !== splat || this.worldGeneration !== annotation.worldGeneration || owner.isDisposed ||
        !this.annotations.includes(annotation) || annotation.transformDirty) return false;
      const current = owner.getIndexSelection(objectId);
      const currentDelta = owner.getTransform(objectId);
      return Boolean(current && equalIds(current.selectedIds, expected) && currentDelta &&
        currentDelta.elements.every((value, i) => Math.abs(value - identity.elements[i]) <= 1e-6));
    };
    const capturedObb = new OBB(obb);
    const equalMatrix = (a: THREE.Matrix4, b: THREE.Matrix4) => a.elements.every((value, i) => Math.abs(value - b.elements[i]) <= 1e-6);
    if (this.activeTransformAnnotation) this.stopAnnotationTransform(this.activeTransformAnnotation);
    for (const other of this.annotations) if (other !== annotation) other.pill?.hide();
    this.selectedTransformAnnotation = annotation;
    splat.updateWorldMatrix(true, false);
    const capturedWorld = splat.matrixWorld.clone();
    this.stopAnnotationTransform(annotation);
    annotation.pill?.hide();
    if (annotation.cardElement) annotation.cardElement.style.display = "none";
    let capturedControls: { pointer: boolean; movement: boolean } | null = null;
    const setControlsLocked = (locked: boolean) => {
      if (locked) {
        capturedControls ??= { pointer: this.controls.pointerControls.enable, movement: this.controls.fpsMovement.enable };
        this.controls.pointerControls.enable = false;
        this.controls.fpsMovement.enable = false;
      } else if (capturedControls) {
        this.controls.pointerControls.enable = capturedControls.pointer;
        this.controls.fpsMovement.enable = capturedControls.movement;
        capturedControls = null;
      }
    };
    const getWorld = () => {
      splat.updateWorldMatrix(true, false);
      return splat.matrixWorld;
    };
    const session = new SubtractBrushSession({
      scene: this.scene, camera: this.camera, domElement: this.renderer.domElement,
      label: annotation.label ?? "Object", mode: "add", committedIds: expected,
      ids: new Uint32Array(0), localCenters: new Float32Array(0),
      labelDelta: identity, splatWorld: capturedWorld,
      getCurrentLabelDelta: () => owner.getTransform(objectId) ?? null,
      getCurrentSplatWorld: getWorld, isCurrent: stateIsCurrent, setControlsLocked,
      onApply: () => undefined,
      onApplyAdd: (result, validate) => void this.applyAddBrush(annotation, result, validate),
      onRefreshCandidates: async (margin) => {
        if (!stateIsCurrent()) throw new Error("The annotation changed; reopen the brush.");
        const lifted = await liftCluster(splat, capturedObb, { margin, minOpacity: Number.MIN_VALUE, includePositions: true });
        if (!stateIsCurrent() || !equalMatrix(capturedWorld, getWorld())) throw new Error("The scene changed during candidate refresh.");
        const candidates = filterAdditionBrushCandidates(lifted, expected, (id) => owner.mask.getClaimingLabels(id).length > 0);
        return { ...candidates, scannedCount: lifted.diagnostics.scanned, scanDurationMs: lifted.diagnostics.scanDurationMs };
      },
      onCancel: () => this.endBrush(annotation, { reopen: true }),
    });
    this.brushSession = session;
    this.brushAnnotation = annotation;
    return true;
  }

  private endBrush(annotation: ViewerAnnotation, options: { reopen: boolean }): void {
    const session = this.brushSession;
    this.brushSession = null;
    this.brushAnnotation = null;
    session?.dispose();
    if (!options.reopen || !this.annotations.includes(annotation) || annotation.worldGeneration !== this.worldGeneration) return;
    if (annotation.pill) {
      this.selectedTransformAnnotation = annotation;
      this.showAnnotationPill(annotation);
      this.setAnnotationTransformMode(annotation, annotation.transformMode ?? "translate");
    } else if (annotation.cardElement) annotation.cardElement.style.display = "block";
  }

  private async applySubtractBrush(
    annotation: ViewerAnnotation,
    result: SubtractBrushApplyResult,
    validateSession: () => boolean,
  ): Promise<void> {
    const session = this.brushSession;
    const owner = annotation.selectionOwner;
    const objectId = annotation.transformObjectId;
    const splat = this.currentSplat;
    if (!session || this.brushAnnotation !== annotation || !owner || !objectId || !splat) return;
    const generation = this.worldGeneration;
    const shellCurrent = () => this.brushSession === session && this.brushAnnotation === annotation &&
      this.worldGeneration === generation && this.currentSplat === splat && this.annotations.includes(annotation);
    const current = () => shellCurrent() && validateSession();
    session.setApplying(true);
    try {
      const update = await owner.updateIndicesPreservingOwnership(
        objectId,
        result.selectedIndices,
        result.expectedIndices,
        new Uint32Array(0),
        current,
        { requireNonEmpty: true, requireEffectiveMembership: true },
      );
      if (!shellCurrent()) return;
      if (!update) {
        session.setError("The brush session became stale before Apply. Cancel and reopen it.");
        return;
      }
      if (update.status === "empty-selection") {
        session.setError("At least one committed Gaussian must remain in the annotation.");
        return;
      }
      if (update.status === "no-effective-selection") {
        session.setError("At least one effectively owned Gaussian must remain in the annotation.");
        return;
      }
      if (update.status === "stale-selection") {
        session.setError("This annotation changed during the brush session. Cancel and reopen the brush.");
        return;
      }
      if (update.status === "peer-claimed") {
        session.setError("Ownership changed during Apply. Cancel and reopen the brush.");
        return;
      }
      annotation.liftedIndices = update.selectedIds.slice();
      this.endBrush(annotation, { reopen: true });
    } catch (error) {
      if (shellCurrent()) {
        const detail = error instanceof Error ? error.message : String(error);
        session.setError(`Could not apply subtraction: ${detail}`);
      }
    }
  }

  private async applyAddBrush(
    annotation: ViewerAnnotation,
    result: AdditionBrushApplyResult,
    validateSession: () => boolean,
  ): Promise<void> {
    const session = this.brushSession;
    const owner = annotation.selectionOwner;
    const objectId = annotation.transformObjectId;
    const splat = this.currentSplat;
    if (!session || this.brushAnnotation !== annotation || !owner || !objectId || !splat) return;
    const generation = this.worldGeneration;
    const shellCurrent = () => this.brushSession === session && this.brushAnnotation === annotation &&
      this.worldGeneration === generation && this.currentSplat === splat && this.annotations.includes(annotation);
    const current = () => shellCurrent() && validateSession();
    session.setApplying(true);
    try {
      const selectedIds = Uint32Array.from([...result.expectedIndices, ...result.addedIndices]).sort();
      const update = await owner.updateIndicesPreservingOwnership(
        objectId, selectedIds, result.expectedIndices, result.addedIndices, current,
        { requireNonEmpty: true, requireEffectiveMembership: true },
      );
      if (!shellCurrent()) return;
      if (!update) {
        session.setError("The brush session became stale before Apply. Cancel and reopen it.");
        return;
      }
      if (update.status === "peer-claimed") {
        session.setError(`${update.conflictingIds.length} pending ${update.conflictingIds.length === 1 ? "addition was" : "additions were"} claimed by another annotation. No additions were committed; refresh candidates and try again.`);
        return;
      }
      if (update.status === "stale-selection") {
        session.setError("This annotation changed during the brush session. Cancel and reopen the brush.");
        return;
      }
      if (update.status !== "committed") {
        session.setError("The addition transaction could not be committed. No membership changes were made.");
        return;
      }
      annotation.liftedIndices = update.selectedIds.slice();
      this.endBrush(annotation, { reopen: true });
    } catch (error) {
      if (shellCurrent()) {
        const detail = error instanceof Error ? error.message : String(error);
        session.setError(`Could not apply additions: ${detail}`);
      }
    }
  }

  /**
   * Manual box editing. Starts a draft session at the annotation's original pose;
   * nothing on the annotation changes until Apply, so Cancel restores the previous
   * bounds by discarding the draft. An object that has been moved or rotated is
   * gated behind Reset pose inside the session.
   */
  public beginBoxEdit(annotation: ViewerAnnotation): boolean {
    if (this.brushSession || this.manualOutline || this.manualBoxReview || this.manualDetailsDialog) return false;
    const splat = this.currentSplat;
    const obb = annotation.worldObb;
    if (!splat || !obb || annotation.worldGeneration !== this.worldGeneration || !this.annotations.includes(annotation)) return false;
    if (this.boxEditSession) this.endBoxEdit(this.boxEditAnnotation!, { reopen: false });
    this.closeManualAnnotationCard();

    this.stopAnnotationTransform(annotation);
    annotation.pill?.hide();
    if (this.selectedTransformAnnotation === annotation) this.selectedTransformAnnotation = null;
    if (annotation.cardElement) annotation.cardElement.style.display = "none";

    let selection: SelectionCenters | null = null;
    const owner = annotation.selectionOwner;
    const objectId = annotation.transformObjectId;
    const liveSelection = owner && objectId && isNonLodSplat(splat)
      ? owner.getIndexSelection(objectId)?.selectedIds ?? null
      : null;
    if (liveSelection?.length) {
      try {
        const centers = collectSelectionCenters(splat, liveSelection);
        if (centers.indices.length === liveSelection.length) selection = centers;
        else console.warn("[box-edit] The live selection does not resolve to every storage centre; editing the box only.");
      } catch (error) {
        console.warn("[box-edit] Could not read the selected splats; editing the box only.", error);
      }
    }

    let captures: readonly BoxEditCaptureView[] = [];
    try {
      captures = this.boxEditCaptureSource?.() ?? [];
    } catch (error) {
      console.warn("[box-edit] Capture previews are unavailable.", error);
    }

    const session = new BoxEditSession({
      scene: this.scene,
      camera: this.camera,
      domElement: this.renderer.domElement,
      label: annotation.label ?? "Object",
      dimensionUnit: annotation.manualCard ? "units" : undefined,
      obb: new OBB(obb),
      color: annotation.helperBaseColor ?? SplatViewer.CHAT_SELECTED_COLOR,
      captures,
      selection,
      previewSplat: annotation.manualCard && !annotation.manualSelectionIds && isNonLodSplat(splat) ? splat : undefined,
      ...(selection && owner && objectId && liveSelection ? {
        scanCandidates: async (draft: OBB, start: OBB) => {
          const lifted = await liftCluster(splat, draft, {
            margin: 0,
            minOpacity: 0.05,
            excludeObb: start,
            includePositions: true,
          });
          if (!lifted.positions) throw new Error("Candidate centres were not returned by the scan.");
          const currentIds = new Set<number>(liveSelection);
          const label = owner.getLabelForObject(objectId);
          const indices: number[] = [];
          const positions: number[] = [];
          for (let i = 0; i < lifted.indices.length; i++) {
            const id = lifted.indices[i];
            if (currentIds.has(id)) continue;
            if (owner.mask.getClaimingLabels(id).some((claim) => claim !== label)) continue;
            indices.push(id);
            positions.push(lifted.positions[i * 3], lifted.positions[i * 3 + 1], lifted.positions[i * 3 + 2]);
          }
          return { indices: Uint32Array.from(indices), positions: Float32Array.from(positions) };
        },
      } : {}),
      poseBlocked: Boolean(annotation.transformDirty),
      setControlsLocked: this.createAnnotationCameraLock(),
      onResetPose: () => {
        this.resetAnnotationTransform(annotation);
        return annotation.worldObb ? new OBB(annotation.worldObb) : null;
      },
      onApply: (result) => void this.applyBoxEdit(annotation, result),
      onCancel: () => this.endBoxEdit(annotation, { reopen: true }),
    });
    this.boxEditSession = session;
    this.boxEditAnnotation = annotation;
    // The draft replaces the stored wireframe while editing.
    this.boxEditHelperWasVisible = annotation.helper?.visible;
    if (annotation.helper) annotation.helper.visible = false;
    return true;
  }

  private endBoxEdit(annotation: ViewerAnnotation, options: { reopen: boolean }): void {
    const session = this.boxEditSession;
    const helperWasVisible = this.boxEditHelperWasVisible;
    this.boxEditSession = null;
    this.boxEditAnnotation = null;
    this.boxEditHelperWasVisible = undefined;
    this.boxEditApplying = false;
    session?.dispose();
    if (annotation.helper && helperWasVisible !== undefined) annotation.helper.visible = helperWasVisible;
    if (!options.reopen || !this.annotations.includes(annotation) || annotation.worldGeneration !== this.worldGeneration) return;
    if (annotation.manualCard) {
      this.openManualAnnotationCard(annotation);
    } else if (annotation.pill) {
      this.selectedTransformAnnotation = annotation;
      this.showAnnotationPill(annotation);
      this.setAnnotationTransformMode(annotation, "translate");
    } else if (annotation.cardElement) {
      annotation.cardElement.style.display = "block";
    }
  }

  private async applyBoxEdit(annotation: ViewerAnnotation, result: BoxEditResult): Promise<void> {
    const session = this.boxEditSession;
    const splat = this.currentSplat;
    if (!session || this.boxEditAnnotation !== annotation || !splat || this.boxEditApplying) return;
    const generation = this.worldGeneration;
    const stale = () => this.boxEditSession !== session || generation !== this.worldGeneration || this.currentSplat !== splat;
    this.boxEditApplying = true;
    session.setApplying(true);
    try {
      if (result.selectedIndices && result.expectedIndices && annotation.selectionOwner && annotation.transformObjectId) {
        const update = await annotation.selectionOwner.updateIndicesPreservingOwnership(
          annotation.transformObjectId,
          result.selectedIndices,
          result.expectedIndices,
          result.addedIndices,
          () => !stale(),
        );
        if (stale()) return;
        if (!update) {
          session.setError("The edit session closed before the membership update could commit. Reopen it and preview again.");
          return;
        }
        if (update.status === "peer-claimed") {
          const count = update.conflictingIds.length;
          session.setError(`${count} proposed ${count === 1 ? "splat was" : "splats were"} claimed by another annotation after preview. Refresh preview before applying.`);
          return;
        }
        if (update.status === "stale-selection") {
          session.setError("This selection changed while the editor was open. Cancel and reopen the box editor before applying.");
          return;
        }
        annotation.liftedIndices = update.selectedIds.slice();
      }
      if (stale()) return;

      const obb = new OBB(result.obb);
      const dimensions = SplatViewer.dimensionsOf(obb);
      if (annotation.manualCard && (!this.annotationMetadataStore || !this.persistAnnotationMetadata({
        apartmentId: annotation.apartmentId,
        worldObb: obb,
        position: obbTopSurfaceCenter(obb),
        manualBox: true,
        surfacePoints: annotation.surfacePoints,
      }, annotation.label ?? "Object", annotation.description, annotation.metadata, dimensions))) {
        session.setError("Could not save the box. Your edits are still here. Try applying again.");
        return;
      }
      // The corrected box becomes the object's new original pose.
      annotation.initialObb = new OBB(obb);
      annotation.currentObb = new OBB(obb);
      annotation.initialPivotMatrixInverse = undefined;
      annotation.transformDirty = false;
      annotation.pill?.setDirty(false);
      this.syncAnnotationObb(annotation, obb, splat);
      this.rebuildAnnotationHelper(annotation, splat);
      annotation.manualBox = true;

      const dimensionText = annotation.manualCard
        ? SplatViewer.formatManualDimensions(obb)
        : SplatViewer.formatDimensions(dimensions);
      if (annotation.dimensionsElement) {
        annotation.dimensionsElement.textContent = dimensionText;
      } else if (annotation.cardElement) {
        const heading = document.createElement("h2");
        heading.textContent = dimensionText;
        annotation.cardElement.querySelector("h3")?.after(heading);
        annotation.dimensionsElement = heading;
      }
      // Spatial Search and the saved record are updated together with the wireframe and pin.
      this.updateSpatialObjectForAnnotation(annotation);
      if (!annotation.manualCard) {
        this.persistAnnotationMetadata(annotation, annotation.label ?? "Object", annotation.description, annotation.metadata, dimensions);
      }
      this.endBoxEdit(annotation, { reopen: true });
    } catch (error) {
      console.error("[box-edit] Applying the box edit failed:", error);
      if (!stale()) {
        const detail = error instanceof Error ? error.message : String(error);
        session.setError(`Could not apply this edit: ${detail}`);
      }
    } finally {
      this.boxEditApplying = false;
      if (!stale()) session.setApplying(false);
    }
  }

  /** Rebuild the stored wireframe for the annotation's current (possibly resized) box. */
  private rebuildAnnotationHelper(annotation: ViewerAnnotation, splat: SplatMesh): void {
    const helper = annotation.helper;
    const obb = annotation.worldObb;
    if (!helper || !obb) return;
    const local = obbWorldToLocal(obb, splat);
    const box = new THREE.BoxGeometry(local.size.x, local.size.y, local.size.z);
    const edges = new THREE.EdgesGeometry(box);
    box.dispose();
    const wide = new LineSegmentsGeometry().fromEdgesGeometry(edges);
    edges.dispose();
    helper.geometry.dispose();
    helper.geometry = wide;
    helper.position.copy(local.position);
    helper.quaternion.copy(local.quaternion);
  }

  private attachAnnotationTransform(annotation: ViewerAnnotation): void {
    const splat = this.currentSplat;
    const initialObb = annotation.initialObb;
    const currentObb = annotation.currentObb;
    const owner = annotation.selectionOwner;
    const objectId = annotation.transformObjectId;
    if (!splat || !initialObb || !currentObb || !owner || !objectId || !annotation.liftedIndices?.length) return;
    if (this.activeTransformAnnotation) this.stopAnnotationTransform(this.activeTransformAnnotation);

    if (!annotation.initialPivotMatrixInverse) {
      const baseCenter = obbFloorBaseCenter(initialObb);
      annotation.initialPivotMatrixInverse = new THREE.Matrix4()
        .compose(baseCenter, initialObb.quaternion, new THREE.Vector3(1, 1, 1))
        .invert();
    }

    const pivot = new THREE.Group();
    pivot.position.copy(obbFloorBaseCenter(currentObb));
    pivot.quaternion.copy(currentObb.quaternion);
    this.scene.add(pivot);
    pivot.updateMatrixWorld(true);

    const controls = new TransformControls(this.camera, this.renderer.domElement);
    const mode = annotation.transformMode ?? "translate";
    annotation.transformMode = mode;
    controls.setMode(mode ?? "translate");
    controls.setSpace("world");
    controls.showX = mode === "translate";
    controls.showY = mode === "rotate";
    controls.showZ = mode === "translate";
    controls.attach(pivot);
    const helper = controls.getHelper();
    this.scene.add(helper);

    const pointerWasEnabled = this.controls.pointerControls.enable;
    const movementWasEnabled = this.controls.fpsMovement.enable;
    let drag: {
      parentStart: THREE.Matrix4;
      members: SupportedTransformMember[];
      moved: Set<ViewerAnnotation>;
    } | undefined;
    const beginTransform = () => {
      drag = {
        parentStart: this.annotationWorldDelta(initialObb, annotation.currentObb!),
        members: this.snapshotSupportedTransforms(annotation),
        moved: new Set(),
      };
    };
    const updateTransform = () => {
      if (!drag || this.currentSplat !== splat || annotation.worldGeneration !== this.worldGeneration) return;
      pivot.updateWorldMatrix(true, false);
      const worldDelta = pivot.matrixWorld.clone().multiply(annotation.initialPivotMatrixInverse!);
      splat.updateWorldMatrix(true, false);
      const worldToSplat = splat.matrixWorld.clone().invert();
      if (!this.applyAnnotationWorldDelta(annotation, worldDelta, splat, worldToSplat)) return;
      drag.moved.add(annotation);
      const motion = relativeWorldDelta(drag.parentStart, worldDelta);
      this.applySupportedMotion(drag.members, motion, splat, worldToSplat, drag.moved);
    };
    const commitTransform = () => {
      const moved = drag?.moved;
      drag = undefined;
      if (moved?.size && this.currentSplat === splat && annotation.worldGeneration === this.worldGeneration) {
        this.updateSpatialObjectsForAnnotations(moved);
      }
    };
    const onDraggingChanged = (event: { value: unknown }) => {
      const dragging = Boolean(event.value);
      this.controls.pointerControls.enable = dragging ? false : pointerWasEnabled;
      this.controls.fpsMovement.enable = dragging ? false : movementWasEnabled;
    };
    controls.addEventListener("mouseDown", beginTransform);
    controls.addEventListener("objectChange", updateTransform);
    controls.addEventListener("mouseUp", commitTransform);
    controls.addEventListener("dragging-changed", onDraggingChanged);
    const cleanup = () => {
      commitTransform();
      controls.removeEventListener("mouseDown", beginTransform);
      controls.removeEventListener("objectChange", updateTransform);
      controls.removeEventListener("mouseUp", commitTransform);
      controls.removeEventListener("dragging-changed", onDraggingChanged);
      this.controls.pointerControls.enable = pointerWasEnabled;
      this.controls.fpsMovement.enable = movementWasEnabled;
      controls.detach();
      controls.dispose();
      helper.removeFromParent();
      (helper as THREE.Object3D & { dispose?: () => void }).dispose?.();
      pivot.removeFromParent();
      annotation.transformControls = undefined;
      annotation.transformHelper = undefined;
      annotation.transformPivot = undefined;
      annotation.transformCleanup = undefined;
      if (this.activeTransformAnnotation === annotation) this.activeTransformAnnotation = null;
    };
    annotation.transformControls = controls;
    annotation.transformHelper = helper;
    annotation.transformPivot = pivot;
    annotation.transformCleanup = cleanup;
    this.activeTransformAnnotation = annotation;
  }

  private setAnnotationTransformMode(annotation: ViewerAnnotation, mode: TransformGizmoMode): void {
    annotation.transformMode = mode;
    if (!mode) {
      annotation.transformControls?.detach();
      return;
    }
    if (!annotation.transformCleanup) this.attachAnnotationTransform(annotation);
    const controls = annotation.transformControls;
    const pivot = annotation.transformPivot;
    if (!controls || !pivot) return;
    controls.setMode(mode);
    controls.showX = mode === "translate";
    controls.showY = mode === "rotate";
    controls.showZ = mode === "translate";
    controls.attach(pivot);
  }

  private stopAnnotationTransform(annotation: ViewerAnnotation): void {
    annotation.transformCleanup?.();
  }

  private resetAnnotationTransform(annotation: ViewerAnnotation): void {
    if (!annotation.initialObb || !annotation.selectionOwner || !annotation.transformObjectId) return;
    const isSelected = this.selectedTransformAnnotation === annotation;
    const wasMode = annotation.transformMode;
    this.stopAnnotationTransform(annotation);
    const splat = this.currentSplat;
    const resetMotion = annotation.currentObb
      ? this.annotationWorldDelta(annotation.currentObb, annotation.initialObb)
      : new THREE.Matrix4();
    const moved = new Set([annotation]);
    if (splat && annotation.transformDirty) {
      const members = this.snapshotSupportedTransforms(annotation);
      splat.updateWorldMatrix(true, false);
      this.applySupportedMotion(members, resetMotion, splat, splat.matrixWorld.clone().invert(), moved);
    }
    annotation.selectionOwner.resetTransform(annotation.transformObjectId);
    if (splat) this.syncAnnotationObb(annotation, annotation.initialObb, splat);
    annotation.transformDirty = false;
    annotation.pill?.setDirty(false);
    this.updateSpatialObjectsForAnnotations(moved);
    if (isSelected && wasMode !== null) this.setAnnotationTransformMode(annotation, wasMode ?? "translate");
  }

  private annotationWorldDelta(initial: OBB, current: OBB): THREE.Matrix4 {
    return relativeWorldDelta(initial.getWorldMatrix(), current.getWorldMatrix());
  }

  private snapshotSupportedTransforms(root: ViewerAnnotation): SupportedTransformMember[] {
    const edges = this.spatialRegistry?.listRelations();
    if (!edges?.length) return [];
    const candidates = new Map<string, ViewerAnnotation>();
    for (const annotation of this.annotations) {
      const { initialObb, currentObb, selectionOwner, transformObjectId, liftedIndices } = annotation;
      if (initialObb && currentObb && selectionOwner && transformObjectId && liftedIndices?.length &&
          selectionOwner.getTransform(transformObjectId)) {
        candidates.set(annotation.apartmentId, annotation);
      }
    }
    return supportedDescendantIds(edges, root.apartmentId, (id) => candidates.has(id)).map((id) => {
      const annotation = candidates.get(id)!;
      return { annotation, startDelta: this.annotationWorldDelta(annotation.initialObb!, annotation.currentObb!) };
    });
  }

  private applySupportedMotion(
    members: readonly SupportedTransformMember[],
    motion: THREE.Matrix4,
    splat: SplatMesh,
    worldToSplat: THREE.Matrix4,
    moved: Set<ViewerAnnotation>,
  ): void {
    for (const { annotation, startDelta } of members) {
      if (!this.spatialRegistry?.has(annotation.apartmentId)) continue;
      const delta = carrySupportedDelta(motion, startDelta);
      if (this.applyAnnotationWorldDelta(annotation, delta, splat, worldToSplat)) moved.add(annotation);
    }
  }

  private applyAnnotationWorldDelta(
    annotation: ViewerAnnotation,
    worldDelta: THREE.Matrix4,
    splat: SplatMesh,
    worldToSplat: THREE.Matrix4,
  ): boolean {
    const { selectionOwner, transformObjectId, initialObb } = annotation;
    if (!selectionOwner || !transformObjectId || !initialObb) return false;
    const localDelta = worldToSplat.clone().multiply(worldDelta).multiply(splat.matrixWorld);
    if (!selectionOwner.setTransform(transformObjectId, localDelta)) return false;
    this.syncAnnotationObb(annotation, transformObb(initialObb, worldDelta), splat);
    const identity = new THREE.Matrix4().elements;
    annotation.transformDirty = !worldDelta.elements.every(
      (value, index) => Math.abs(value - identity[index]) < 1e-6,
    );
    annotation.pill?.setDirty(annotation.transformDirty);
    return true;
  }

  private syncAnnotationObb(annotation: ViewerAnnotation, obb: OBB, splat: SplatMesh): void {
    annotation.currentObb = new OBB(obb);
    if (annotation.worldObb) {
      annotation.worldObb.position.copy(obb.position);
      annotation.worldObb.quaternion.copy(obb.quaternion);
      annotation.worldObb.size.copy(obb.size);
    } else {
      annotation.worldObb = new OBB(obb);
    }
    annotation.position.copy(obbTopSurfaceCenter(obb));
    if (annotation.helper || annotation.fallbackTint) {
      const local = obbWorldToLocal(obb, splat);
      annotation.helper?.position.copy(local.position);
      annotation.helper?.quaternion.copy(local.quaternion);
      annotation.fallbackTint?.setHovered(local);
    }
  }

  private updateSpatialObjectForAnnotation(annotation: ViewerAnnotation): void {
    this.updateSpatialObjectsForAnnotations([annotation]);
  }

  private updateSpatialObjectsForAnnotations(annotations: Iterable<ViewerAnnotation>): void {
    const registry = this.spatialRegistry;
    if (!registry) return;
    let changed = false;
    for (const annotation of annotations) {
      if (!annotation.worldObb || !registry.has(annotation.apartmentId)) continue;
      try {
        registry.update(annotation.apartmentId, { worldObb: annotation.worldObb });
        changed = true;
      } catch (error) {
        console.error(`[registry] Failed to update ${annotation.apartmentId}:`, error);
      }
    }
    if (changed) this.chatController?.inventoryChanged();
  }

  /**
   * Registry data contract (Phase 0, registry integration):
   * - `objectId` is the canonical `apartmentId` (`annotation-N`); the Gaussian
   *   mask ID is never exposed as a registry ID.
   * - `semanticLabel` is the annotation label; `description` (VLM free text)
   *   and `obb` (`"cluster"` fitted OBB vs `"point"` pin-only fallback) ride
   *   in `attributes`.
   * - Cluster-fitted annotations store their world OBB; pin-only fallbacks
   *   store a zero-size point OBB at the pin position, so later spatial
   *   predicates can exclude them via the `obb` attribute.
   * Registration must not break the annotation flow, so contract violations
   * are logged instead of thrown.
   */
  private registerAnnotation(
    annotation: ViewerAnnotation,
    details: {
      label: string;
      description?: string;
      metadata?: AnnotationMetadata;
      clusterObb: boolean;
    },
  ): void {
    if (!this.spatialRegistry) return;
    try {
      this.spatialRegistry.register({
        objectId: annotation.apartmentId,
        semanticLabel: details.label,
        metadata: details.metadata,
        attributes: this.annotationSearchAttributes(details.label, details.description, details.metadata, details.clusterObb),
        // The registry stores defensive clones; `!` is safe: a cluster-fitted
        // annotation always has `worldObb` assigned before this call.
        worldObb: details.clusterObb
          ? annotation.worldObb!
          : new OBB({
              position: annotation.position,
              size: new THREE.Vector3(0, 0, 0),
            }),
      });
    } catch (error) {
      console.error(`[registry] Failed to register ${annotation.apartmentId}:`, error);
    }
  }

  private annotationSearchAttributes(
    label: string,
    description: string | undefined,
    metadata: AnnotationMetadata | undefined,
    clusterObb: boolean,
  ) {
    return {
      ...deriveSearchAttributes(label, description),
      ...(description ? { description } : {}),
      ...metadata?.attributes,
      obb: clusterObb ? "cluster" : "point",
    };
  }

  private createAnnotationMetadataStore(url: string): SceneAnnotationMetadataStore | null {
    try {
      return createSceneAnnotationMetadataStore(url);
    } catch (error) {
      console.error("[annotation-metadata] Persistent metadata storage is unavailable:", error);
      return null;
    }
  }

  private loadStoredAnnotations(): SceneAnnotationRecord[] {
    if (!this.annotationMetadataStore) return [];
    try {
      return this.annotationMetadataStore.list();
    } catch (error) {
      console.error("[annotation-metadata] Failed to load scene annotations:", error);
      return [];
    }
  }

  private restoreStoredAnnotation(record: SceneAnnotationRecord): void {
    try {
      const position = new THREE.Vector3(record.position.x, record.position.y, record.position.z);
      const storedObb = record.geometry.kind === "cluster" ? record.geometry.obb : undefined;
      const worldObb = storedObb
        ? new OBB({
            position: new THREE.Vector3(storedObb.position.x, storedObb.position.y, storedObb.position.z),
            quaternion: new THREE.Quaternion(
              storedObb.quaternion.x,
              storedObb.quaternion.y,
              storedObb.quaternion.z,
              storedObb.quaternion.w,
            ),
            size: new THREE.Vector3(storedObb.size.x, storedObb.size.y, storedObb.size.z),
          })
        : undefined;
      const localObb = worldObb && this.currentSplat
        ? obbWorldToLocal(worldObb, this.currentSplat)
        : undefined;
      const samples = record.geometry.surfaceSamples;
      const surfacePoints = samples && Array.from({ length: samples.length / 3 }, (_, i) =>
        new THREE.Vector3().fromArray(samples, i * 3));
      this.createAnnotationElement(position, record.label, {
        annotationId: record.annotationId,
        description: record.description,
        metadata: record.metadata,
        dimensions: record.dimensions,
        worldObb,
        localObb,
        manualBox: record.manualBox,
        surfacePoints,
        sourceObjectId: record.sourceObjectId,
        persistMetadata: false,
      });
    } catch (error) {
      console.error(`[annotation-metadata] Failed to restore ${record.annotationId}:`, error);
    }
  }

  private persistAnnotationMetadata(
    annotation: Pick<ViewerAnnotation, "apartmentId" | "position" | "worldObb" | "manualBox" | "sourceObjectId" | "surfacePoints">,
    label: string,
    description: string | undefined,
    metadata: AnnotationMetadata | undefined,
    annotationDimensions: DimensionSet | undefined,
    replaceAnnotationId?: string,
  ): boolean {
    if (!this.annotationMetadataStore) return true;
    try {
      this.annotationMetadataStore.save(createSceneAnnotationRecord({
        annotationId: annotation.apartmentId,
        label,
        description,
        metadata,
        position: annotation.position,
        worldObb: annotation.worldObb,
        dimensions: annotationDimensions,
        manualBox: annotation.manualBox,
        surfaceSamples: annotation.surfacePoints?.flatMap((point) => point.toArray()),
        sourceObjectId: annotation.sourceObjectId,
      }), replaceAnnotationId);
      return true;
    } catch (error) {
      console.error(`[annotation-metadata] Failed to save ${annotation.apartmentId}:`, error);
      return false;
    }
  }

  private sanitizeDetectionBox(
    box: AnnotationDetection["box"],
  ): AnnotationDetection["box"] | null {
    if (!Array.isArray(box) || box.length !== 4 || !box.every(Number.isFinite)) return null;
    const [ymin, xmin, ymax, xmax] = box.map((value) =>
      Math.min(1, Math.max(0, value))
    ) as AnnotationDetection["box"];
    if (xmax - xmin < 0.02 || ymax - ymin < 0.02) return null;
    return [ymin, xmin, ymax, xmax];
  }

  /** Sample world-space ray hits; WebGL depth readback is deliberately avoided. */
  private samplePointsFromBox(
    binding: SnapshotBinding,
    box: AnnotationDetection["box"],
    probes?: SampleCellProbe[],
  ): THREE.Vector3[] {
    assertImageSpaceBox(binding.snapshot, box);
    const [ymin, xmin, ymax, xmax] = box;
    const nonLod = isNonLodSplat(binding.splat as SplatMesh);
    const gridSize = computeSampleGridSize(box, nonLod);
    const points: THREE.Vector3[] = [];
    for (let row = 0; row < gridSize; row++) {
      for (let col = 0; col < gridSize; col++) {
        const x = xmin + ((col + 0.5) / gridSize) * (xmax - xmin);
        const y = ymin + ((row + 0.5) / gridSize) * (ymax - ymin);
        const cast = snapshotSplatRay(binding, this.liveWorldState(), x, y);
        if (probes) {
          probes.push({
            row,
            col,
            normalizedX: x,
            normalizedY: y,
            rayOrigin: cast.ray.origin.clone(),
            rayDirection: cast.ray.direction.clone(),
            intersection: cast?.intersection ?? null,
          });
        }
        const point = cast.intersection?.point;
        if (point) points.push(point);
      }
    }
    return points;
  }

  private async annotateFromDetection(
    detection: AnnotationDetection,
    clickWorldPosAtClick: THREE.Vector3 | null,
    binding: SnapshotBinding = this.captureBoundSnapshot(),
  ): Promise<ViewerAnnotation | null> {
    const generation = binding.snapshot.worldGeneration;
    const diagnostics = this.annotationDiagnostics;
    // Every stage of runDetectionPipeline reports into the recorder (dev only).
    const recorder = diagnostics?.beginDetection(detection) ?? null;
    try {
      return await this.runDetectionPipeline(detection, clickWorldPosAtClick, recorder, generation, binding);
    } finally {
      if (recorder) diagnostics?.endDetection(recorder);
    }
  }

  private async runDetectionPipeline(
    detection: AnnotationDetection,
    clickWorldPosAtClick: THREE.Vector3 | null,
    recorder: DetectionRecorder | null,
    generation: number,
    binding: SnapshotBinding,
  ): Promise<ViewerAnnotation | null> {
    const splat = binding.splat as SplatMesh;
    try {
      assertBindingCurrent(binding, this.liveWorldState());
    } catch (error) {
      if (!(error instanceof StaleSnapshotError)) throw error;
      recorder?.failure("world", error.message);
      return null;
    }
    const box = this.sanitizeDetectionBox(detection.box);
    recorder?.sanitize(box as NormalizedBox | null);
    if (!box) {
      console.warn("Discarding invalid or tiny detection bounding box.", detection.box);
      return null;
    }

    const metadata = parseAnnotationMetadata(detection.metadata);
    const semanticDescription = detection.description ?? metadata?.description;
    const nonLod = isNonLodSplat(splat);
    const probes: SampleCellProbe[] | undefined = this.annotationDiagnostics ? [] : undefined;
    const sampledPoints = this.samplePointsFromBox(binding, box, probes);
    recorder?.sampling(computeSampleGridSize(box, nonLod), probes ?? []);
    const dbscanParams = { eps: 0.3, minPts: nonLod ? 10 : 4 };
    let clusterReport: DBSCANClusterReport | null = null;
    const measured = this.geometricContext.registerAndMeasureObject(
      detection.label,
      sampledPoints,
      {
        ...dbscanParams,
        ...(recorder
          ? {
              onClusters: (report: DBSCANClusterReport) => {
                clusterReport = report;
              },
            }
          : {}),
      },
    );
    recorder?.clustering(sampledPoints, clusterReport, dbscanParams);
    if (measured) {
      recorder?.measurement(measured);
      const fit = fitOBB(measured.points);
      if (fit) recorder?.obb(fit);
      const fmt = (v: number) => Number(v.toFixed(3));
      console.log(`[cluster-debug] ${detection.label}`, {
        box,
        sampledRayHits: sampledPoints.length,
        clusterPoints: measured.points.length,
        clusterDims: {
          w: fmt(measured.dimensions.width),
          h: fmt(measured.dimensions.height),
          d: fmt(measured.dimensions.depth),
        },
        centroid: measured.centroid.toArray().map(fmt),
        obbMethod: fit?.method,
        obbSize: fit?.obb.size.toArray().map(fmt),
        obbEigenvalues: fit?.eigenvalues.map((e) => Number(e.toExponential(3))),
      });
      if (fit) {
        // Only the fallback/helper use world-to-local conversion; lifting stays world-space.
        const local = obbWorldToLocal(fit.obb, splat);
        const owner = this.objectHighlighter;
        const selection = owner
          ? await owner.select(fit.obb, { minOpacity: 0.05 })
          : null;
        recorder?.lift(
          selection,
          owner ? null : "Gaussian highlighter disabled (ENABLE_GAUSSIAN_HIGHLIGHTING off)",
        );
        if (selection) {
          console.log(`[cluster-debug] ${detection.label} lift`, {
            selected: selection.selectedIds.length,
            of: selection.lift.numSplats,
            candidates: selection.lift.candidates,
            opacityRejected: selection.lift.opacityRejected,
          });
        }
        if (owner && (!selection || generation !== this.worldGeneration)) {
          recorder?.failure("lift", "selection invalidated before commit (world changed or cleared)");
          return null;
        }
        if (generation !== this.worldGeneration || this.currentSplat !== splat) {
          recorder?.failure("lift", "world changed during lift; annotation aborted");
          return null;
        }

        const annotation = this.createAnnotationElement(
          measured.centroid,
          measured.label,
          {
            description: semanticDescription,
            metadata,
            dimensions: measured.dimensions,
            worldObb: fit.obb,
            localObb: local,
            selectionOwner: owner ?? undefined,
            selectionId: selection?.objectId,
          },
        );
        recorder?.anchor(measured.centroid, "cluster-centroid");
        recorder?.attach(annotation.apartmentId);
        this.lastClusterFit = {
          world: new OBB(fit.obb),
          local,
          points: measured.points,
          method: fit.method,
          objectId: selection?.objectId,
        };
        return annotation;
      }
      recorder?.failure("obb", "fitOBB returned null");
    }

    const fallbackPosition = clickWorldPosAtClick ?? this.getAnnotationPosition(
      binding,
      (box[1] + box[3]) / 2,
      (box[0] + box[2]) / 2,
    );
    if (!fallbackPosition) {
      console.warn(`Lifting failed for ${detection.label}`);
      recorder?.failure("anchor", "no fallback position (no click hit, box-centre raycast missed)");
      return null;
    }
    recorder?.anchor(
      fallbackPosition,
      clickWorldPosAtClick ? "click-hit" : "box-centre-raycast",
    );
    const annotation = this.createAnnotationElement(fallbackPosition, detection.label, {
      description: semanticDescription,
      metadata,
    });
    recorder?.attach(annotation.apartmentId);
    return annotation;
  }

  /** Capture a new immutable view frame for snapshot-based consumers. */
  public captureViewSnapshot(): ViewSnapshot {
    // Annotation wireframes, move gizmos and the box-edit draft are authoring
    // aids; they must never appear in an image captured for detection.
    const restore = this.hideAnnotationOverlays();
    try {
      return captureViewSnapshot(
        this.renderer,
        this.scene,
        this.camera,
        this.currentSplat,
        this.worldGeneration,
      );
    } finally {
      restore();
    }
  }

  private hideAnnotationOverlays(): () => void {
    const hidden: { object: THREE.Object3D; visible: boolean }[] = [];
    const hide = (object: THREE.Object3D | undefined) => {
      if (!object) return;
      hidden.push({ object, visible: object.visible });
      object.visible = false;
    };
    for (const annotation of this.annotations) {
      hide(annotation.helper);
      hide(annotation.transformHelper);
      if (annotation.manualCard) hide(annotation.surfaceSeedOverlay);
    }
    hide(this.boxEditSession?.group);
    hide(this.manualBoxReview?.group);
    hide(this.manualDetailsPreview ?? undefined);
    return () => {
      for (const entry of hidden) entry.object.visible = entry.visible;
    };
  }

  private liveWorldState(): LiveWorldState {
    return {
      worldGeneration: this.worldGeneration,
      splat: this.currentSplat,
      splatLoaded: this.splatLoaded,
    };
  }

  /**
   * Capture a view snapshot bound to the live splat instance. Throws
   * StaleSnapshotError before the splat is initialized.
   */
  private captureBoundSnapshot(): SnapshotBinding {
    const live = this.liveWorldState();
    if (!live.splat || !live.splatLoaded) {
      throw new StaleSnapshotError("no-splat", "Cannot capture a view snapshot before the splat is initialized");
    }
    return bindSnapshot(this.captureViewSnapshot(), live);
  }

  /** Box-centre fallback hit; snapshot-bound (formerly live-camera). */
  private getAnnotationPosition(
    binding: SnapshotBinding,
    normalizedX: number,
    normalizedY: number,
  ): THREE.Vector3 | null {
    try {
      return snapshotSplatRay(binding, this.liveWorldState(), normalizedX, normalizedY)
        .intersection?.point ?? null;
    } catch (error) {
      if (error instanceof StaleSnapshotError) return null;
      throw error;
    }
  }

// public async requestAnnotationFromGemini(box: number[]) {
//     try {
//         // const dataUrl = this.renderer.domElement.toDataURL("image/jpeg", 0.7);
//         const dataUrl = await this.captureSnapshot();
//         const headers: Record<string, string> = { "Content-Type": "application/json" };

//         if (BYPASS_TUNNEL_REMINDER) {
//           headers["bypass-tunnel-reminder"] = "true";
//         }

//         const endpoint = buildAnnotateEndpoint(API_BASE_URL);

//         const response = await fetch(endpoint, {
//             method: "POST",
//             headers,
//             body: JSON.stringify({ image: dataUrl, userBox: box }),
//         });

//         const data = await response.json();
        
//         if (data.objects && Array.isArray(data.objects)) {
//             data.objects.forEach((item: any) => {
//                 // item.label is now whatever the AI decided it was!
//                 console.log(`Annotating detected object: ${item.label} at box ${item.box}`);
//                 const label = item.label === "objects" ? "Detected Item" : item.label;
//                 const description = item.description === "objects" ? "Detected Item" : item.description;
//                 this.annotateDetectedObject(item.box, label, description);
//             });
//         }
//     } catch (err) {
//         console.error("Annotation Error:", err);
//     }
//   }
  public requestAnnotationFromGemini(
    clickX: number,
    clickY: number,
    clickWorldPosAtClick: THREE.Vector3 | null,
    binding?: SnapshotBinding,
  ): Promise<void> {
    return dispatchGeminiInference(this.geminiInferenceEnabled, async () => {
      const requestBinding = binding ?? this.captureBoundSnapshot();
      await this.performAnnotationRequest(clickX, clickY, clickWorldPosAtClick, requestBinding);
    });
  }

  private async performAnnotationRequest(
    clickX: number,
    clickY: number,
    clickWorldPosAtClick: THREE.Vector3 | null,
    binding: SnapshotBinding,
  ): Promise<void> {
    // Identity of this request: its snapshot's world, not whatever is live later.
    const generation = binding.snapshot.worldGeneration;
    try {
      this.setAnnotationLoading(true);
      this.annotationDiagnostics?.beginRequest("click", generation);
      const dataUrl = binding.snapshot.image.dataUrl;
      this.annotationDiagnostics?.recordSnapshot(dataUrl);
      const headers: Record<string, string> = { "Content-Type": "application/json" };
      if (BYPASS_TUNNEL_REMINDER) headers["bypass-tunnel-reminder"] = "true";

      const response = await fetch(buildAnnotateEndpoint(API_BASE_URL), {
        method: "POST",
        headers,
        body: JSON.stringify({
          image: dataUrl,
          clickX,
          clickY,
        }),
      });

      if (!response.ok) throw new Error("Server error");
      const data = await response.json();
      this.annotationDiagnostics?.recordResponse(data);
      const detections: AnnotationDetection[] = Array.isArray(data)
        ? data
        : Array.isArray(data?.objects)
          ? data.objects
          : [];
      if (!Array.isArray(data) && !Array.isArray(data?.objects)) {
        console.warn("Expected annotation response array or data.objects array.", data);
      }

      for (const detection of detections) {
        if (generation !== this.worldGeneration) return;
        if (!detection?.label || !Array.isArray(detection.box) || detection.box.length !== 4) continue;
        await this.annotateFromDetection(detection, clickWorldPosAtClick, binding);
      }
    } catch (err) {
      if (generation === this.worldGeneration) console.error("Museum Mode Error:", err);
    } finally {
      this.annotationDiagnostics?.closeRequest();
      if (generation === this.worldGeneration) this.setAnnotationLoading(false);
    }
  }
}

// Create singleton instance
export const viewer = new SplatViewer();

// Export loadWorld for compatibility with main.ts
export async function loadWorld(url: string) {
  return viewer.loadWorld(url);
}

// Initial load
// const initialURL = "/Apartment.sog";
// const initialURL = "/office_space.sog";
const initialURL = "/garden_table.sog";
void loadWorld(initialURL).catch((error) => console.error("Initial world load failed:", error));

// DEV-only deterministic detection seam; no Gemini request is made by inject().
if (import.meta.env.DEV) {
  const investigationViewer = viewer as unknown as {
    readonly currentSplat: SplatMesh | null;
    readonly splatLoaded: boolean;
    readonly objectHighlighter: GaussianObjectHighlighter | null;
    readonly annotations: readonly ViewerAnnotation[];
  };
  const findInvestigationAnnotation = (id: string) =>
    investigationViewer.annotations.find((entry) => entry.apartmentId === id) ??
    investigationViewer.annotations.findLast((entry) => entry.sourceObjectId === id);
  (window as any).__sl = {
    viewer,
    THREE,
    get splat() { return (viewer as any).currentSplat; },
    get camera() { return (viewer as any).camera; },
    get ready() { return (viewer as any).splatLoaded; },
    get mode() { return (viewer as any).objectHighlighter ? "index-mask" : "obb-fallback"; },
    get lastFit() { return viewer.lastClusterFit; },
    get selections() { return (viewer as any).objectHighlighter?.list() ?? []; },
    get annotationCount() { return (viewer as any).annotations.length; },
    get registry() {
      const registry: SpatialObjectRegistry | null = (viewer as any).spatialRegistry;
      return registry ? { size: registry.size, objects: registry.list() } : null;
    },
    get spatialRegistry() { return (viewer as any).spatialRegistry; },
    get chatSelection() { return viewer.getChatSelection(); },
    /**
     * Development-only pipeline diagnostics (Task 1) + coordinate validation
     * (Task 2.1C); see src/diagnostics/AnnotationDiagnostics.ts. Use
     * last()/list() for the structured per-request records,
     * validateReprojection()/validateSamples()/exportValidation() for
     * coordinate-frame validation, toggle()/toggleOverlay() for visibility,
     * toggleValidationPanel() for the validation panel.
     */
    get diagnostics() { return (viewer as any).annotationDiagnostics ?? null; },
    /**
     * Phase 1 local object search (DEV-only seam): runs the deterministic
     * label/attribute matcher (src/spatial/ObjectMatcher.ts) over the current
     * per-world registry. No Gemini, no viewer state changes. Returns null
     * between worlds; otherwise the SearchResult contract of
     * src/spatial/types.ts (see docs/chat-object-search-phase-1-matching.md).
     */
    search(query: SearchQuery, options?: SearchOptions) {
      const registry: SpatialObjectRegistry | null = (viewer as any).spatialRegistry;
      if (!registry) return null;
      return searchObjects(registry.list(), query, {
        ...options,
        relations: query.relation ? registry.listRelations() : undefined,
      });
    },
    get shaderErrors() { return [...(viewer as any).shaderErrors]; },
    glError() { return (viewer as any).renderer.getContext().getError(); },
    capture() {
      const v = viewer as any;
      v.renderer.render(v.scene, v.camera);
      return v.renderer.domElement.toDataURL("image/png");
    },
    captureViewSnapshot() { return viewer.captureViewSnapshot(); },
    async inject(
      label: string,
      box: [number, number, number, number],
      metadata?: unknown,
    ) {
      await (viewer as any).annotateFromDetection({ label, description: "test", box, metadata }, null);
      return viewer.lastClusterFit;
    },
    async clearAll() { await viewer.clearAllSelections(); },
    async clearOne(selectionId: number) {
      const annotation = (viewer as any).annotations.find(
        (item: ViewerAnnotation) => item.selectionId === selectionId,
      );
      if (annotation) await viewer.removeAnnotation(annotation);
    },
    async load(url: string) { return viewer.loadWorld(url); },
    /** DEV: open manual box editing for an annotation ID (for example "annotation-1"). */
    editBox(annotationId: string) {
      const annotation = (viewer as any).annotations.find((item: ViewerAnnotation) => item.apartmentId === annotationId);
      return annotation ? viewer.beginBoxEdit(annotation) : false;
    },
    get boxEditSession() { return (viewer as any).boxEditSession; },
    inspectGaussianMembership(objectId: string, options?: MembershipInspectionOptions) {
      return inspectGaussianMembership(investigationViewer.objectHighlighter, objectId, options,
        findInvestigationAnnotation(objectId)?.transformObjectId);
    },
    getInvestigationObb(objectId: string) {
      const annotation = findInvestigationAnnotation(objectId);
      if (!annotation || annotation.manualBox) return null;
      // Translations/rotations update worldObb, while initialObb is the original fit.
      // Fitted annotations without a commit have no transform and only store worldObb.
      const fitted = annotation.initialObb ?? annotation.worldObb;
      return fitted ? new OBB(fitted) : null;
    },
    sampleGaussianCandidates(objectId: string, worldObb: OBB, options: GaussianCandidateOptions) {
      const { currentSplat, splatLoaded, objectHighlighter } = investigationViewer;
      return sampleGaussianCandidates(splatLoaded ? currentSplat : null, objectHighlighter, objectId, worldObb, options,
        findInvestigationAnnotation(objectId)?.transformObjectId);
    },
    setDiagnosticSplatIds(ids: readonly number[] | Uint32Array) {
      if (!Array.isArray(ids) && !(ids instanceof Uint32Array)) throw new TypeError("IDs must be an array or Uint32Array");
      diagnosticSession.setIds(ids);
      return { enabled: diagnosticSession.ids.length > 0, requestedCount: diagnosticSession.ids.length };
    },
    getSplatDiagnostics() { return structuredClone(diagnosticSession.reports); },
    inspectDiagnosticLabels() {
      const owner = (viewer as any).objectHighlighter as GaussianObjectHighlighter | null;
      const ids = diagnosticSession.ids;
      return owner && ids.length ? owner.getLabelsForIndices(ids.filter((id) => Number.isSafeInteger(id) && id >= 0 && id < owner.mask.numSplats)) : [];
    },
    clearSplatDiagnostics() { diagnosticSession.clear(); },
  };
}

// DEV-only demo-recording harness (src/demo/). Opt-in via ?demo=1; the dynamic
// import is dead code in production builds, so none of src/demo/ is bundled.
if (import.meta.env.DEV && new URLSearchParams(window.location.search).get("demo") === "1") {
  void import("./demo/bootstrap.ts").then((module) => module.installDemo(viewer, API_BASE_URL, BYPASS_TUNNEL_REMINDER));
}

// DEV-only geometry-guided segmentation experiment (src/segmentation/). Opt-in via
// ?seg=1 (needs ?demo=1&present=1 for the Front/Side/Top captures); dead code in
// production builds, so none of src/segmentation/ is bundled.
if (import.meta.env.DEV && new URLSearchParams(window.location.search).get("seg") === "1") {
  void import("./segmentation/bootstrap.ts").then((module) =>
    module.installSegmentation(viewer, API_BASE_URL, BYPASS_TUNNEL_REMINDER),
  );
}
