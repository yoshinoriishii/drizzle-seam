/**
 * Row identity — the locate phase of verification.
 *
 * Before any cell can be membership-tested, verification must decide which
 * live row corresponds to an entry. That identity question is separate from
 * value comparison and every store answers it with one of three strategies:
 *
 * - **pk**      — the entry's primary key collapsed to a concrete point
 *                 (declared literal, ref, or an observation from setup), so
 *                 the row is fetched directly.
 * - **scope**   — the primary key is store-assigned and unobserved
 *                 (`rule.autoIncrement()` on a row the app creates); the entry's
 *                 direct `ref()` columns form a relation scope, and the row
 *                 set inside that scope is matched one-to-one against the
 *                 expected rows (ambiguity is a failure, never a guess).
 * - **address** — non-DB stores locate by the entry's store address (a GCS
 *                 object name, the Mailpit test-window match); their
 *                 `verify` owns the strategy.
 *
 * SQL WHERE clauses need literals, which is why identity columns — and only
 * identity columns — must collapse to points before locating.
 */

import type { ExpectedRow } from "./types.js"

export const UNBOUND_STORE_ASSIGNED = Symbol("seam.unbound_store_assigned")

export type EntryIdentity =
  | { kind: "pk"; column: string; value: unknown }
  | { kind: "scope"; scope: Record<string, unknown> }
  | { kind: "unlocatable"; reason: string }

export function isConcretePk(value: unknown): boolean {
  return value !== undefined && value !== null && value !== UNBOUND_STORE_ASSIGNED
}

/**
 * Decide how a DB entry's live row is located, given its resolved expected
 * row and relation scope (the values of its direct `ref()` columns).
 */
export function dbEntryIdentity(
  row: ExpectedRow,
  scope: Record<string, unknown>,
  primaryKey: string,
  hasUnboundStoreAssigned: boolean,
): EntryIdentity {
  const pkValue = row.columns[primaryKey]

  if (isConcretePk(pkValue)) {
    return { kind: "pk", column: primaryKey, value: pkValue }
  }

  if (pkValue === null && !hasUnboundStoreAssigned) {
    return { kind: "unlocatable", reason: `pk "${primaryKey}" is null` }
  }

  if (Object.keys(scope).length === 0) {
    return {
      kind: "unlocatable",
      reason: `pk "${primaryKey}" is not known and no direct ref() column is available for relation-scope verification`,
    }
  }

  return { kind: "scope", scope }
}

/** Stable serialization of a relation scope, for grouping same-scope rows. */
export function stableScopeKey(scope: Record<string, unknown>): string {
  return JSON.stringify(Object.entries(scope).sort(([a], [b]) => a.localeCompare(b)))
}
