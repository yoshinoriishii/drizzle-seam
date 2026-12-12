/**
 * Verify an `ManifestDefinition` against live persisted state.
 *
 * Semantically this is evaluation, not construction: the definition denotes
 * a predicate over store states, and `verifyManifest` evaluates it. The
 * pipeline has three explicit phases per entry:
 *
 * 1. **normalize** — partially evaluate cells (`prepareEntriesForVerification` +
 *    `refineCell` + observation-driven ref resolution): every set that can
 *    soundly collapse to a point does; membership rules remain.
 * 2. **locate**    — resolve the entry's row identity (`./identity.ts`):
 *    concrete PK → direct fetch; store-assigned PK → relation-scope
 *    one-to-one matching; non-DB stores locate by address.
 * 3. **membership** — compare the located row's cells (`compareCell`).
 *
 * Located rows are **observed**: their realized values collapse later
 * entries' refs and become the next verification's input. The static definition
 * is never mutated; observations flow beside it.
 */

import {
  isManifestMarker,
  type ManifestEntries,
  type ManifestDefinition,
  type ManifestEntry,
  type ManifestMarker,
  type DeferredRefMarker,
  type Expectation,
  type ExpectedRow,
  type ManifestCell,
  type RefMarker,
} from "./types.js"
import { prepareEntriesForVerification } from "./normalize.js"
import { Observations } from "./observe.js"
import { refineCell } from "./refine.js"
import { indexByKey, parseGroupKey, parseDbAddress, entryGroupKey } from "./merge.js"
import { DB_STORE_KIND, entryStoreKind, getStore } from "./stores/index.js"
import type { LocateTrace, VerificationOptions } from "./stores/registry.js"
import { getTableMeta } from "./table-meta.js"
import {
  dbVerifyRowsByPk,
  dbVerifyRowsByScope,
  dbVerifyDeferredColumns,
  type DbScopedExpectedRow,
} from "./stores/db-store.js"
import {
  collectManifestRefKeys,
  mapManifestCell,
  visitManifestCell,
  type ManifestCellPath,
} from "./cell-walk.js"
import {
  dbEntryIdentity,
  isConcretePk,
  stableScopeKey,
  UNBOUND_STORE_ASSIGNED,
} from "./identity.js"
import {
  fail,
  formatFailures,
  type VerificationFailure,
  type VerificationFailureKind,
} from "./failure.js"
import { currentLayerEntryKeys } from "./layers.js"

export type { VerificationOptions } from "./stores/registry.js"

interface VerdictTraces {
  /** How row identities were bound during the locate phase. */
  traces?: LocateTrace[]
}

export interface PassedVerificationVerdict extends VerdictTraces {
  passed: true
  /** Informational note (e.g. "delta contains no entries"); never a failure. */
  details?: string
  failures?: undefined
}

export interface FailedVerificationVerdict extends VerdictTraces {
  passed: false
  /** `failures` formatted one per line. */
  details: string
  /** Structured failures (kind / hint / expected / actual per mismatch). */
  failures: VerificationFailure[]
}

/** Discriminated on `passed`: `if (!v.passed)` narrows to the failure shape. */
export type VerificationVerdict = PassedVerificationVerdict | FailedVerificationVerdict

/**
 * Complete result of verifying a Manifest against live persisted state.
 *
 * The verdict is flattened so callers can read `verification.passed`
 * directly; after `if (!verification.passed)` both `details` and `failures`
 * are present. `expectation` feeds run logs and visualization, while
 * `observations` carry realized values into the next verification.
 */
export type ManifestVerification = VerificationVerdict & {
  expectation: Expectation
  observations: ManifestEntries
}

/**
 * How much of a cumulative definition to verify.
 *
 * - `"full"`  — every entry (the default).
 * - `"delta"` — only entries the definition's own layer wrote. Inherited
 *   entries were verified by the previous step and their realized
 *   values flow in through the precondition, so intermediate steps can skip
 *   re-reading them. Falls back to `"full"` for definitions without layers.
 */
export type VerificationDepth = "full" | "delta"

