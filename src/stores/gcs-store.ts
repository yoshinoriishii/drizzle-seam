/**
 * GCS store adapter ("gcs") backed by fake-gcs-server (or any GCS JSON API).
 *
 * Talks to the JSON API directly at `baseUrl` (default
 * `http://127.0.0.1:4443`). Point it at the storage ground truth, not at an
 * app-compatibility proxy that synthesizes metadata on reads. Plain `fetch` — no GCS client dependency, no connection at module
 * load.
 *
 * Entry contract — `.resource(key, "gcs", "<bucket>", columns)`:
 * - `name`           object name. A plain string, or an array of cell
 *                    segments (refs allowed) joined after resolution, e.g.
 *                    `[ref("article", "id"), "/img-000001.png"]`.
 *                    After insert the joined string is patched back into the
 *                    entry, so refs and templates see the final name.
 * - `content_type`   optional MIME type (default application/octet-stream).
 * - `content_base64` optional object content. Note fake-gcs consumers often
 *                    skip size-0 objects, so give
 *                    real content when the app lists the file.
 * - `metadata`       optional string→string custom metadata map.
 *
 * Setup: multipart upload (idempotent — same name overwrites, so repeated
 * setup does not accumulate objects). Verify: object must exist;
 * `content_type` / `metadata` / `content_base64` are compared only when
 * declared.
 */

import type { ManifestEntry, ExpectedRow } from "../types.js"
import { isManifestMarker, type GeneratedTokenMarker } from "../types.js"
import { compareCell } from "../compare.js"
import { fail, type VerificationFailure } from "../failure.js"
import type { VerificationOptions, StoreAdapter, StoreVerificationResult } from "./registry.js"

const ALLOWED_COLUMNS = new Set(["name", "content_type", "content_base64", "metadata"])

/** `name` cells may be segment arrays (for ref-composed names); join them. */
function objectName(value: unknown): string {
  if (typeof value === "string") return value
  if (Array.isArray(value)) {
    return value.map((segment) => String(segment)).join("")
  }
  if (typeof value === "number") return String(value)
  throw new Error(`[gcs] "name" must be a string or an array of segments, got ${typeof value}`)
}

function objectUrl(base: string, bucket: string, name: string): string {
  return `${base}/storage/v1/b/${encodeURIComponent(bucket)}/o/${encodeURIComponent(name)}`
}

async function uploadObject(
  base: string,
  bucket: string,
  name: string,
  contentType: string,
  content: Buffer,
  metadata: Record<string, string> | undefined,
): Promise<void> {
  const boundary = "drizzle-seam-gcs-store"
  const meta = {
    name,
    contentType,
    ...(metadata !== undefined ? { metadata } : {}),
  }
  const head =
    `--${boundary}\r\n` +
    `Content-Type: application/json; charset=UTF-8\r\n\r\n` +
    `${JSON.stringify(meta)}\r\n` +
    `--${boundary}\r\n` +
    `Content-Type: ${contentType}\r\n\r\n`
  const tail = `\r\n--${boundary}--\r\n`
  const body = Buffer.concat([Buffer.from(head, "utf8"), content, Buffer.from(tail, "utf8")])

  const res = await fetch(
    `${base}/upload/storage/v1/b/${encodeURIComponent(bucket)}/o?uploadType=multipart`,
    {
      method: "POST",
      headers: { "Content-Type": `multipart/related; boundary=${boundary}` },
      body,
    },
  )
  if (!res.ok) {
    const detail = await res.text().catch(() => "")
    throw new Error(`[gcs] upload of "${bucket}/${name}" failed: HTTP ${res.status} ${detail}`)
  }
}

