/**
 * Type-state chained builders for `defineManifest(name?, m => ...)` and
 * `extendManifest(parent, m => ...)`. The callback receives a builder and
 * returns the chain; the enclosing call finalizes it, so the chain itself has
 * no terminal method.
 *
 * Each `.table()` call extends the builder's `Entries` tuple type with the
 * new `(key, table, columns)` triple. The next callback's `ref` accessor is
 * typed against the accumulated keys so that:
 *   - duplicate keys are a compile error,
 *   - `ref("typo_key", ...)` is a compile error,
 *   - `ref(validKey, "typo_col")` is a compile error,
 *   - forward references (refs to keys defined later in the chain) are also
 *     a compile error.
 *
 * `extendManifest(parent, ...)` carries `Parent` entries as the initial type
 * state, and `.override(key, ...)` only accepts keys that exist in `Parent`.
 * `.table()` is Drizzle-schema typed; `.dbTable()` and `.resource()` preserve
 * key/ref typing but deliberately defer column validation to their runtime
 * store, for databases without a registered schema and schema lag.
 *
 * `.state(name, delta?)` switches the chain into named-manifests mode: each
 * `.state(name)` layers its delta on the previous state and commits the
 * cumulative result under `name` (starting a fresh accumulator for the next
 * named manifest). The callback's end commits the last state, and
 * `extendManifest` returns a record `{ [name]: ManifestDefinition<cumulative> }`.
 * Changes before the first `.state()` go into the shared baseline. The cumulative def for a given
 * name includes all `.override()` and `.table()` calls made for that name,
 * plus everything from previously-committed named manifests.
 */

import type {
  AnyTypedManifestEntry,
  ManifestCell,
  ManifestLayerWrite,
  DatabaseName,
  ManifestDefinition,
  ManifestEntry,
  ManifestInputRow,
  ManifestRow,
  GeneratedDateTimeOffsetMarker,
  AutoIncrementMarker,
  GeneratedDateOffsetMarker,
  GeneratedEmailMarker,
  GeneratedIntegerMarker,
  ObjectFromEntriesMarker,
  GeneratedTimestampMarker,
  GeneratedTokenMarker,
  RefMarker,
  DeferredRefMarker,
  RowInput,
  StrictRow,
  TableByName,
  TableName,
  TypedManifestEntry,
  ColumnValue,
  ValueTypedDeferredRef,
  ValueTypedRef,
} from "./types.js"
import { mergeManifestDefinitions, validateManifestEntries } from "./merge.js"
import { newLayerId, withCommitIndexOnTop } from "./layers.js"

type TokenOptions = NonNullable<GeneratedTokenMarker["options"]>
type IntegerOptions = NonNullable<GeneratedIntegerMarker["options"]>

// -------------------------- built-in rule markers -------------------------
// Each function returns an `ManifestMarker` that pairs an explicit sampling
// rule (used when the manifest is materialized for setup) with an explicit
// membership rule (used when verifying actual persisted state). Plain literal
// cells behave as implicit rules whose setup / verification behavior is derived from
// the Drizzle insert / select shapes of the column.

function autoIncrement(): AutoIncrementMarker {
  return { kind: "auto_increment" }
}

function email(prefix: string, domain: string): GeneratedEmailMarker {
  return { kind: "generated_email", prefix, domain }
}

function dateOffset(
  days: number,
  options?: { timezone?: "local" | "utc" },
): GeneratedDateOffsetMarker {
  return { kind: "generated_date_offset", days, timezone: options?.timezone }
}

function datetimeOffset(days: number, time = "00:00:00"): GeneratedDateTimeOffsetMarker {
  return { kind: "generated_datetime_offset", days, time }
}

function token(options?: TokenOptions): GeneratedTokenMarker {
  return { kind: "generated_token", options }
}

function uuid(): GeneratedTokenMarker {
  return {
    kind: "generated_token",
    options: {
      generator: "uuid",
      minLength: 36,
      maxLength: 36,
      pattern: "^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$",
    },
  }
}

function integer(options?: IntegerOptions): GeneratedIntegerMarker {
  return { kind: "generated_integer", options }
}

function timestamp(options?: {
  leewayMs?: number
  offsetMs?: number
  dbTimezone?: "local" | "utc"
}): GeneratedTimestampMarker {
  return {
    kind: "generated_timestamp",
    leewayMs: options?.leewayMs,
    offsetMs: options?.offsetMs,
    dbTimezone: options?.dbTimezone,
  }
}

function objectFromEntries(
  entries: ReadonlyArray<readonly [ManifestCell, ManifestCell]>,
): ObjectFromEntriesMarker {
  return { kind: "object_from_entries", entries }
}

/**
 * Built-in value rules, namespaced so they do not collide with Drizzle column
 * builders (`timestamp`, `integer`, ...) imported in the same file.
 */
export const rule = {
  autoIncrement,
  email,
  dateOffset,
  datetimeOffset,
  token,
  uuid,
  integer,
  timestamp,
  objectFromEntries,
} as const

// ----------------------- typed entry / builder shapes ---------------------

export type TypedEntry<
  TName extends string = TableName,
  Key extends string = string,
  Cols = unknown,
  Database extends DatabaseName = DatabaseName,
  SchemaTyped extends boolean = true,
> = TypedManifestEntry<TName, Key, Cols, Database, SchemaTyped>

type RuntimeValidatedEntry<
  TName extends string,
  Key extends string,
  Cols,
  Database extends DatabaseName = DatabaseName,
> = TypedEntry<TName, Key, Cols, Database, false>

type AnyTypedEntry = AnyTypedManifestEntry

type EntriesByKey<E extends ReadonlyArray<AnyTypedEntry>> = {
  [K in E[number]["key"]]: Extract<E[number], { key: K }>
}

type DeclaredColumns<Cols> = Cols extends object ? keyof Cols & string : string

