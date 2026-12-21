import type { SplatMesh } from "@sparkjsdev/spark";
import type { Matrix4 } from "three";
import { liftCluster } from "./clusterLifter";
import type { ClusterLiftDiagnostics, ClusterLiftOptions } from "./clusterLifter";
import { nonLodSplatRejectionReason } from "./gaussianIndexSupport";
import { GaussianMaskManager } from "./gaussianMaskManager";
import type {
  GaussianMaskSnapshot,
  GaussianMaskUpdate,
} from "./gaussianMaskManager";
import { cloneObb, OBB } from "./obb";

export type GaussianObjectId = number;

export interface GaussianObjectSelectOptions extends ClusterLiftOptions {
  /** Update this existing object instead of allocating a new stable ID. */
  objectId?: GaussianObjectId;
}

export interface GaussianObjectSelectionSnapshot {
  objectId: GaussianObjectId;
  /** The mask label; equal to objectId in this implementation. */
  label: number;
  color: [number, number, number];
  worldObb: OBB;
  selectedIds: Uint32Array;
  lift: ClusterLiftDiagnostics;
}

export interface GaussianObjectSelectionResult extends GaussianObjectSelectionSnapshot {
  mask: GaussianMaskUpdate;
}

export interface DirectIndexSelectionOptions {
  /**
   * World-space OBB to hand back when index lifting is unsupported (LOD / paged
   * splat). The caller draws the wireframe/tint; no mask label is written.
   */
  fallbackObb?: OBB;
  /** Show the selected label's color tint. Defaults to the owner's setting. */
  tinted?: boolean;
  /** Reset the pose when replacing an existing selection. */
  resetTransform?: boolean;
  /**
   * Prepare a companion update in the same queue turn as the mask write.
   * Returning false, throwing, or having no valid indices leaves the mask intact.
   */
  beforeCommit?: (labelId: number, selectedIds: Uint32Array) => boolean;
}

export interface GaussianObjectHighlighterOptions {
  /** Whether newly allocated labels show a tint. Defaults to true. */
  tinted?: boolean;
}

export interface DirectIndexSelectionResult {
  /** Caller-supplied identity (e.g. a verified product ID). */
  objectId: string;
  /** Stable mask label in [1, 255]; 0 when mode is "obb-fallback" (no label was allocated). */
  labelId: number;
  /** Unique, in-range storage indices written to the mask. */
  acceptedCount: number;
  /** Non-integer or out-of-range inputs that were dropped. */
  invalidCount: number;
  /** Repeated in-range inputs that were collapsed. */
  duplicateCount: number;
  mode: "indices" | "obb-fallback";
  color: [number, number, number] | null;
  /** Why index lifting was refused (set only for "obb-fallback"). */
  fallbackReason: string | null;
  /** Cloned fallback OBB (set only for "obb-fallback"). */
  fallbackObb: OBB | null;
  mask: GaussianMaskUpdate | null;
}

export interface DirectIndexSelectionSnapshot {
  objectId: string;
  labelId: number;
  color: [number, number, number];
  selectedIds: Uint32Array;
}

export interface GaussianLabelInspection {
  splatId: number;
  labelId: number;
  objectId: string | null;
}

export type GuardedIndexUpdateResult =
  | { status: "committed"; selectedIds: Uint32Array; mask: GaussianMaskUpdate }
  | { status: "empty-selection"; selectedIds: Uint32Array }
  | { status: "no-effective-selection"; selectedIds: Uint32Array }
  | { status: "stale-selection"; selectedIds: Uint32Array }
  | { status: "peer-claimed"; selectedIds: Uint32Array; conflictingIds: Uint32Array };

interface StoredIndexSelection {
  objectId: string;
  selectedIds: Uint32Array;
  requestGeneration: number;
}

interface StoredSelection {
  worldObb: OBB;
  selectedIds: Uint32Array;
  lift: ClusterLiftDiagnostics;
  requestGeneration: number;
}

/**
 * Serialized selection owner for one static, non-LOD SplatMesh. IDs are not
 * reused, so late async work cannot accidentally target a newer selection.
 */
export class GaussianObjectHighlighter {
  private readonly selections = new Map<GaussianObjectId, StoredSelection>();
  /** Direct-index selections, keyed by mask label (labels share nextObjectId with select()). */
  private readonly indexSelections = new Map<number, StoredIndexSelection>();
  /** Stable string objectId -> label for this world. Never reassigned, so retired labels are never reused. */
  private readonly labelByObjectId = new Map<string, number>();
  private readonly objectIdByLabel = new Map<number, string>();
  private queue: Promise<void> = Promise.resolve();
  private nextObjectId = 1;
  private worldGeneration = 0;
  private disposed = false;

