/**
 * Leaf-wise comparison of expected manifest cells against actual persisted
 * values — the membership test of the verification pipeline. For a literal cell the
 * set is a single point, so membership degenerates to equality after
 * normalization; for a surviving value-rule marker the rule's own
 * `membership` runs (`./rules.ts`). Which markers can appear here is derived
 * from the rule table, not listed locally.
 *
 * The column-metadata-aware pieces (`normalizeLeaf`, `enrichRowWithDefaults`)
 * take the `db` store's `ColumnMeta`; non-DB stores call `compareCell`
 * without `colMeta` to get pure structural comparison.
 */

import { isDeepEqual, isNonNullish, unique } from "remeda"
import type { ColumnMeta } from "./table-meta.js"
import type { VerificationOptions } from "./stores/registry.js"
import { isValueRuleMarker, valueRuleMembership } from "./rules.js"
import { fail, formatValue, type VerificationFailure } from "./failure.js"

/** Sentinel for SQL-default not-null columns: require non-null, not equality. */
export const REQUIRE_NON_NULL = Symbol("require_non_null")

function normalizeBigIntLike(value: unknown, columnName: string): string | null | undefined {
  if (value == null) return value

  if (typeof value === "number") {
    if (!Number.isSafeInteger(value)) {
      throw new Error(
        `BIGINT column "${columnName}" cannot be compared from unsafe number ${value}; use string instead`,
      )
    }
    return String(value)
  }

  if (typeof value === "string") return value
  if (typeof value === "bigint") return value.toString()

  throw new Error(`BIGINT column "${columnName}" must be number, string, or bigint`)
}

const STRING_COLUMN_TYPES = new Set([
  "char",
  "enum",
  "longtext",
  "mediumtext",
  "set",
  "text",
  "tinytext",
  "varchar",
])

/**
 * Leaf-level normalization. Object / array recursion is handled by
 * `compareCell`, so this only deals with primitives plus a few wrapper
 * types (`Date`, `Buffer`, `bigint`) that may appear at the column root or
 * as primitives nested inside JSON columns.
 */
export function normalizeLeaf(value: unknown, column?: ColumnMeta): unknown {
  if (!isNonNullish(value)) return value

  if (column?.dataType === "bigint") {
    return normalizeBigIntLike(value, column.name)
  }

  if (
    column !== undefined &&
    STRING_COLUMN_TYPES.has(column.dataType) &&
    (typeof value === "number" || typeof value === "bigint")
  ) {
    return String(value)
  }

  if (typeof value === "string") {
    if (column?.dataType === "date" && /^\d{4}-\d{2}-\d{2}/.test(value)) {
      return value.slice(0, 10)
    }
    if (column?.dataType === "datetime" || column?.dataType === "timestamp") {
      const withoutFraction = value.replace(/^(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2})\.0+$/, "$1")
      if (/^\d{4}-\d{2}-\d{2} 00:00:00$/.test(withoutFraction)) {
        return withoutFraction.slice(0, 10)
      }
      return withoutFraction
    }
    return value
  }

  if (value instanceof Date) {
    const y = value.getFullYear()
    const mo = String(value.getMonth() + 1).padStart(2, "0")
    const d = String(value.getDate()).padStart(2, "0")
    if (value.getHours() === 0 && value.getMinutes() === 0 && value.getSeconds() === 0) {
      return `${y}-${mo}-${d}`
    }
    const hh = String(value.getHours()).padStart(2, "0")
    const mm = String(value.getMinutes()).padStart(2, "0")
    const ss = String(value.getSeconds()).padStart(2, "0")
    return `${y}-${mo}-${d} ${hh}:${mm}:${ss}`
  }

  if (Buffer.isBuffer(value)) return value.toString("utf-8")
  if (typeof value === "bigint") return value.toString()

  return value
}

function isPlainObjectLike(value: unknown): value is Record<string, unknown> {
  return (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    !(value instanceof Date) &&
    !Buffer.isBuffer(value)
  )
}

export function quoteIdentifier(input: string): string {
  if (!/^[A-Za-z0-9_]+$/.test(input)) {
    throw new Error(`[verify] unsafe SQL identifier: ${input}`)
  }
  return `\`${input}\``
}

export function parseJsonColumnValue(value: unknown, colMeta: ColumnMeta | undefined): unknown {
  if (colMeta?.dataType !== "json" || typeof value !== "string") return value
  try {
    return JSON.parse(value)
  } catch {
    return value
  }
}

export interface CompareCtx {
  /** Dotted/bracketed path used in failure messages (e.g. `images[0].caption`). */
  path: string
  /**
   * Column metadata for the top-level column (built-in `db` store only).
   * Only meaningful at the root of a column value; nested cells inside JSON
   * objects/arrays do not have a SQL column type, so descendants omit it.
   * Custom stores omit it to get pure structural comparison.
   */
  colMeta?: ColumnMeta
  /** Top-level JSON column metadata retained while walking nested cells. */
  rootColMeta?: ColumnMeta
  options: VerificationOptions
}

