import { cropSelection, requestVisualQa } from "./qa/visualSelection";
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
import { searchObjects } from "./spatial/ObjectMatcher";
import type { SearchOptions, SearchQuery } from "./spatial/types";
import {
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
import { defaultGaussianMaskColor } from "./utils/gaussianMaskManager";
import { isNonLodSplat } from "./utils/gaussianIndexSupport";
import { dispatchGeminiInference, isDemoInferenceSuppressed } from "./utils/inferenceSuppression";
import type { SelectedMultiViewObject } from "./demo/multiViewDetection.ts";
import type { ProjectionMode, SurfaceMeasurement, SurfaceMeasurementHost, ViewerCamera } from "./measurement/SurfaceMeasurement.ts";
import type { WallPlane } from "./measurement/geometry.ts";
import { FloatingObjectPill, type TransformGizmoMode } from "./viewer/FloatingObjectPill.ts";
import { BoxEditSession, type BoxEditCaptureView, type BoxEditResult } from "./viewer/BoxEditSession.ts";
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
// Experimental Gaussian tinting is opt-in; annotation pins stay visible while OBB wireframes are hidden.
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
  helperBaseColor?: THREE.Color;
  label?: string;
  description?: string;
  metadata?: AnnotationMetadata;
  /** The box was hand-edited; a later detection must not replace it silently. */
  manualBox?: boolean;
  cardElement?: HTMLElement;
  dimensionsElement?: HTMLElement;
  worldGeneration: number;
}

export class SplatViewer {
  private scene: THREE.Scene;
  private camera: ViewerCamera;
  private readonly perspectiveCamera: THREE.PerspectiveCamera;
  private orthographicCamera: THREE.OrthographicCamera | null = null;
  private previousWallView: {
    camera: ViewerCamera;
    rigPosition: THREE.Vector3;
    rigQuaternion: THREE.Quaternion;
    localPosition: THREE.Vector3;
    localQuaternion: THREE.Quaternion;
    orthographicHalfHeight: number;
    orthographicZoom: number;
  } | null = null;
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
  private annotationSequence = 0;
  private boxEditSession: BoxEditSession | null = null;
  private brushSession: SubtractBrushSession | null = null;
  private brushAnnotation: ViewerAnnotation | null = null;
  private boxEditAnnotation: ViewerAnnotation | null = null;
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
  private surfaceMeasurement: SurfaceMeasurement | null = null;
  private measurementViewLocked = false;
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
    this.camera = this.perspectiveCamera = new THREE.PerspectiveCamera(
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
      if (this.brushSession || this.surfaceMeasurement?.active) return;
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
    this.perspectiveCamera.aspect = window.innerWidth / window.innerHeight;
    this.perspectiveCamera.updateProjectionMatrix();
    if (this.orthographicCamera) this.resizeOrthographic(this.orthographicCamera);
    this.renderer.setSize(window.innerWidth, window.innerHeight);
  }

  private resizeOrthographic(camera: THREE.OrthographicCamera): void {
    camera.right = camera.top * this.perspectiveCamera.aspect;
    camera.left = -camera.right;
    camera.updateProjectionMatrix();
  }

  private getOrthographicCamera(): THREE.OrthographicCamera {
    if (!this.orthographicCamera) {
      const { near, far } = this.perspectiveCamera;
      this.orthographicCamera = new THREE.OrthographicCamera(-1, 1, 1, -1, near, far);
      this.cameraRig.add(this.orthographicCamera);
    }
    return this.orthographicCamera;
  }

  private canChangeMeasurementView(): boolean {
    return !(this.measurementViewLocked || this.boxEditSession || this.brushSession || this.activeTransformAnnotation);
  }

  private stopCameraMotion(): void {
    this.cameraOrientTarget = null;
    const { pointerControls } = this.controls;
    pointerControls.scroll.set(0, 0, 0);
    pointerControls.moveVelocity.set(0, 0, 0);
    pointerControls.rotateVelocity.set(0, 0, 0);
  }

  private activateCamera(camera: ViewerCamera): void {
    this.stopCameraMotion();
    const sortRadial = camera instanceof THREE.PerspectiveCamera;
    if (this.spark.sortRadial !== sortRadial) {
      this.spark.sortRadial = sortRadial;
      // Re-sort even when the new projection uses the same camera pose.
      this.currentSplat?.updateVersion();
    }
    this.camera = camera;
    camera.updateWorldMatrix(true, false);
    this.annotationDiagnostics?.setCamera(camera);
  }

  private setMeasurementProjection(mode: ProjectionMode, target?: THREE.Vector3): void {
    if (!this.canChangeMeasurementView()) return;
    const camera = this.camera;
    if (mode === "perspective") {
      if (camera === this.perspectiveCamera) return;
      this.perspectiveCamera.position.copy(camera.position);
      this.perspectiveCamera.quaternion.copy(camera.quaternion);
      this.activateCamera(this.perspectiveCamera);
      return;
    }
    if (!(camera instanceof THREE.PerspectiveCamera)) return;
    camera.updateWorldMatrix(true, false);
    const point = target?.clone().project(camera);
    const targetVisible = point && Math.abs(point.x) <= 1 && Math.abs(point.y) <= 1 && Math.abs(point.z) <= 1;
    const focus = targetVisible ? target : this.splatLoaded ? this.splatRay(0.5, 0.5)?.intersection?.point : undefined;
    const depth = focus ? -focus.clone().applyMatrix4(camera.matrixWorldInverse).z : 3;
    const ortho = this.getOrthographicCamera();
    ortho.position.copy(camera.position);
    ortho.quaternion.copy(camera.quaternion);
    ortho.top = Math.max(camera.near * 2, depth) / camera.projectionMatrix.elements[5];
    ortho.bottom = -ortho.top;
    ortho.zoom = 1;
    this.resizeOrthographic(ortho);
    this.activateCamera(ortho);
  }

