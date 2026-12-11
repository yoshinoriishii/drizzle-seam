/**
 * Setup phase: insert a manifest's entries into their stores. Returns the
 * post-insert `ManifestEntries` (entries with all markers realized to literals),
 * typically consumed as a test's `precondition`.
 */

import type {
  ManifestCell,
  ManifestEntries,
  ManifestDefinition,
  ManifestEntry,
  DeferredRefMarker,
  RefMarker,
} from "./types.js"
import { isManifestMarker } from "./types.js"
import { prepareSamples, resolveManifestForInsert, type Samples } from "./normalize.js"
import { indexByKey } from "./merge.js"
import { DB_STORE_KIND, entryStoreKind, getStore } from "./stores/index.js"
import { dbApplyDeferredColumns } from "./stores/db-store.js"
import { sampleValueRule } from "./rules.js"
import { addressRefKeys, resolveAddress } from "./address.js"
import { collectManifestRefKeys } from "./cell-walk.js"

type SeedNode = {
  id: string
  key: string
  address: string
  deps: Set<string>
}

function buildSeedNodes(definition: ManifestDefinition): SeedNode[] {
  const nodes: SeedNode[] = []
  for (const entry of definition.entries) {
    const deps = new Set<string>(addressRefKeys(entry.address))
    for (const cell of Object.values(entry.columns)) {
      for (const key of collectManifestRefKeys(cell)) deps.add(key)
    }
    deps.delete(entry.key)
    nodes.push({ id: entry.key, key: entry.key, address: entry.address, deps })
  }
  return nodes
}

function resolveRefValue(marker: RefMarker, byKey: Map<string, ManifestEntry>): unknown {
  const entry = byKey.get(marker.key)
  if (!entry) return undefined
  const value = (entry.columns as Record<string, ManifestCell>)[marker.column]
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    if (isManifestMarker(value) && value.kind === "ref") {
      return resolveRefValue(value, byKey)
    }
  }
  return value
}

function resolveEntryAddress(address: string, byKey: Map<string, ManifestEntry>): string {
  return resolveAddress(address, (key, column) =>
    resolveRefValue({ kind: "ref", key, column }, byKey),
  )
}

function materializeCell(cell: ManifestCell, byKey: Map<string, ManifestEntry>): unknown {
  if (Array.isArray(cell)) {
    return cell.map((c) => materializeCell(c, byKey))
  }
  if (cell !== null && typeof cell === "object" && isManifestMarker(cell)) {
    switch (cell.kind) {
      case "auto_increment":
        return undefined
      case "generated_email":
      case "generated_date_offset":
      case "generated_datetime_offset":
        return undefined
      case "generated_token":
        // Insert-phase sampling: the token's point is picked here so
        // `setupValue` and store patch-back compose (see ./rules.ts).
        return sampleValueRule(cell)
      case "ref":
        return resolveRefValue(cell, byKey)
      case "deferred_ref":
        return undefined
      case "object_from_entries":
        return Object.fromEntries(
          cell.entries.map(([key, value]) => [
            String(materializeCell(key, byKey)),
            materializeCell(value, byKey),
          ]),
        )
      default:
        return undefined
    }
  }
  if (cell !== null && typeof cell === "object") {
    return Object.fromEntries(
      Object.entries(cell).map(([key, value]) => [key, materializeCell(value, byKey)]),
    )
  }
  return cell
}

/**
 * Resolve one entry's cells into literal values for a store insert. Returns
 * the resolved column map (cells resolving to `undefined` — e.g.
 * `rule.autoIncrement()` — are omitted) plus a patch of generated-marker values
 * to write back into the entry so later refs and verifications see them.
 */
function resolveEntryColumns(
  entry: ManifestEntry,
  byKey: Map<string, ManifestEntry>,
): Record<string, unknown> {
  const resolved: Record<string, unknown> = {}

  for (const [columnName, raw] of Object.entries(entry.columns)) {
    const value = materializeCell(raw, byKey)
    if (value === undefined) continue
    resolved[columnName] = value
  }

  return resolved
}

function topologicalOrder(nodes: SeedNode[]): SeedNode[] {
  const done = new Set<string>()
  const ordered: SeedNode[] = []
  const left = [...nodes]

  while (left.length > 0) {
    const ready = left.filter((n) => [...n.deps].every((d) => done.has(d)))
    if (ready.length === 0) {
      throw new Error(
        `[precondition] dependency cycle or unresolved dependencies: ${left.map((n) => n.id).join(", ")}`,
      )
    }

    ready.sort((a, b) => a.id.localeCompare(b.id))
    for (const node of ready) {
      ordered.push(node)
      done.add(node.id)
      const idx = left.findIndex((x) => x.id === node.id)
      if (idx >= 0) left.splice(idx, 1)
    }
  }
  return ordered
}

async function insertPreconditionData(
  definition: ManifestDefinition,
  samples: Samples,
): Promise<ManifestEntries> {
  const setupEntries = resolveManifestForInsert(definition, samples) as ManifestEntry[]
  const byKey = indexByKey(setupEntries)
  const nodes = topologicalOrder(buildSeedNodes({ entries: setupEntries }))

  for (const node of nodes) {
    const entry = byKey.get(node.key)
    if (!entry) continue

    const resolvedAddress = resolveEntryAddress(entry.address, byKey)
    if (resolvedAddress !== entry.address) {
      ;(entry as { address: string }).address = resolvedAddress
    }
    const store = getStore(entryStoreKind(entry))
    const record = entry.columns as Record<string, ManifestCell>
    const resolved = resolveEntryColumns(entry, byKey)
    const insertPatch = await store.insert(entry, resolved)

    for (const [k, v] of Object.entries(resolved)) {
      record[k] = v as ManifestCell
    }
    for (const [k, v] of Object.entries(insertPatch)) {
      record[k] = v as ManifestCell
    }
  }

  for (const entry of setupEntries) {
    const deferredColumns = Object.entries(entry.columns).filter(
      (item): item is [string, DeferredRefMarker] =>
        isManifestMarker(item[1]) && item[1].kind === "deferred_ref",
    )
    if (deferredColumns.length === 0) continue
    if (entryStoreKind(entry) !== DB_STORE_KIND) {
      throw new Error(`[precondition] deferredRef owner "${entry.key}" must use the DB store`)
    }

    const updates: Record<string, unknown> = {}
    for (const [column, marker] of deferredColumns) {
      const value = resolveRefValue({ kind: "ref", key: marker.key, column: marker.column }, byKey)
      if (value === undefined || value === null || isManifestMarker(value)) {
        throw new Error(
          `[precondition] unresolved deferredRef("${marker.key}", "${marker.column}") at "${entry.key}.${column}"`,
        )
      }
      updates[column] = value
    }

    await dbApplyDeferredColumns(entry, updates)
    const record = entry.columns as Record<string, ManifestCell>
    for (const [column, value] of Object.entries(updates)) {
      record[column] = value as ManifestCell
    }
  }

  return setupEntries
}

/**
 * Insert every entry of a `ManifestDefinition` into its store and return the
 * post-insert `ManifestEntries`. Markers (`rule.autoIncrement`, `email`, `dateOffset`,
 * `token`, `ref(...)`, ...) resolve at insert time.
 */
export async function setupManifest(definition: ManifestDefinition): Promise<ManifestEntries> {
  if (definition.entries.length === 0) return []
  const samples = prepareSamples(definition)
  return insertPreconditionData(definition, samples)
}