/** Column names available to refs for one typed manifest entry. */
export type ManifestColumnsOfKey<
  E extends ReadonlyArray<AnyTypedEntry>,
  K extends string,
> = string extends E[number]["key"]
  ? string
  : K extends keyof EntriesByKey<E>
    ? EntriesByKey<E>[K] extends TypedEntry<
        infer T,
        K,
        infer Cols,
        infer _Database,
        infer SchemaTyped
      >
      ? SchemaTyped extends true
        ? T extends TableName
          ? keyof RowInput<TableByName[T]> & string
          : DeclaredColumns<Cols>
        : string
      : never
    : never

/**
 * Value type of `column` on entry `K`: the schema's select type for
 * `.table()` entries, `unknown` for runtime-validated ones.
 */
type ManifestColumnValueOf<
  E extends ReadonlyArray<AnyTypedEntry>,
  K extends string,
  Col extends string,
> = string extends E[number]["key"]
  ? unknown
  : K extends keyof EntriesByKey<E>
    ? EntriesByKey<E>[K] extends TypedEntry<infer T, K, unknown, DatabaseName, infer SchemaTyped>
      ? SchemaTyped extends true
        ? T extends TableName
          ? ColumnValue<TableByName[T], Col>
          : unknown
        : unknown
      : unknown
    : unknown

type IsSingle<T> = [T] extends [never]
  ? false
  : (T extends unknown ? (x: T) => void : never) extends (x: infer I) => void
    ? [T] extends [I]
      ? true
      : false
    : false

/** Only a single, valid column name carries a value type; anything else stays a plain ref. */
type RefValueOf<E extends ReadonlyArray<AnyTypedEntry>, K extends string, Col extends string> =
  IsSingle<Col> extends true ? ManifestColumnValueOf<E, K, Col> : unknown

type RefTo<V> = unknown extends V ? RefMarker : ValueTypedRef<NonNullable<V>>
type DeferredRefTo<V> = unknown extends V
  ? DeferredRefMarker
  : ValueTypedDeferredRef<NonNullable<V>>

/**
 * `ref(key, column)` typed against accumulated entries. Both args are
 * validated against `E`: `key` must exist as a previously-declared entry key,
 * and `column` must be a column of that key's table. A ref to a `.table()`
 * column carries that column's value type, so a schema-typed receiving
 * column rejects a mismatched source.
 */
export type TypedRef<E extends ReadonlyArray<AnyTypedEntry>> = <
  K extends E[number]["key"] & string,
  Col extends ManifestColumnsOfKey<E, K>,
>(
  key: K,
  column: Col,
) => RefTo<RefValueOf<E, K, Col>>

export type TypedDeferredRef<E extends ReadonlyArray<AnyTypedEntry>> = <
  K extends E[number]["key"] & string,
  Col extends ManifestColumnsOfKey<E, K>,
>(
  key: K,
  column: Col,
) => DeferredRefTo<RefValueOf<E, K, Col>>

type RefContext<E extends ReadonlyArray<AnyTypedEntry>> = {
  ref: TypedRef<E>
  deferredRef: TypedDeferredRef<E>
}

export type ColumnsBuilderFn<
  E extends ReadonlyArray<AnyTypedEntry>,
  T extends TableName,
  C extends ManifestInputRow,
> = (ctx: RefContext<E>) => C & RowInput<TableByName[T]> & StrictRow<TableByName[T], C>

/**
 * If `K` already exists in `Entries[number]["key"]`, collapse to `never` so
 * the call site is rejected at compile time.
 */
type FreshKey<
  Entries extends ReadonlyArray<AnyTypedEntry>,
  K extends string,
> = string extends Entries[number]["key"] ? K : K extends Entries[number]["key"] ? never : K

// --------------------------- ref runtime helper ---------------------------

function makeRefContext<E extends ReadonlyArray<AnyTypedEntry>>(): RefContext<E> {
  return {
    ref: ((key: string, column: string): RefMarker => ({
      kind: "ref",
      key,
      column,
    })) as TypedRef<E>,
    deferredRef: ((key: string, column: string): DeferredRefMarker => ({
      kind: "deferred_ref",
      key,
      column,
    })) as TypedDeferredRef<E>,
  }
}

type ColumnsArg<
  E extends ReadonlyArray<AnyTypedEntry>,
  T extends TableName,
  C extends ManifestInputRow,
> = (C & RowInput<TableByName[T]> & StrictRow<TableByName[T], C>) | ColumnsBuilderFn<E, T, C>

type UntypedColumnsArg<E extends ReadonlyArray<AnyTypedEntry>, C extends ManifestInputRow> =
  | C
  | ((ctx: RefContext<E>) => C)

/**
 * Self-contained per-manifest override map for `.state(name, delta)`:
 * entry key → partial columns (or a `ref`-receiving callback). Equivalent to
 * a run of `.override(key, columns)` calls after `.state(name)`, but the
 * commit boundary is visible in the call's own argument list instead of in
 * the position of the NEXT `.state(...)` call.
 */
export type ManifestDelta<E extends ReadonlyArray<AnyTypedEntry>> = {
  [K in E[number]["key"] & string]?:
    | PartialColumnsOf<E, K>
    | ((ctx: RefContext<E>) => PartialColumnsOf<E, K>)
}

function materializeColumns<E extends ReadonlyArray<AnyTypedEntry>>(
  columnsOrBuilder: ManifestInputRow | ((ctx: RefContext<E>) => ManifestInputRow),
): ManifestRow {
  const columns =
    typeof columnsOrBuilder === "function"
      ? columnsOrBuilder(makeRefContext<E>())
      : columnsOrBuilder
  return { ...columns } as ManifestRow
}

// --------------------------- callback finalization ------------------------

/**
 * Type-only key carrying what a builder finalizes into. Builders never hold
 * the property at runtime: `defineManifest` / `extendManifest` read the
 * result type from it and finalize through `finalizers`, so user code has no
 * `.done()` to call (or forget).
 */
