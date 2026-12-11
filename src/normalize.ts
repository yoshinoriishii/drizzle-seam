/**
 * Normalization — the engine's one evaluator with two target normal forms.
 *
 * A manifest definition denotes, per cell, a set of acceptable values
 * (see `./rules.ts`). Both pipelines evaluate that same definition:
 *
 * - **Insert** (`resolveManifestForInsert`): full evaluation. A store cannot
 *   insert a set, so every cell must collapse to one point — prepare-phase
 *   rules are sampled up front (`prepareSamples`), tokens are sampled at
 *   store-insert time, `rule.autoIncrement()` is delegated to the store and
 *   patched back. Residual markers on this path are errors.
 *
 * - **Verification** (`normalizeExpectation` / `prepareEntriesForVerification`): partial
 *   evaluation. Each cell collapses as far as soundness allows — an observed
 *   point wins (`refineCell`), a deterministic rule re-samples to the same
 *   point, and everything else stays a membership predicate for `compareCell`.
 *   The result is an `Expectation`: literals plus irreducible rule markers.
 *
 * Which markers survive the verification path is not an exception list — it is
 * derived per rule from `valueRules[kind].deterministic`.
 */

import type {
  ManifestCell,
  ManifestEntries,
  ManifestDefinition,
  ManifestEntry,
  ManifestMarker,
  ManifestRow,
  Expectation,
} from "./types.js"
import { isManifestMarker } from "./types.js"
import { indexByKey, entryGroupKey } from "./merge.js"
import {
  isDeterministicValueRule,
  isValueRuleMarker,
  sampleValueRule,
  valueRuleSamplePhase,
} from "./rules.js"
import { refineCell } from "./refine.js"
import { Observations } from "./observe.js"
import { refineAddress } from "./address.js"
import { validateGeneratedToken } from "./validators.js"
import {
  mapManifestCell,
  visitManifestCell,
  type ManifestCellPath,
  type MarkerResolution,
} from "./cell-walk.js"

/** Pre-sampled points for prepare-phase value rules, keyed by cell path. */
export interface Samples {
  values: Record<string, string | number>
}

function samplePathKey(path: ManifestCellPath): string {
  return path.join(".")
}

function formatCellPath(path: ManifestCellPath): string {
  let out = ""
  for (const segment of path) {
    out += typeof segment === "number" ? `[${segment}]` : out === "" ? segment : `.${segment}`
  }
  return out
}

/** Lookup helper for downstream consumers (test bodies, fixture APIs). */
export function entryByKey(
  data: ReadonlyArray<ManifestEntry>,
  key: string,
): ManifestEntry | undefined {
  return data.find((e) => e.key === key)
}

/**
 * Walk manifest entries and sample every prepare-phase value rule once per
 * cell path. Each occurrence gets its own stable point, so multiple markers
 * do not collapse into a single shared email/date. Paths are keyed by
 * `[entryKey, column, ...]` so reordering entries does not perturb keys.
 */
export function prepareSamples(definition: ManifestDefinition): Samples {
  const values: Record<string, string | number> = {}

  for (const entry of definition.entries) {
    for (const [column, cell] of Object.entries(entry.columns)) {
      visitManifestCell(
        cell,
        (candidate, path) => {
          if (isValueRuleMarker(candidate) && valueRuleSamplePhase(candidate) === "prepare") {
            values[samplePathKey(path)] = sampleValueRule(candidate)
          }
        },
        [entry.key, column],
      )
    }
  }

  return { values }
}

function cloneEntries(entries: ReadonlyArray<ManifestEntry>): ManifestEntry[] {
  return entries.map((e) => ({
    key: e.key,
    store: e.store,
    database: e.database,
    address: e.address,
    columns: structuredClone(e.columns),
  }))
}

function cloneEntriesWithObservedAddresses(
  entries: ReadonlyArray<ManifestEntry>,
  observations: Observations,
): ManifestEntry[] {
  return cloneEntries(entries).map((entry) => ({
    ...entry,
    address: refineAddress(entry.address, observations.address(entry.key)),
  }))
}

// ---------------------------------------------------------------------------
// Marker transforms — each pipeline is the shared cell fold plus one of
// these tables.

/** Insert path: substitute prepared samples; leave delegated/reference markers. */
function insertTransform(samples: Samples) {
  return (
    marker: Exclude<ManifestMarker, { kind: "object_from_entries" }>,
    path: ManifestCellPath,
  ): MarkerResolution => {
    if (isValueRuleMarker(marker) && valueRuleSamplePhase(marker) === "prepare") {
      const sampled = samples.values[samplePathKey(path)]
      if (sampled === undefined) {
        throw new Error(`[seam] missing sample for ${marker.kind} at ${samplePathKey(path)}`)
      }
      return { value: sampled }
    }
    // Insert-phase rules (tokens), store-assigned ids, and references are
    // realized later in the insert pipeline.
    return { keep: true }
  }
}