  private faceMeasuredWall(plane: WallPlane, corners: readonly THREE.Vector3[], topInset: number): void {
    if (!this.canChangeMeasurementView()) return;
    const camera = this.camera;
    const ortho = this.getOrthographicCamera();
    const eye = camera.getWorldPosition(new THREE.Vector3());
    const normal = plane.normal.clone();
    if (normal.dot(eye.sub(plane.point)) < 0) normal.negate();
    const rotation = new THREE.Matrix4().lookAt(normal, new THREE.Vector3(), THREE.Object3D.DEFAULT_UP);
    const inverseRotation = rotation.clone().transpose();
    const bounds = new THREE.Box3().setFromPoints(
      corners.map((corner) => corner.clone().sub(plane.point).applyMatrix4(inverseRotation)),
    );
    const size = bounds.getSize(new THREE.Vector3());
    const center = bounds.getCenter(new THREE.Vector3());
    // Stay on the current side of the wall and keep the closest corner beyond the near plane.
    center.z = Math.max(Math.abs(normal.dot(eye)), bounds.max.z + 2 * ortho.near);
    this.previousWallView ??= {
      camera,
      rigPosition: this.cameraRig.position.clone(),
      rigQuaternion: this.cameraRig.quaternion.clone(),
      localPosition: camera.position.clone(),
      localQuaternion: camera.quaternion.clone(),
      orthographicHalfHeight: ortho.top,
      orthographicZoom: ortho.zoom,
    };
    ortho.top = 0.6 * Math.max(size.y / (1 - topInset), size.x / this.perspectiveCamera.aspect);
    ortho.bottom = -ortho.top;
    ortho.zoom = 1;
    center.y += ortho.top * topInset;
    this.cameraRig.position.copy(center.applyMatrix4(rotation).add(plane.point));
    this.cameraRig.quaternion.setFromRotationMatrix(rotation);
    ortho.position.set(0, 0, 0);
    ortho.quaternion.identity();
    this.resizeOrthographic(ortho);
    this.activateCamera(ortho);
  }

  private restorePreviousWallView(): void {
    const previous = this.previousWallView;
    if (!previous) return;
    this.previousWallView = null;
    const { camera } = previous;
    this.cameraRig.position.copy(previous.rigPosition);
    this.cameraRig.quaternion.copy(previous.rigQuaternion);
    camera.position.copy(previous.localPosition);
    camera.quaternion.copy(previous.localQuaternion);
    if (camera instanceof THREE.OrthographicCamera) {
      camera.top = previous.orthographicHalfHeight;
      camera.bottom = -camera.top;
      camera.zoom = previous.orthographicZoom;
      this.resizeOrthographic(camera);
    }
    this.activateCamera(camera);
  }

  private zoomMeasurementView(factor: number): void {
    if (!(this.camera instanceof THREE.OrthographicCamera) || !this.canChangeMeasurementView()) return;
    this.camera.zoom = THREE.MathUtils.clamp(this.camera.zoom * factor, 1 / 64, 64);
    this.camera.updateProjectionMatrix();
  }

  private startAnimationLoop() {
    let lastTime = performance.now();
    this.renderer.setAnimationLoop((time) => {
      this.controls.update(this.cameraRig);
      this.stepCameraOrient();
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

      if (!this.activeTransformAnnotation && !this.brushSession && !this.measurementViewLocked) {
        this.updateMobileControls(deltaTime, MOVE_SPEED);
      }
      this.updateAnnotationLabels();
      this.boxEditSession?.update();
      this.brushSession?.update();
      this.surfaceMeasurement?.update();
      this.renderer.render(this.scene, this.camera);
    });
  }