declare const builtManifest: unique symbol

type BuildsInto<Out> = { readonly [builtManifest]?: Out }

/** What a builder returned from a definition callback finalizes into. */
type BuiltBy<B> = B extends BuildsInto<infer Out> ? Out : never

const finalizers = new WeakMap<object, () => unknown>()

function withFinalizer<B extends object>(builder: B, finalize: () => unknown): B {
  finalizers.set(builder, finalize)
  return builder
}

function finalizeBuilder(builder: unknown, fn: string): unknown {
  const finalize =
    typeof builder === "object" && builder !== null ? finalizers.get(builder) : undefined
  if (!finalize) {
    throw new Error(
      `[seam] ${fn}(...) callback must return the builder it was given (or one chained from it)`,
    )
  }
  return finalize()
}

// --------------------------- ManifestBuilder ------------------------------

export type ManifestBuilder<Entries extends ReadonlyArray<AnyTypedEntry>> = {
  table<K extends string, T extends TableName, const C extends ManifestInputRow>(
    key: FreshKey<Entries, K>,
    table: T,
    columns: ColumnsArg<Entries, T, C>,
  ): ManifestBuilder<readonly [...Entries, TypedEntry<T, K, C>]>
  dbTable<
    K extends string,
    Database extends DatabaseName,
    T extends string,
    const C extends ManifestInputRow,
  >(
    key: FreshKey<Entries, K>,
    database: Database,
    table: T,
    columns: UntypedColumnsArg<Entries, C>,
  ): ManifestBuilder<readonly [...Entries, RuntimeValidatedEntry<T, K, C, Database>]>
  /**
   * Declare an entry persisted by a custom store adapter (registered via
   * `registerStore`). `address` is the store-local location (the
   * `db` analog of a table name); cells follow the same grammar as DB rows,
   * including `ref(...)` to and from DB entries.
   */
  resource<K extends string, T extends string, const C extends ManifestInputRow>(
    key: FreshKey<Entries, K>,
    store: string,
    address: T,
    columns: UntypedColumnsArg<Entries, C>,
  ): ManifestBuilder<readonly [...Entries, RuntimeValidatedEntry<T, K, C>]>
} & BuildsInto<ManifestDefinition<Entries>>

function createManifestBuilder<Entries extends ReadonlyArray<AnyTypedEntry>>(
  entries: ManifestEntry[],
  ownWrites: ManifestLayerWrite[],
  localBuildId: string,
  name: string | undefined,
): ManifestBuilder<Entries> {
  const table: ManifestBuilder<Entries>["table"] = <
    K extends string,
    T extends TableName,
    const C extends ManifestInputRow,
  >(
    key: FreshKey<Entries, K>,
    tableName: T,
    columnsOrBuilder: ColumnsArg<Entries, T, C>,
  ): ManifestBuilder<readonly [...Entries, TypedEntry<T, K, C>]> => {
    const columns = materializeColumns<Entries>(
      columnsOrBuilder as ManifestInputRow | ((ctx: RefContext<Entries>) => ManifestInputRow),
    )
    const nextWrites: ManifestLayerWrite[] = [
      ...ownWrites,
      { entry: String(key), columns: Object.keys(columns), source: "table" },
    ]
    return createManifestBuilder(
      [...entries, { key: String(key), address: tableName, columns }],
      nextWrites,
      localBuildId,
      name,
    ) as ManifestBuilder<readonly [...Entries, TypedEntry<T, K, C>]>
  }
  const dbTable: ManifestBuilder<Entries>["dbTable"] = <
    K extends string,
    Database extends DatabaseName,
    T extends string,
    const C extends ManifestInputRow,
  >(
    key: FreshKey<Entries, K>,
    database: Database,
    tableName: T,
    columnsOrBuilder: UntypedColumnsArg<Entries, C>,
  ): ManifestBuilder<readonly [...Entries, RuntimeValidatedEntry<T, K, C, Database>]> => {
    const columns = materializeColumns<Entries>(
      columnsOrBuilder as ManifestInputRow | ((ctx: RefContext<Entries>) => ManifestInputRow),
    )
    const nextWrites: ManifestLayerWrite[] = [
      ...ownWrites,
      { entry: String(key), columns: Object.keys(columns), source: "table" },
    ]
    return createManifestBuilder(
      [...entries, { key: String(key), database, address: tableName, columns }],
      nextWrites,
      localBuildId,
      name,
    ) as ManifestBuilder<readonly [...Entries, RuntimeValidatedEntry<T, K, C, Database>]>
  }
  const resource: ManifestBuilder<Entries>["resource"] = <
    K extends string,
    T extends string,
    const C extends ManifestInputRow,
  >(
    key: FreshKey<Entries, K>,
    store: string,
    address: T,
    columnsOrBuilder: UntypedColumnsArg<Entries, C>,
  ): ManifestBuilder<readonly [...Entries, RuntimeValidatedEntry<T, K, C>]> => {
    const columns = materializeColumns<Entries>(
      columnsOrBuilder as ManifestInputRow | ((ctx: RefContext<Entries>) => ManifestInputRow),
    )
    const nextWrites: ManifestLayerWrite[] = [
      ...ownWrites,
      { entry: String(key), columns: Object.keys(columns), source: "table" },
    ]
    return createManifestBuilder(
      [...entries, { key: String(key), store, address, columns }],
      nextWrites,
      localBuildId,
      name,
    ) as ManifestBuilder<readonly [...Entries, RuntimeValidatedEntry<T, K, C>]>
  }
  const done = (): ManifestDefinition<Entries> => {
    const definition = {
      ...(name === undefined ? {} : { name }),
      entries,
      layers: [{ id: localBuildId, writes: ownWrites }],
    } as ManifestDefinition<Entries>
    validateManifestEntries(definition)
    return definition
  }
  return withFinalizer<ManifestBuilder<Entries>>({ table, dbTable, resource }, done)
}

