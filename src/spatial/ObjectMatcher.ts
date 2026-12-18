/**
 * Local object search — deterministic semantic matching over a per-world
 * annotation inventory (`SpatialObjectRegistry.list()` output or any
 * `SearchableObject[]`).
 *
 * Search reads only annotation-time data already present in the inventory:
 * display label, structured category/description/attributes/synonyms, and
 * legacy flat attributes. It never calls Gemini or any annotation API.
 *
 * Design boundaries:
 * - Exact or whole-word-phrase matching after normalization and conservative
 *   singularization: no fuzzy matching, embeddings, vector databases, or
 *   semantic search, and no Gemini/API calls.
 * - Read-only: the matcher never mutates the inventory, the registry, or any
 *   viewer state, and has no runtime imports (no Three.js, Spark, DOM).
 * - Relation queries consume precomputed edges. Semantic queries ignore geometry.
 * - No deduplication: annotations of the same apparent physical object stay
 *   separate results, in inventory (registration) order.
 */

// Explicit `.ts` extensions: these modules must stay runnable under Node
// type stripping (unit tests, no bundler), unlike DOM-bound viewer code.
import type {
  SearchableObject,
  SearchOptions,
  SearchQuery,
  SearchResult,
  SearchQuantifier,
} from "./types.ts";
import { singularizePhrase } from "./morphology.ts";
import { DEFAULT_SYNONYMS, foldSynonyms } from "./synonyms.ts";

/**
 * Deterministic label normalization shared by the query, registered labels,
 * attribute keys and attribute values:
 * 1. NFKC-fold exotic unicode (full-width forms, ligatures, ...).
 * 2. Lowercase.
 * 3. Fold apostrophe-like marks to a plain apostrophe (smart quotes).
 * 4. Replace every run of non letter/number/apostrophe characters
 *    (punctuation, symbols, hyphens, underscores) with a single space.
 * 5. Collapse whitespace runs and trim.
 * Non-string input normalizes to "" (treated as an absent label).
 */
