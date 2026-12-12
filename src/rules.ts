/**
 * Semantics of the built-in value-set rules.
 *
 * A cell denotes the **set of values** a correctly behaving system may
 * persist at that position. A plain literal is the degenerate case — a
 * single-point set. Value-rule markers denote larger sets: a shape
 * (`rule.email()` / `rule.token()`), a range (`rule.integer()`), a time window
 * (`rule.timestamp()`), or a computed point (`rule.dateOffset()` /
 * `rule.datetimeOffset()`).
 *
 * Each rule declares its two capabilities in one place:
 *
 * - `sample(marker)` — pick one point from the set (setup side).
 *   `samplePhase` says when: `"prepare"` rules are sampled per cell path
 *   before insert (`prepareSamples`); `"insert"` rules are sampled while the
 *   store insert runs (tokens, so `setupValue` and store patches compose).
 * - `membership(marker, actual, ctx)` — is `actual` inside the set
 *   (verification side)? Returns a failure message, or `undefined` when the value
 *   belongs to the set.
 *
 * `deterministic` states whether re-running `sample` yields the same point
 * that setup inserted. Deterministic rules collapse to a literal during
 * verification normalization (equality is then the membership test);
 * non-deterministic rules survive to comparison as membership predicates unless
 * an observation supplies the actually-sampled point. There is no separate
 * "exception list": which markers survive normalization is derived from
 * this table.
 *
 * `ref` / `deferredRef` (aliases to another cell's set), `rule.autoIncrement()`
 * (store-assigned identity), and `rule.objectFromEntries()` (structural
 * composition) are NOT value rules — they are handled by the reference
 * resolver, the locate phase, and the cell fold respectively.
 */

import { randomBytes, randomUUID } from "node:crypto"
import type {
  ManifestMarker,
  GeneratedDateOffsetMarker,
  GeneratedDateTimeOffsetMarker,
  GeneratedEmailMarker,
  GeneratedIntegerMarker,
  GeneratedTimestampMarker,
  GeneratedTokenMarker,
} from "./types.js"
import { isManifestMarker } from "./types.js"
import { formatValue } from "./failure.js"
import { validateGeneratedToken } from "./validators.js"

export type ValueRuleMarker =
  | GeneratedEmailMarker
  | GeneratedDateOffsetMarker
  | GeneratedDateTimeOffsetMarker
  | GeneratedTokenMarker
  | GeneratedIntegerMarker
  | GeneratedTimestampMarker

export type ValueRuleKind = ValueRuleMarker["kind"]

export interface MembershipCtx {
  /** Cell path, used in timestamp parse errors. */
  readonly path: string
  /** Runtime window for app-managed timestamps; required by `rule.timestamp()` only. */
  readonly testWindow?: { startedAt: Date; endedAt: Date }
}

interface ValueRuleSemantics<M extends ValueRuleMarker = ValueRuleMarker> {
  /**
   * When setup samples the point: `"prepare"` = once per cell path
   * before insert; `"insert"` = during the store insert (patched back).
   */
  readonly samplePhase: "prepare" | "insert"
  /** Pick one point from the rule's acceptable set. */
  sample(marker: M): string | number
  /**
   * True when re-running `sample` reproduces the inserted point, so the rule
   * collapses to a literal during verification normalization.
   */
  readonly deterministic: boolean
  /** Is `actual` inside the rule's acceptable set? Failure message or ok. */
  membership(marker: M, actual: unknown, ctx: MembershipCtx): string | undefined
}

// ---------------------------------------------------------------------------
// Sampling helpers.
//
// Date / datetime rules sample in the process-local timezone (pin `TZ` to
// the zone the DB and the app use). Never use `toISOString()` here: its UTC
// date differs from the local date near midnight in non-UTC zones.