/**
 * Define a root manifest. `build` receives an empty builder and returns the
 * chain, which is finalized into a `ManifestDefinition`. `name` optionally
 * names the state it describes (`defineManifest("draft", m => ...)` yields
 * `definition.name === "draft"`); omit it for an anonymous base shared by
 * several flows. Extending a definition never inherits its name — only
 * `.state(name)` names derived states.
 */
export function defineManifest<B extends BuildsInto<ManifestDefinition>>(
  name: string,
  build: (m: ManifestBuilder<readonly []>) => B,
): BuiltBy<B>
export function defineManifest<B extends BuildsInto<ManifestDefinition>>(
  build: (m: ManifestBuilder<readonly []>) => B,
): BuiltBy<B>
export function defineManifest(
  nameOrBuild: string | ((m: ManifestBuilder<readonly []>) => unknown),
  maybeBuild?: (m: ManifestBuilder<readonly []>) => unknown,
): unknown {
  const [name, build] =
    typeof nameOrBuild === "string" ? [nameOrBuild, maybeBuild] : [undefined, nameOrBuild]
  if (typeof build !== "function") {
    throw new Error("[seam] defineManifest(...) requires a builder callback")
  }
  return finalizeBuilder(
    build(createManifestBuilder<readonly []>([], [], newLayerId(), name)),
    "defineManifest",
  )
}

// --------------------------- ManifestExtendBuilder ------------------------

type PartialDeclaredColumns<Cols> = Cols extends object
  ? { [K in keyof Cols]?: ManifestCell }
  : Partial<ManifestInputRow>

type PartialColumnsOf<
  E extends ReadonlyArray<AnyTypedEntry>,
  K extends string,
> = string extends E[number]["key"]
  ? Partial<ManifestInputRow>
  : K extends keyof EntriesByKey<E>
    ? EntriesByKey<E>[K] extends TypedEntry<
        infer T,
        K,
        infer Cols,
        infer _Database,
        infer SchemaTyped
      >
      ? SchemaTyped extends true
        ? T extends TableName
          ? Partial<RowInput<TableByName[T]>>
          : PartialDeclaredColumns<Cols>
        : Partial<ManifestInputRow>
      : never
    : never

type TableOfKey<
  E extends ReadonlyArray<AnyTypedEntry>,
  K extends string,
> = K extends keyof EntriesByKey<E>
  ? EntriesByKey<E>[K] extends TypedEntry<infer T, K, unknown, DatabaseName, infer SchemaTyped>
    ? SchemaTyped extends true
      ? T
      : never
    : never
  : never

type OverrideColumnsArg<
  Combined extends ReadonlyArray<AnyTypedEntry>,
  K extends string,
  C extends PartialColumnsOf<Combined, K>,
> = [TableOfKey<Combined, K>] extends [never]
  ? C | ((ctx: RefContext<Combined>) => C)
  : TableOfKey<Combined, K> extends keyof TableByName
    ? | (C & StrictRow<TableByName[TableOfKey<Combined, K>], C>)
      | ((ctx: RefContext<Combined>) => C & StrictRow<TableByName[TableOfKey<Combined, K>], C>)
    : C | ((ctx: RefContext<Combined>) => C)

export type ManifestExtendBuilder<
  Parent extends ReadonlyArray<AnyTypedEntry>,
  Added extends ReadonlyArray<AnyTypedEntry>,
> = {
  override<
    K extends Parent[number]["key"] & string,
    const C extends PartialColumnsOf<readonly [...Parent, ...Added], K>,
  >(
    key: K,
    columns: OverrideColumnsArg<readonly [...Parent, ...Added], K, C>,
  ): ManifestExtendBuilder<Parent, Added>
  table<K extends string, T extends TableName, const C extends ManifestInputRow>(
    key: FreshKey<readonly [...Parent, ...Added], K>,
    table: T,
    columns: ColumnsArg<readonly [...Parent, ...Added], T, C>,
  ): ManifestExtendBuilder<Parent, readonly [...Added, TypedEntry<T, K, C>]>
  dbTable<
    K extends string,
    Database extends DatabaseName,
    T extends string,
    const C extends ManifestInputRow,
  >(
    key: FreshKey<readonly [...Parent, ...Added], K>,
    database: Database,
    table: T,
    columns: UntypedColumnsArg<readonly [...Parent, ...Added], C>,
  ): ManifestExtendBuilder<Parent, readonly [...Added, RuntimeValidatedEntry<T, K, C, Database>]>
  /** Declare a custom-store entry; see {@link ManifestBuilder.resource}. */
  resource<K extends string, T extends string, const C extends ManifestInputRow>(
    key: FreshKey<readonly [...Parent, ...Added], K>,
    store: string,
    address: T,
    columns: UntypedColumnsArg<readonly [...Parent, ...Added], C>,
  ): ManifestExtendBuilder<Parent, readonly [...Added, RuntimeValidatedEntry<T, K, C>]>
  /**
   * Switch into named-manifests mode. Pending overrides / added tables (if
   * any) are folded into the baseline before the first named manifest starts.
   * The optional `delta` applies `.override(key, columns)` for every entry of
   * the map to the manifest being started, so a commit can be written as one
   * self-contained call: `.state("submitted", { form: { col: 1 } })`.
   */
  state<NextName extends string>(
    name: NextName,
    delta?: ManifestDelta<readonly [...Parent, ...Added]>,
  ): NamedManifestsBuilder<
    readonly [...Parent, ...Added],
    readonly [],
    Record<never, never>,
    NextName
  >
} & BuildsInto<ManifestDefinition<readonly [...Parent, ...Added]>>

