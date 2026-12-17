export interface GroupLabelInput {
  annotationId: string;
  /** Up to three PNG renders of the same already-clustered group. */
  views: readonly string[];
}
export interface GroupLabel {
  annotationId: string;
  label: string;
  description: string;
}

/** Returns suggestions only. The caller decides whether to apply semantic metadata. */
export async function requestGroupLabels(base: string, groups: readonly GroupLabelInput[], bypass = false): Promise<GroupLabel[]> {
  const root = base.replace(/\/+$/, "").replace(/\/annotate$/, "");
  const endpoint = root.endsWith("/api") ? root + "/label-groups" : root + "/api/label-groups";
  const response = await fetch(endpoint, { method: "POST",
    headers: { "Content-Type": "application/json", ...(bypass ? { "bypass-tunnel-reminder": "true" } : {}) },
    body: JSON.stringify({ groups }), signal: AbortSignal.timeout(125000 * groups.length) });
  if (!response.ok) throw new Error("Group labeling unavailable (" + response.status + ")");
  const body = await response.json() as { groups?: GroupLabel[] };
  if (!Array.isArray(body.groups) || body.groups.length !== groups.length ||
    !body.groups.every((g, i) => g.annotationId === groups[i].annotationId && typeof g.label === "string" && typeof g.description === "string")) {
    throw new Error("Invalid group labels");
  }
  return body.groups;
}