function normalizeMetadata(value: unknown): Record<string, string> | undefined {
  if (value === undefined) return undefined
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`[gcs] "metadata" must be a string map`)
  }

  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => {
      if (typeof item === "string") return [key, item]
      if (typeof item === "number" || typeof item === "boolean") {
        return [key, String(item)]
      }
      if (
        Array.isArray(item) &&
        item.every(
          (part) =>
            typeof part === "string" || typeof part === "number" || typeof part === "boolean",
        )
      ) {
        return [key, item.map(String).join(",")]
      }
      throw new Error(`[gcs] metadata value "${key}" must be a scalar or scalar array`)
    }),
  )
}

interface GcsObjectInfo {
  name?: string
  contentType?: string
  size?: string
  metadata?: Record<string, string>
}

interface GcsObjectList {
  items?: GcsObjectInfo[]
}

function isTokenMarker(value: unknown): value is GeneratedTokenMarker {
  return (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    isManifestMarker(value) &&
    value.kind === "generated_token"
  )
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

function tokenPattern(marker: GeneratedTokenMarker): string {
  const pattern = marker.options?.pattern
  if (!pattern) return ".+"
  return pattern.replace(/^\^/, "").replace(/\$$/, "")
}

function objectNamePattern(value: unknown): { regex: RegExp; prefix: string } | undefined {
  if (!Array.isArray(value) || !value.some(isTokenMarker)) return undefined

  let prefix = ""
  let sawMarker = false
  const source = value
    .map((segment) => {
      if (isTokenMarker(segment)) {
        sawMarker = true
        return `(?:${tokenPattern(segment)})`
      }
      const literal = String(segment)
      if (!sawMarker) prefix += literal
      return escapeRegExp(literal)
    })
    .join("")

  return { regex: new RegExp(`^${source}$`), prefix }
}

async function listObjectInfos(
  base: string,
  bucket: string,
  prefix: string,
): Promise<GcsObjectInfo[]> {
  const url = new URL(`${base}/storage/v1/b/${encodeURIComponent(bucket)}/o`)
  if (prefix) url.searchParams.set("prefix", prefix)
  const res = await fetch(url)
  if (!res.ok) {
    throw new Error(`[gcs] list of "${bucket}" failed: HTTP ${res.status}`)
  }
  return ((await res.json()) as GcsObjectList).items ?? []
}

async function fetchObjectInfo(
  base: string,
  bucket: string,
  name: string,
): Promise<GcsObjectInfo | undefined> {
  const res = await fetch(objectUrl(base, bucket, name))
  if (res.status === 404) return undefined
  if (!res.ok) {
    throw new Error(`[gcs] stat of "${bucket}/${name}" failed: HTTP ${res.status}`)
  }
  return (await res.json()) as GcsObjectInfo
}

async function fetchObjectContent(
  base: string,
  bucket: string,
  name: string,
): Promise<Buffer | undefined> {
  const res = await fetch(`${objectUrl(base, bucket, name)}?alt=media`)
  if (res.status === 404) return undefined
  if (!res.ok) {
    throw new Error(`[gcs] download of "${bucket}/${name}" failed: HTTP ${res.status}`)
  }
  return Buffer.from(await res.arrayBuffer())
}

async function gcsInsert(
  base: string,
  entry: ManifestEntry,
  resolvedColumns: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const rawName = resolvedColumns.name
  if (rawName === undefined) {
    throw new Error(`[gcs] entry "${entry.key}": "name" did not resolve to a value`)
  }
  const name = objectName(rawName)
  const contentType =
    typeof resolvedColumns.content_type === "string"
      ? resolvedColumns.content_type
      : "application/octet-stream"
  const content =
    typeof resolvedColumns.content_base64 === "string"
      ? Buffer.from(resolvedColumns.content_base64, "base64")
      : Buffer.alloc(0)
  const metadata = normalizeMetadata(resolvedColumns.metadata)

  await uploadObject(base, entry.address, name, contentType, content, metadata)

  // Patch the joined name back so later refs / templates / verifications see
  // the final object name instead of the segment array.
  return { name, ...(metadata !== undefined ? { metadata } : {}) }
}

async function gcsVerify(
  base: string,
  address: string,
  rows: ReadonlyArray<ExpectedRow>,
  options: VerificationOptions,
): Promise<StoreVerificationResult> {
  const failures: VerificationFailure[] = []
  let verified = 0

  for (const row of rows) {
    if (!row || typeof row.columns !== "object" || row.columns === null) continue
    const cols = row.columns
    const label = `gcs:${address}[${row.key}]`
    if (cols.name === undefined) {
      failures.push(fail(label, `"name" is missing`, { kind: "store" }))
      continue
    }
    verified++

    const pattern = objectNamePattern(cols.name)
    let name: string
    let info: GcsObjectInfo | undefined
    if (pattern) {
      const candidates = (await listObjectInfos(base, address, pattern.prefix)).filter(
        (candidate) => typeof candidate.name === "string" && pattern.regex.test(candidate.name),
      )
      if (candidates.length !== 1) {
        failures.push(
          fail(
            label,
            `expected exactly one object matching ${pattern.regex}, found ${candidates.length}`,
            { kind: candidates.length === 0 ? "row_missing" : "row_duplicate" },
          ),
        )
        continue
      }
      info = candidates[0]
      name = info.name!
    } else {
      name = objectName(cols.name)
      info = await fetchObjectInfo(base, address, name)
    }
    if (!info) {
      failures.push(fail(label, `object "${name}" not found`, { kind: "row_missing" }))
      continue
    }

    if (typeof cols.content_type === "string" && info.contentType !== cols.content_type) {
      failures.push(
        fail(
          `${label}.content_type`,
          `expected ${JSON.stringify(cols.content_type)}, got ${JSON.stringify(info.contentType)}`,
          { expected: cols.content_type, actual: info.contentType },
        ),
      )
    }

    if (
      cols.metadata !== null &&
      typeof cols.metadata === "object" &&
      !Array.isArray(cols.metadata)
    ) {
      const actualMeta = info.metadata ?? {}
      const expectedMeta = normalizeMetadata(cols.metadata) ?? {}
      for (const [key, expected] of Object.entries(expectedMeta)) {
        const actual = actualMeta[key]
        if (actual !== expected) {
          failures.push(
            fail(
              `${label}.metadata.${key}`,
              `expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`,
              { kind: "cell_mismatch", expected, actual },
            ),
          )
        }
      }
    }

    if (typeof cols.content_base64 === "string" || isTokenMarker(cols.content_base64)) {
      const content = await fetchObjectContent(base, address, name)
      const actualBase64 = content?.toString("base64")
      failures.push(
        ...compareCell(cols.content_base64, actualBase64, {
          path: `${label}.content_base64`,
          colMeta: undefined,
          options,
        }),
      )
    }
  }

  return { failures, verified }
}

function gcsValidate(entry: ManifestEntry): void {
  if (entry.columns.name === undefined) {
    throw new Error(`[seam] gcs entry "${entry.key}": required column "name" is missing`)
  }
  for (const column of Object.keys(entry.columns)) {
    if (!ALLOWED_COLUMNS.has(column)) {
      throw new Error(
        `[seam] gcs entry "${entry.key}": unknown column "${column}" (allowed: ${[...ALLOWED_COLUMNS].join(", ")})`,
      )
    }
  }
}

export interface GcsStoreOptions {
  /** fake-gcs-server (or GCS JSON API) base URL. */
  readonly baseUrl?: string
}

export function gcsStore(options: GcsStoreOptions = {}): StoreAdapter {
  const base = (options.baseUrl ?? "http://127.0.0.1:4443").replace(/\/$/, "")
  return {
    kind: "gcs",
    insert: (entry, resolvedColumns) => gcsInsert(base, entry, resolvedColumns),
    verify: (address, rows, options) => gcsVerify(base, address, rows, options),
    validate: gcsValidate,
  }
}