function buildExtendedDefinition<
  Parent extends ReadonlyArray<AnyTypedEntry>,
  Added extends ReadonlyArray<AnyTypedEntry>,
>(
  parent: ManifestDefinition<Parent>,
  addedEntries: ManifestEntry[],
  overriddenColumnsByKey: Map<string, ManifestRow>,
  overriddenKeys: string[],
  ownWrites: ManifestLayerWrite[],
  localBuildId: string,
): ManifestDefinition<readonly [...Parent, ...Added]> {
  // Synthesize a child definition that reflects the override + added entries,
  // then merge it on top of the parent. This produces a single flat definition
  // whose consumers don't need to know that extension happened.
  const childEntries: ManifestEntry[] = []
  const parentKeys = new Set(parent.entries.map((e) => e.key))
  for (const added of addedEntries) {
    if (parentKeys.has(added.key)) {
      throw new Error(
        `[seam] table("${added.key}", ...): key already exists in parent; use override("${added.key}", ...) instead`,
      )
    }
  }
  for (const [key, columns] of overriddenColumnsByKey) {
    const parentEntry = parent.entries.find((e) => e.key === key)
    childEntries.push({
      key,
      store: parentEntry?.store,
      database: parentEntry?.database,
      address: parentEntry?.address ?? "",
      columns: { ...columns },
    })
  }
  for (const added of addedEntries) {
    childEntries.push({
      key: added.key,
      store: added.store,
      database: added.database,
      address: added.address,
      columns: { ...added.columns },
    })
  }
  const merged = mergeManifestDefinitions(parent, {
    entries: childEntries,
    layers: [{ id: localBuildId, writes: ownWrites }],
  })
  validateManifestEntries(merged, {
    isOverrideOf: parent,
    overriddenKeys,
  })
  return merged as ManifestDefinition<readonly [...Parent, ...Added]>
}

function createManifestExtendBuilder<
  Parent extends ReadonlyArray<AnyTypedEntry>,
  Added extends ReadonlyArray<AnyTypedEntry>,
>(
  parent: ManifestDefinition<Parent>,
  addedEntries: ManifestEntry[],
  overriddenColumnsByKey: Map<string, ManifestRow>,
  overriddenKeys: string[],
  ownWrites: ManifestLayerWrite[],
  localBuildId: string,
): ManifestExtendBuilder<Parent, Added> {
  const override: ManifestExtendBuilder<Parent, Added>["override"] = <
    K extends Parent[number]["key"] & string,
    const C extends PartialColumnsOf<readonly [...Parent, ...Added], K>,
  >(
    key: K,
    columnsOrBuilder: OverrideColumnsArg<readonly [...Parent, ...Added], K, C>,
  ): ManifestExtendBuilder<Parent, Added> => {
    const columns = materializeColumns<readonly [...Parent, ...Added]>(
      columnsOrBuilder as
        | ManifestInputRow
        | ((ctx: RefContext<readonly [...Parent, ...Added]>) => ManifestInputRow),
    )
    const next = new Map(overriddenColumnsByKey)
    const prev = next.get(key) ?? {}
    next.set(key, { ...prev, ...columns })
    const nextWrites: ManifestLayerWrite[] = [
      ...ownWrites,
      { entry: key, columns: Object.keys(columns), source: "override" },
    ]
    return createManifestExtendBuilder<Parent, Added>(
      parent,
      addedEntries,
      next,
      [...overriddenKeys, key],
      nextWrites,
      localBuildId,
    )
  }
  const table: ManifestExtendBuilder<Parent, Added>["table"] = <
    K extends string,
    T extends TableName,
    const C extends ManifestInputRow,
  >(
    key: FreshKey<readonly [...Parent, ...Added], K>,
    tableName: T,
    columnsOrBuilder: ColumnsArg<readonly [...Parent, ...Added], T, C>,
  ): ManifestExtendBuilder<Parent, readonly [...Added, TypedEntry<T, K, C>]> => {
    const columns = materializeColumns<readonly [...Parent, ...Added]>(
      columnsOrBuilder as
        | ManifestInputRow
        | ((ctx: RefContext<readonly [...Parent, ...Added]>) => ManifestInputRow),
    )
    const nextWrites: ManifestLayerWrite[] = [
      ...ownWrites,
      { entry: String(key), columns: Object.keys(columns), source: "table" },
    ]
    return createManifestExtendBuilder<Parent, readonly [...Added, TypedEntry<T, K, C>]>(
      parent,
      [...addedEntries, { key: String(key), address: tableName, columns }],
      overriddenColumnsByKey,
      overriddenKeys,
      nextWrites,
      localBuildId,
    )
  }
  const dbTable: ManifestExtendBuilder<Parent, Added>["dbTable"] = <
    K extends string,
    Database extends DatabaseName,
    T extends string,
    const C extends ManifestInputRow,
  >(
    key: FreshKey<readonly [...Parent, ...Added], K>,
    database: Database,
    tableName: T,
    columnsOrBuilder: UntypedColumnsArg<readonly [...Parent, ...Added], C>,
  ): ManifestExtendBuilder<
    Parent,
    readonly [...Added, RuntimeValidatedEntry<T, K, C, Database>]
  > => {
    const columns = materializeColumns<readonly [...Parent, ...Added]>(
      columnsOrBuilder as
        | ManifestInputRow
        | ((ctx: RefContext<readonly [...Parent, ...Added]>) => ManifestInputRow),
    )
    const nextWrites: ManifestLayerWrite[] = [
      ...ownWrites,
      { entry: String(key), columns: Object.keys(columns), source: "table" },
    ]
    return createManifestExtendBuilder<
      Parent,
      readonly [...Added, RuntimeValidatedEntry<T, K, C, Database>]
    >(
      parent,
      [...addedEntries, { key: String(key), database, address: tableName, columns }],
      overriddenColumnsByKey,
      overriddenKeys,
      nextWrites,
      localBuildId,
    )
  }
  const resource: ManifestExtendBuilder<Parent, Added>["resource"] = <
    K extends string,
    T extends string,
    const C extends ManifestInputRow,
  >(
    key: FreshKey<readonly [...Parent, ...Added], K>,
    store: string,
    address: T,
    columnsOrBuilder: UntypedColumnsArg<readonly [...Parent, ...Added], C>,
  ): ManifestExtendBuilder<Parent, readonly [...Added, RuntimeValidatedEntry<T, K, C>]> => {
    const columns = materializeColumns<readonly [...Parent, ...Added]>(
      columnsOrBuilder as
        | ManifestInputRow
        | ((ctx: RefContext<readonly [...Parent, ...Added]>) => ManifestInputRow),
    )
    const nextWrites: ManifestLayerWrite[] = [
      ...ownWrites,
      { entry: String(key), columns: Object.keys(columns), source: "table" },
    ]
    return createManifestExtendBuilder<Parent, readonly [...Added, RuntimeValidatedEntry<T, K, C>]>(
      parent,
      [...addedEntries, { key: String(key), store, address, columns }],
      overriddenColumnsByKey,
      overriddenKeys,
      nextWrites,
      localBuildId,
    )
  }
  const startState: ManifestExtendBuilder<Parent, Added>["state"] = <NextName extends string>(
    name: NextName,
    delta?: ManifestDelta<readonly [...Parent, ...Added]>,
  ) => {
    const baseline = buildExtendedDefinition<Parent, Added>(
      parent,
      addedEntries,
      overriddenColumnsByKey,
      overriddenKeys,
      ownWrites,
      localBuildId,
    )
    const next = createNamedManifestsBuilder<
      readonly [...Parent, ...Added],
      readonly [],
      Record<never, never>,
      NextName
    >({
      parent: baseline,
      addedEntries: [],
      overriddenColumnsByKey: new Map(),
      overriddenKeys: [],
      collected: {},
      manifestNames: new Set(),
      currentManifestName: name,
      ownWrites: [],
      localBuildId: newLayerId(),
      commitIndex: 0,
    })
    return applyManifestDelta(next, delta)
  }
  const done = (): ManifestDefinition<readonly [...Parent, ...Added]> => {
    return buildExtendedDefinition(
      parent,
      addedEntries,
      overriddenColumnsByKey,
      overriddenKeys,
      ownWrites,
      localBuildId,
    )
  }
  return withFinalizer<ManifestExtendBuilder<Parent, Added>>(
    { override, table, dbTable, resource, state: startState },
    done,
  )
}