/**
 * Verification path: collapse deterministic rules by re-sampling (sound — the
 * same point is reproduced); keep non-deterministic rules as membership
 * predicates; leave identity/reference markers for the verification orchestrator.
 */
function verificationTransform(
  marker: Exclude<ManifestMarker, { kind: "object_from_entries" }>,
): MarkerResolution {
  if (isValueRuleMarker(marker) && isDeterministicValueRule(marker)) {
    return { value: sampleValueRule(marker) }
  }
  return { keep: true }
}

function resolveValueRuleCells(
  entries: ManifestEntry[],
  transform: (
    marker: Exclude<ManifestMarker, { kind: "object_from_entries" }>,
    path: ManifestCellPath,
  ) => MarkerResolution,
): void {
  for (const entry of entries) {
    const record = entry.columns as Record<string, ManifestCell>
    for (const column of Object.keys(record)) {
      record[column] = mapManifestCell(record[column], transform, { objectFromEntries: "keep" }, [
        entry.key,
        column,
      ]) as ManifestCell
    }
  }
}

// ---------------------------------------------------------------------------
// Reference resolution (fixed point over the entry set).
//
// A ref's target may itself be a ref, and targets collapse as generated
// values are patched in — so resolution iterates the whole entry set until
// no cell changes. Build-time cycle detection (`validateManifestEntries`)
// makes non-convergence unreachable; failing loudly beats silently emitting
// ref markers.

function resolveRefsInEntries(
  entries: ManifestEntry[],
  options: { includeDeferred?: boolean } = {},
): ManifestEntry[] {
  const idx = indexByKey(entries)

  function resolveOnce(): boolean {
    let changed = false
    const transform = (
      marker: Exclude<ManifestMarker, { kind: "object_from_entries" }>,
    ): MarkerResolution => {
      const isRef =
        marker.kind === "ref" ||
        (options.includeDeferred === true && marker.kind === "deferred_ref")
      if (!isRef) return { keep: true }
      const target = idx.get(marker.key)
      if (!target) return { keep: true }
      const resolved = (target.columns as Record<string, ManifestCell>)[marker.column]
      // `undefined` (column not declared) keeps the ref unresolved; an
      // explicit `null` literal is a resolvable value like any other.
      if (resolved === undefined || isManifestMarker(resolved)) {
        return { keep: true }
      }
      changed = true
      return { value: resolved }
    }

    for (const entry of entries) {
      const record = entry.columns as Record<string, ManifestCell>
      for (const column of Object.keys(record)) {
        record[column] = mapManifestCell(record[column], transform, {
          objectFromEntries: "keep",
        }) as ManifestCell
      }
    }
    return changed
  }

  let passes = 0
  const maxPasses = 20
  while (resolveOnce()) {
    passes += 1
    if (passes >= maxPasses) {
      throw new Error(`[seam] ref resolution did not converge after ${maxPasses} passes`)
    }
  }
  return entries
}

/**
 * Resolve a manifest for the insert pipeline: prepare-phase rules sampled,
 * refs resolved where the target is already a point. Store-delegated markers
 * (`rule.autoIncrement()`, tokens) stay for the insert loop to realize.
 */
export function resolveManifestForInsert(
  definition: ManifestDefinition,
  samples: Samples,
  options: { resolveRefs?: boolean } = {},
): ManifestEntries {
  const entries = cloneEntries(definition.entries)
  resolveValueRuleCells(entries, insertTransform(samples))
  if (options.resolveRefs ?? true) {
    return resolveRefsInEntries(entries)
  }
  return entries
}

function validateSampledTokens(definition: ManifestDefinition, rowsByTable: Expectation): void {
  for (const entry of definition.entries) {
    const rows = rowsByTable[entryGroupKey(entry)] ?? []
    const row = rows.find((r) => r.key === entry.key)
    for (const [col, cell] of Object.entries(entry.columns)) {
      if (
        cell !== null &&
        typeof cell === "object" &&
        !Array.isArray(cell) &&
        isManifestMarker(cell) &&
        cell.kind === "generated_token"
      ) {
        const t = row?.columns[col]
        if (
          t !== null &&
          typeof t === "object" &&
          !Array.isArray(t) &&
          isManifestMarker(t as ManifestMarker) &&
          (t as ManifestMarker).kind === "generated_token"
        ) {
          continue
        }
        if (typeof t !== "string" || t.length === 0) {
          throw new Error(`[seam] unresolved generated_token at "${entry.key}".${col}`)
        }
        const validation = validateGeneratedToken(t, cell)
        if (!validation.ok) {
          throw new Error(
            `[seam] invalid generated_token at "${entry.key}".${col}: ${validation.message}`,
          )
        }
      }
    }
  }
}