/**
 * Membership test of an expected cell against an actual value — the same
 * comparison the built-in stores use. Custom `StoreAdapter.verify`
 * implementations call it per column with `{ path, options }` so value
 * rules (`rule.*`) and nested JSON compare exactly as they do for MySQL.
 * Returns an empty array when the actual value is a member.
 *
 * Walks both sides in lock-step so that:
 *
 * - surviving value-rule markers run their own membership predicate,
 * - `REQUIRE_NON_NULL` (synthesized for SQL-default not-null columns) checks
 *   non-null,
 * - arrays compare length-then-index,
 * - objects compare the union of keys,
 * - everything else is a single-point set: normalize both sides via
 *   `normalizeLeaf` (with column metadata at the root) and compare with
 *   `isDeepEqual`.
 */
export function compareCell(
  expected: unknown,
  actual: unknown,
  ctx: CompareCtx,
): VerificationFailure[] {
  const failures: VerificationFailure[] = []

  if (expected === REQUIRE_NON_NULL) {
    if (!isNonNullish(actual)) {
      failures.push(
        fail(ctx.path, `expected non-null value, got ${formatValue(actual)}`, {
          kind: "cell_mismatch",
          actual,
        }),
      )
    }
    return failures
  }

  if (isValueRuleMarker(expected)) {
    const failure = valueRuleMembership(expected, actual, {
      path: ctx.path,
      testWindow: ctx.options.testWindow,
    })
    if (failure) failures.push(fail(ctx.path, failure, { kind: "cell_mismatch", expected, actual }))
    return failures
  }

  if (Array.isArray(expected)) {
    if (!Array.isArray(actual)) {
      failures.push(
        fail(ctx.path, `expected array, got ${formatValue(actual)}`, {
          kind: "cell_mismatch",
          actual,
        }),
      )
      return failures
    }
    if (expected.length !== actual.length) {
      failures.push(
        fail(ctx.path, `expected array of length ${expected.length}, got length ${actual.length}`, {
          kind: "cell_mismatch",
        }),
      )
      return failures
    }
    for (let i = 0; i < expected.length; i++) {
      failures.push(
        ...compareCell(expected[i], actual[i], {
          path: `${ctx.path}[${i}]`,
          colMeta: undefined,
          rootColMeta: ctx.rootColMeta ?? ctx.colMeta,
          options: ctx.options,
        }),
      )
    }
    return failures
  }

  if (isPlainObjectLike(expected)) {
    if (!isPlainObjectLike(actual)) {
      failures.push(
        fail(ctx.path, `expected object, got ${formatValue(actual)}`, {
          kind: "cell_mismatch",
          actual,
        }),
      )
      return failures
    }
    const keys = unique([...Object.keys(expected), ...Object.keys(actual)])
    for (const key of keys) {
      failures.push(
        ...compareCell(expected[key], actual[key], {
          path: `${ctx.path}.${key}`,
          colMeta: undefined,
          rootColMeta: ctx.rootColMeta ?? ctx.colMeta,
          options: ctx.options,
        }),
      )
    }
    return failures
  }

  let normalizedExpected: unknown
  let normalizedActual: unknown
  try {
    normalizedExpected = normalizeLeaf(expected, ctx.colMeta)
    normalizedActual = normalizeLeaf(actual, ctx.colMeta)
  } catch (error) {
    failures.push(
      fail(ctx.path, error instanceof Error ? error.message : String(error), {
        kind: "cell_mismatch",
      }),
    )
    return failures
  }

  const rootColumn = ctx.rootColMeta ?? ctx.colMeta
  if (
    rootColumn?.dataType === "json" &&
    typeof normalizedExpected === "number" &&
    Number.isSafeInteger(normalizedExpected) &&
    typeof normalizedActual === "string" &&
    String(normalizedExpected) === normalizedActual
  ) {
    return failures
  }

  if (!isDeepEqual(normalizedExpected, normalizedActual)) {
    failures.push(
      fail(
        ctx.path,
        `expected ${formatValue(normalizedExpected)}, got ${formatValue(normalizedActual)}`,
        { kind: "cell_mismatch", expected: normalizedExpected, actual: normalizedActual },
      ),
    )
  }
  return failures
}

export function shouldSkipColumn(col: ColumnMeta): boolean {
  return col.isAutoIncrement || col.isGenerated || col.hasOnUpdate || col.defaultIsSql
}

/**
 * Enrich an expected row with schema defaults for columns not already
 * present. Schema defaults are the bottom layer of every expectation — the
 * schema is an author too. Skips columns that are auto-managed
 * (auto-increment, generated, SQL-default).
 */
export function enrichRowWithDefaults(
  expected: Record<string, unknown>,
  columns: Map<string, ColumnMeta>,
  pk: string,
): Record<string, unknown> {
  const enriched = { ...expected }
  for (const [name, col] of columns) {
    if (name === pk) continue
    if (shouldSkipColumn(col)) continue
    if (name in enriched) continue

    if (col.defaultIsSql) {
      if (col.notNull) {
        enriched[name] = REQUIRE_NON_NULL
      }
      continue
    }

    if (col.hasDefault || !col.notNull) {
      enriched[name] = col.hasDefault ? (col.defaultValue ?? null) : null
    }
  }
  return enriched
}
