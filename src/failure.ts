/**
 * Structured verification failures.
 *
 * Every mismatch found while verifying a manifest against live state is a
 * `VerificationFailure`: the cell path, a human-readable message, a `kind` that
 * classifies the failure (so consumers can react per class instead of
 * re-parsing messages), an optional `hint` with the likely fix, and the
 * expected/actual leaf values for renderers that want to show a diff.
 * `formatFailure` produces the historical `"path: message"` string used in
 * run logs and thrown errors, with the hint appended when present.
 */

export type VerificationFailureKind =
  /** A located row's cell failed its membership/equality test. */
  | "cell_mismatch"
  /** A row (or store resource / message) that should exist was not found. */
  | "row_missing"
  /** More live rows matched than the contract allows. */
  | "row_duplicate"
  /** A relation scope holds a different number of rows than declared. */
  | "scope_count"
  /** Scope rows exist in the right number but cannot be paired one-to-one. */
  | "scope_unpairable"
  /** A ref()/marker did not resolve to an observed value. */
  | "unresolved"
  /** An identity was needed but stayed ambiguous (indistinguishable rows). */
  | "ambiguous_identity"
  /** The entry's live row cannot be located (no PK, no scope columns). */
  | "unlocatable"
  /** Table/schema metadata was unavailable. */
  | "schema"
  /** Store-specific failure (transport, contract violations). */
  | "store"

export interface VerificationFailure {
  /** Dotted/bracketed cell path, e.g. `articles[draft].images[0].caption`. */
  readonly path: string
  /** Human-readable description of the mismatch (without the path prefix). */
  readonly message: string
  /** Failure class; consumers should branch on this, not on message text. */
  readonly kind?: VerificationFailureKind
  /** Likely fix, when the engine can tell (regime violations mostly). */
  readonly hint?: string
  /** Expected leaf value / rule description, when the failure is a leaf mismatch. */
  readonly expected?: unknown
  /** Actual leaf value — or, for scope failures, the full unmatched rows. */
  readonly actual?: unknown
}

export function fail(
  path: string,
  message: string,
  detail?: { kind?: VerificationFailureKind; hint?: string; expected?: unknown; actual?: unknown },
): VerificationFailure {
  return {
    path,
    message,
    ...(detail?.kind !== undefined ? { kind: detail.kind } : {}),
    ...(detail?.hint !== undefined ? { hint: detail.hint } : {}),
    ...(detail && "expected" in detail ? { expected: detail.expected } : {}),
    ...(detail && "actual" in detail ? { actual: detail.actual } : {}),
  }
}

export function formatFailure(failure: VerificationFailure): string {
  const base = `${failure.path}: ${failure.message}`
  return failure.hint ? `${base} — hint: ${failure.hint}` : base
}

export function formatFailures(failures: ReadonlyArray<VerificationFailure>): string {
  return failures.map(formatFailure).join("\n")
}

/** JSON-ish rendering of a leaf value for failure messages. */
export function formatValue(value: unknown): string {
  return value === undefined ? "undefined" : JSON.stringify(value)
}