function localDateParts(date: Date): string {
  const pad = (value: number) => String(value).padStart(2, "0")
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

function dateOffsetDays(days: number, timezone: "local" | "utc" = "local"): string {
  const date = new Date(Date.now() + days * 86400000)
  if (timezone === "utc") {
    const pad = (value: number) => String(value).padStart(2, "0")
    return `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}`
  }
  return localDateParts(date)
}

function sampleTimestamp(marker: GeneratedTimestampMarker): string {
  const now = new Date(Date.now() + (marker.offsetMs ?? 0))
  const pad = (value: number) => String(value).padStart(2, "0")
  if (marker.dbTimezone === "utc") {
    return `${now.getUTCFullYear()}-${pad(now.getUTCMonth() + 1)}-${pad(now.getUTCDate())} ${pad(now.getUTCHours())}:${pad(now.getUTCMinutes())}:${pad(now.getUTCSeconds())}`
  }
  return `${localDateParts(now)} ${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`
}

function sampleInteger(marker: GeneratedIntegerMarker): number {
  const min = marker.options?.min ?? 1
  const max = marker.options?.max ?? Number.MAX_SAFE_INTEGER
  if (!Number.isSafeInteger(min) || !Number.isSafeInteger(max) || min > max) {
    throw new Error(`[seam] invalid generated_integer range: min=${min}, max=${max}`)
  }
  return Math.floor(Math.random() * (max - min + 1)) + min
}

function randomDigitString(length: number): string {
  return randomBytes(length)
    .toString("hex")
    .split("")
    .map((c) => Number.parseInt(c, 16) % 10)
    .join("")
    .slice(0, length)
}

function sampleToken(marker: GeneratedTokenMarker): string {
  const maxLength = marker.options?.maxLength
  const pattern = marker.options?.pattern
  let token: string

  if (marker.options?.setupValue !== undefined) {
    token = marker.options.setupValue
  } else if (marker.options?.generator === "uuid") {
    token = randomUUID()
  } else if (maxLength !== undefined && maxLength <= 64 && pattern === "^[0-9]+$") {
    token = randomDigitString(maxLength)
  } else if (maxLength !== undefined && maxLength <= 64 && pattern === "^[a-f0-9]+$") {
    token = randomBytes(Math.ceil(maxLength / 2))
      .toString("hex")
      .slice(0, maxLength)
  } else {
    token = `${randomUUID()}-${randomBytes(24).toString("base64url")}`
  }

  const validation = validateGeneratedToken(token, marker)
  if (!validation.ok) {
    throw new Error(`[precondition] generated token failed validation: ${validation.message}`)
  }
  return token
}

// ---------------------------------------------------------------------------
// Membership helpers.

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

function formatTimestamp(value: Date): string {
  return value.toISOString()
}

function parseTimestampValue(
  value: unknown,
  columnName: string,
  dbTimezone: GeneratedTimestampMarker["dbTimezone"] = "local",
): Date {
  if (value instanceof Date) {
    if (dbTimezone === "local") return value
    return new Date(
      Date.UTC(
        value.getFullYear(),
        value.getMonth(),
        value.getDate(),
        value.getHours(),
        value.getMinutes(),
        value.getSeconds(),
        value.getMilliseconds(),
      ),
    )
  }

  if (typeof value === "string") {
    const normalized = value.includes(" ") ? value.replace(" ", "T") : value
    const hasTimezone = /(?:Z|[+-]\d{2}:?\d{2})$/.test(normalized)
    const parsed = new Date(hasTimezone || dbTimezone === "local" ? normalized : `${normalized}Z`)
    if (!Number.isNaN(parsed.getTime())) return parsed
  }

  throw new Error(`timestamp column "${columnName}" must be a parseable string or Date`)
}

function timestampMembership(
  marker: GeneratedTimestampMarker,
  actual: unknown,
  ctx: MembershipCtx,
): string | undefined {
  // A missing window is a configuration error, not a state difference.
  if (!ctx.testWindow) {
    throw new Error(
      `[seam] ${ctx.path}: rule.timestamp() needs a test window; pass options.testWindow to verifyManifest`,
    )
  }
  if (actual === null || actual === undefined) {
    return `expected timestamp during test window, got ${formatValue(actual)}`
  }

  let actualTime: Date
  try {
    actualTime = parseTimestampValue(actual, ctx.path, marker.dbTimezone)
  } catch (error) {
    return error instanceof Error ? error.message : String(error)
  }

  const leewayMs = marker.leewayMs ?? 0
  const offsetMs = marker.offsetMs ?? 0
  const windowStart = new Date(ctx.testWindow.startedAt.getTime() + offsetMs - leewayMs)
  const windowEnd = new Date(ctx.testWindow.endedAt.getTime() + offsetMs + leewayMs)

  if (actualTime < windowStart || actualTime > windowEnd) {
    return `expected timestamp between ${formatTimestamp(windowStart)} and ${formatTimestamp(windowEnd)}, got ${formatValue(actual)}`
  }

  return undefined
}

function tokenMembership(marker: GeneratedTokenMarker, actual: unknown): string | undefined {
  if (typeof actual !== "string" || actual.length === 0) {
    return `expected generated token string, got ${formatValue(actual)}`
  }
  const validation = validateGeneratedToken(actual, marker)
  if (!validation.ok) return validation.message ?? "generated token validation failed"
  return undefined
}

function integerMembership(marker: GeneratedIntegerMarker, actual: unknown): string | undefined {
  const value = typeof actual === "string" && actual.trim() !== "" ? Number(actual) : actual
  if (typeof value !== "number" || !Number.isSafeInteger(value)) {
    return `expected generated integer, got ${formatValue(actual)}`
  }

  const min = marker.options?.min
  const max = marker.options?.max
  if (min !== undefined && value < min) return `integer ${value} < min ${min}`
  if (max !== undefined && value > max) return `integer ${value} > max ${max}`
  return undefined
}

function emailMembership(marker: GeneratedEmailMarker, actual: unknown): string | undefined {
  if (typeof actual !== "string") {
    return `expected generated email string, got ${formatValue(actual)}`
  }
  const re = new RegExp(`^${escapeRegExp(marker.prefix)}[a-z0-9]+@${escapeRegExp(marker.domain)}$`)
  if (!re.test(actual)) {
    return `expected generated email matching ${marker.prefix}*@${marker.domain}, got ${formatValue(actual)}`
  }
  return undefined
}

/**
 * Membership for a deterministic rule: equality with the re-sampled point.
 * Deterministic rules normally collapse before comparison, so this only runs
 * when a marker is compared directly (e.g. by a store-specific comparator).
 */
function pointMembership(expected: string | number, actual: unknown): string | undefined {
  if (actual === expected) return undefined
  return `expected ${formatValue(expected)}, got ${formatValue(actual)}`
}

// ---------------------------------------------------------------------------
// The registry. Total over ValueRuleKind: adding a marker kind without
// declaring its semantics here is a compile error.

export const valueRules: {
  [K in ValueRuleKind]: ValueRuleSemantics<Extract<ValueRuleMarker, { kind: K }>>
} = {
  generated_email: {
    samplePhase: "prepare",
    deterministic: false,
    sample(marker) {
      const rnd = Math.random().toString(36).slice(2, 10)
      return `${marker.prefix}${rnd}@${marker.domain}`
    },
    membership: (marker, actual) => emailMembership(marker, actual),
  },
  generated_date_offset: {
    samplePhase: "prepare",
    deterministic: true,
    sample: (marker) => dateOffsetDays(marker.days, marker.timezone),
    membership: (marker, actual) =>
      pointMembership(dateOffsetDays(marker.days, marker.timezone), actual),
  },
  generated_datetime_offset: {
    samplePhase: "prepare",
    deterministic: true,
    sample: (marker) => `${dateOffsetDays(marker.days)} ${marker.time}`,
    membership: (marker, actual) =>
      pointMembership(`${dateOffsetDays(marker.days)} ${marker.time}`, actual),
  },
  generated_token: {
    samplePhase: "insert",
    deterministic: false,
    sample: sampleToken,
    membership: (marker, actual) => tokenMembership(marker, actual),
  },
  generated_integer: {
    samplePhase: "prepare",
    deterministic: false,
    sample: sampleInteger,
    membership: (marker, actual) => integerMembership(marker, actual),
  },
  generated_timestamp: {
    samplePhase: "prepare",
    deterministic: false,
    sample: sampleTimestamp,
    membership: timestampMembership,
  },
}

const VALUE_RULE_KINDS = new Set<string>(Object.keys(valueRules))

export function isValueRuleMarker(value: unknown): value is ValueRuleMarker {
  return (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    isManifestMarker(value as ManifestMarker) &&
    VALUE_RULE_KINDS.has((value as ManifestMarker).kind)
  )
}

/** Run a value rule's membership test against an actual leaf value. */
export function valueRuleMembership(
  marker: ValueRuleMarker,
  actual: unknown,
  ctx: MembershipCtx,
): string | undefined {
  switch (marker.kind) {
    case "generated_email":
      return valueRules.generated_email.membership(marker, actual, ctx)
    case "generated_date_offset":
      return valueRules.generated_date_offset.membership(marker, actual, ctx)
    case "generated_datetime_offset":
      return valueRules.generated_datetime_offset.membership(marker, actual, ctx)
    case "generated_token":
      return valueRules.generated_token.membership(marker, actual, ctx)
    case "generated_integer":
      return valueRules.generated_integer.membership(marker, actual, ctx)
    case "generated_timestamp":
      return valueRules.generated_timestamp.membership(marker, actual, ctx)
  }
}

/** Sample one point from a value rule's set. */
export function sampleValueRule(marker: ValueRuleMarker): string | number {
  switch (marker.kind) {
    case "generated_email":
      return valueRules.generated_email.sample(marker)
    case "generated_date_offset":
      return valueRules.generated_date_offset.sample(marker)
    case "generated_datetime_offset":
      return valueRules.generated_datetime_offset.sample(marker)
    case "generated_token":
      return valueRules.generated_token.sample(marker)
    case "generated_integer":
      return valueRules.generated_integer.sample(marker)
    case "generated_timestamp":
      return valueRules.generated_timestamp.sample(marker)
  }
}

export function valueRuleSamplePhase(marker: ValueRuleMarker): "prepare" | "insert" {
  return valueRules[marker.kind].samplePhase
}

export function isDeterministicValueRule(marker: ValueRuleMarker): boolean {
  return valueRules[marker.kind].deterministic
}
