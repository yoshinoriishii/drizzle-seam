/**
 * Declarative manifest model.
 *
 * Every cell in a manifest is a rule with two capabilities:
 * - setup: how a concrete value is sampled when the manifest creates
 *          precondition data.
 * - verification: how membership is evaluated when the manifest is used as
 *                 the expectation.
 *
 * A plain literal (string / number / boolean / null / object / array) is the
 * shorthand form of an implicit built-in rule: insert the value subject to the
 * Drizzle insert shape, and verify equality after select-shape normalization.
 * The exported builders (`rule.autoIncrement`, `email`, `dateOffset`,
 * `datetimeOffset`, `token`, `timestamp`, `ref`, `deferredRef`) produce explicit rule markers. They behave like custom
 * rules with a fixed `kind`.
 *
 * Verification is performed by a leaf-wise comparator (`compareCell` in
 * `./compare.ts`) that walks expected and actual together. At each leaf it
 * dispatches on the expected side: value-rule marker → its membership test,
 * everything else → normalize + equality. Object / array cells recurse, so
 * future leaf-level rules (e.g. `matches(...)`) can be embedded anywhere in
 * a column value.
 *
 * Identity model: every entry has a `manifest-local string key`. `ref()` and
 * `extendManifest().override()` look up rows by this key. The key has no
 * DB meaning — it's purely an identifier inside the manifest.
 */

import type { AnyMySqlTable } from "drizzle-orm/mysql-core"
import type { InferInsertModel, InferSelectModel, getTableName } from "drizzle-orm"
import type { Register } from "./index.js"

type RegisteredSchema = Register extends { schema: infer S } ? S : {}

/** Manifest-local database name (see `registerDatabase`). */
export type DatabaseName = string

export type AutoIncrementMarker = {
  readonly kind: "auto_increment"
}

export type GeneratedEmailMarker = {
  readonly kind: "generated_email"
  readonly prefix: string
  readonly domain: string
}

export type GeneratedDateOffsetMarker = {
  readonly kind: "generated_date_offset"
  readonly days: number
  readonly timezone?: "local" | "utc"
}

export type GeneratedDateTimeOffsetMarker = {
  readonly kind: "generated_datetime_offset"
  readonly days: number
  readonly time: string
}

export type GeneratedTokenMarker = {
  readonly kind: "generated_token"
  readonly options?: {
    generator?: "uuid"
    setupValue?: string
    minLength?: number
    maxLength?: number
    pattern?: string
  }
}

export type GeneratedIntegerMarker = {
  readonly kind: "generated_integer"
  readonly options?: {
    min?: number
    max?: number
  }
}

export type GeneratedTimestampMarker = {
  readonly kind: "generated_timestamp"
  /** Symmetric padding: subtract from window start and add to window end (see `./rules.ts`). */
  readonly leewayMs?: number
  /** Offset applied to the test window before leeway, for app-managed future/past timestamps. */
  readonly offsetMs?: number
  /**
   * Timezone used to interpret timezone-less DB datetime values.
   *
   * `local` matches the process-local DB/session wall clock.
   * `utc` is for app paths that persist JavaScript Date/Prisma DateTime values
   * as UTC wall-clock strings in MySQL DATETIME columns.
   */
  readonly dbTimezone?: "local" | "utc"
}

/**
 * Reference to another row's column inside the same manifest (or an ancestor
 * manifest merged in). `key` is the manifest-local identifier defined via
 * `.table(key, ...)`; `column` is the SQL column name of the target row's
 * table.
 */
export type RefMarker = {
  readonly kind: "ref"
  readonly key: string
  readonly column: string
}

/**
 * DB-only back-reference written after both entries have been inserted and
 * their generated IDs are known. The owner column must be nullable, and the
 * target entry must contain an immediate `ref` back to the owner entry.
 */
export type DeferredRefMarker = {
  readonly kind: "deferred_ref"
  readonly key: string
  readonly column: string
}