export interface ManifestVerificationOptions extends VerificationOptions {
  depth?: VerificationDepth
}

type ResolvedEntryExpectation = {
  entry: ManifestEntry
  address: string
  row: ExpectedRow
  scope: Record<string, unknown>
  hasUnboundStoreAssigned: boolean
}

function isRefMarker(value: unknown): value is RefMarker {
  return (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    isManifestMarker(value as ManifestMarker) &&
    (value as ManifestMarker).kind === "ref"
  )
}

/**
 * A missing test window is a configuration error. It is checked before any
 * reference resolution or lookup, so the outcome never depends on live state.
 * Callers pass cells after inheritance refinement: inherited timestamps are
 * already collapsed to their observed values and do not count.
 */
function assertTestWindowIfNeeded(
  label: string,
  storeKind: string,
  columns: Record<string, unknown>,
  options: VerificationOptions,
): void {
  if (options.testWindow) return
  if (getStore(storeKind).verificationScope === "test-window") {
    throw new Error(
      `[seam] ${label}: the ${storeKind} store locates resources by the test window; pass options.testWindow to verifyManifest`,
    )
  }
  for (const [column, cell] of Object.entries(columns)) {
    visitManifestCell(cell as ManifestCell, (child, path) => {
      if (
        child !== null &&
        typeof child === "object" &&
        !Array.isArray(child) &&
        isManifestMarker(child as ManifestMarker) &&
        (child as ManifestMarker).kind === "generated_timestamp"
      ) {
        throw new Error(
          `[seam] ${[`${label}.${column}`, ...path].join(".")}: rule.timestamp() needs a test window; pass options.testWindow to verifyManifest`,
        )
      }
    })
  }
}

function isDeferredRefMarker(value: unknown): value is DeferredRefMarker {
  return (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    isManifestMarker(value as ManifestMarker) &&
    (value as ManifestMarker).kind === "deferred_ref"
  )
}

/**
 * Order entries so every `ref()` target is verified (and therefore observed)
 * before its dependents.
 */
function verificationOrder(entries: ReadonlyArray<ManifestEntry>): ManifestEntry[] {
  const byKey = indexByKey(entries)
  const left = [...entries]
  const done = new Set<string>()
  const ordered: ManifestEntry[] = []

  while (left.length > 0) {
    const ready = left.filter((entry) => {
      const deps = new Set<string>()
      for (const value of Object.values(entry.columns)) {
        for (const key of collectManifestRefKeys(value)) deps.add(key)
      }
      deps.delete(entry.key)
      return [...deps].every((key) => !byKey.has(key) || done.has(key))
    })

    if (ready.length === 0) {
      throw new Error(
        `[seam] dependency cycle or unresolved verification order: ${left.map((e) => e.key).join(", ")}`,
      )
    }

    for (const entry of ready) {
      ordered.push(entry)
      done.add(entry.key)
      const idx = left.findIndex((e) => e.key === entry.key)
      if (idx >= 0) left.splice(idx, 1)
    }
  }

  return ordered
}

function formatCellPath(path: ManifestCellPath): string {
  let out = ""
  for (const segment of path) {
    out += typeof segment === "number" ? `[${segment}]` : out === "" ? segment : `.${segment}`
  }
  return out
}

/**
 * Resolve one prepared cell against live observations: refs collapse to the
 * observed point (or throw when the target has not been located yet),
 * store-assigned ids become a sentinel for the locate phase, membership
 * rules stay for `compareCell`.
 */
