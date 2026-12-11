import type { AnyTypedManifestEntry, ManifestEntries, ManifestDefinition } from "./types.js"
import type { ManifestColumnsOfKey, ManifestEntriesOf } from "./builders.js"
import { entryByKey } from "./normalize.js"

type EntryKey<Entries extends ReadonlyArray<AnyTypedManifestEntry>> = Entries[number]["key"] &
  string

/**
 * Typed read access to post-materialization manifest entries.
 *
 * Keys and columns come from the definition's phantom entry tuple. Values stay
 * runtime-checked because DB drivers may return numeric strings and because a
 * caller may intentionally use a later cumulative definition for optional
 * rows that are not present at an earlier boundary.
 */
export class ManifestEntriesView<Entries extends ReadonlyArray<AnyTypedManifestEntry>> {
  private readonly data: ManifestEntries

  constructor(data: ManifestEntries) {
    this.data = data
  }

  get<K extends EntryKey<Entries>, Column extends ManifestColumnsOfKey<Entries, K>>(
    key: K,
    column: Column,
  ): unknown {
    return entryByKey(this.data, key)?.columns[column]
  }

  integer<K extends EntryKey<Entries>, Column extends ManifestColumnsOfKey<Entries, K>>(
    key: K,
    column: Column,
  ): number | undefined {
    const value = this.get(key, column)
    if (value === undefined || value === null) return undefined
    const numberValue = typeof value === "number" ? value : Number(value)
    return Number.isInteger(numberValue) ? numberValue : undefined
  }

  string<K extends EntryKey<Entries>, Column extends ManifestColumnsOfKey<Entries, K>>(
    key: K,
    column: Column,
  ): string | undefined {
    const value = this.get(key, column)
    return typeof value === "string" ? value : undefined
  }

  requireInteger<K extends EntryKey<Entries>, Column extends ManifestColumnsOfKey<Entries, K>>(
    key: K,
    column: Column,
  ): number {
    const value = this.integer(key, column)
    if (value === undefined) {
      throw new Error(`[manifest entries] ${key}.${column} must be an integer`)
    }
    return value
  }

  requireString<K extends EntryKey<Entries>, Column extends ManifestColumnsOfKey<Entries, K>>(
    key: K,
    column: Column,
  ): string {
    const value = this.string(key, column)
    if (value === undefined) {
      throw new Error(`[manifest entries] ${key}.${column} must be a string`)
    }
    return value
  }
}

export function manifestEntriesView<const Definition extends ManifestDefinition>(
  _definition: Definition,
  data: ManifestEntries,
): ManifestEntriesView<ManifestEntriesOf<Definition>> {
  return new ManifestEntriesView(data)
}