export type ObjectFromEntriesMarker = {
  readonly kind: "object_from_entries"
  readonly entries: ReadonlyArray<readonly [ManifestCell, ManifestCell]>
}

export type ManifestMarker =
  | AutoIncrementMarker
  | GeneratedEmailMarker
  | GeneratedDateOffsetMarker
  | GeneratedDateTimeOffsetMarker
  | GeneratedTokenMarker
  | GeneratedIntegerMarker
  | GeneratedTimestampMarker
  | RefMarker
  | DeferredRefMarker
  | ObjectFromEntriesMarker

export interface ManifestObject {
  [key: string]: ManifestCell
}

export type ManifestCell =
  | string
  | number
  | boolean
  | null
  | AutoIncrementMarker
  | GeneratedEmailMarker
  | GeneratedDateOffsetMarker
  | GeneratedDateTimeOffsetMarker
  | GeneratedTokenMarker
  | GeneratedIntegerMarker
  | GeneratedTimestampMarker
  | RefMarker
  | DeferredRefMarker
  | ObjectFromEntriesMarker
  | ManifestObject
  | ManifestCell[]

export type ManifestRow = Record<string, ManifestCell>

/** Authoring shape; optional nested keys support heterogeneous JSON arrays. */
export type ManifestInputCell =
  | Exclude<ManifestCell, ManifestObject | ManifestCell[]>
  | { [key: string]: ManifestInputCell | undefined }
  | ManifestInputCell[]

export type ManifestInputRow = Record<string, ManifestInputCell>

/**
 * One row to be inserted as part of a manifest.
 * `key` is manifest-local; `address` is the store-local location — the SQL
 * table name for the `db` store, a bucket / document path / mailbox for
 * other stores; `columns` is the row's column → cell map. `store` selects
 * the persistence backend — absent means the built-in MySQL store (see
 * `./stores/registry.ts`).
 */
export interface ManifestEntry {
  readonly key: string
  readonly store?: string
  readonly database?: DatabaseName
  readonly address: string
  readonly columns: ManifestRow
}

export type ManifestEntries = ReadonlyArray<ManifestEntry>

/** One column-set written by a single builder call (`.table` / `.override`). */
export interface ManifestLayerWrite {
  /** Manifest-local entry key the write targets. */
  readonly entry: string
  readonly columns: ReadonlyArray<string>
  readonly source: "table" | "override"
}

/**
 * One authored change-set: everything a single builder commit
 * (one `defineManifest(...)` callback, one `.state(name)` block, or one
 * `extendManifest(...)` callback without states) declared. Definitions carry
 * their full layer stack (schema-independent ancestry first, current delta last), so
 * "which state wrote this column" is answered by the structure itself — no
 * side-channel metadata.
 */
export interface ManifestLayer {
  /** Unique id of the builder commit that authored this layer. */
  readonly id: string
  readonly writes: ReadonlyArray<ManifestLayerWrite>
  /**
   * Commit position within a named-manifests builder chain (0 for the first
   * `.state(...)`). Recorded because the ECMAScript module namespace
   * sorts exports alphabetically, losing source declaration order.
   */
  readonly commitIndex?: number
}

export interface ManifestDefinition<
  Entries extends ReadonlyArray<AnyTypedManifestEntry> = ReadonlyArray<AnyTypedManifestEntry>,
> {
  /**
   * Name of the state this manifest describes: the `name` passed to
   * `defineManifest(name)` or `.state(name)`. Absent on anonymous definitions
   * (`defineManifest(m => ...)`, `extendManifest(parent, m => ...)` without
   * `.state()`).
   */
  readonly name?: string
  readonly entries: ReadonlyArray<ManifestEntry>
  /**
   * Authored change-sets, oldest first; the last layer is the definition's
   * own delta. Absent on hand-built definitions (fixtures in tests, JSON
   * payloads); every consumer treats that as a single anonymous layer.
   */
  readonly layers?: ReadonlyArray<ManifestLayer>
  /** Type-only carrier for builder state; not emitted at runtime. */
  readonly __entriesType?: Entries
}