  private setupClickInteraction() {
    this.renderer.domElement.addEventListener("click", (e) => {
      // Only trigger if a specific tool is active (optional)
      if (!this.isSelecting || this.boxEditSession || this.brushSession || this.surfaceMeasurement?.active) return;

      const rect = this.renderer.domElement.getBoundingClientRect();
      const x = (e.clientX - rect.left) / rect.width;
      const y = (e.clientY - rect.top) / rect.height;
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
    const btn = document.getElementById("annotationToolButton");
    if (btn) {
      btn.addEventListener("click", () => {
        if (this.surfaceMeasurement?.active) return;
        btn.classList.toggle("active");
        // FIX: Toggle the state
        this.isSelecting = btn.classList.contains("active");
      });
    }
  }

  private setupChatUI(): void {
    const panel = new ChatPanel(
      (message) => { void this.chatController?.submitQuery(message); },
      () => this.chatController?.clearConversation(),
      (annotationId) => {
        this.chatController?.selectAnnotation(annotationId);
        this.orientCameraToAnnotation(annotationId);
      },
      (annotationIds) => this.chatController?.selectAnnotations(annotationIds),
      () => this.chatController?.clearSelection(),
    );
    this.chatController = new ChatController(
      () => this.spatialRegistry?.list() ?? null,
      (state) => panel.render(state),
      searchObjects,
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
      if (pos.z > 1) {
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
    options: { removeMetadata?: boolean } = {},
  ): void {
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
    this.chatController?.inventoryChanged();
    annotation.element.remove();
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
    this.surfaceMeasurement?.clearWorld();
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
    this.restorePreviousWallView();
    this.setMeasurementProjection("perspective");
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
    if (this.measurementViewLocked) return;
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
      annotation.helper.visible = selected;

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

  public async removeAnnotation(annotation: ViewerAnnotation): Promise<void> {
    const index = this.annotations.indexOf(annotation);
    if (index < 0) return;
    this.annotations.splice(index, 1);
    this.removeAnnotationVisual(annotation);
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
      // Persisted IDs seed the monotonic sequence; a page/session reload can
      // therefore never reuse an existing annotation ID for this scene.
      this.annotationSequence = Math.max(
        this.annotationSequence,
        this.annotationMetadataStore?.maxAnnotationSequence() ?? 0,
      );
      for (const record of storedAnnotations) this.restoreStoredAnnotation(record);
      this.splatLoaded = true;
      this.currentWorldUrl = url;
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
   * Live-camera splat raycast. No longer used by the annotation pipeline
   * (click, sampling and fallback all use snapshot rays); retained as the
   * legacy reference for before/after comparison in validation scripts.
   */
  public splatRay(
    normalizedX: number,
    normalizedY: number,
  ): { ray: THREE.Ray; intersection: THREE.Intersection | null } | null {
    // 1. Convert normalized 0-1 to NDC (-1 to 1)
    const ndcX = normalizedX * 2 - 1;
    const ndcY = -(normalizedY * 2 - 1);

    const raycaster = new THREE.Raycaster();
    raycaster.setFromCamera(new THREE.Vector2(ndcX, ndcY), this.camera);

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
    options: { replaceManual?: boolean } = {},
  ): Promise<ViewerAnnotation | null> {
    // A hand-corrected box is only ever replaced by an explicit request.
    if (this.findManualAnnotation(selected.objectId, selected.label) && !options.replaceManual) return null;
    const splat = this.currentSplat;
    const generation = this.worldGeneration;
    const diagnosticToken = diagnosticSession.begin();
    const inspectedIds = import.meta.env.DEV ? diagnosticToken.ids : [];
    const current = () => isCurrent() && generation === this.worldGeneration && splat !== null &&
      splat === this.currentSplat && this.splatLoaded;
    if (!splat || !this.splatLoaded || !current()) return null;

    // These paths stay dynamically imported so the dev-only multi-view
    // implementation does not join the production annotation bundle.
    const [{ liftMultiViewGaussians }, { buildLifterViewsFromSelection, buildPeerLifterViewsFromSelection }] = await Promise.all([
      import("./segmentation/multiViewGaussianLifter.ts"),
      import("./demo/multiViewToLifterViews.ts"),
    ]);
    if (!current()) return null;
    const lift = await liftMultiViewGaussians({
      splat,
      worldGeneration: generation,
      views: buildLifterViewsFromSelection(selected),
      peerObjects: buildPeerLifterViewsFromSelection(selected),
      options: {
        consensus: "scored",
        ...(inspectedIds.length ? { diagnosticSplatIds: inspectedIds } : {}),
      },
    });
    if (!current()) return null;

    const fitted = lift.obb?.obb ?? null;
    const finiteSize = fitted && [fitted.size.x, fitted.size.y, fitted.size.z].every(Number.isFinite);
    const usableObb = Boolean(fitted && finiteSize && fitted.size.x > 1e-4 && fitted.size.y > 1e-4 && fitted.size.z > 1e-4);
    const selectionKey = `multi-view:${selected.objectId}`;
    const highlighter = this.objectHighlighter;
    const previousLabel = highlighter?.getLabelForObject(selectionKey);
    if (highlighter && previousLabel !== undefined) {
      await highlighter.clear(previousLabel);
      if (!current()) return null;
    }
    const multiViewHighlight = usableObb && lift.indices.length > 0
      ? await this.highlightMultiViewSelection(splat, selectionKey, lift.indices, current)
      : null;

    const splatTraces = lift.diagnostics.splatTraces;
    if (import.meta.env.DEV && diagnosticSession.isCurrent(diagnosticToken) && inspectedIds.length > 0 && splatTraces) {
      runDiagnosticCapture(() => {
      const runId = `mv-${++diagnosticRunSequence}`;
      const owner = multiViewHighlight?.owner ?? this.objectHighlighter;
      const intendedLabelId = owner?.getLabelForObject(selectionKey) ?? null;
      const committedLabelId = multiViewHighlight?.labelId ?? null;
      const commitStatus = resolveCommitStatus(Boolean(multiViewHighlight), Boolean(usableObb), lift.indices.length);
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

    let anchor: THREE.Vector3;
    let worldObb: OBB | undefined;
    let localObb: OBB | undefined;
    if (usableObb) {
      worldObb = new OBB(fitted!);
      localObb = obbWorldToLocal(worldObb, splat);
      anchor = obbTopSurfaceCenter(worldObb);
    } else {
      if (lift.surfacePoints.length === 0) return null;
      anchor = lift.surfacePoints.reduce<THREE.Vector3>(
        (centre, point) => centre.add(new THREE.Vector3(point.x, point.y, point.z)),
        new THREE.Vector3(),
      ).multiplyScalar(1 / lift.surfacePoints.length);
      if (![anchor.x, anchor.y, anchor.z].every(Number.isFinite)) return null;
    }

    if (!current()) return null;
    const annotation = this.createAnnotationElement(anchor, selected.label, {
      description: selected.description,
      ...(worldObb && localObb ? { dimensions: {
        width: worldObb.size.x,
        height: worldObb.size.y,
        depth: worldObb.size.z,
      }, worldObb, localObb } : {}),
      selectionOwner: multiViewHighlight?.owner,
      selectionId: multiViewHighlight?.labelId,
      ...(multiViewHighlight ? {
        liftedIndices: lift.indices,
        transformObjectId: selectionKey,
        initialObb: worldObb,
      } : {}),
      sourceObjectId: selected.objectId,
      suppressHighlight: true,
    });

    // Replace the previous annotation for this Gemini identity without clearing
    // the label just written by selectIndices under the same stable key.
    const duplicates = this.annotations.filter((entry) => entry !== annotation && (
      entry.sourceObjectId === selected.objectId ||
      (options.replaceManual && this.matchesManualAnnotation(entry, selected.objectId, selected.label))
    ));
    for (const duplicate of duplicates) {
      const index = this.annotations.indexOf(duplicate);
      if (index >= 0) this.annotations.splice(index, 1);
      this.removeAnnotationVisual(duplicate);
    }
    return annotation;
  }

  /** The hand-edited annotation a detection would collide with: same detection identity, or same label. */
  public findManualAnnotation(objectId: string, label: string): ViewerAnnotation | null {
    return this.annotations.find((entry) => this.matchesManualAnnotation(entry, objectId, label)) ?? null;
  }

  private matchesManualAnnotation(entry: ViewerAnnotation, objectId: string, label: string): boolean {
    if (!entry.manualBox || entry.worldGeneration !== this.worldGeneration) return false;
    if (entry.sourceObjectId === objectId) return true;
    const normalize = (value: string | undefined) => (value ?? "").trim().toLowerCase();
    return normalize(entry.label) !== "" && normalize(entry.label) === normalize(label);
  }

  private async highlightMultiViewSelection(
    splat: SplatMesh,
    selectionKey: string,
    indices: Uint32Array | readonly number[],
    current: () => boolean,
  ): Promise<{ owner: GaussianObjectHighlighter; labelId: number } | null> {
    let owner = this.objectHighlighter;
    if (!owner) {
      if (!isNonLodSplat(splat)) return null;
      owner = await GaussianObjectHighlighter.create(splat, {
        tinted: ENABLE_GAUSSIAN_HIGHLIGHTING,
      });
      if (!current()) {
        owner.dispose();
        return null;
      }
      this.objectHighlighter = owner;
    }

    const previousSelection = owner.getIndexSelection(selectionKey)?.selectedIds;
    owner.resetTransform(selectionKey);
    const maskUpdate = await owner.selectIndices(selectionKey, indices, {
      tinted: ENABLE_GAUSSIAN_HIGHLIGHTING,
    });
    if (!maskUpdate) return null;
    if (!current()) {
      const active = owner.getIndexSelection(selectionKey)?.selectedIds;
      const stillOurs = active && active.length === indices.length && active.every((index, i) => index === indices[i]);
      if (stillOurs) {
        if (previousSelection) await owner.selectIndices(selectionKey, previousSelection);
        else await owner.clear(maskUpdate.labelId);
      }
      return null;
    }
    if (maskUpdate.acceptedCount === 0) return null;
    return { owner, labelId: maskUpdate.labelId };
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
      suppressHighlight?: boolean;
      persistMetadata?: boolean;
      manualBox?: boolean;
    } = {},
  ): ViewerAnnotation {
    const container = document.createElement("div");
    container.className = "annotation-container";
    const pin = document.createElement("div");
    pin.className = "annotation-pin";
    const labelButton = document.createElement("button");
    labelButton.type = "button";
    labelButton.className = "annotation-label";
    labelButton.textContent = label;

    const card = document.createElement("div");
    card.className = "annotation-card";
    card.style.display = "none";
    const title = document.createElement("h3");
    title.textContent = label;
    card.appendChild(title);
    let dimensionsElement: HTMLElement | undefined;
    if (options.dimensions) {
      const dimensions = document.createElement("h2");
      dimensions.textContent = SplatViewer.formatDimensions(options.dimensions);
      card.appendChild(dimensions);
      dimensionsElement = dimensions;
    }
    if (options.description) {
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
    let runVisualQa: (() => void) | undefined;
    if (import.meta.env.VITE_LOCAL_VLM_QA === "true" && ENABLE_GAUSSIAN_HIGHLIGHTING && options.selectionOwner && options.transformObjectId && options.worldObb) {
      const qaButton = document.createElement("button");
      qaButton.type = "button";
      qaButton.textContent = "Visual QA";
      const qaResult = document.createElement("p");
      qaResult.setAttribute("role", "status");
      const dialog = document.createElement("dialog");
      const dismiss = document.createElement("button");
      dismiss.textContent = "Close";
      dismiss.onclick = () => dialog.close();
      const save = document.createElement("button");
      save.textContent = "Save QA render";
      save.disabled = true;
      let savedRequest: object | undefined;
      save.onclick = () => {
        if (!savedRequest) return;
        const url = URL.createObjectURL(new Blob([JSON.stringify([savedRequest])], { type: "application/json" }));
        const link = document.createElement("a");
        link.href = url; link.download = annotation.apartmentId + "-qa.json"; link.click();
        URL.revokeObjectURL(url);
      };
      dialog.append(qaResult, save, dismiss);
      dialog.addEventListener("close", () => dialog.remove());
      const executeVisualQa = async () => {
        if (!annotation.worldObb || !annotation.helper || !annotation.selectionOwner?.isHighlightVisible(annotation.transformObjectId!)) {
          qaResult.textContent = "Show the selection highlight before running QA.";
          return;
        }
        qaButton.disabled = true;
        qaResult.textContent = "Reviewing selection…";
        try {
          const visibility = this.annotations.map(a => ({ helper: a.helper, visible: a.helper?.visible }));
          const restore = this.hideAnnotationOverlays();
          let selectedRenderBase64: string;
          let croppedSelectedRenderBase64: string | undefined;
          try {
            annotation.helper.visible = true;
            this.renderer.render(this.scene, this.camera);
            selectedRenderBase64 = this.renderer.domElement.toDataURL("image/png");
            croppedSelectedRenderBase64 = cropSelection(this.renderer.domElement, this.camera, annotation.worldObb);
          } finally {
            restore();
            for (const entry of visibility) if (entry.helper && entry.visible !== undefined) entry.helper.visible = entry.visible;
          }
          const color = annotation.selectionOwner?.getIndexSelection(annotation.transformObjectId!)?.color;
          const payload = {
            annotationId: annotation.apartmentId, targetLabel: annotation.label ?? label,
            highlightColor: color ? "#" + color.map(c => Math.round(c * 255).toString(16).padStart(2, "0")).join("") : "highlight",
            selectedRenderBase64, croppedSelectedRenderBase64,
          };
          savedRequest = payload;
          save.disabled = false;
          const report = await requestVisualQa(API_BASE_URL, payload, BYPASS_TUNNEL_REMINDER);
          qaResult.textContent = JSON.stringify(report, null, 2);
          qaResult.style.whiteSpace = "pre-wrap";
        } catch (error) {
          qaResult.textContent = error instanceof Error ? error.message : "Visual QA failed";
        } finally { qaButton.disabled = false; }
      };
      // Card and toolbar share this entry point so the result dialog always opens.
      const openVisualQa = (event?: Event) => {
        event?.stopPropagation();
        if (qaButton.disabled) return;
        if (!dialog.isConnected) document.body.append(dialog);
        if (!dialog.open) dialog.showModal();
        void executeVisualQa();
      };
      runVisualQa = () => openVisualQa();
      qaButton.addEventListener("click", openVisualQa);
      card.append(qaButton);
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
      label,
      description: options.description ?? options.metadata?.description,
      metadata: options.metadata,
      manualBox: options.manualBox === true ? true : undefined,
      cardElement: card,
      dimensionsElement,
      worldGeneration: this.worldGeneration,
    };
    cardEditBtn?.addEventListener("click", (event) => {
      event.stopPropagation();
      this.beginBoxEdit(annotation);
    });
    if (canMove) {
      annotation.pill = new FloatingObjectPill(document.body, {
        onVisualQa: runVisualQa,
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
      if (this.brushSession || this.surfaceMeasurement?.active) return;
      if (canMove) {
        const pill = annotation.pill;
        if (!pill) return;
        if (this.selectedTransformAnnotation === annotation) {
          pill.hide();
          this.selectedTransformAnnotation = null;
          this.stopAnnotationTransform(annotation);
          return;
        }
        if (this.activeTransformAnnotation && this.activeTransformAnnotation !== annotation) {
          this.stopAnnotationTransform(this.activeTransformAnnotation);
          this.activeTransformAnnotation.pill?.hide();
        }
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
        const box = new THREE.BoxGeometry(
          options.localObb.size.x,
          options.localObb.size.y,
          options.localObb.size.z,
        );
        const edges = new THREE.EdgesGeometry(box);
        box.dispose();
        const wideEdges = new LineSegmentsGeometry().fromEdgesGeometry(edges);
        edges.dispose();
        const helperMaterial = new LineMaterial({
          color: new THREE.Color().setRGB(...color),
          linewidth: 4,
        });
        const helper = new LineSegments2(wideEdges, helperMaterial);
        helper.position.copy(options.localObb.position);
        helper.quaternion.copy(options.localObb.quaternion);
        helper.visible = true;
        this.currentSplat.add(helper);
        annotation.helper = helper;
        annotation.helperBaseColor = helperMaterial.color.clone();

        if (ENABLE_GAUSSIAN_HIGHLIGHTING && !options.selectionOwner && !options.suppressHighlight) {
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
    this.chatController?.inventoryChanged();
    return annotation;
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
    if (this.surfaceMeasurement?.active) return false;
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
      Math.abs(this.perspectiveCamera.aspect - viewport.width / viewport.height) > 1e-3) {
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
    if (this.surfaceMeasurement?.active) return false;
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
      Math.abs(this.perspectiveCamera.aspect - viewport.width / viewport.height) > 1e-3) return false;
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
    if (this.brushSession || this.surfaceMeasurement?.active) return false;
    const splat = this.currentSplat;
    const obb = annotation.worldObb;
    if (!splat || !obb || annotation.worldGeneration !== this.worldGeneration || !this.annotations.includes(annotation)) return false;
    if (this.boxEditSession) this.endBoxEdit(this.boxEditAnnotation!, { reopen: false });

    this.stopAnnotationTransform(annotation);
    annotation.pill?.hide();
    if (this.selectedTransformAnnotation === annotation) this.selectedTransformAnnotation = null;
    if (annotation.cardElement) annotation.cardElement.style.display = "none";
    // The draft replaces the stored wireframe while editing.
    if (annotation.helper) annotation.helper.visible = false;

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

    let capturedControls: { pointer: boolean; movement: boolean } | null = null;
    const setControlsLocked = (locked: boolean) => {
      if (locked) {
        capturedControls ??= {
          pointer: this.controls.pointerControls.enable,
          movement: this.controls.fpsMovement.enable,
        };
        this.controls.pointerControls.enable = false;
        this.controls.fpsMovement.enable = false;
      } else if (capturedControls) {
        this.controls.pointerControls.enable = capturedControls.pointer;
        this.controls.fpsMovement.enable = capturedControls.movement;
        capturedControls = null;
      }
    };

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
      obb: new OBB(obb),
      color: annotation.helperBaseColor ?? SplatViewer.CHAT_SELECTED_COLOR,
      captures,
      selection,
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
      setControlsLocked,
      onResetPose: () => {
        this.resetAnnotationTransform(annotation);
        return annotation.worldObb ? new OBB(annotation.worldObb) : null;
      },
      onApply: (result) => void this.applyBoxEdit(annotation, result),
      onCancel: () => this.endBoxEdit(annotation, { reopen: true }),
    });
    this.boxEditSession = session;
    this.boxEditAnnotation = annotation;
    return true;
  }

  private endBoxEdit(annotation: ViewerAnnotation, options: { reopen: boolean }): void {
    const session = this.boxEditSession;
    this.boxEditSession = null;
    this.boxEditAnnotation = null;
    this.boxEditApplying = false;
    session?.dispose();
    this.updateChatSelectionVisuals();
    if (!options.reopen || !this.annotations.includes(annotation) || annotation.worldGeneration !== this.worldGeneration) return;
    if (annotation.pill) {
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
      // The corrected box becomes the object's new original pose.
      annotation.initialObb = new OBB(obb);
      annotation.currentObb = new OBB(obb);
      annotation.initialPivotMatrixInverse = undefined;
      annotation.transformDirty = false;
      annotation.pill?.setDirty(false);
      this.syncAnnotationObb(annotation, obb, splat);
      this.rebuildAnnotationHelper(annotation, splat);
      annotation.manualBox = true;

      const dimensions = { width: obb.size.x, height: obb.size.y, depth: obb.size.z };
      if (annotation.dimensionsElement) {
        annotation.dimensionsElement.textContent = SplatViewer.formatDimensions(dimensions);
      } else if (annotation.cardElement) {
        const heading = document.createElement("h2");
        heading.textContent = SplatViewer.formatDimensions(dimensions);
        annotation.cardElement.querySelector("h3")?.after(heading);
        annotation.dimensionsElement = heading;
      }
      // Spatial Search and the saved record are updated together with the wireframe and pin.
      this.updateSpatialObjectForAnnotation(annotation);
      this.persistAnnotationMetadata(annotation, annotation.label ?? "Object", annotation.description, annotation.metadata, dimensions);
      this.chatController?.inventoryChanged();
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
    if (this.surfaceMeasurement?.active) return;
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
    const updateTransform = () => {
      if (this.currentSplat !== splat || annotation.worldGeneration !== this.worldGeneration) return;
      pivot.updateWorldMatrix(true, false);
      const worldDelta = pivot.matrixWorld.clone().multiply(annotation.initialPivotMatrixInverse!);
      splat.updateWorldMatrix(true, false);
      const localDelta = splat.matrixWorld.clone().invert().multiply(worldDelta).multiply(splat.matrixWorld);
      owner.setTransform(objectId, localDelta);
      this.syncAnnotationObb(annotation, transformObb(initialObb, worldDelta), splat);
      const identity = new THREE.Matrix4().elements;
      annotation.transformDirty = !worldDelta.elements.every(
        (value, index) => Math.abs(value - identity[index]) < 1e-6,
      );
      annotation.pill?.setDirty(annotation.transformDirty);
    };
    const commitTransform = () => this.updateSpatialObjectForAnnotation(annotation);
    const onDraggingChanged = (event: { value: unknown }) => {
      const dragging = Boolean(event.value);
      this.controls.pointerControls.enable = dragging ? false : pointerWasEnabled;
      this.controls.fpsMovement.enable = dragging ? false : movementWasEnabled;
    };
    const onChange = () => updateTransform();
    const onMouseUp = () => commitTransform();
    controls.addEventListener("change", onChange);
    controls.addEventListener("mouseUp", onMouseUp);
    controls.addEventListener("dragging-changed", onDraggingChanged);
    const cleanup = () => {
      controls.removeEventListener("change", onChange);
      controls.removeEventListener("mouseUp", onMouseUp);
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
    if (this.surfaceMeasurement?.active) return;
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
    if (this.surfaceMeasurement?.active) return;
    if (!annotation.initialObb || !annotation.selectionOwner || !annotation.transformObjectId) return;
    const isSelected = this.selectedTransformAnnotation === annotation;
    const wasMode = annotation.transformMode;
    this.stopAnnotationTransform(annotation);
    annotation.selectionOwner.resetTransform(annotation.transformObjectId);
    const splat = this.currentSplat;
    if (splat) this.syncAnnotationObb(annotation, annotation.initialObb, splat);
    annotation.transformDirty = false;
    annotation.pill?.setDirty(false);
    this.updateSpatialObjectForAnnotation(annotation);
    if (isSelected && wasMode !== null) this.setAnnotationTransformMode(annotation, wasMode ?? "translate");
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
    if (annotation.helper) {
      const local = obbWorldToLocal(obb, splat);
      annotation.helper.position.copy(local.position);
      annotation.helper.quaternion.copy(local.quaternion);
    }
  }

  private updateSpatialObjectForAnnotation(annotation: ViewerAnnotation): void {
    if (!annotation.worldObb || !this.spatialRegistry?.has(annotation.apartmentId)) return;
    try {
      this.spatialRegistry.update(annotation.apartmentId, { worldObb: annotation.worldObb });
      this.chatController?.inventoryChanged();
    } catch (error) {
      console.error(`[registry] Failed to update ${annotation.apartmentId}:`, error);
    }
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
        attributes: {
          ...deriveSearchAttributes(details.label, details.description),
          ...(details.description ? { description: details.description } : {}),
          ...details.metadata?.attributes,
          obb: details.clusterObb ? "cluster" : "point",
        },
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
      this.createAnnotationElement(position, record.label, {
        annotationId: record.annotationId,
        description: record.description,
        metadata: record.metadata,
        dimensions: record.dimensions,
        worldObb,
        localObb,
        manualBox: record.manualBox,
        sourceObjectId: record.sourceObjectId,
        persistMetadata: false,
      });
    } catch (error) {
      console.error(`[annotation-metadata] Failed to restore ${record.annotationId}:`, error);
    }
  }

  private persistAnnotationMetadata(
    annotation: ViewerAnnotation,
    label: string,
    description: string | undefined,
    metadata: AnnotationMetadata | undefined,
    annotationDimensions: DimensionSet | undefined,
  ): void {
    if (!this.annotationMetadataStore) return;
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
        sourceObjectId: annotation.sourceObjectId,
      }));
    } catch (error) {
      console.error(`[annotation-metadata] Failed to save ${annotation.apartmentId}:`, error);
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
    }
    hide(this.boxEditSession?.group);
    hide(this.surfaceMeasurement?.group);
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

  public installSurfaceMeasurement(create: (host: SurfaceMeasurementHost) => SurfaceMeasurement): void {
    if (!import.meta.env.DEV || this.surfaceMeasurement) return;
    const viewer = this;
    this.renderer.domElement.addEventListener("wheel", (event) => {
      if (!(this.camera instanceof THREE.OrthographicCamera)) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      const pixels = event.deltaY * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? window.innerHeight : 1);
      this.zoomMeasurementView(Math.exp(-0.002 * pixels));
    }, { capture: true, passive: false });
    this.surfaceMeasurement = create({
      scene: this.scene,
      get camera() { return viewer.camera; },
      canvas: this.renderer.domElement,
      canChangeView: () => this.canChangeMeasurementView(),
      setProjection: (mode, target) => this.setMeasurementProjection(mode, target),
      faceWall: (plane, corners, topInset) => this.faceMeasuredWall(plane, corners, topInset),
      hasPreviousView: () => this.previousWallView !== null,
      restoreView: () => {
        if (this.canChangeMeasurementView()) this.restorePreviousWallView();
      },
      zoomView: (factor) => this.zoomMeasurementView(factor),
      liveWorld: () => this.liveWorldState(),
      capture: () => {
        this.camera.updateWorldMatrix(true, false);
        const pose = this.camera.matrixWorld.elements.slice();
        const projection = this.camera.projectionMatrix.elements.slice();
        const binding = this.captureBoundSnapshot();
        assertPoseUnchanged(pose, binding.snapshot);
        if (projection.some((value, i) => value !== binding.snapshot.camera.projectionMatrix[i])) {
          throw new Error("The camera projection changed during capture.");
        }
        return binding;
      },
      acquireInput: () => {
        if (this.boxEditSession || this.brushSession || this.activeTransformAnnotation) return false;
        this.isSelecting = false;
        document.getElementById("annotationToolButton")?.classList.remove("active");
        return true;
      },
      lockView: () => {
        const { pointerControls, fpsMovement } = this.controls;
        const pointer = pointerControls.enable;
        const movement = fpsMovement.enable;
        this.stopCameraMotion();
        this.measurementViewLocked = true;
        pointerControls.enable = fpsMovement.enable = false;
        return () => {
          pointerControls.enable = pointer;
          fpsMovement.enable = movement;
          this.measurementViewLocked = false;
        };
      },
      assertGeometry: () => {
        const splat = this.currentSplat;
        if (!this.splatLoaded || !splat?.raycastable || !SplatMesh.isStaticInitialized || splat.context.numSplats.value <= 0) {
          throw new Error("Wait for the scene to finish loading.");
        }
        splat.updateWorldMatrix(true, false);
        const position = new THREE.Vector3(), scale = new THREE.Vector3();
        const orientation = new THREE.Quaternion();
        splat.matrixWorld.decompose(position, orientation, scale);
        const uniformScale = (scale.x + scale.y + scale.z) / 3;
        // Spark's regular GPU generator uses the mean world scale, while
        // CPU raycasting uses the full world matrix.
        const renderMatrix = new THREE.Matrix4().compose(position, orientation, scale.setScalar(uniformScale));
        if (!(uniformScale > 0) || renderMatrix.elements.some((value, i) =>
          !(Math.abs(value - splat.matrixWorld.elements[i]) <= 1e-6 * uniformScale))) {
          throw new Error("The scene transform must be rigid or uniformly scaled to measure it.");
        }
        const mask = this.objectHighlighter?.mask;
        // Spark raycasts packed/ext source geometry. Known tint modifiers only
        // change RGB, except for the mask when an assigned label moves splats.
        if (!isNonLodSplat(splat) || splat.covSplats || splat.skinning ||
            splat.edits?.length || splat.rgbaDisplaceEdits || splat.splatRgba || splat.raycastIndices ||
            splat.worldModifiers?.length || splat.covWorldModifiers?.length || splat.covObjectModifiers?.length ||
            splat.objectModifiers?.some((modifier) => !mask?.ownsModifier(modifier) &&
              !this.annotations.some((annotation) => annotation.fallbackTint?.ownsModifier(modifier)))) {
          throw new Error("The scene uses modifiers or geometry unsupported by Surface Measurement.");
        }
        if (splat.objectModifiers?.some((modifier) => mask?.ownsModifier(modifier)) && mask?.hasTransformedMembers()) {
          throw new Error("Reset moved objects before measuring the scene.");
        }
      },
    });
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
const initialURL = "/Apartment.sog";
// const initialURL = "/office_space.sog";
// const initialURL = "/BiltmoreGaussianSplat.sog";
void loadWorld(initialURL).catch((error) => console.error("Initial world load failed:", error));

// DEV-only deterministic detection seam; no Gemini request is made by inject().
if (import.meta.env.DEV) {
  const investigationViewer = viewer as unknown as {
    readonly currentSplat: SplatMesh | null;
    readonly splatLoaded: boolean;
    readonly objectHighlighter: GaussianObjectHighlighter | null;
    readonly annotations: readonly ViewerAnnotation[];
  };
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
      return searchObjects(registry.list(), query, options);
    },
    get shaderErrors() { return [...(viewer as any).shaderErrors]; },
    glError() { return (viewer as any).renderer.getContext().getError(); },
    capture() {
      const v = viewer as any;
      v.renderer.render(v.scene, v.camera);
      return v.renderer.domElement.toDataURL("image/png");
    },
    captureViewSnapshot() { return viewer.captureViewSnapshot(); },
    /** Explicit semantic suggestions for existing groups and caller-supplied renders. */
    async labelGroups(groups: import("./qa/semanticLabels").GroupLabelInput[]) {
      const { requestGroupLabels } = await import("./qa/semanticLabels");
      return requestGroupLabels(API_BASE_URL, groups, BYPASS_TUNNEL_REMINDER);
    },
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
      return inspectGaussianMembership(investigationViewer.objectHighlighter, objectId, options);
    },
    getInvestigationObb(objectId: string) {
      const annotation = investigationViewer.annotations.find((entry) => entry.sourceObjectId === objectId);
      if (!annotation || annotation.manualBox) return null;
      // Translations/rotations update worldObb, while initialObb is the original fit.
      // Fitted annotations without a commit have no transform and only store worldObb.
      const fitted = annotation.initialObb ?? annotation.worldObb;
      return fitted ? new OBB(fitted) : null;
    },
    sampleGaussianCandidates(objectId: string, worldObb: OBB, options: GaussianCandidateOptions) {
      const { currentSplat, splatLoaded, objectHighlighter } = investigationViewer;
      return sampleGaussianCandidates(splatLoaded ? currentSplat : null, objectHighlighter, objectId, worldObb, options);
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

if (import.meta.env.DEV && new URLSearchParams(window.location.search).get("wallMeasure") === "1") {
  void import("./measurement/bootstrap.ts").then((module) =>
    module.installSurfaceMeasurement(viewer, buildAnnotateEndpoint(API_BASE_URL), BYPASS_TUNNEL_REMINDER));
}