export function normalizeLabel(value: unknown): string {
  if (typeof value !== "string") return "";
  return value
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[‘’ʼ´`]/g, "'")
    .replace(/[^\p{L}\p{N}\s']+/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
}

interface ParsedQuery {
  readonly label: string | null;
  readonly attributes: ReadonlyArray<readonly [key: string, value: string]>;
  readonly quantifier: SearchQuantifier;
}

function truncate(value: string): string {
  return value.length > 60 ? `${value.slice(0, 57)}...` : value;
}

function describeQuery(parsed: ParsedQuery): string {
  const parts: string[] = [];
  if (parsed.label !== null) {
    parts.push(`label ${JSON.stringify(truncate(parsed.label))}`);
  }
  if (parsed.attributes.length > 0) {
    const attributes = Object.fromEntries(parsed.attributes);
    parts.push(`attributes ${JSON.stringify(truncate(JSON.stringify(attributes)))}`);
  }
  return parts.join(" with ") || "the given query";
}

/** Validates the query and builds the normalized matching criteria up front. */
function parseQuery(query: SearchQuery, allowEmpty = false): ParsedQuery {
  if (!query || typeof query !== "object" || Array.isArray(query)) {
    throw new TypeError("SearchQuery must be an object");
  }
  const { label, attributes, quantifier } = query;

  if (quantifier !== undefined && quantifier !== "all" && quantifier !== "one") {
    throw new TypeError(
      `SearchQuery.quantifier must be "all" or "one", got ${JSON.stringify(quantifier)}`,
    );
  }
  if (label !== undefined && typeof label !== "string") {
    throw new TypeError("SearchQuery.label must be a string when present");
  }
  if (
    attributes !== undefined &&
    (typeof attributes !== "object" || attributes === null || Array.isArray(attributes))
  ) {
    throw new TypeError(
      "SearchQuery.attributes must be an object mapping non-empty strings to non-empty strings",
    );
  }

  // A label that normalizes to "" (empty, whitespace-, or punctuation-only)
  // is treated as an absent criterion, keeping empty-label queries valid
  // when attributes carry the criteria.
  const normalizedLabel = label === undefined ? "" : normalizeLabel(label);

  const criteria: Array<[key: string, value: string]> = [];
  const seenKeys = new Set<string>();
  for (const [rawKey, rawValue] of Object.entries(attributes ?? {})) {
    if (typeof rawValue !== "string") {
      throw new TypeError(`SearchQuery.attributes.${rawKey} must be a string`);
    }
    const key = normalizeLabel(rawKey);
    const value = normalizeLabel(rawValue);
    if (!key) {
      throw new TypeError(
        `SearchQuery.attributes key ${JSON.stringify(rawKey)} must normalize to a non-empty string`,
      );
    }
    if (!value) {
      throw new TypeError(
        `SearchQuery.attributes.${rawKey} must normalize to a non-empty string`,
      );
    }
    if (seenKeys.has(key)) {
      throw new TypeError(
        `SearchQuery.attributes contains conflicting entries for ${JSON.stringify(key)}`,
      );
    }
    seenKeys.add(key);
    criteria.push([key, value]);
  }

  if (normalizedLabel === "" && criteria.length === 0 && !allowEmpty) {
    throw new TypeError(
      "SearchQuery must specify a label or at least one attribute; an empty query is never interpreted as a match-everything search",
    );
  }

  return {
    label: normalizedLabel === "" ? null : normalizedLabel,
    attributes: criteria,
    quantifier: quantifier ?? "all",
  };
}

function buildSynonymLookup(options?: SearchOptions): ReadonlyMap<string, string> {
  const dictionary = options?.synonyms ?? DEFAULT_SYNONYMS;
  if (!dictionary || typeof dictionary !== "object" || Array.isArray(dictionary)) {
    throw new TypeError("SearchOptions.synonyms must be an object mapping strings to strings");
  }
  const lookup = new Map<string, string>();
  for (const [rawKey, rawValue] of Object.entries(dictionary)) {
    const key = normalizeLabel(rawKey);
    const value = normalizeLabel(rawValue);
    if (!key || !value) {
      throw new TypeError(
        `SearchOptions.synonyms entry ${JSON.stringify(rawKey)} must map to a non-empty normalized label`,
      );
    }
    lookup.set(key, value);
  }
  return lookup;
}

/**
 * Attribute matching: the stored attribute must exist on the object AND its
 * normalized value must equal the normalized query value (AND semantics
 * across all query attributes; unrelated stored attributes are ignored).
 * Canonicalization is symmetric for strings, numbers and booleans through
 * `normalizeLabel(String(value))` ("3" matches 3, "true" matches true), so
 * string queries work against the registry's numeric/boolean values. A null
 * stored value or one that normalizes to "" never matches.
 */
/** Structured metadata attributes override legacy derived attributes on conflict. */
function effectiveAttributes(
  object: SearchableObject,
): Readonly<Record<string, unknown>> {
  const legacy = object.attributes && typeof object.attributes === "object"
    ? (object.attributes as Readonly<Record<string, unknown>>)
    : {};
  const metadataAttributes = object.metadata?.attributes;
  return metadataAttributes && typeof metadataAttributes === "object"
    ? { ...legacy, ...metadataAttributes }
    : legacy;
}

/**
 * Label-like fields matched as complete normalized phrases: display label,
 * metadata category, metadata description, and metadata synonyms. This never
 * performs substring/partial-word matching.
 */
function semanticLabelCandidates(object: SearchableObject): string[] {
  const metadata = object.metadata;
  if (!metadata || typeof metadata !== "object") return [object.semanticLabel];
  const candidates = [
    object.semanticLabel,
    metadata.category,
    metadata.description,
    ...(Array.isArray(metadata.synonyms) ? metadata.synonyms : []),
  ];
  return candidates.filter((value): value is string => typeof value === "string");
}

function attributeMatches(
  attributes: Readonly<Record<string, unknown>>,
  key: string,
  wanted: string,
): boolean {
  if (!Object.prototype.hasOwnProperty.call(attributes, key)) return false;
  const stored = attributes[key];
  if (stored === null) return false;
  const normalizedStored = normalizeLabel(
    typeof stored === "string" ? stored : String(stored),
  );
  if (normalizedStored === "") return false;
  return normalizedStored === wanted;
}

/** Match a complete normalized, singularized phrase anywhere in a label. */
function labelMatches(registered: string, wanted: string): boolean {
  return registered === wanted ||
    registered.startsWith(`${wanted} `) ||
    registered.endsWith(` ${wanted}`) ||
    registered.includes(` ${wanted} `);
}

function matchIds(
  inventory: readonly SearchableObject[],
  parsed: ParsedQuery,
  lookup: ReadonlyMap<string, string>,
  allowedIds?: ReadonlySet<string>,
): string[] {
  const wantedLabel = parsed.label === null
    ? null
    : foldSynonyms(singularizePhrase(parsed.label), lookup);

  const matches: string[] = [];
  for (const object of inventory) {
    if (!object || typeof object !== "object") continue;
    if (typeof object.objectId !== "string" || object.objectId.trim() === "") continue;
    if (allowedIds && !allowedIds.has(object.objectId)) continue;

    const attributes = effectiveAttributes(object);

    if (wantedLabel !== null) {
      // Every semantic field folds through the same dictionary as queries.
      const labelMatched = semanticLabelCandidates(object).some((candidate) =>
        labelMatches(
          foldSynonyms(singularizePhrase(normalizeLabel(candidate)), lookup),
          wantedLabel,
        ),
      );
      if (!labelMatched) continue;
    }

    let qualifies = true;
    for (const [key, value] of parsed.attributes) {
      if (!attributeMatches(attributes, key, value)) {
        qualifies = false;
        break;
      }
    }
    if (qualifies) matches.push(object.objectId);
  }
  return matches;
}

function relatedIds(
  inventory: readonly SearchableObject[],
  relation: NonNullable<SearchQuery["relation"]>,
  lookup: ReadonlyMap<string, string>,
  edges: NonNullable<SearchOptions["relations"]>,
): Set<string> {
  if (!relation || !["supported_by", "tucked_under", "adjacent_to", "mounted_on"].includes(relation.type) ||
      !relation.target || typeof relation.target !== "object") {
    throw new TypeError("SearchQuery.relation must specify a relation type and target");
  }
  const { target } = relation;
  let anchors: Set<string>;
  if ("objectId" in target) {
    if (typeof target.objectId !== "string" || !target.objectId.trim()) {
      throw new TypeError("SearchQuery.relation.target.objectId must be a non-empty string");
    }
    anchors = new Set(inventory.some((object) => object?.objectId === target.objectId) ? [target.objectId] : []);
  } else {
    anchors = new Set(matchIds(inventory, parseQuery(target), lookup));
  }
  const ids = new Set<string>();
  for (const edge of edges) {
    if (edge.relation !== relation.type) continue;
    if (anchors.has(edge.targetId)) ids.add(edge.sourceId);
    if (edge.relation === "adjacent_to" && anchors.has(edge.sourceId)) ids.add(edge.targetId);
  }
  return ids;
}

/**
 * Match semantic criteria and an optional relation in inventory order.
 * A query for one object reports ambiguity when multiple candidates qualify.
 */
export function searchObjects(
  inventory: ReadonlyArray<SearchableObject>,
  query: SearchQuery,
  options?: SearchOptions,
): SearchResult {
  if (!Array.isArray(inventory)) {
    throw new TypeError("inventory must be an array of searchable objects");
  }
  const lookup = buildSynonymLookup(options);
  const parsed = parseQuery(query, query?.relation !== undefined);
  const allowedIds = query.relation === undefined
    ? undefined
    : relatedIds(inventory, query.relation, lookup, options?.relations ?? []);
  const matches = matchIds(inventory, parsed, lookup, allowedIds);

  if (matches.length === 0) {
    return Object.freeze({
      annotationIds: Object.freeze([] as string[]),
      matchCount: 0,
      status: "no-match",
      reason: `no annotation matches ${describeQuery(parsed)}${query.relation ? " with the requested spatial relation" : ""}`,
    });
  }

  if (parsed.quantifier === "one" && matches.length > 1) {
    return Object.freeze({
      annotationIds: Object.freeze(matches.slice()),
      matchCount: matches.length,
      status: "ambiguous",
      reason: `${describeQuery(parsed)} matched ${matches.length} annotations but "one" was requested`,
    });
  }

  return Object.freeze({
    annotationIds: Object.freeze(
      parsed.quantifier === "one" ? [matches[0]] : matches,
    ),
    matchCount: matches.length,
    status: "matched",
  });
}