/**
 * One expected row: the entry's manifest-local `key` plus its normalized
 * column values. The key is carried through normalization so consumers
 * (store verification, run logs, UIs) identify rows by name instead of by
 * array position — reordering entries in a manifest file does not change
 * what a row means.
 */
export interface ExpectedRow {
  readonly key: string
  readonly columns: Record<string, unknown>
}

/**
 * The normalized expectation: expected rows grouped per store address (SQL
 * table name, `<database>.<table>`, or `<store>:<address>`), produced by
 * partially evaluating an `ManifestDefinition` against observations from
 * setup or earlier verifications. Cells are literals (single-point
 * sets) except value-rule markers whose set did not collapse — those carry
 * their membership predicate to comparison (see `./rules.ts`).
 *
 * Pre-test rows live in `ManifestEntries` returned by `setupManifest`.
 * Use `normalizeExpectation()` to build this shape from a manifest.
 */
export type Expectation = Record<string, ExpectedRow[]>

type SchemaModule = RegisteredSchema

/**
 * Map of MySQL table name (as used by `getTableName(table)`) to the Drizzle
 * table object, derived from the schema registered on `Register`.
 */
export type TableByName = {
  [
    K in keyof SchemaModule as SchemaModule[K] extends AnyMySqlTable
      ? ReturnType<typeof getTableName<SchemaModule[K]>>
      : never
  ]: SchemaModule[K] extends AnyMySqlTable ? SchemaModule[K] : never
}

/**
 * Phantom-typed entry used by the chained builder. Runtime consumers use
 * `ManifestEntry`; builder signatures keep key/table/column relationships in
 * this lighter shape.
 */
/** Table names of the registered schema (never when none is registered). */
export type TableName = keyof TableByName & string

export interface TypedManifestEntry<
  TName extends string = TableName,
  Key extends string = string,
  Cols = unknown,
  Database extends DatabaseName = DatabaseName,
  SchemaTyped extends boolean = boolean,
> {
  readonly key: Key
  readonly store?: string
  readonly database?: Database
  readonly address: TName
  readonly columns: Cols
  /** Type-only flag: `.table()` uses generated schema; `.dbTable()`/resources use runtime validation. */
  readonly __schemaTyped?: SchemaTyped
}

export type AnyTypedManifestEntry = TypedManifestEntry<
  string,
  string,
  unknown,
  DatabaseName,
  boolean
>

type ManifestAtomicValue = string | number | boolean | bigint | Date | Uint8Array | null | undefined

declare const refValue: unique symbol

/**
 * `ref(...)` to a schema-typed column: a plain `RefMarker` at runtime that
 * also carries the referenced column's value type, so the receiving column
 * can reject an obvious mismatch (an integer column referencing a string
 * column). Refs whose source type is unknown stay plain `RefMarker`s and are
 * accepted anywhere.
 */
export type ValueTypedRef<V> = RefMarker & { readonly [refValue]?: V }

/** `deferredRef(...)` counterpart of {@link ValueTypedRef}. */
export type ValueTypedDeferredRef<V> = DeferredRefMarker & { readonly [refValue]?: V }

type Has<V, T> = [Extract<V, T>] extends [never] ? false : true

type StructuredValue<V> = Exclude<V, ManifestAtomicValue | ReadonlyArray<unknown>>

/**
 * Value kinds a column of type `V` accepts from a ref. Compared by kind, not
 * by exact type, so `int` ↔ `bigint`, datetime string ↔ `Date` modes and
 * `$type<1 | 2>()` narrowings stay compatible with their plain sources.
 */
type RefValueFor<V> =
  | (Has<V, number | bigint> extends true ? number | bigint : never)
  | (Has<V, string | Date> extends true ? string | Date : never)
  | (Has<V, boolean> extends true ? boolean : never)
  | (Has<V, Uint8Array> extends true ? Uint8Array : never)
  | ([StructuredValue<V>] extends [never] ? never : object)

type DateRuleMarker =
  | GeneratedDateOffsetMarker
  | GeneratedDateTimeOffsetMarker
  | GeneratedTimestampMarker