  static async create(
    splat: SplatMesh,
    options: GaussianObjectHighlighterOptions = {},
  ): Promise<GaussianObjectHighlighter> {
    const mask = await GaussianMaskManager.create(splat, options);
    return new GaussianObjectHighlighter(splat, mask);
  }

  private constructor(
    private readonly splat: SplatMesh,
    readonly mask: GaussianMaskManager,
  ) {}

  get size(): number {
    return this.selections.size + this.indexSelections.size;
  }

  get isDisposed(): boolean {
    return this.disposed;
  }

  /**
   * Add a selection, or update options.objectId. A null result means the request
   * was invalidated by clear-one, clear-all, or disposal before it could commit.
   */
  select(
    worldObb: OBB,
    options: GaussianObjectSelectOptions = {},
  ): Promise<GaussianObjectSelectionResult | null> {
    if (this.disposed) return Promise.resolve(null);
    // Validate/copy synchronously so later caller mutation cannot change a queued request.
    const obb = cloneObb(worldObb, "worldObb");
    const requestedId = options.objectId;
    if (requestedId !== undefined) {
      this.assertObjectId(requestedId);
      if (!this.selections.has(requestedId)) {
        return Promise.reject(new RangeError(`Unknown Gaussian object: ${requestedId}`));
      }
    }
    const objectId = requestedId ?? this.allocateObjectId();
    const existing = this.selections.get(objectId);
    const requestGeneration = existing?.requestGeneration ?? 0;
    const worldGeneration = this.worldGeneration;
    const liftOptions: ClusterLiftOptions = {
      margin: options.margin,
      minOpacity: options.minOpacity,
    };

    return this.enqueue(async () => {
      if (!this.isRequestCurrent(objectId, requestGeneration, worldGeneration)) return null;
      const lifted = await liftCluster(this.splat, obb, liftOptions);
      if (!this.isRequestCurrent(objectId, requestGeneration, worldGeneration)) return null;

      const maskUpdate = this.mask.replaceLabel(objectId, lifted.indices);
      const selection: StoredSelection = {
        worldObb: obb,
        selectedIds: lifted.indices,
        lift: lifted.diagnostics,
        requestGeneration,
      };
      this.selections.set(objectId, selection);
      return this.result(objectId, selection, maskUpdate);
    });
  }

