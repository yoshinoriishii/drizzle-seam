/**
 * Store addresses that reference other entries.
 *
 * A resource address (the `db` analog of a table name) may embed
 * `{{ entryKey.column }}` — the address-position spelling of `ref()`. Both
 * syntaxes express the same concept (this cell's value comes from another
 * entry); addresses use the template form because group keys must remain
 * plain strings. All parsing and resolution of that syntax lives here so
 * setup and verification share one reference mechanism.
 */

export const ADDRESS_REF_PATTERN = /{{\s*([A-Za-z0-9_-]+)\.([A-Za-z0-9_]+)\s*}}/g

export function addressHasRefs(address: string): boolean {
  return address.includes("{{")
}

/** Entry keys an address depends on (for insert ordering). */
export function addressRefKeys(address: string): Set<string> {
  const keys = new Set<string>()
  for (const match of address.matchAll(ADDRESS_REF_PATTERN)) {
    if (match[1]) keys.add(match[1])
  }
  return keys
}

/**
 * Resolve every `{{ entryKey.column }}` through `lookup`, URL-encoding the
 * referenced value. Throws when a reference does not resolve to a concrete
 * value — an address with holes cannot locate anything.
 */
export function resolveAddress(
  address: string,
  lookup: (entryKey: string, column: string) => unknown,
): string {
  return address.replace(ADDRESS_REF_PATTERN, (_match, entryKey: string, column: string) => {
    const value = lookup(entryKey, column)
    if (value === undefined || value === null || typeof value === "object") {
      throw new Error(`[precondition] unresolved resource address ref "${entryKey}.${column}"`)
    }
    return encodeURIComponent(String(value))
  })
}

/**
 * Prefer an observed (already-resolved) address over a declared template.
 * A declared address without refs is already concrete and wins.
 */
export function refineAddress(declared: string, observed: string | undefined): string {
  if (addressHasRefs(declared) && observed !== undefined && !addressHasRefs(observed)) {
    return observed
  }
  return declared
}
