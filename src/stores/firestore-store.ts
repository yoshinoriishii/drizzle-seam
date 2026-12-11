/**
 * Firestore store adapter ("firestore") backed by the Firestore emulator's REST
 * API. Declares emulator documents as manifest entries instead of hand-rolled
 * REST calls, so seeding rides the same engine path as `db` / `gcs` /
 * `mailpit`.
 *
 * Entry contract — `.resource(key, "firestore", "<documentPath>", columns)`:
 * - `documentPath` is relative to the emulator's documents root, e.g.
 *   `teams/{teamId}/posts/{postId}`.
 * - `document` (required): the document's fields as a plain JS object (may be
 *   deeply nested; `ref(...)` cells inside resolve like any other manifest
 *   value). Encoded to Firestore's typed-value REST shape on write.
 *
 * Setup: PATCH the document (idempotent — same path overwrites). Verification:
 * the document must exist; the declared `document` fields are compared after
 * decoding the live doc (only declared keys are verified — apps may add more).
 */

import type { ManifestEntry, ExpectedRow } from "../types.js"
import { fail, type VerificationFailure } from "../failure.js"
import type { VerificationOptions, StoreAdapter, StoreVerificationResult } from "./registry.js"

const OWNER = "owner"

export interface FirestoreStoreOptions {
  /** Firestore emulator REST base URL. */
  readonly emulatorUrl?: string
  readonly projectId: string
}

const authHeaders = { Authorization: `Bearer ${OWNER}`, "content-type": "application/json" }

/** Plain JS value → Firestore REST typed value. */
function encode(value: unknown): Record<string, unknown> {
  if (value === null || value === undefined) return { nullValue: null }
  if (typeof value === "string") return { stringValue: value }
  if (typeof value === "boolean") return { booleanValue: value }
  if (typeof value === "number") {
    return Number.isInteger(value) ? { integerValue: String(value) } : { doubleValue: value }
  }
  if (Array.isArray(value)) return { arrayValue: { values: value.map(encode) } }
  if (typeof value === "object") {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) out[k] = encode(v)
    return { mapValue: { fields: out } }
  }
  return { stringValue: String(value) }
}

/** Firestore REST typed value → plain JS value. */
function decode(value: unknown): unknown {
  if (value === null || typeof value !== "object") return value
  const v = value as Record<string, unknown>
  if ("nullValue" in v) return null
  if ("stringValue" in v) return v.stringValue
  if ("booleanValue" in v) return v.booleanValue
  if ("integerValue" in v) return Number(v.integerValue)
  if ("doubleValue" in v) return v.doubleValue
  if ("arrayValue" in v) {
    const values = (v.arrayValue as { values?: unknown[] })?.values ?? []
    return values.map(decode)
  }
  if ("mapValue" in v)
    return decodeFields((v.mapValue as { fields?: Record<string, unknown> })?.fields ?? {})
  return undefined
}

function decodeFields(fields: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [k, val] of Object.entries(fields)) out[k] = decode(val)
  return out
}

function documentFields(row: ExpectedRow): Record<string, unknown> {
  const doc = row.columns.document
  if (doc === null || typeof doc !== "object" || Array.isArray(doc)) {
    throw new Error(`[firestore] entry "${row.key}": "document" must be an object`)
  }
  return doc as Record<string, unknown>
}

async function firestoreInsert(
  docBase: string,
  entry: ManifestEntry,
  resolvedColumns: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const doc = resolvedColumns.document
  if (doc === null || typeof doc !== "object" || Array.isArray(doc)) {
    throw new Error(`[firestore] entry "${entry.key}": "document" must be an object`)
  }
  const fields = (encode(doc) as { mapValue: { fields: Record<string, unknown> } }).mapValue.fields
  const res = await fetch(`${docBase}/${entry.address}`, {
    method: "PATCH",
    headers: authHeaders,
    body: JSON.stringify({ fields }),
  })
  if (!res.ok) {
    throw new Error(
      `[firestore] PATCH "${entry.address}" failed: HTTP ${res.status} ${await res.text().catch(() => "")}`,
    )
  }
  return {}
}

/** Deep subset comparison: every key declared in `expected` matches `actual`. */
function subsetMismatch(expected: unknown, actual: unknown, path: string): string | undefined {
  if (expected !== null && typeof expected === "object" && !Array.isArray(expected)) {
    if (actual === null || typeof actual !== "object" || Array.isArray(actual)) {
      return `${path}: expected object, got ${JSON.stringify(actual)}`
    }
    const a = actual as Record<string, unknown>
    for (const [k, v] of Object.entries(expected as Record<string, unknown>)) {
      const mismatch = subsetMismatch(v, a[k], path ? `${path}.${k}` : k)
      if (mismatch) return mismatch
    }
    return undefined
  }
  if (JSON.stringify(expected) !== JSON.stringify(actual)) {
    return `${path}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`
  }
  return undefined
}

async function firestoreVerify(
  docBase: string,
  address: string,
  rows: ReadonlyArray<ExpectedRow>,
  _options: VerificationOptions,
): Promise<StoreVerificationResult> {
  const failures: VerificationFailure[] = []
  let verified = 0

  for (const row of rows) {
    if (!row || typeof row.columns !== "object" || row.columns === null) continue
    const label = `firestore:${address}[${row.key}]`
    verified++
    const res = await fetch(`${docBase}/${address}`, { headers: authHeaders })
    if (res.status === 404) {
      failures.push(fail(label, `document "${address}" not found`, { kind: "row_missing" }))
      continue
    }
    if (!res.ok) {
      failures.push(fail(label, `GET failed HTTP ${res.status}`, { kind: "store" }))
      continue
    }
    const body = (await res.json()) as { fields?: Record<string, unknown> }
    const actual = decodeFields(body.fields ?? {})
    const mismatch = subsetMismatch(documentFields(row), actual, "")
    if (mismatch) {
      const colon = mismatch.indexOf(": ")
      failures.push(
        fail(`${label}.${mismatch.slice(0, colon)}`, mismatch.slice(colon + 2), {
          kind: "cell_mismatch",
        }),
      )
    }
  }

  return { failures, verified }
}

function firestoreValidate(entry: ManifestEntry): void {
  if (entry.columns.document === undefined) {
    throw new Error(`[seam] firestore entry "${entry.key}": required column "document" is missing`)
  }
  for (const column of Object.keys(entry.columns)) {
    if (column !== "document") {
      throw new Error(
        `[seam] firestore entry "${entry.key}": unknown column "${column}" (allowed: document)`,
      )
    }
  }
}

export function firestoreStore(options: FirestoreStoreOptions): StoreAdapter {
  const emulator = (options.emulatorUrl ?? "http://127.0.0.1:8080").replace(/\/$/, "")
  const docBase = `${emulator}/v1/projects/${options.projectId}/databases/(default)/documents`
  return {
    kind: "firestore",
    insert: (entry, resolvedColumns) => firestoreInsert(docBase, entry, resolvedColumns),
    verify: (address, rows, options) => firestoreVerify(docBase, address, rows, options),
    validate: firestoreValidate,
  }
}
