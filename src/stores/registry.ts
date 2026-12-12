/**
 * Store adapter registry.
 *
 * A store is the persistence backend an `ManifestEntry` lives in. The cell
 * grammar (literals + value-rule markers, see `../types.ts` / `../rules.ts`)
 * is store-agnostic; what differs per store is how a resolved entry is
 * persisted during setup and how expected rows are verified against live
 * state (membership side). The built-in `db` store covers the MySQL
 * databases registered via `registerDatabase`; custom stores (e.g. object storage for
 * uploaded files) register here via `registerStore` and entries opt
 * in with the builder's `.resource(key, store, address, columns)`.
 *
 * Group keys: expectations group rows per store address. The `db` store
 * uses `<table>` (default database) or `<database>.<table>`; every other
 * store uses `<kind>:<address>`.
 */

import type { ManifestEntry, ExpectedRow } from "../types.js"
import type { VerificationFailure } from "../failure.js"

export interface VerificationOptions {
  /**
   * When the step under verification ran. Required only by expectations that
   * locate or judge values by time: `rule.timestamp(...)` cells the verified
   * state declares itself, and test-window stores (`verificationScope:
   * "test-window"`, e.g. MailPit). Verification throws if one of those needs it
   * and it is missing. Inherited timestamps compare against observed values and
   * do not need it. Custom stores that use it must handle its absence.
   */
  testWindow?: TestWindow
}

export interface TestWindow {
  startedAt: Date
  endedAt: Date
}

/**
 * Trace of how a row's identity was bound during locate: the observed value
 * that collapsed an entry's store-assigned column to a point.
 */
export interface LocateTrace {
  /** Manifest-local entry key that received a runtime value. */
  entry: string
  /** Store address where the entry lives (`articles`, `gcs:bucket`, ...). */
  address: string
  /** Column populated from the matched live row. */
  column: string
  /** Runtime value observed in the live store. */
  value: unknown
  /** Why this value was accepted as the entry's identity. */
  source: "relation_scope"
  /** Relation scope used to find the row when `source` is `relation_scope`. */
  scope?: Record<string, unknown>
}

export interface StoreVerificationResult {
  failures: VerificationFailure[]
  /** Number of expected rows actually located and compared. */
  verified: number
  /** How row identities were bound during the locate phase. */
  traces?: LocateTrace[]
}

export interface StoreAdapter {
  readonly kind: string
  /**
   * Persistent stores are re-verified at full-depth verifications. A test-window
   * store is verified only in the layer that declares or updates the entry,
   * because an inherited side effect cannot belong to a later step's window.
   */
  readonly verificationScope?: "persistent" | "test-window"
  /**
   * Setup side: persist one entry. `resolvedColumns` is the entry's
   * columns with markers realized (refs / tokens resolved; cells that
   * resolve to `undefined` — e.g. `rule.autoIncrement()` — are absent).
   * Returns column patches for store-assigned values (e.g. the
   * auto-increment id) that the engine merges back into the entry so later
   * refs and later verifications observe them.
   */
  insert(
    entry: ManifestEntry,
    resolvedColumns: Record<string, unknown>,
  ): Promise<Record<string, unknown>>
  /**
   * Verification side: compare expected rows of one group (one table for the `db`
   * store) against live state. Each row carries its manifest-local `key` —
   * use it in failure paths so they stay meaningful under entry reordering.
   * Returns per-row failures and the number of rows actually verified.
   */
  verify(
    address: string,
    rows: ReadonlyArray<ExpectedRow>,
    options: VerificationOptions,
  ): Promise<StoreVerificationResult>
  /**
   * Optional build-time validation of one entry (schema checks). Called by
   * `validateManifestEntries` when the store is registered; throw on invalid
   * entries.
   */
  validate?(entry: ManifestEntry): void
}

export const DB_STORE_KIND = "db"

const stores = new Map<string, StoreAdapter>()

export function registerStore(store: StoreAdapter): void {
  if (stores.has(store.kind)) {
    throw new Error(`[seam] store "${store.kind}" is already registered`)
  }
  stores.set(store.kind, store)
}

export function hasStore(kind: string): boolean {
  return stores.has(kind)
}

export function getStore(kind: string): StoreAdapter {
  const store = stores.get(kind)
  if (!store) {
    throw new Error(
      `[seam] no store registered for kind "${kind}" (registered: ${[...stores.keys()].join(", ") || "none"})`,
    )
  }
  return store
}

/** Store kind of an entry; entries without an explicit store live in MySQL. */
export function entryStoreKind(entry: Pick<ManifestEntry, "store">): string {
  return entry.store ?? DB_STORE_KIND
}