  /**
   * Select exact storage indices (e.g. a multi-view Gaussian membership) under a
   * caller-owned string ID. The same ID always maps to the same label. A null
   * result means the request was invalidated by clear / clear-all / disposal
   * before it could commit. Without options.fallbackObb, an unsupported (LOD /
   * paged) splat rejects; with it, the OBB is returned and nothing is masked.
   */
  selectIndices(
    objectId: string,
    indices: Uint32Array | readonly number[],
    options: DirectIndexSelectionOptions = {},
  ): Promise<DirectIndexSelectionResult | null> {
    if (this.disposed) return Promise.resolve(null);
    if (typeof objectId !== "string" || objectId.length === 0) {
      throw new TypeError("objectId must be a non-empty string");
    }
    if (!indices || !Number.isSafeInteger(indices.length) || indices.length < 0) {
      throw new TypeError("indices must be an array-like collection of storage indices");
    }
    const fallbackObb = options.fallbackObb ? cloneObb(options.fallbackObb, "fallbackObb") : null;

    const unsupported = nonLodSplatRejectionReason(this.splat);
    if (unsupported) {
      if (!fallbackObb) {
        return Promise.reject(new Error(
          `Gaussian index lifting supports only non-LOD, non-paged SplatMesh inputs (found ${unsupported})`,
        ));
      }
      return Promise.resolve({
        objectId,
        labelId: 0,
        acceptedCount: 0,
        invalidCount: 0,
        duplicateCount: 0,
        mode: "obb-fallback",
        color: null,
        fallbackReason: unsupported,
        fallbackObb,
        mask: null,
      });
    }

    // Validate, dedupe and sort synchronously so later caller mutation cannot alter a queued request.
    const numSplats = this.mask.numSplats;
    const unique = new Set<number>();
    let invalidCount = 0;
    let duplicateCount = 0;
    for (let i = 0; i < indices.length; i++) {
      const id = indices[i];
      if (!Number.isSafeInteger(id) || id < 0 || id >= numSplats) invalidCount++;
      else if (unique.has(id)) duplicateCount++;
      else unique.add(id);
    }
    const cleanIndices = Uint32Array.from(unique).sort();

    let requestedLabel = this.labelByObjectId.get(objectId);
    if (requestedLabel === undefined && !options.beforeCommit) {
      requestedLabel = this.reserveIndexLabel(objectId);
    }
    const existing = requestedLabel === undefined ? undefined : this.indexSelections.get(requestedLabel);
    const requestGeneration = existing?.requestGeneration ?? 0;
    const worldGeneration = this.worldGeneration;

    return this.enqueue(() => {
      const assignedLabel = this.labelByObjectId.get(objectId);
      const label = assignedLabel ?? this.nextObjectId;
      if (!this.isIndexRequestCurrent(label, requestGeneration, worldGeneration)) return null;
      if (options.beforeCommit) {
        if (cleanIndices.length === 0) return null;
        if (label > 255) throw new RangeError("At most 255 Gaussian object IDs can be allocated per world");
        if (!options.beforeCommit(label, cleanIndices.slice())) return null;
      }
      if (assignedLabel === undefined) this.reserveIndexLabel(objectId);
      const maskUpdate = this.mask.replaceLabel(label, cleanIndices);
      if (options.tinted !== undefined) this.mask.setLabelTinted(label, options.tinted);
      if (options.resetTransform || cleanIndices.length === 0) this.mask.clearLabelTransform(label);
      if (cleanIndices.length > 0) {
        this.indexSelections.set(label, {
          objectId,
          selectedIds: cleanIndices,
          requestGeneration: this.indexSelections.get(label)?.requestGeneration ?? requestGeneration,
        });
      } else {
        this.indexSelections.delete(label);
      }
      return {
        objectId,
        labelId: label,
        acceptedCount: cleanIndices.length,
        invalidCount,
        duplicateCount,
        mode: "indices" as const,
        color: this.mask.getLabelColor(label),
        fallbackReason: null,
        fallbackObb: null,
        mask: maskUpdate,
      };
    });
  }

  /**
   * Commit a reviewed exact membership while retaining this label's existing
   * overlap priority. Newly added indices must still have no peer claims when
   * the queued commit runs. `isCurrent` lets a UI draft cancel queued work.
   */
  updateIndicesPreservingOwnership(
    objectId: string,
    indices: Uint32Array,
    expectedCurrentIds: Uint32Array,
    addedIds: Uint32Array,
    isCurrent: () => boolean = () => true,
    options: { requireNonEmpty?: boolean; requireEffectiveMembership?: boolean } = {},
  ): Promise<GuardedIndexUpdateResult | null> {
    if (this.disposed) return Promise.resolve(null);
    const label = this.labelByObjectId.get(objectId);
    const existing = label === undefined ? undefined : this.indexSelections.get(label);
    if (label === undefined || !existing) {
      return Promise.resolve({ status: "stale-selection", selectedIds: new Uint32Array(0) });
    }
    const numSplats = this.mask.numSplats;
    const normalize = (source: Uint32Array, name: string) => {
      const unique = new Set<number>();
      for (const id of source) {
        if (!Number.isSafeInteger(id) || id < 0 || id >= numSplats) {
          throw new RangeError(`${name} contains an invalid storage index`);
        }
        unique.add(id);
      }
      return Uint32Array.from(unique).sort();
    };
    const nextIds = normalize(indices, "indices");
    const expectedIds = normalize(expectedCurrentIds, "expectedCurrentIds");
    const additions = normalize(addedIds, "addedIds");
    const nextSet = new Set<number>(nextIds);
    if (additions.some((id) => !nextSet.has(id))) {
      throw new RangeError("addedIds must be included in the resulting membership");
    }

    const requestGeneration = existing.requestGeneration;
    const worldGeneration = this.worldGeneration;
    return this.enqueue(() => {
      if (!isCurrent() || !this.isIndexRequestCurrent(label, requestGeneration, worldGeneration)) return null;
      const current = this.indexSelections.get(label);
      if (!current || !equalIndices(current.selectedIds, expectedIds)) {
        return { status: "stale-selection", selectedIds: current?.selectedIds.slice() ?? new Uint32Array(0) };
      }
      if (options.requireNonEmpty && nextIds.length === 0) {
        return { status: "empty-selection", selectedIds: current.selectedIds.slice() };
      }
      if (options.requireEffectiveMembership && !nextIds.some((id) => this.mask.getLabelAt(id) === label)) {
        return { status: "no-effective-selection", selectedIds: current.selectedIds.slice() };
      }

      const conflicts = additions.filter((id) => this.mask.getClaimingLabels(id).some((claim) => claim !== label));
      if (conflicts.length > 0) {
        return { status: "peer-claimed", selectedIds: current.selectedIds.slice(), conflictingIds: Uint32Array.from(conflicts) };
      }

      const mask = this.mask.replaceLabelPreservingOwnership(label, nextIds);
      if (nextIds.length > 0) {
        this.indexSelections.set(label, {
          objectId,
          selectedIds: nextIds,
          requestGeneration: current.requestGeneration,
        });
      } else {
        this.mask.clearLabelTransform(label);
        this.indexSelections.delete(label);
      }
      return { status: "committed", selectedIds: nextIds.slice(), mask };
    });
  }