/**
 * Fold an `.state(name, delta)` map into the freshly started named
 * manifest as a run of `.override(key, columns)` calls (preserving the map's
 * insertion order). Runtime-only sugar: the returned builder type is
 * unchanged because `override` returns the same builder type.
 */
function applyManifestDelta<
  Parent extends ReadonlyArray<AnyTypedEntry>,
  Added extends ReadonlyArray<AnyTypedEntry>,
  Collected extends Record<string, ManifestDefinition>,
  CurrentName extends string,
>(
  builder: NamedManifestsBuilder<Parent, Added, Collected, CurrentName>,
  delta: ManifestDelta<readonly [...Parent, ...Added]> | undefined,
): NamedManifestsBuilder<Parent, Added, Collected, CurrentName> {
  if (!delta) return builder
  let next = builder
  for (const [key, columns] of Object.entries(delta)) {
    if (columns === undefined) continue
    next = next.override(key as never, columns as never)
  }
  return next
}

/**
 * Derive from `parent`. Without `.state(...)` the callback's chain finalizes
 * into one `ManifestDefinition`; with `.state(name, ...)` it finalizes into a
 * record of named states (`{ [name]: ManifestDefinition }`), each inheriting
 * the previous one. The parent is never mutated and is not part of the record.
 */
export function extendManifest<
  const Parent extends ReadonlyArray<AnyTypedEntry>,
  B extends BuildsInto<unknown>,
>(
  parent: ManifestDefinition<Parent>,
  build: (m: ManifestExtendBuilder<Parent, readonly []>) => B,
): BuiltBy<B> {
  if (typeof build !== "function") {
    throw new Error("[seam] extendManifest(parent, ...) requires a builder callback")
  }
  const builder = createManifestExtendBuilder<Parent, readonly []>(
    parent,
    [],
    new Map<string, ManifestRow>(),
    [],
    [],
    newLayerId(),
  )
  return finalizeBuilder(build(builder), "extendManifest") as BuiltBy<B>
}

/** Extract the typed entry tuple carried by a Manifest definition. */
export type ManifestEntriesOf<Definition extends ManifestDefinition> =
  Definition extends ManifestDefinition<infer Entries> ? Entries : never

// --------------------------- NamedManifestsBuilder ------------------------

/**
 * Reject a state name already used in this chain at compile time. Names
 * only known as `string` (computed at runtime) pass here and are caught by
 * the runtime duplicate check instead.
 */
type FreshStateName<Name extends string, Used extends string> = string extends Name | Used
  ? Name
  : Name extends Used
    ? never
    : Name

/**
 * Builder produced by `.state(name)`. Each subsequent `.state(nextName)`
 * commits the current cumulative state under the *current* name into
 * `Collected` and starts a fresh accumulator for `nextName`. Finalization
 * (the end of the `extendManifest` callback) does the same final commit and
 * returns the resulting record.
 *
 * Type parameters:
 *   - `Parent`: cumulative entries from already-committed named manifests.
 *   - `Added` : entries added in the current named manifest (since commit).
 *   - `Collected`: record type of already-committed named manifests.
 *   - `CurrentName`: name of the current (uncommitted) named manifest.
 */
export type NamedManifestsBuilder<
  Parent extends ReadonlyArray<AnyTypedEntry>,
  Added extends ReadonlyArray<AnyTypedEntry>,
  Collected extends Record<string, ManifestDefinition>,
  CurrentName extends string,