function resolveVerificationCell(
  cell: unknown,
  observations: Observations,
  ambiguousIdentities: ReadonlySet<string>,
  rootPath: ManifestCellPath,
): unknown {
  return mapManifestCell(
    cell,
    (marker, path) => {
      switch (marker.kind) {
        case "ref": {
          const observed = observations.value(marker.key, marker.column)
          if (!observed.found) {
            if (ambiguousIdentities.has(marker.key)) {
              throw new Error(
                `[seam] ref("${marker.key}", "${marker.column}") at "${formatCellPath(path)}" — ` +
                  `entry "${marker.key}" verified but its identity is ambiguous (indistinguishable ` +
                  `rows in its relation scope); add a distinguishing column to bind it`,
              )
            }
            throw new Error(
              `[seam] unresolved ref("${marker.key}", "${marker.column}") at "${formatCellPath(path)}" — ` +
                `the target entry has not been verified or supplied by the precondition`,
            )
          }
          return { value: observed.value }
        }
        case "deferred_ref":
          return { keep: true }
        case "auto_increment":
          return { value: UNBOUND_STORE_ASSIGNED }
        case "generated_timestamp":
        case "generated_email":
        case "generated_token":
        case "generated_integer":
          return { keep: true }
        case "generated_date_offset":
        case "generated_datetime_offset":
          throw new Error(`[seam] unresolved ${marker.kind} marker at "${formatCellPath(path)}"`)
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

function containsUnbound(value: unknown): boolean {
  if (value === UNBOUND_STORE_ASSIGNED) return true
  if (Array.isArray(value)) return value.some(containsUnbound)
  if (value !== null && typeof value === "object") {
    return Object.values(value).some(containsUnbound)
  }
  return false
}

function resolveEntryExpectation(
  entry: ManifestEntry,
  observations: Observations,
  definition: ManifestDefinition,
  ambiguousIdentities: ReadonlySet<string>,
): ResolvedEntryExpectation {
  const columns: Record<string, unknown> = {}
  const scope: Record<string, unknown> = {}
  let hasUnboundStoreAssigned = false

  for (const [column, value] of Object.entries(entry.columns)) {
    const refined = refineCell(definition, observations, entry.key, column, value)
    const resolved = resolveVerificationCell(refined, observations, ambiguousIdentities, [
      entry.key,
      column,
    ])
    if (resolved === UNBOUND_STORE_ASSIGNED) {
      hasUnboundStoreAssigned = true
      columns[column] = null
    } else {
      columns[column] = resolved
      if (containsUnbound(resolved)) hasUnboundStoreAssigned = true
    }

    if (isRefMarker(value)) {
      scope[column] = columns[column]
    }
  }

  return {
    entry,
    address: entryGroupKey(entry),
    row: { key: entry.key, columns },
    scope,
    hasUnboundStoreAssigned,
  }
}

function expectationFromRows(
  rows: ReadonlyArray<{ entry: ManifestEntry; row: ExpectedRow }>,
): Expectation {
  const out: Expectation = {}
  for (const { entry, row } of rows) {
    const key = entryGroupKey(entry)
    if (!out[key]) out[key] = []
    out[key].push(row)
  }
  return out
}

async function dbPrimaryKeyForAddress(address: string): Promise<string | undefined> {
  const { database, table } = parseDbAddress(address)
  const meta = await getTableMeta(table, database)
  return meta?.primaryKey
}

function isDbEntry(entry: ManifestEntry): boolean {
  return entryStoreKind(entry) === DB_STORE_KIND
}

function collectTraces(target: LocateTrace[], found: LocateTrace[] | undefined): void {
  if (!found) return
  target.push(...found)
}

function toVerificationVerdict(
  failures: VerificationFailure[],
  traces: LocateTrace[],
  verifiedCount: number,
): VerificationVerdict {
  if (verifiedCount === 0) {
    const details = formatFailures(failures) || "no verifiable rows"
    return {
      passed: false,
      details,
      failures,
      ...(traces.length > 0 ? { traces } : {}),
    }
  }

  if (failures.length > 0) {
    const details = formatFailures(failures)
    return {
      passed: false,
      details,
      failures,
      ...(traces.length > 0 ? { traces } : {}),
    }
  }

  return { passed: true, ...(traces.length > 0 ? { traces } : {}) }
}

/**
 * Verify an already-normalized `Expectation` (rows grouped per store address)
 * against live state. Lower-level entry point; prefer `verifyManifest`.
 */
export async function verifyExpectation(
  expectation: Expectation,
  options: VerificationOptions,
): Promise<VerificationVerdict> {
  const failures: VerificationFailure[] = []
  const traces: LocateTrace[] = []
  let verifiedCount = 0

  for (const [groupKey, rows] of Object.entries(expectation)) {
    if (!Array.isArray(rows)) continue

    const { store: storeKind, address } = parseGroupKey(groupKey)
    for (const row of rows)
      assertTestWindowIfNeeded(`${groupKey}[${row.key}]`, storeKind, row.columns, options)
    const store = getStore(storeKind)
    const result = await store.verify(address, rows, options)
    failures.push(...result.failures)
    collectTraces(traces, result.traces)
    verifiedCount += result.verified
  }

  return toVerificationVerdict(failures, traces, verifiedCount)
}

/**
 * Evaluate a static `definition` against live state, reading already-observed
 * ancestor values from `precondition` (definition-shaped runtime data from
 * setup or a previous verification). Layers decide whether a column compares
 * against an inherited observation or the rule declared by the current
 * build. Returns one flattened verification containing the verdict, normalized
 * expectation (for run logs and visualization), and observations for the
 * next verification.
 */
export async function verifyManifest(
  definition: ManifestDefinition,
  precondition: ManifestEntries,
  options: ManifestVerificationOptions,
): Promise<ManifestVerification> {
  const observations = Observations.fromEntries(precondition)
  const entries = prepareEntriesForVerification(definition, observations)

  // Delta depth: verify only what this definition's own layer wrote.
  // Inherited entries stay in `entries` (they template the observations
  // output) but are neither located nor compared.
  let entriesToVerify = entries
  const deltaKeys = currentLayerEntryKeys(definition)
  if (options.depth === "delta") {
    if (deltaKeys !== undefined) {
      entriesToVerify = entries.filter((entry) => deltaKeys.has(entry.key))
      if (entriesToVerify.length === 0) {
        return {
          passed: true,
          details: "delta contains no entries",
          expectation: {},
          observations: observations.toEntries(entries),
        }
      }
    }
  } else if (deltaKeys !== undefined) {
    // Mailpit and similar stores locate side effects inside the current test
    // window. An inherited entry was already verified in the layer that
    // produced it and cannot soundly be re-located in a later step's window.
    entriesToVerify = entries.filter((entry) => {
      const store = getStore(entryStoreKind(entry))
      return store.verificationScope !== "test-window" || deltaKeys.has(entry.key)
    })
  }

  // Before any resolution or lookup: refinement alone decides which timestamp
  // rules survive. An entry's observations do not change until it is verified,
  // so this matches what the loop below would see.
  for (const entry of entriesToVerify) {
    const refined: Record<string, unknown> = {}
    for (const [column, value] of Object.entries(entry.columns)) {
      refined[column] = refineCell(definition, observations, entry.key, column, value)
    }
    assertTestWindowIfNeeded(
      `${entryGroupKey(entry)}[${entry.key}]`,
      entryStoreKind(entry),
      refined,
      options,
    )
  }

  const orderedEntries = verificationOrder(entriesToVerify)
  const traces: LocateTrace[] = []
  const failures: VerificationFailure[] = []
  const verifiedRows: Array<{ entry: ManifestEntry; row: ExpectedRow }> = []
  const processed = new Set<string>()
  // Entries whose state verified but whose identity stayed ambiguous
  // (indistinguishable rows in a relation scope). They carry no observation;
  // a later ref() to one of them fails with an explicit ambiguity error.
  const ambiguousIdentities = new Set<string>()
  let verifiedCount = 0

  for (let i = 0; i < orderedEntries.length; i++) {
    const entry = orderedEntries[i]
    if (processed.has(entry.key)) continue

    let resolved: ResolvedEntryExpectation
    try {
      resolved = resolveEntryExpectation(entry, observations, definition, ambiguousIdentities)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      const kind: VerificationFailureKind = message.includes("identity is ambiguous")
        ? "ambiguous_identity"
        : "unresolved"
      failures.push(fail(`${entryGroupKey(entry)}[${entry.key}]`, message, { kind }))
      processed.add(entry.key)
      continue
    }

    // --- locate + membership: non-DB stores own both via verify. ----
    const storeKind = entryStoreKind(entry)
    if (storeKind !== DB_STORE_KIND) {
      if (resolved.hasUnboundStoreAssigned) {
        failures.push(
          fail(
            `${resolved.address}[${entry.key}]`,
            "non-DB store verification cannot bind rule.autoIncrement() values",
            { kind: "unlocatable" },
          ),
        )
        processed.add(entry.key)
        verifiedRows.push({ entry, row: resolved.row })
        continue
      }

      const { address } = parseGroupKey(entryGroupKey(entry))
      const store = getStore(storeKind)
      const result = await store.verify(address, [resolved.row], options)
      failures.push(...result.failures)
      collectTraces(traces, result.traces)
      verifiedCount += result.verified
      processed.add(entry.key)
      verifiedRows.push({ entry, row: resolved.row })
      continue
    }

    // --- locate: decide the DB row's identity. -----------------------------
    const primaryKey = await dbPrimaryKeyForAddress(resolved.address)
    if (!primaryKey) {
      failures.push(
        fail(`${resolved.address}[${entry.key}]`, "schema metadata not found", {
          kind: "schema",
        }),
      )
      processed.add(entry.key)
      verifiedRows.push({ entry, row: resolved.row })
      continue
    }

    // Returned identity selects the row; current-layer business rules still
    // compare against their authored expectations.
    const primaryRule = entry.columns[primaryKey]
    const observedPrimaryKey = observations.value(entry.key, primaryKey)
    if (
      isManifestMarker(primaryRule) &&
      primaryRule.kind === "auto_increment" &&
      observedPrimaryKey.found
    ) {
      resolved.row.columns[primaryKey] = observedPrimaryKey.value
    }

    const identity = dbEntryIdentity(
      resolved.row,
      resolved.scope,
      primaryKey,
      resolved.hasUnboundStoreAssigned,
    )

    if (identity.kind === "unlocatable") {
      failures.push(
        fail(`${resolved.address}[${entry.key}]`, identity.reason, {
          kind: "unlocatable",
          hint: "declare a direct ref() column so the row can be located by relation scope",
        }),
      )
      processed.add(entry.key)
      verifiedRows.push({ entry, row: resolved.row })
      continue
    }

    if (identity.kind === "pk") {
      const result = await dbVerifyRowsByPk(resolved.address, [resolved.row], options)
      failures.push(...result.failures)
      verifiedCount += result.verified
      for (const match of result.matches) {
        observations.observeRow(match.key, match.actual)
      }
      processed.add(entry.key)
      verifiedRows.push({ entry, row: resolved.row })
      continue
    }

    // --- locate by relation scope: batch same-scope rows so the one-to-one
    // matching sees the whole expected set at once. Lookahead candidates that
    // fail to resolve here are skipped WITHOUT recording a failure: they are
    // not marked processed, so each reaches its own loop iteration later,
    // where the same resolution error is caught and reported. --------------
    const scopeKey = stableScopeKey(identity.scope)
    const scopeGroup: Array<{ entry: ManifestEntry; resolved: ResolvedEntryExpectation }> = [
      { entry, resolved },
    ]

    for (let j = i + 1; j < orderedEntries.length; j++) {
      const candidate = orderedEntries[j]
      if (processed.has(candidate.key)) continue
      if (!isDbEntry(candidate)) continue
      if (entryGroupKey(candidate) !== resolved.address) continue

      let candidateResolved: ResolvedEntryExpectation
      try {
        candidateResolved = resolveEntryExpectation(
          candidate,
          observations,
          definition,
          ambiguousIdentities,
        )
      } catch {
        continue
      }
      const candidatePk = candidateResolved.row.columns[primaryKey]
      if (isConcretePk(candidatePk)) continue
      if (
        candidatePk === null &&
        !candidateResolved.hasUnboundStoreAssigned &&
        primaryKey in candidateResolved.row.columns
      ) {
        continue
      }
      if (stableScopeKey(candidateResolved.scope) !== scopeKey) continue
      scopeGroup.push({ entry: candidate, resolved: candidateResolved })
    }

    const scopedRows: DbScopedExpectedRow[] = scopeGroup.map(({ resolved: r }) => ({
      ...r.row,
      scope: r.scope,
    }))
    const result = await dbVerifyRowsByScope(resolved.address, scopedRows, options, {
      // Rows already realized by the precondition must not be re-matched
      // as the app-created rows this step expects.
      excludePrimaryKeys: precondition
        .filter(
          (preconditionEntry) =>
            isDbEntry(preconditionEntry) && entryGroupKey(preconditionEntry) === resolved.address,
        )
        .map((preconditionEntry) => preconditionEntry.columns[primaryKey])
        .filter(isConcretePk),
    })
    failures.push(...result.failures)
    collectTraces(traces, result.traces)
    verifiedCount += result.verified

    for (const match of result.matches) {
      observations.observeRow(match.key, match.actual)
      const matched = scopeGroup.find((row) => row.entry.key === match.key)
      if (matched) {
        matched.resolved.row.columns[primaryKey] = match.actual[primaryKey]
      }
    }
    for (const key of result.unbound ?? []) {
      ambiguousIdentities.add(key)
    }

    for (const row of scopeGroup) {
      processed.add(row.entry.key)
      verifiedRows.push({ entry: row.entry, row: row.resolved.row })
    }
  }

  // --- deferredRef columns: verifiable only after both sides were located. -
  for (const entry of entriesToVerify) {
    const deferredColumns = Object.entries(entry.columns).filter(
      (item): item is [string, DeferredRefMarker] => isDeferredRefMarker(item[1]),
    )
    if (deferredColumns.length === 0) continue

    const address = entryGroupKey(entry)
    const primaryKey = await dbPrimaryKeyForAddress(address)
    if (!primaryKey) {
      failures.push(
        fail(`${address}[${entry.key}]`, "schema metadata not found for deferredRef", {
          kind: "schema",
        }),
      )
      continue
    }

    const ownerPrimaryKey = observations.value(entry.key, primaryKey)
    if (!ownerPrimaryKey.found || !isConcretePk(ownerPrimaryKey.value)) {
      failures.push(
        fail(
          `${address}[${entry.key}]`,
          ambiguousIdentities.has(entry.key)
            ? `owner identity is ambiguous (indistinguishable rows in its relation scope); ` +
                `add a distinguishing column before verifying deferredRef`
            : `owner primary key "${primaryKey}" was not bound before deferredRef verification`,
          { kind: ambiguousIdentities.has(entry.key) ? "ambiguous_identity" : "unresolved" },
        ),
      )
      continue
    }

    const expectedColumns: Record<string, unknown> = {}
    let resolvable = true
    for (const [column, marker] of deferredColumns) {
      const target = observations.value(marker.key, marker.column)
      if (!target.found || target.value === undefined || target.value === null) {
        failures.push(
          fail(
            `${address}[${entry.key}].${column}`,
            ambiguousIdentities.has(marker.key)
              ? `deferredRef("${marker.key}", "${marker.column}") target identity is ambiguous ` +
                  `(indistinguishable rows in its relation scope)`
              : `deferredRef("${marker.key}", "${marker.column}") target was not bound`,
            { kind: ambiguousIdentities.has(marker.key) ? "ambiguous_identity" : "unresolved" },
          ),
        )
        resolvable = false
        continue
      }
      expectedColumns[column] = target.value
    }
    if (!resolvable) continue

    const result = await dbVerifyDeferredColumns(
      address,
      entry.key,
      ownerPrimaryKey.value,
      expectedColumns,
      options,
    )
    failures.push(...result.failures)
    verifiedCount += result.verified

    const verifiedRow = verifiedRows.find((row) => row.entry.key === entry.key)
    if (verifiedRow) {
      Object.assign(verifiedRow.row.columns, expectedColumns)
    }
  }

  const expectation = expectationFromRows(verifiedRows)
  const rowsByKey = new Map(verifiedRows.map(({ row }) => [row.key, row.columns]))
  const realizedObservations = observations.toEntries(entries, rowsByKey)
  const verdict = toVerificationVerdict(failures, traces, verifiedCount)

  return { ...verdict, expectation, observations: realizedObservations }
}