  /** Mask label assigned to a string object ID by selectIndices, if any. */
  getLabelForObject(objectId: string): number | undefined {
    return this.labelByObjectId.get(objectId);
  }

  isHighlightVisible(objectId: string): boolean {
    const label = this.labelByObjectId.get(objectId);
    return label !== undefined && this.indexSelections.has(label) && this.mask.isLabelHighlightVisible(label);
  }

  /** Toggle the shader highlight for this selection. */
  setHighlightVisible(objectId: string, visible: boolean): boolean {
    const label = this.labelByObjectId.get(objectId);
    if (this.disposed || label === undefined || !this.indexSelections.has(label)) return false;
    this.mask.setLabelHighlightVisible(label, visible);
    return true;
  }

  /** Copy the transform used for one direct-index selection. */
  getTransform(objectId: string): Matrix4 | undefined {
    const label = this.labelByObjectId.get(objectId);
    return label === undefined || !this.indexSelections.has(label)
      ? undefined
      : this.mask.getLabelTransform(label);
  }

  /** Read current CPU R8UI labels. Invalid storage indices throw; duplicates are preserved. */
  getLabelsForIndices(indices: readonly number[] | Uint32Array): GaussianLabelInspection[] {
    if (!indices || !Number.isSafeInteger(indices.length) || indices.length < 0) {
      throw new TypeError("indices must be an array-like collection of storage indices");
    }
    return Array.from(indices, (splatId) => {
      if (!Number.isSafeInteger(splatId) || splatId < 0 || splatId >= this.mask.numSplats) {
        throw new RangeError("storage index is out of range");
      }
      const labelId = this.mask.getLabelAt(splatId);
      return { splatId, labelId, objectId: labelId === 0 ? null : this.objectIdByLabel.get(labelId) ?? null };
    });
  }

  /** Apply a rigid delta to the exact-index selection owned by objectId. */
  setTransform(objectId: string, deltaMatrix: Matrix4): boolean {
    if (this.disposed) return false;
    const label = this.labelByObjectId.get(objectId);
    if (label === undefined || !this.indexSelections.has(label)) return false;
    this.mask.setLabelTransform(label, deltaMatrix);
    return true;
  }

  /** Restore the exact-index selection owned by objectId to its original pose. */
  resetTransform(objectId: string): void {
    if (this.disposed) return;
    const label = this.labelByObjectId.get(objectId);
    if (label !== undefined) this.mask.clearLabelTransform(label);
  }

  getIndexSelection(objectId: string): DirectIndexSelectionSnapshot | undefined {
    const label = this.labelByObjectId.get(objectId);
    const selection = label === undefined ? undefined : this.indexSelections.get(label);
    return label !== undefined && selection ? this.indexSnapshot(label, selection) : undefined;
  }

  listIndexSelections(): DirectIndexSelectionSnapshot[] {
    return [...this.indexSelections.entries()]
      .sort(([a], [b]) => a - b)
      .map(([label, selection]) => this.indexSnapshot(label, selection));
  }