> = {
  override<
    K extends (readonly [...Parent, ...Added])[number]["key"] & string,
    const C extends PartialColumnsOf<readonly [...Parent, ...Added], K>,
  >(
    key: K,
    columns: OverrideColumnsArg<readonly [...Parent, ...Added], K, C>,
  ): NamedManifestsBuilder<Parent, Added, Collected, CurrentName>
  table<K extends string, T extends TableName, const C extends ManifestInputRow>(
    key: FreshKey<readonly [...Parent, ...Added], K>,
    table: T,
    columns: ColumnsArg<readonly [...Parent, ...Added], T, C>,
  ): NamedManifestsBuilder<Parent, readonly [...Added, TypedEntry<T, K, C>], Collected, CurrentName>
  dbTable<
    K extends string,
    Database extends DatabaseName,
    T extends string,
    const C extends ManifestInputRow,
  >(
    key: FreshKey<readonly [...Parent, ...Added], K>,
    database: Database,
    table: T,
    columns: UntypedColumnsArg<readonly [...Parent, ...Added], C>,
  ): NamedManifestsBuilder<
    Parent,
    readonly [...Added, RuntimeValidatedEntry<T, K, C, Database>],
    Collected,
    CurrentName
  >
  /** Declare a custom-store entry; see {@link ManifestBuilder.resource}. */
  resource<K extends string, T extends string, const C extends ManifestInputRow>(
    key: FreshKey<readonly [...Parent, ...Added], K>,
    store: string,
    address: T,
    columns: UntypedColumnsArg<readonly [...Parent, ...Added], C>,
  ): NamedManifestsBuilder<
    Parent,
    readonly [...Added, RuntimeValidatedEntry<T, K, C>],
    Collected,
    CurrentName
  >
  /**
   * Commit the current named manifest and start `name`. The optional `delta`
   * applies `.override(key, columns)` per map entry to the NEW manifest, so
   * a state's expected change reads as one self-contained call.
   */
  state<NextName extends string>(
    name: FreshStateName<NextName, (keyof Collected & string) | CurrentName>,
    delta?: ManifestDelta<readonly [...Parent, ...Added]>,
  ): NamedManifestsBuilder<
    readonly [...Parent, ...Added],
    readonly [],
    Collected & {
      readonly [K in CurrentName]: ManifestDefinition<readonly [...Parent, ...Added]>
    },
    NextName
  >
} & BuildsInto<
  Collected & {
    readonly [K in CurrentName]: ManifestDefinition<readonly [...Parent, ...Added]>
  }
>

type NamedManifestsState<Parent extends ReadonlyArray<AnyTypedEntry>> = {
  parent: ManifestDefinition<Parent>
  addedEntries: ManifestEntry[]
  overriddenColumnsByKey: Map<string, ManifestRow>
  overriddenKeys: string[]
  collected: Record<string, ManifestDefinition>
  manifestNames: Set<string>
  currentManifestName: string
  ownWrites: ManifestLayerWrite[]
  localBuildId: string
  /** Position in the commit order: 0 for the first `.state(...)`, 1 next, ... */
  commitIndex: number
}

function commitCurrentNamedManifest<
  Parent extends ReadonlyArray<AnyTypedEntry>,
  Added extends ReadonlyArray<AnyTypedEntry>,
>(
  state: NamedManifestsState<Parent>,
): {
  parent: ManifestDefinition<readonly [...Parent, ...Added]>
  collected: Record<string, ManifestDefinition>
} {
  const merged = buildExtendedDefinition<Parent, Added>(
    state.parent,
    state.addedEntries,
    state.overriddenColumnsByKey,
    state.overriddenKeys,
    state.ownWrites,
    state.localBuildId,
  )
  // The named copy carries its commit position on its own (top) layer;
  // `merged` stays index-free so it can serve as parent for the next
  // committed named manifest. Layers are plain enumerable data, so the
  // spread carries them — no side-channel re-attachment.
  const named: ManifestDefinition = {
    ...merged,
    name: state.currentManifestName,
    layers: withCommitIndexOnTop(merged.layers ?? [], state.commitIndex),
  }
  return {
    parent: merged,
    collected: { ...state.collected, [state.currentManifestName]: named },
  }
}

function createNamedManifestsBuilder<
  Parent extends ReadonlyArray<AnyTypedEntry>,
  Added extends ReadonlyArray<AnyTypedEntry>,
  Collected extends Record<string, ManifestDefinition>,
  CurrentName extends string,
