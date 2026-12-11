/**
 * Manifest merge & validation utilities.
 *
 * Single source of truth for entry-key identity:
 * - `indexByKey`     : O(n) Map<key, entry> view used by setup / resolver.
 * - `mergeManifestDefinitions(parent, child)` : powering `extendManifest`.
 * - `mergeManifestEntries(base, incoming)`       : explicit runtime-data composition.
 * - `validateManifestEntries`  : build-time runtime check (ref / dup keys / etc.).
 */

import type {
  DatabaseName,
  ManifestCell,
  ManifestEntries,
  ManifestDefinition,
  ManifestEntry,
} from "./types.js"
import { isManifestMarker } from "./types.js"
import { collectAllManifestRefs, collectManifestRefs, visitManifestCell } from "./cell-walk.js"
import { getTableMetaSync } from "./table-meta.js"
import { defaultDatabaseName, isRegisteredDatabase } from "./database.js"
import { DB_STORE_KIND, entryStoreKind, getStore, hasStore } from "./stores/registry.js"

export type MutableManifestEntry = {
  key: string
  store?: string
  database?: DatabaseName
  address: string
  columns: Record<string, ManifestCell>
}

export function indexByKey(entries: ReadonlyArray<ManifestEntry>): Map<string, ManifestEntry> {
  const m = new Map<string, ManifestEntry>()
  for (const e of entries) m.set(e.key, e)
  return m
}

/** The entry's database; undefined means the registered default database. */
export function entryDatabase(entry: Pick<ManifestEntry, "database">): DatabaseName | undefined {
  return entry.database ?? defaultDatabaseName()
}

export function entryGroupKey(
  entry: Pick<ManifestEntry, "store" | "database" | "address">,
): string {
  const store = entryStoreKind(entry)
  if (store !== DB_STORE_KIND) return `${store}:${entry.address}`
  const database = entryDatabase(entry)
  return database === undefined || database === defaultDatabaseName()
    ? entry.address
    : `${database}.${entry.address}`
}

export function parseDbAddress(key: string): { database: DatabaseName | undefined; table: string } {
  const [maybeDatabase, ...rest] = key.split(".")
  if (rest.length > 0 && isRegisteredDatabase(maybeDatabase)) {
    return { database: maybeDatabase, table: rest.join(".") }
  }
  return { database: defaultDatabaseName(), table: key }
}

/**
 * Split a materialized-manifest group key into its store kind and the
 * store-local address. The `db` store uses `<table>` for the default
 * database and `<database>.<table>` otherwise (passed through as the
 * address); other stores
 * use `<kind>:<address>`. SQL identifiers cannot contain `:`, so the
 * separator is unambiguous.
 */
export function parseGroupKey(key: string): { store: string; address: string } {
  const colon = key.indexOf(":")
  if (colon > 0) {
    return { store: key.slice(0, colon), address: key.slice(colon + 1) }
  }
  return { store: DB_STORE_KIND, address: key }
}

/**
 * Convert `ManifestEntry[]` to a group-keyed `Record<groupKey, row[]>` —
 * used at external boundaries (fixture API responses, run logs). Each row
 * keeps its manifest-local `key` alongside the column values so consumers can identify rows without relying on array position.
 */
export function groupEntriesByAddress(
  entries: ReadonlyArray<ManifestEntry>,
): Record<string, Array<{ key: string; columns: Record<string, unknown> }>> {
  const out: Record<string, Array<{ key: string; columns: Record<string, unknown> }>> = {}
  for (const entry of entries) {
    const key = entryGroupKey(entry)
    if (!out[key]) out[key] = []
    out[key].push({ key: entry.key, columns: { ...(entry.columns as Record<string, unknown>) } })
  }
  return out
}

/**
 * Shallow-merge two entry arrays by `(key)`.
 * - Same key in both → child columns win (`{ ...parent, ...child }`); table
 *   inherited from parent.
 * - Child-only key → appended after parent's last entry.
 * - Parent-only key → kept in place, original order preserved.
 */
