/**
 * Observations — the recorded sample points of a run.
 *
 * When a set-valued cell is realized (an auto-increment id assigned by the
 * store, a token sampled at insert, a row located during verification), the
 * realized point is **observed**. An observation refines the cell's set to a
 * single point for every later consumer: refs resolve through it, and
 * verification compares against it instead of the weaker membership rule.
 *
 * One type carries every observation: cell observations keyed by
 * `(entryKey, column)`, address observations by `entryKey`. Definitions are
 * never mutated — observations flow forward beside them.
 *
 * Between verifications, runtime data travels as definition-shaped
 * `ManifestEntries`; `fromEntries` / `toEntries` convert at that boundary.
 */

import type { ManifestCell, ManifestEntries } from "./types.js"
import { isManifestMarker } from "./types.js"
import { normalizeLeaf } from "./compare.js"

function cellKey(entryKey: string, column: string): string {
  return `${entryKey}.${column}`
}

/** Observed value normalized for reuse inside manifest cells. */
export function normalizeObservedValue(value: unknown): ManifestCell {
  if (value instanceof Date || Buffer.isBuffer(value) || typeof value === "bigint") {
    return normalizeLeaf(value) as ManifestCell
  }
  if (Array.isArray(value)) {
    return value.map(normalizeObservedValue)
  }
  if (value !== null && typeof value === "object") {
    if (isManifestMarker(value as ManifestCell)) return value as ManifestCell
    return Object.fromEntries(
      Object.entries(value).map(([key, child]) => [key, normalizeObservedValue(child)]),
    )
  }
  return value as ManifestCell
}

export class Observations {
  private readonly cellValues = new Map<string, unknown>()
  private readonly entryAddresses = new Map<string, string>()

  /**
   * Seed observations from definition-shaped runtime data (setup output or a
   * previous verification's observed entries). Literal cells are observed;
   * marker cells are still sets, not points, so they are skipped. Entry
   * addresses are observed as-is — setup already resolved templates.
   */
  static fromEntries(entries: ManifestEntries): Observations {
    const observations = new Observations()
    for (const entry of entries) {
      observations.entryAddresses.set(entry.key, entry.address)
      for (const [column, value] of Object.entries(entry.columns)) {
        if (
          value !== null &&
          typeof value === "object" &&
          !Array.isArray(value) &&
          isManifestMarker(value)
        ) {
          continue
        }
        observations.cellValues.set(cellKey(entry.key, column), value)
      }
    }
    return observations
  }

  value(entryKey: string, column: string): { found: true; value: unknown } | { found: false } {
    const key = cellKey(entryKey, column)
    if (!this.cellValues.has(key)) return { found: false }
    return { found: true, value: this.cellValues.get(key) }
  }

  observeCell(entryKey: string, column: string, value: unknown): void {
    this.cellValues.set(cellKey(entryKey, column), value)
  }

  observeRow(entryKey: string, columns: Record<string, unknown>): void {
    for (const [column, value] of Object.entries(columns)) {
      this.observeCell(entryKey, column, value)
    }
  }

  address(entryKey: string): string | undefined {
    return this.entryAddresses.get(entryKey)
  }

  /**
   * Rebuild definition-shaped runtime data for the next verification: each
   * template entry's columns filled with the freshest observation, falling
   * back to `fallbackRows` (the verified expectation) and finally the
   * template's own cell.
   */
  toEntries(
    template: ManifestEntries,
    fallbackRows?: ReadonlyMap<string, Record<string, unknown>>,
  ): ManifestEntries {
    return template.map((entry) => {
      const fallback = fallbackRows?.get(entry.key)
      const columns = Object.fromEntries(
        Object.keys(entry.columns).map((column) => {
          const observed = this.value(entry.key, column)
          if (observed.found) {
            return [column, normalizeObservedValue(observed.value)]
          }
          if (fallback && column in fallback) {
            return [column, normalizeObservedValue(fallback[column])]
          }
          return [column, normalizeObservedValue(entry.columns[column])]
        }),
      )

      return {
        key: entry.key,
        ...(entry.store !== undefined ? { store: entry.store } : {}),
        ...(entry.database !== undefined ? { database: entry.database } : {}),
        address: this.entryAddresses.get(entry.key) ?? entry.address,
        columns: columns as Record<string, ManifestCell>,
      }
    })
  }
}