  /** Clears an object added by select() or selectIndices() (by its numeric label). */
  clear(objectId: GaussianObjectId): Promise<GaussianMaskUpdate | null> {
    if (this.disposed) return Promise.resolve(null);
    this.assertObjectId(objectId);
    const current = this.selections.get(objectId);
    if (current) current.requestGeneration++;
    const currentIndex = this.indexSelections.get(objectId);
    if (currentIndex) currentIndex.requestGeneration++;
    return this.enqueue(() => {
      if (this.disposed) return null;
      if (!this.selections.has(objectId) && !this.indexSelections.has(objectId)) return null;
      this.selections.delete(objectId);
      this.indexSelections.delete(objectId);
      return this.mask.clearLabel(objectId);
    });
  }

  clearAll(): Promise<GaussianMaskUpdate | null> {
    if (this.disposed) return Promise.resolve(null);
    const worldGeneration = ++this.worldGeneration;
    for (const selection of this.selections.values()) selection.requestGeneration++;
    for (const selection of this.indexSelections.values()) selection.requestGeneration++;
    return this.enqueue(() => {
      if (this.disposed || worldGeneration !== this.worldGeneration) return null;
      this.selections.clear();
      this.indexSelections.clear();
      return this.mask.clearAll();
    });
  }

  get(objectId: GaussianObjectId): GaussianObjectSelectionSnapshot | undefined {
    this.assertObjectId(objectId);
    const selection = this.selections.get(objectId);
    return selection ? this.snapshot(objectId, selection) : undefined;
  }

  list(): GaussianObjectSelectionSnapshot[] {
    return [...this.selections.entries()]
      .sort(([a], [b]) => a - b)
      .map(([objectId, selection]) => this.snapshot(objectId, selection));
  }

  maskSnapshot(): GaussianMaskSnapshot {
    return this.mask.snapshot();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.worldGeneration++;
    for (const selection of this.selections.values()) selection.requestGeneration++;
    for (const selection of this.indexSelections.values()) selection.requestGeneration++;
    this.selections.clear();
    this.indexSelections.clear();
    this.mask.dispose();
  }

  private allocateObjectId(): GaussianObjectId {
    if (this.nextObjectId > 255) {
      throw new RangeError("At most 255 Gaussian object IDs can be allocated per world");
    }
    return this.nextObjectId++;
  }

  private reserveIndexLabel(objectId: string): number {
    const label = this.allocateObjectId();
    this.labelByObjectId.set(objectId, label);
    this.objectIdByLabel.set(label, objectId);
    return label;
  }

  private assertObjectId(objectId: number): void {
    if (!Number.isInteger(objectId) || objectId < 1 || objectId > 255) {
      throw new RangeError("objectId must be an integer in [1, 255]");
    }
  }

  private isRequestCurrent(
    objectId: GaussianObjectId,
    requestGeneration: number,
    worldGeneration: number,
  ): boolean {
    if (this.disposed || worldGeneration !== this.worldGeneration) return false;
    const current = this.selections.get(objectId);
    if (!current) return requestGeneration === 0;
    return current.requestGeneration === requestGeneration;
  }

  private isIndexRequestCurrent(
    label: number,
    requestGeneration: number,
    worldGeneration: number,
  ): boolean {
    if (this.disposed || worldGeneration !== this.worldGeneration) return false;
    const current = this.indexSelections.get(label);
    if (!current) return requestGeneration === 0;
    return current.requestGeneration === requestGeneration;
  }

  private indexSnapshot(label: number, selection: StoredIndexSelection): DirectIndexSelectionSnapshot {
    return {
      objectId: selection.objectId,
      labelId: label,
      color: this.mask.getLabelColor(label),
      selectedIds: selection.selectedIds.slice(),
    };
  }

  private enqueue<T>(operation: () => T | Promise<T>): Promise<T> {
    const result = this.queue.then(operation);
    this.queue = result.then(() => undefined, () => undefined);
    return result;
  }

  private result(
    objectId: GaussianObjectId,
    selection: StoredSelection,
    mask: GaussianMaskUpdate,
  ): GaussianObjectSelectionResult {
    return { ...this.snapshot(objectId, selection), mask };
  }

  private snapshot(
    objectId: GaussianObjectId,
    selection: StoredSelection,
  ): GaussianObjectSelectionSnapshot {
    return {
      objectId,
      label: objectId,
      color: this.mask.getLabelColor(objectId),
      worldObb: cloneObb(selection.worldObb),
      selectedIds: selection.selectedIds.slice(),
      lift: { ...selection.lift },
    };
  }
}

function equalIndices(a: Uint32Array, b: Uint32Array): boolean {
  return a.length === b.length && a.every((id, index) => id === b[index]);
}