function mergeEntries(
  parent: ReadonlyArray<ManifestEntry>,
  child: ReadonlyArray<ManifestEntry>,
): ManifestEntry[] {
  const childByKey = new Map<string, ManifestEntry>()
  for (const e of child) childByKey.set(e.key, e)

  const out: ManifestEntry[] = []
  const consumedFromChild = new Set<string>()

  for (const p of parent) {
    const c = childByKey.get(p.key)
    if (c) {
      consumedFromChild.add(p.key)
      out.push({
        key: p.key,
        store: p.store ?? c.store,
        database: p.database ?? c.database,
        address: p.address,
        columns: { ...p.columns, ...c.columns },
      })
    } else {
      out.push({
        key: p.key,
        store: p.store,
        database: p.database,
        address: p.address,
        columns: { ...p.columns },
      })
    }
  }

  for (const c of child) {
    if (!consumedFromChild.has(c.key)) {
      out.push({
        key: c.key,
        store: c.store,
        database: c.database,
        address: c.address,
        columns: { ...c.columns },
      })
    }
  }

  return out
}

export function mergeManifestDefinitions(
  parent: ManifestDefinition,
  child: ManifestDefinition,
): ManifestDefinition {
  const layers = [...(parent.layers ?? []), ...(child.layers ?? [])]
  return {
    entries: mergeEntries(parent.entries, child.entries),
    ...(layers.length > 0 ? { layers } : {}),
  }
}

/**
 * Explicit runtime-data composition with the same merge semantics as
 * definitions.
 */
export function mergeManifestEntries(
  base: ManifestEntries,
  incoming: ManifestEntries,
): ManifestEntries {
  return mergeEntries(base, incoming)
}

export interface ValidateManifestEntriesOptions {
  /** When set, `.override`-via-merge keys are checked against this parent. */
  isOverrideOf?: ManifestDefinition
  /**
   * Keys that the child explicitly invoked `.override(key, ...)` for.
   * `validateManifestEntries` will require each one to exist in the parent.
   */
  overriddenKeys?: ReadonlyArray<string>
}

class ManifestValidationError extends Error {
  constructor(message: string) {
    super(`[seam] ${message}`)
    this.name = "ManifestValidationError"
  }
}

export function validateManifestEntries(
  definition: ManifestDefinition,
  options: ValidateManifestEntriesOptions = {},
): void {
  const seen = new Map<string, ManifestEntry>()
  for (const entry of definition.entries) {
    if (seen.has(entry.key)) {
      const prev = seen.get(entry.key)!
      throw new ManifestValidationError(
        `duplicate key "${entry.key}" (defined twice; first as table "${entryGroupKey(prev)}", then as "${entryGroupKey(entry)}")`,
      )
    }
    seen.set(entry.key, entry)
  }

  if (options.isOverrideOf && options.overriddenKeys) {
    const parentKeys = new Set(options.isOverrideOf.entries.map((e) => e.key))
    for (const k of options.overriddenKeys) {
      if (!parentKeys.has(k)) {
        throw new ManifestValidationError(`override("${k}"): key not present in parent`)
      }
    }
  }

  for (const entry of definition.entries) {
    const storeKind = entryStoreKind(entry)
    validateDeferredRefs(entry, seen)
    if (storeKind !== DB_STORE_KIND) {
      // Custom-store entries have no SQL schema; delegate to the store's own
      // validation when it is already registered (registration may happen
      // after manifest module load, so absence is not an error here).
      if (hasStore(storeKind)) {
        getStore(storeKind).validate?.(entry)
      }
    } else {
      const database = entryDatabase(entry)
      const meta = getTableMetaSync(entry.address, database)
      if (meta) {
        for (const column of Object.keys(entry.columns)) {
          if (!meta.columns.has(column)) {
            // The registered Drizzle schema can lag the live DB during
            // migration work. Setup/verification paths use live information_schema
            // metadata, so let them validate columns that static metadata does
            // not know yet.
            continue
          }
        }
      }
    }

    const refs = Object.values(entry.columns).flatMap(collectAllManifestRefs)
    for (const r of refs) {
      const target = seen.get(r.key)
      if (!target) {
        throw new ManifestValidationError(
          `entry "${entry.key}" → ref("${r.key}", "${r.column}"): key "${r.key}" is not defined`,
        )
      }
      if (entryStoreKind(target) !== DB_STORE_KIND) continue
      const targetDatabase = entryDatabase(target)
      const targetMeta = getTableMetaSync(target.address, targetDatabase)
      if (!targetMeta) {
        // Target table has no static schema (non-default DB, or a default-DB
        // table not yet in the generated package during migration work). The
        // ref key itself is validated above; defer column validation to the
        // live-metadata setup/verification path.
        continue
      }
      if (!targetMeta.columns.has(r.column)) {
        throw new ManifestValidationError(
          `entry "${entry.key}" → ref("${r.key}", "${r.column}"): column "${r.column}" not found in table "${target.address}"`,
        )
      }
    }
  }

  detectCycles(definition.entries)
}