/**
 * Terminal pass of the verification path: fold structural markers, keep membership
 * rules, and reject anything that should have collapsed by now.
 */
function expectationCell(cell: unknown, rootPath: ManifestCellPath): unknown {
  return mapManifestCell(
    cell,
    (marker, path) => {
      if (isValueRuleMarker(marker)) {
        if (isDeterministicValueRule(marker)) {
          throw new Error(`[seam] unresolved ${marker.kind} marker at "${formatCellPath(path)}"`)
        }
        // Non-deterministic rule whose set did not collapse: carries its own
        // membership predicate into `compareCell`.
        return { keep: true }
      }
      switch (marker.kind) {
        case "auto_increment":
          return { value: null }
        case "ref":
          throw new Error(
            `[seam] unresolved ref("${marker.key}", "${marker.column}") at "${formatCellPath(path)}" — ` +
              `the target column is not declared by the manifest and was not supplied by the precondition`,
          )
        case "deferred_ref":
          throw new Error(
            `[seam] unresolved deferredRef("${marker.key}", "${marker.column}") at "${formatCellPath(path)}" — ` +
              `the target column was not materialized`,
          )
        default:
          throw new Error(
            `[seam] unresolved marker (${(marker as { kind: string }).kind}) at "${formatCellPath(path)}"`,
          )
      }
    },
    { objectFromEntries: "fold" },
    rootPath,
  )
}

function buildExpectation(definition: ManifestDefinition, observations: Observations): Expectation {
  const entries = cloneEntriesWithObservedAddresses(definition.entries, observations)

  for (const entry of entries) {
    const record = entry.columns as Record<string, ManifestCell>
    for (const column of Object.keys(record)) {
      const refined = refineCell(definition, observations, entry.key, column, record[column])
      record[column] = mapManifestCell(
        refined,
        verificationTransform,
        { objectFromEntries: "keep" },
        [entry.key, column],
      ) as ManifestCell
    }
  }

  resolveRefsInEntries(entries, { includeDeferred: true })

  // Group entries per store address. Within each group, preserve the
  // entries' definition order. Each row keeps its manifest-local `key` so
  // consumers (store verification, run logs, UIs) can identify rows without
  // relying on array position.
  const out: Expectation = {}
  for (const entry of entries) {
    const cols = entry.columns as ManifestRow
    const resolved: Record<string, unknown> = {}
    for (const [col, value] of Object.entries(cols)) {
      resolved[col] = expectationCell(value, [entry.key, col])
    }
    const key = entryGroupKey(entry)
    if (!out[key]) out[key] = []
    out[key].push({ key: entry.key, columns: resolved })
  }

  validateSampledTokens(definition, out)

  return out
}

/**
 * Partially evaluate a manifest into its expectation: literal cells plus
 * irreducible membership rules, grouped by store address. Observed values
 * for ancestor-written columns are read from `observed` without mutating the
 * static definition.
 */
export function normalizeExpectation(
  definition: ManifestDefinition,
  observed: ManifestEntries,
): Expectation {
  return buildExpectation(definition, Observations.fromEntries(observed))
}

/**
 * Prepare entries for the relation-aware verification pipeline.
 *
 * Intentionally one step earlier than `normalizeExpectation`: value rules
 * are partially evaluated, but observations are not merged into columns and
 * refs stay markers. The verification orchestrator resolves refs against live
 * observations and uses direct SQL-column refs as relation scopes.
 */
export function prepareEntriesForVerification(
  definition: ManifestDefinition,
  observations: Observations,
): ManifestEntry[] {
  const entries = cloneEntriesWithObservedAddresses(definition.entries, observations)
  resolveValueRuleCells(entries, verificationTransform)
  return entries
}

/**
 * Sibling of `normalizeExpectation` that returns key-preserved
 * `ManifestEntry[]` instead of a group-keyed record, with every prepare-phase
 * rule sampled to a concrete value — for consumers that look up fixture
 * cells by entry key (e.g. rendering `{{ article.slug }}` templates).
 */
export function normalizeExpectationEntries(
  definition: ManifestDefinition,
  observed: ManifestEntries,
): ManifestEntry[] {
  const samples = prepareSamples(definition)
  const observations = Observations.fromEntries(observed)
  const entries = cloneEntriesWithObservedAddresses(definition.entries, observations)

  for (const entry of entries) {
    const record = entry.columns as Record<string, ManifestCell>
    for (const column of Object.keys(record)) {
      const refined = refineCell(definition, observations, entry.key, column, record[column])
      record[column] = mapManifestCell(
        refined,
        insertTransform(samples),
        {
          objectFromEntries: "keep",
        },
        [entry.key, column],
      ) as ManifestCell
    }
  }

  resolveRefsInEntries(entries, { includeDeferred: true })
  return entries
}