>(
  state: NamedManifestsState<Parent>,
): NamedManifestsBuilder<Parent, Added, Collected, CurrentName> {
  const override: NamedManifestsBuilder<Parent, Added, Collected, CurrentName>["override"] = (
    key,
    columnsOrBuilder,
  ) => {
    const columns = materializeColumns<readonly [...Parent, ...Added]>(
      columnsOrBuilder as
        | ManifestInputRow
        | ((ctx: RefContext<readonly [...Parent, ...Added]>) => ManifestInputRow),
    )
    const next = new Map(state.overriddenColumnsByKey)
    const prev = next.get(key) ?? {}
    next.set(key, { ...prev, ...columns })
    const nextWrites: ManifestLayerWrite[] = [
      ...state.ownWrites,
      { entry: key, columns: Object.keys(columns), source: "override" },
    ]
    return createNamedManifestsBuilder<Parent, Added, Collected, CurrentName>({
      ...state,
      overriddenColumnsByKey: next,
      overriddenKeys: [...state.overriddenKeys, key],
      ownWrites: nextWrites,
    })
  }

  const table: NamedManifestsBuilder<Parent, Added, Collected, CurrentName>["table"] = <
    K extends string,
    T extends TableName,
    const C extends ManifestInputRow,
  >(
    key: FreshKey<readonly [...Parent, ...Added], K>,
    tableName: T,
    columnsOrBuilder: ColumnsArg<readonly [...Parent, ...Added], T, C>,
  ): NamedManifestsBuilder<
    Parent,
    readonly [...Added, TypedEntry<T, K, C>],
    Collected,
    CurrentName
  > => {
    const columns = materializeColumns<readonly [...Parent, ...Added]>(
      columnsOrBuilder as
        | ManifestInputRow
        | ((ctx: RefContext<readonly [...Parent, ...Added]>) => ManifestInputRow),
    )
    const nextWrites: ManifestLayerWrite[] = [
      ...state.ownWrites,
      { entry: String(key), columns: Object.keys(columns), source: "table" },
    ]
    return createNamedManifestsBuilder<
      Parent,
      readonly [...Added, TypedEntry<T, K, C>],
      Collected,
      CurrentName
    >({
      ...state,
      addedEntries: [...state.addedEntries, { key: String(key), address: tableName, columns }],
      ownWrites: nextWrites,
    })
  }

  const dbTable: NamedManifestsBuilder<Parent, Added, Collected, CurrentName>["dbTable"] = <
    K extends string,
    Database extends DatabaseName,
    T extends string,
    const C extends ManifestInputRow,
  >(
    key: FreshKey<readonly [...Parent, ...Added], K>,
    database: Database,
    tableName: T,
    columnsOrBuilder: UntypedColumnsArg<readonly [...Parent, ...Added], C>,
  ): NamedManifestsBuilder<
    Parent,
    readonly [...Added, RuntimeValidatedEntry<T, K, C, Database>],
    Collected,
    CurrentName
  > => {
    const columns = materializeColumns<readonly [...Parent, ...Added]>(
      columnsOrBuilder as
        | ManifestInputRow
        | ((ctx: RefContext<readonly [...Parent, ...Added]>) => ManifestInputRow),
    )
    const nextWrites: ManifestLayerWrite[] = [
      ...state.ownWrites,
      { entry: String(key), columns: Object.keys(columns), source: "table" },
    ]
    return createNamedManifestsBuilder<
      Parent,
      readonly [...Added, RuntimeValidatedEntry<T, K, C, Database>],
      Collected,
      CurrentName
    >({
      ...state,
      addedEntries: [
        ...state.addedEntries,
        { key: String(key), database, address: tableName, columns },
      ],
      ownWrites: nextWrites,
    })
  }

  const resource: NamedManifestsBuilder<Parent, Added, Collected, CurrentName>["resource"] = <
    K extends string,
    T extends string,
    const C extends ManifestInputRow,
  >(
    key: FreshKey<readonly [...Parent, ...Added], K>,
    store: string,
    address: T,
    columnsOrBuilder: UntypedColumnsArg<readonly [...Parent, ...Added], C>,
  ): NamedManifestsBuilder<
    Parent,
    readonly [...Added, RuntimeValidatedEntry<T, K, C>],
    Collected,
    CurrentName
  > => {
    const columns = materializeColumns<readonly [...Parent, ...Added]>(
      columnsOrBuilder as
        | ManifestInputRow
        | ((ctx: RefContext<readonly [...Parent, ...Added]>) => ManifestInputRow),
    )
    const nextWrites: ManifestLayerWrite[] = [
      ...state.ownWrites,
      { entry: String(key), columns: Object.keys(columns), source: "table" },
    ]
    return createNamedManifestsBuilder<
      Parent,
      readonly [...Added, RuntimeValidatedEntry<T, K, C>],
      Collected,
      CurrentName
    >({
      ...state,
      addedEntries: [...state.addedEntries, { key: String(key), store, address, columns }],
      ownWrites: nextWrites,
    })
  }

  const startState: NamedManifestsBuilder<Parent, Added, Collected, CurrentName>["state"] = <
    NextName extends string,
  >(
    name: FreshStateName<NextName, (keyof Collected & string) | CurrentName>,
    delta?: ManifestDelta<readonly [...Parent, ...Added]>,
  ) => {
    if (state.manifestNames.has(state.currentManifestName)) {
      throw new Error(`[seam] duplicate manifest name "${state.currentManifestName}"`)
    }
    const committed = commitCurrentNamedManifest<Parent, Added>(state)
    if (state.manifestNames.has(name) || committed.collected[name] !== undefined) {
      throw new Error(`[seam] duplicate manifest name "${name}"`)
    }
    const next = createNamedManifestsBuilder<
      readonly [...Parent, ...Added],
      readonly [],
      Collected & {
        readonly [K in CurrentName]: ManifestDefinition<readonly [...Parent, ...Added]>
      },
      NextName
    >({
      parent: committed.parent,
      addedEntries: [],
      overriddenColumnsByKey: new Map(),
      overriddenKeys: [],
      collected: committed.collected,
      manifestNames: new Set([...state.manifestNames, state.currentManifestName]),
      currentManifestName: name,
      ownWrites: [],
      localBuildId: newLayerId(),
      commitIndex: state.commitIndex + 1,
    })
    return applyManifestDelta(next, delta)
  }

  const done = (): Collected & {
    readonly [K in CurrentName]: ManifestDefinition<readonly [...Parent, ...Added]>
  } => {
    if (state.manifestNames.has(state.currentManifestName)) {
      throw new Error(`[seam] duplicate manifest name "${state.currentManifestName}"`)
    }
    const committed = commitCurrentNamedManifest<Parent, Added>(state)
    return committed.collected as Collected & {
      readonly [K in CurrentName]: ManifestDefinition<readonly [...Parent, ...Added]>
    }
  }

  return withFinalizer<NamedManifestsBuilder<Parent, Added, Collected, CurrentName>>(
    { override, table, dbTable, resource, state: startState },
    done,
  )
}

// Re-export some shared types for downstream type-only consumers.
export type { ManifestDefinition }