function validateDeferredRefs(entry: ManifestEntry, entries: Map<string, ManifestEntry>): void {
  for (const [column, cell] of Object.entries(entry.columns)) {
    visitManifestCell(cell, (candidate, path) => {
      if (!isManifestMarker(candidate) || candidate.kind !== "deferred_ref") return

      if (path.length > 0) {
        throw new ManifestValidationError(
          `entry "${entry.key}".${column}: deferredRef() is only supported as a DB column value`,
        )
      }
      if (entryStoreKind(entry) !== DB_STORE_KIND) {
        throw new ManifestValidationError(
          `entry "${entry.key}".${column}: deferredRef() is only supported by the DB store`,
        )
      }

      const ownerMeta = getTableMetaSync(entry.address, entryDatabase(entry))
      const ownerColumn = ownerMeta?.columns.get(column)
      if (ownerColumn?.notNull) {
        throw new ManifestValidationError(
          `entry "${entry.key}".${column}: deferredRef() requires a nullable DB column`,
        )
      }

      const target = entries.get(candidate.key)
      if (!target) return
      if (entryStoreKind(target) !== DB_STORE_KIND) {
        throw new ManifestValidationError(
          `entry "${entry.key}".${column}: deferredRef() target "${candidate.key}" must use the DB store`,
        )
      }

      const hasImmediateBackRef = Object.values(target.columns).some(
        (value) => isManifestMarker(value) && value.kind === "ref" && value.key === entry.key,
      )
      if (!hasImmediateBackRef) {
        throw new ManifestValidationError(
          `entry "${entry.key}".${column}: deferredRef("${candidate.key}", "${candidate.column}") ` +
            `requires a direct ref back from "${candidate.key}" to "${entry.key}"`,
        )
      }
    })
  }
}

function detectCycles(entries: ReadonlyArray<ManifestEntry>): void {
  const adj = new Map<string, Set<string>>()
  for (const e of entries) {
    const deps = new Set<string>()
    const refs = Object.values(e.columns).flatMap(collectManifestRefs)
    for (const r of refs) deps.add(r.key)
    adj.set(e.key, deps)
  }

  const WHITE = 0
  const GRAY = 1
  const BLACK = 2
  const color = new Map<string, number>()
  const stack: string[] = []

  function visit(node: string): void {
    const c = color.get(node) ?? WHITE
    if (c === GRAY) {
      const cycleStart = stack.indexOf(node)
      const cycle = [...stack.slice(cycleStart), node].join(" → ")
      throw new ManifestValidationError(`dependency cycle: ${cycle}`)
    }
    if (c === BLACK) return
    color.set(node, GRAY)
    stack.push(node)
    for (const next of adj.get(node) ?? []) {
      if (adj.has(next)) visit(next)
    }
    stack.pop()
    color.set(node, BLACK)
  }

  for (const k of adj.keys()) visit(k)
}
