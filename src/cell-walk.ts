import type { ManifestCell, ManifestMarker, DeferredRefMarker, RefMarker } from "./types.js"
import { isManifestMarker } from "./types.js"

export type ManifestCellPath = ReadonlyArray<string | number>

/** Visit one cell tree, including markers nested in JSON and objectFromEntries. */
export function visitManifestCell(
  cell: ManifestCell,
  visitor: (cell: ManifestCell, path: ManifestCellPath) => void,
  path: ManifestCellPath = [],
): void {
  visitor(cell, path)

  if (Array.isArray(cell)) {
    cell.forEach((child, index) => visitManifestCell(child, visitor, [...path, index]))
    return
  }

  if (cell !== null && typeof cell === "object" && isManifestMarker(cell)) {
    if (cell.kind === "object_from_entries") {
      cell.entries.forEach(([entryKey, entryValue], index) => {
        visitManifestCell(entryKey, visitor, [...path, "entries", index, "key"])
        visitManifestCell(entryValue, visitor, [...path, "entries", index, "value"])
      })
    }
    return
  }

  if (cell !== null && typeof cell === "object") {
    for (const [key, child] of Object.entries(cell)) {
      visitManifestCell(child, visitor, [...path, key])
    }
  }
}

/**
 * Resolution of one marker inside `mapManifestCell`:
 * - `{ value }` — replace the marker with the resolved value (which may
 *   itself contain markers; it is NOT re-walked),
 * - `{ keep: true }` — keep the marker unchanged.
 * Transforms that reject a marker in their context throw instead.
 */
export type MarkerResolution = { value: unknown } | { keep: true }

/**
 * The single transforming fold over a cell tree. Structure recursion (Date /
 * Buffer passthrough, arrays, nested objects, `objectFromEntries` entries)
 * lives here exactly once; what varies per pipeline is only the marker
 * transform and whether `objectFromEntries` stays a marker or folds into a
 * plain object once its entries are resolved.
 *
 * Every normalization pass in the engine — sampling for insert, partial
 * evaluation for verification, reference resolution, the terminal expectation pass —
 * is this fold with a different transform.
 */
export function mapManifestCell(
  cell: unknown,
  transform: (
    marker: Exclude<ManifestMarker, { kind: "object_from_entries" }>,
    path: ManifestCellPath,
  ) => MarkerResolution,
  options: { objectFromEntries: "keep" | "fold" },
  path: ManifestCellPath = [],
): unknown {
  if (cell instanceof Date || Buffer.isBuffer(cell)) return cell

  if (Array.isArray(cell)) {
    return cell.map((child, index) => mapManifestCell(child, transform, options, [...path, index]))
  }

  if (cell !== null && typeof cell === "object" && isManifestMarker(cell as ManifestCell)) {
    const marker = cell as ManifestMarker
    if (marker.kind === "object_from_entries") {
      const entries = marker.entries.map(([entryKey, entryValue], index) => {
        const keyPath = [...path, "entries", index, "key"]
        const valuePath = [...path, "entries", index, "value"]
        return [
          mapManifestCell(entryKey, transform, options, keyPath),
          mapManifestCell(entryValue, transform, options, valuePath),
        ] as const
      })
      if (options.objectFromEntries === "fold") {
        return Object.fromEntries(entries.map(([key, value]) => [String(key), value]))
      }
      return { ...marker, entries }
    }
    const resolution = transform(marker, path)
    return "keep" in resolution ? marker : resolution.value
  }

  if (cell !== null && typeof cell === "object") {
    return Object.fromEntries(
      Object.entries(cell).map(([key, child]) => [
        key,
        mapManifestCell(child, transform, options, [...path, key]),
      ]),
    )
  }

  return cell
}

export function collectManifestRefs(cell: ManifestCell): RefMarker[] {
  const refs: RefMarker[] = []
  visitManifestCell(cell, (candidate) => {
    if (isManifestMarker(candidate) && candidate.kind === "ref") refs.push(candidate)
  })
  return refs
}

export function collectDeferredManifestRefs(cell: ManifestCell): DeferredRefMarker[] {
  const refs: DeferredRefMarker[] = []
  visitManifestCell(cell, (candidate) => {
    if (isManifestMarker(candidate) && candidate.kind === "deferred_ref") refs.push(candidate)
  })
  return refs
}

export function collectAllManifestRefs(cell: ManifestCell): Array<RefMarker | DeferredRefMarker> {
  return [...collectManifestRefs(cell), ...collectDeferredManifestRefs(cell)]
}

export function collectManifestRefKeys(cell: ManifestCell): Set<string> {
  return new Set(collectManifestRefs(cell).map((ref) => ref.key))
}