/**
 * Rule markers a column of persisted type `V` accepts. A value rule is
 * allowed only where its sampled value fits the column (no `rule.email()` in
 * an integer column); refs carry their source type (see `ValueTypedRef`).
 * Columns of unknown type (untyped JSON) accept every marker.
 */
export type MarkerFor<V> = unknown extends V
  ? ManifestMarker
  : | ValueTypedRef<RefValueFor<V>>
    | ValueTypedDeferredRef<RefValueFor<V>>
    | (Has<V, number | bigint> extends true ? AutoIncrementMarker | GeneratedIntegerMarker : never)
    | (Has<V, string> extends true
        ? GeneratedEmailMarker | GeneratedTokenMarker | DateRuleMarker
        : never)
    | (Has<V, Date> extends true ? DateRuleMarker : never)
    | ([StructuredValue<V>] extends [never] ? never : ObjectFromEntriesMarker)

/**
 * A persisted value with manifest markers allowed at any leaf.
 *
 * JSON columns frequently contain refs and timestamp expectations below the
 * column root. Keeping this recursive prevents valid nested manifests from
 * escaping the type system with `as never`.
 */
export type DeepCellable<V> =
  | MarkerFor<V>
  | (V extends ManifestAtomicValue
      ? V
      : V extends ReadonlyArray<infer Item>
        ? DeepCellable<Item>[]
        : V extends object
          ? { [K in keyof V]: DeepCellable<V[K]> }
          : V)

/** Persisted (select-shape) value type of SQL column `Col` of table `T`. */
export type ColumnValue<T extends AnyMySqlTable, Col> = Col extends keyof SqlSelect<T>
  ? SqlSelect<T>[Col]
  : unknown

/** Backwards-compatible name for a marker-aware persisted value. */
export type Cellable<V> = DeepCellable<V>

/**
 * Snake_case-keyed insert model for a Drizzle table. Drizzle's `$inferInsert`
 * uses JS property names (camelCase); we use the SQL column names because
 * manifest files (and the runtime engine) work with SQL column names.
 */
type SqlInsert<T extends AnyMySqlTable> = InferInsertModel<T, { dbColumnNames: true }>
type SqlSelect<T extends AnyMySqlTable> = InferSelectModel<T, { dbColumnNames: true }>

type PersistedColumnInput<
  T extends AnyMySqlTable,
  K extends keyof SqlSelect<T>,
> = K extends keyof SqlInsert<T> ? SqlInsert<T>[K] : SqlSelect<T>[K]

/**
 * Per-table row input shape used at builder authoring time. Columns map to
 * the table's persisted model keyed by SQL column names; every column is
 * optional and may be replaced by a built-in rule marker
 * (`rule.autoIncrement()`, `ref(...)`, `rule.email(...)`, `rule.dateOffset(...)`,
 * `rule.datetimeOffset(...)`, `rule.token(...)`, `rule.timestamp(...)`).
 */
export type RowInput<T extends AnyMySqlTable> = {
  [K in keyof SqlSelect<T>]?: DeepCellable<PersistedColumnInput<T, K>>
}

/**
 * Reject unknown column names for a given table at the type level. Any extra
 * key collapses to `never`, making the literal value at that key unassignable.
 */
export type StrictRow<T extends AnyMySqlTable, R> = {
  [Col in keyof R]: Col extends keyof RowInput<T> ? R[Col] : never
}

export function isManifestMarker(value: unknown): value is ManifestMarker {
  if (value === null || typeof value !== "object") return false
  if (Array.isArray(value)) return false
  const k = (value as { kind?: string }).kind
  return (
    k === "auto_increment" ||
    k === "generated_email" ||
    k === "generated_date_offset" ||
    k === "generated_datetime_offset" ||
    k === "generated_token" ||
    k === "generated_integer" ||
    k === "generated_timestamp" ||
    k === "ref" ||
    k === "deferred_ref" ||
    k === "object_from_entries"
  )
}
