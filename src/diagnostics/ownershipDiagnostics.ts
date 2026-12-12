/**
 * Dev-only, pure helpers for the Gaussian ownership diagnostics. Extracted from script.ts so the
 * classification, commit-status and lifecycle rules can be unit-tested. Nothing here touches GPU
 * state, the highlighter, or production selection semantics.
 */

export type CommitStatus = "committed" | "failed" | "skipped";
export type OwnershipStatus =
  | "unknown-commit-failed"
  | "included-correctly-owned"
  | "included-unassigned"
  | "included-owned-by-other"
  | "excluded-owned-by-target"
  | "excluded-not-owned-by-target";

/** `committedLabelId` is the label the production commit actually returned; null when no commit succeeded. */
export function resolveCommitStatus(committed: boolean, hadUsableObb: boolean, memberCount: number): CommitStatus {
  return committed ? "committed" : hadUsableObb && memberCount > 0 ? "failed" : "skipped";
}

/** Expected label is the committed label only; an intended/previously allocated label is never substituted. */
export function classifyOwnership(
  commitStatus: CommitStatus,
  finalMember: boolean,
  effectiveCpuLabelId: number | null,
  committedLabelId: number | null,
): OwnershipStatus {
  if (commitStatus !== "committed") return "unknown-commit-failed";
  if (finalMember) {
    return effectiveCpuLabelId === committedLabelId ? "included-correctly-owned"
      : effectiveCpuLabelId === 0 ? "included-unassigned" : "included-owned-by-other";
  }
  return effectiveCpuLabelId === committedLabelId ? "excluded-owned-by-target" : "excluded-not-owned-by-target";
}

/**
 * Inspected IDs, captured reports and a scene epoch. Any change to the inspected set or the scene bumps
 * the epoch, so a run that started under an older epoch can detect that its report is stale.
 */
export class DiagnosticSession {
  ids: number[] = [];
  reports: any[] = [];
  private epoch = 0;

  /** Snapshot taken when a production run starts. */
  begin(): { epoch: number; ids: number[]; idsRef: number[] } {
    return { epoch: this.epoch, ids: this.ids.slice(), idsRef: this.ids };
  }
  /** True only if neither the scene nor the inspected IDs changed since `begin()`. */
  isCurrent(token: { epoch: number; idsRef: number[] }): boolean {
    return token.epoch === this.epoch && token.idsRef === this.ids;
  }
  setIds(ids: readonly number[] | Uint32Array): void {
    this.ids = [...new Set(ids)].filter((id) => Number.isSafeInteger(id)).slice(0, 256);
    this.epoch++;
    this.reports = [];
  }
  clear(): void {
    this.ids = [];
    this.reports = [];
    this.epoch++;
  }
  onSceneChange(): void {
    this.reports = [];
    this.ids = [];
    this.epoch++;
  }
  /** Append a report, keeping at most `cap` (oldest dropped). */
  push(report: unknown, cap = 50): void {
    this.reports.push(report);
    if (this.reports.length > cap) this.reports.shift();
  }
}

/** Runs only the diagnostic capture; its failure is reported via `onError` and never thrown. */
export function runDiagnosticCapture(capture: () => void, onError: (error: unknown) => void): void {
  try { capture(); } catch (error) { onError(error); }
}

/**
 * Updates earlier reports with label changes later observed on the same splats. Records only that the
 * CPU label differs from the previous observation; the cause is never inferred ("unknown").
 */
export function recordObservedLabelChanges(
  previousReports: any[],
  ownership: ReadonlyArray<{ splatId: number; labelId: number | null; objectId: string | null; ownershipStatus: string }>,
  commitSequence: number,
): void {
  const currentById = new Map(ownership.map((entry) => [entry.splatId, entry]));
  for (const previous of previousReports) {
    for (const prior of previous.ownership) {
      const after = currentById.get(prior.splatId);
      if (!after || (after.labelId === prior.labelId && after.objectId === prior.objectId)) continue;
      previous.ownershipHistory.push({
        commitSequence,
        splatId: prior.splatId,
        previousLabelId: prior.labelId,
        previousObjectId: prior.objectId,
        currentLabelId: after.labelId,
        currentObjectId: after.objectId,
        observedStateChange: true,
        cause: "unknown",
      });
      if (previous.ownershipHistory.length > 100) previous.ownershipHistory.shift();
      prior.labelId = after.labelId;
      prior.objectId = after.objectId;
      prior.ownershipStatus = after.ownershipStatus;
    }
  }
}
