/**
 * Built-in MySQL store adapter ("db"). Setup and verification dispatch
 * through the store registry; this store owns the SQL side of both.
 *
 * Addressing: `entry.address` is the SQL table name; `entry.database` picks
 * a database registered via `registerDatabase` (absent = the default).
 * Verification group addresses are `<table>` / `<database>.<table>`.
 */

import type { ResultSetHeader, RowDataPacket } from "mysql2"
import { unique } from "remeda"
import { getDbClient, type DbClient } from "../database.js"
import { getTableMeta, type TableMeta } from "../table-meta.js"
import type { ManifestEntry, ExpectedRow } from "../types.js"
import { entryDatabase, parseDbAddress, entryGroupKey } from "../merge.js"
import {
  compareCell,
  enrichRowWithDefaults,
  parseJsonColumnValue,
  shouldSkipColumn,
} from "../compare.js"
import { fail, formatFailure, formatValue, type VerificationFailure } from "../failure.js"
import type {
  LocateTrace,
  VerificationOptions,
  StoreAdapter,
  StoreVerificationResult,
} from "./registry.js"
import { DB_STORE_KIND } from "./registry.js"

function quoteIdentifier(input: string): string {
  if (!/^[A-Za-z0-9_]+$/.test(input)) {
    throw new Error(`[seam] unsafe SQL identifier: ${input}`)
  }
  return `\`${input}\``
}

function whereClause(conditions: Record<string, unknown>): { sql: string; params: unknown[] } {
  const parts: string[] = []
  const params: unknown[] = []
  for (const [column, value] of Object.entries(conditions)) {
    if (value === null) {
      parts.push(`${quoteIdentifier(column)} IS NULL`)
    } else {
      parts.push(`${quoteIdentifier(column)} = ?`)
      params.push(value)
    }
  }
  return {
    sql: parts.length > 0 ? parts.join(" AND ") : "1 = 1",
    params,
  }
}

function formatScope(scope: Record<string, unknown>): string {
  const entries = Object.entries(scope)
  if (entries.length === 0) return "(all rows)"
  return entries.map(([k, v]) => `${k} = ${formatValue(v)}`).join(", ")
}

function isDeferredRefValue(value: unknown): boolean {
  return (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    "kind" in value &&
    value.kind === "deferred_ref"
  )
}

/**
 * Drizzle MySQL insert without `$returningId()` returns the raw `mysql2` query
 * result `[ResultSetHeader, FieldPacket[]]`. `$returningId()` is unreliable
 * when PK columns lack `primary: true` in column metadata (composite PK
 * defined at table level).
 */
function readInsertIdFromMysql2Result(header: ResultSetHeader): number {
  const id = Number(header.insertId)
  if (!Number.isFinite(id) || id <= 0) {
    throw new Error(
      `[precondition] failed to read insertId from ResultSetHeader (insertId=${String(header.insertId)})`,
    )
  }
  return id
}

async function insertRow(
  client: DbClient,
  meta: TableMeta,
  values: Record<string, unknown>,
): Promise<ResultSetHeader> {
  const columns = Object.keys(values)
  const qualifiedTable = quoteIdentifier(meta.tableName)
  let sql: string
  let params: unknown[]

  if (columns.length === 0) {
    sql = `INSERT INTO ${qualifiedTable} () VALUES ()`
    params = []
  } else {
    sql = `INSERT INTO ${qualifiedTable} (${columns.map(quoteIdentifier).join(", ")}) VALUES (${columns
      .map(() => "?")
      .join(", ")})`
    params = columns.map((column) => values[column])
  }

  const [result] = await client.pool.execute<ResultSetHeader>(sql, params as never[])
  return result
}

async function selectRowsWhere(
  client: DbClient,
  meta: TableMeta,
  where: Record<string, unknown>,
): Promise<Record<string, unknown>[]> {
  const columnNames = [...meta.columns.keys()]
  const selectionSql = columnNames.map(quoteIdentifier).join(", ")
  const whereSql = whereClause(where)
  const selectSql = `SELECT ${selectionSql} FROM ${quoteIdentifier(meta.tableName)} WHERE ${whereSql.sql}`
  const [rawRows] = await client.pool.execute<RowDataPacket[]>(
    selectSql,
    whereSql.params as never[],
  )
  return rawRows as Record<string, unknown>[]
}

function expectedRowFailures(
  address: string,
  row: ExpectedRow,
  actual: Record<string, unknown>,
  meta: TableMeta,
  options: VerificationOptions,
): VerificationFailure[] {
  const pk = meta.primaryKey
  const label = `${address}[${row.key}]`
  const expected = enrichRowWithDefaults(row.columns, meta.columns, pk)
  const columnsToCheck = unique([...Object.keys(expected), ...Object.keys(actual)])
  const failures: VerificationFailure[] = []

  for (const col of columnsToCheck) {
    if (col === pk) continue
    if (isDeferredRefValue(expected[col])) continue
    const colMeta = meta.columns.get(col)
    if (colMeta && shouldSkipColumn(colMeta)) continue

    const actualValue = parseJsonColumnValue(actual[col], colMeta)
    failures.push(
      ...compareCell(expected[col], actualValue, {
        path: `${label}.${col}`,
        colMeta,
        options,
      }),
    )
  }

  return failures
}

export interface DbScopedExpectedRow extends ExpectedRow {
  scope: Record<string, unknown>
}

export interface DbMatchedRow {
  key: string
  actual: Record<string, unknown>
  scope?: Record<string, unknown>
}

export interface DbVerificationResult extends StoreVerificationResult {
  matches: DbMatchedRow[]
  /** Entry keys whose state verified but whose identity stayed ambiguous. */
  unbound?: string[]
}

async function dbVerificationContext(address: string): Promise<{
  database: ReturnType<typeof parseDbAddress>["database"]
  table: string
  meta?: TableMeta
  client?: DbClient
}> {
  const { database, table } = parseDbAddress(address)
  const meta = await getTableMeta(table, database)
  if (!meta) return { database, table }
  return {
    database,
    table,
    meta,
    client: getDbClient(database),
  }
}

export async function dbVerifyRowsByPk(
  address: string,
  rows: ReadonlyArray<ExpectedRow>,
  options: VerificationOptions,
): Promise<DbVerificationResult> {
  const failures: VerificationFailure[] = []
  const matches: DbMatchedRow[] = []
  let verified = 0

  const { meta, client } = await dbVerificationContext(address)
  if (!meta || !client) {
    return {
      failures: [fail(`table "${address}"`, "schema metadata not found", { kind: "schema" })],
      verified,
      matches,
    }
  }

  const pk = meta.primaryKey

  for (const row of rows) {
    if (!row || typeof row.columns !== "object" || row.columns === null) continue
    const label = `${address}[${row.key}]`

    const pkValue = row.columns[pk]
    if (pkValue == null) {
      failures.push(fail(label, `pk "${pk}" is null`, { kind: "unlocatable" }))
      continue
    }

    verified++
    const dbRows = await selectRowsWhere(client, meta, { [pk]: pkValue })

    if (dbRows.length === 0) {
      failures.push(
        fail(label, `no row found (${pk} = ${formatValue(pkValue)})`, { kind: "row_missing" }),
      )
      continue
    }
    if (dbRows.length > 1) {
      failures.push(
        fail(label, `${dbRows.length} rows found (${pk} = ${formatValue(pkValue)}), expected 1`, {
          kind: "row_duplicate",
        }),
      )
      continue
    }

    const actual = dbRows[0]
    failures.push(...expectedRowFailures(address, row, actual, meta, options))
    matches.push({ key: row.key, actual })
  }

  return { failures, verified, matches }
}

/**
 * Match expected rows against the live rows inside one relation scope.
 *
 * Verification and identity binding are separate questions:
 *
 * - **Verification** passes iff the expected rows and the candidate rows can
 *   be paired one-to-one (a perfect matching exists in the compatibility
 *   graph). Rows that are identical except for their store-assigned PK are a
 *   legal state and verify fine.
 * - **Binding** records an identity observation only when it is forced —
 *   when every valid pairing assigns the same actual row to an entry
 *   (computed by peeling degree-1 vertices from both sides). Entries whose
 *   identity remains ambiguous are returned in `unbound`: their state is
 *   verified, but no PK observation is recorded, and a later `ref()` to them
 *   fails with an explicit ambiguity error instead of a guessed binding.
 */
export function matchRowsWithinScope(
  address: string,
  scope: Record<string, unknown>,
  rows: ReadonlyArray<ExpectedRow>,
  actualRows: ReadonlyArray<Record<string, unknown>>,
  meta: TableMeta,
  options: VerificationOptions,
  relationOptions: { excludePrimaryKeys?: ReadonlyArray<unknown> } = {},
): { failures: VerificationFailure[]; matches: DbMatchedRow[]; unbound: string[] } {
  const failures: VerificationFailure[] = []
  const matches: DbMatchedRow[] = []
  const unbound: string[] = []
  const pk = meta.primaryKey
  const scopeLabel = `${address} where ${formatScope(scope)}`
  const excludedPrimaryKeys = new Set(
    (relationOptions.excludePrimaryKeys ?? []).map((value) => String(value)),
  )
  const candidateRows = actualRows.filter((row) => !excludedPrimaryKeys.has(String(row[pk])))

  if (candidateRows.length !== rows.length) {
    failures.push(
      fail(
        scopeLabel,
        `expected ${rows.length} row(s), found ${candidateRows.length}` +
          (candidateRows.length > 0
            ? ` (actual ${pk}s: ${candidateRows.map((row) => formatValue(row[pk])).join(", ")})`
            : ""),
        {
          kind: "scope_count",
          hint:
            candidateRows.length > rows.length
              ? "an app-written row in this scope is not declared by the manifest " +
                "(declare it), or the scope is shared with another run (use unique " +
                "generated parents)"
              : "the app did not persist the expected row(s) by verification time " +
                "(missing write, or asynchronous persistence not awaited by the step)",
          // Full candidate rows so the mismatch can be diagnosed without
          // re-querying the DB.
          actual: candidateRows,
        },
      ),
    )
    return { failures, matches, unbound }
  }

  const matrix = rows.map((row) =>
    candidateRows.map((actual) => expectedRowFailures(address, row, actual, meta, options)),
  )

  // Compatibility adjacency: edge (e, a) when the full-row comparison of
  // expected e against actual a produced no failures.
  const adjExpected = matrix.map((candidateFailures) =>
    candidateFailures
      .map((candidate, index) => ({ candidate, index }))
      .filter(({ candidate }) => candidate.length === 0)
      .map(({ index }) => index),
  )
  const adjActual = candidateRows.map((_, actualIndex) =>
    adjExpected
      .map((actualMatches, expectedIndex) => ({ actualMatches, expectedIndex }))
      .filter(({ actualMatches }) => actualMatches.includes(actualIndex))
      .map(({ expectedIndex }) => expectedIndex),
  )

  // Zero-degree vertices fail with the informative per-row diagnostics.
  let degreeFailure = false
  for (let expectedIndex = 0; expectedIndex < rows.length; expectedIndex++) {
    if (adjExpected[expectedIndex].length > 0) continue
    degreeFailure = true
    const candidateSummaries = matrix[expectedIndex]
      .map((candidateFailures, actualIndex) => {
        const id = formatValue(candidateRows[actualIndex][pk])
        const first = candidateFailures[0]
          ? formatFailure(candidateFailures[0])
          : "no mismatch details"
        return `${pk}=${id}: ${first}`
      })
      .join("; ")
    failures.push(
      fail(
        `${address}[${rows[expectedIndex].key}]`,
        `no actual row matched in scope ${formatScope(scope)}` +
          (candidateSummaries ? ` (${candidateSummaries})` : ""),
        { kind: "scope_unpairable", actual: candidateRows },
      ),
    )
  }
  for (let actualIndex = 0; actualIndex < candidateRows.length; actualIndex++) {
    if (adjActual[actualIndex].length > 0) continue
    degreeFailure = true
    failures.push(
      fail(
        scopeLabel,
        `actual ${pk}=${formatValue(candidateRows[actualIndex][pk])} matched no expected row`,
        {
          kind: "scope_unpairable",
          hint: "the app wrote a row this manifest does not declare — declare it or fix the app",
          actual: candidateRows[actualIndex],
        },
      ),
    )
  }
  if (degreeFailure) return { failures, matches, unbound }

  // Peel forced bindings: a vertex with exactly one remaining partner is
  // part of every valid pairing, so its identity observation is sound.
  const remainingExpected = new Set(rows.map((_, i) => i))
  const remainingActual = new Set(candidateRows.map((_, i) => i))
  const bind = (expectedIndex: number, actualIndex: number) => {
    matches.push({
      key: rows[expectedIndex].key,
      actual: candidateRows[actualIndex],
      scope,
    })
    remainingExpected.delete(expectedIndex)
    remainingActual.delete(actualIndex)
  }
  // Deleting the element under iteration from a Set is well-defined, and
  // bind() only ever removes the current vertex from the iterated side.
  let progressed = true
  while (progressed) {
    progressed = false
    for (const e of remainingExpected) {
      const candidates = adjExpected[e].filter((a) => remainingActual.has(a))
      if (candidates.length === 1) {
        bind(e, candidates[0])
        progressed = true
      }
    }
    for (const a of remainingActual) {
      const candidates = adjActual[a].filter((e) => remainingExpected.has(e))
      if (candidates.length === 1) {
        bind(candidates[0], a)
        progressed = true
      }
    }
  }

  if (remainingExpected.size === 0) {
    return { failures, matches, unbound }
  }

  // The remainder is genuinely ambiguous (every vertex keeps >= 2 options).
  // Verification still requires that SOME one-to-one pairing covers it.
  const matchOfActual = new Map<number, number>()
  const tryAssign = (e: number, visited: Set<number>): boolean => {
    for (const a of adjExpected[e]) {
      if (!remainingActual.has(a) || visited.has(a)) continue
      visited.add(a)
      const current = matchOfActual.get(a)
      if (current === undefined || tryAssign(current, visited)) {
        matchOfActual.set(a, e)
        return true
      }
    }
    return false
  }
  let covered = 0
  for (const e of remainingExpected) {
    if (tryAssign(e, new Set())) covered++
  }

  if (covered !== remainingExpected.size) {
    const keys = [...remainingExpected].map((e) => rows[e].key).join(", ")
    failures.push(
      fail(
        scopeLabel,
        `rows [${keys}] cannot be paired one-to-one with the actual rows ` +
          `(each matches some rows, but no complete assignment exists)`,
        { kind: "scope_unpairable", actual: candidateRows },
      ),
    )
    return { failures, matches, unbound }
  }

  for (const e of remainingExpected) {
    unbound.push(rows[e].key)
  }
  return { failures, matches, unbound }
}

export async function dbVerifyRowsByScope(
  address: string,
  rows: ReadonlyArray<DbScopedExpectedRow>,
  options: VerificationOptions,
  relationOptions: { excludePrimaryKeys?: ReadonlyArray<unknown> } = {},
): Promise<DbVerificationResult> {
  const failures: VerificationFailure[] = []
  const matches: DbMatchedRow[] = []
  const unbound: string[] = []
  let verified = 0

  const { meta, client } = await dbVerificationContext(address)
  if (!meta || !client) {
    return {
      failures: [fail(`table "${address}"`, "schema metadata not found", { kind: "schema" })],
      verified,
      matches,
    }
  }

  const groups = new Map<string, { scope: Record<string, unknown>; rows: ExpectedRow[] }>()
  for (const row of rows) {
    const key = JSON.stringify(Object.entries(row.scope).sort(([a], [b]) => a.localeCompare(b)))
    const group = groups.get(key)
    if (group) {
      group.rows.push(row)
    } else {
      groups.set(key, { scope: row.scope, rows: [row] })
    }
  }

  for (const group of groups.values()) {
    verified += group.rows.length
    const actualRows = await selectRowsWhere(client, meta, group.scope)
    const matched = matchRowsWithinScope(
      address,
      group.scope,
      group.rows,
      actualRows,
      meta,
      options,
      relationOptions,
    )
    failures.push(...matched.failures)
    matches.push(...matched.matches)
    unbound.push(...matched.unbound)
  }

  const pk = meta.primaryKey
  const traces: LocateTrace[] = matches.map((match) => ({
    entry: match.key,
    address,
    column: pk,
    value: match.actual[pk],
    source: "relation_scope",
    ...(match.scope ? { scope: match.scope } : {}),
  }))

  return { failures, verified, matches, traces, ...(unbound.length > 0 ? { unbound } : {}) }
}

async function dbInsert(
  entry: ManifestEntry,
  resolvedColumns: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const database = entryDatabase(entry)
  const client = getDbClient(database)
  const meta = await getTableMeta(entry.address, database)
  if (!meta) {
    throw new Error(
      `[precondition] no schema metadata for table "${entryGroupKey(entry)}" (entry "${entry.key}")`,
    )
  }

  const pkColMeta = meta.columns.get(meta.primaryKey)
  const isAutoIncPk = pkColMeta?.isAutoIncrement === true

  const values: Record<string, unknown> = {}
  for (const [columnName, resolved] of Object.entries(resolvedColumns)) {
    if (isAutoIncPk && columnName === meta.primaryKey) continue
    if (resolved === undefined) continue
    const colMeta = meta.columns.get(columnName)
    if (colMeta?.isGenerated) continue
    values[columnName] =
      colMeta?.dataType === "json" && resolved !== null && typeof resolved === "object"
        ? JSON.stringify(resolved)
        : resolved
  }

  const insertResult = await insertRow(client, meta, values)

  if (isAutoIncPk) {
    return { [meta.primaryKey]: readInsertIdFromMysql2Result(insertResult) }
  }
  return {}
}

export async function dbApplyDeferredColumns(
  entry: ManifestEntry,
  columns: Record<string, unknown>,
): Promise<void> {
  const database = entryDatabase(entry)
  const client = getDbClient(database)
  const meta = await getTableMeta(entry.address, database)
  if (!meta) {
    throw new Error(
      `[precondition] no schema metadata for table "${entryGroupKey(entry)}" (entry "${entry.key}")`,
    )
  }

  const primaryKeyValue = entry.columns[meta.primaryKey]
  if (
    primaryKeyValue === undefined ||
    primaryKeyValue === null ||
    (typeof primaryKeyValue === "object" && primaryKeyValue !== null)
  ) {
    throw new Error(
      `[precondition] deferredRef owner "${entry.key}" has no concrete primary key "${meta.primaryKey}"`,
    )
  }

  const values: Record<string, unknown> = {}
  for (const [column, value] of Object.entries(columns)) {
    const columnMeta = meta.columns.get(column)
    if (!columnMeta) {
      throw new Error(
        `[precondition] deferredRef column "${entryGroupKey(entry)}.${column}" does not exist`,
      )
    }
    if (columnMeta.notNull) {
      throw new Error(
        `[precondition] deferredRef column "${entryGroupKey(entry)}.${column}" must be nullable`,
      )
    }
    if (columnMeta.isGenerated) {
      throw new Error(
        `[precondition] deferredRef column "${entryGroupKey(entry)}.${column}" cannot be generated`,
      )
    }
    if (value !== null && typeof value === "object") {
      throw new Error(
        `[precondition] deferredRef value for "${entry.key}.${column}" must be a scalar`,
      )
    }
    values[column] = value
  }

  if (Object.keys(values).length === 0) return

  const assignments = Object.keys(values)
    .map((column) => `${quoteIdentifier(column)} = ?`)
    .join(", ")
  const sql =
    `UPDATE ${quoteIdentifier(meta.tableName)} SET ${assignments} ` +
    `WHERE ${quoteIdentifier(meta.primaryKey)} = ?`
  const params = [...Object.values(values), primaryKeyValue]
  const [result] = await client.pool.execute<ResultSetHeader>(sql, params as never[])
  if (result.affectedRows !== 1) {
    throw new Error(
      `[precondition] deferredRef update for "${entry.key}" affected ${result.affectedRows} rows`,
    )
  }
}

export async function dbVerifyDeferredColumns(
  address: string,
  entryKey: string,
  primaryKeyValue: unknown,
  expectedColumns: Record<string, unknown>,
  options: VerificationOptions,
): Promise<StoreVerificationResult> {
  const { meta, client } = await dbVerificationContext(address)
  if (!meta || !client) {
    return {
      failures: [fail(`table "${address}"`, "schema metadata not found", { kind: "schema" })],
      verified: 0,
    }
  }

  const rows = await selectRowsWhere(client, meta, { [meta.primaryKey]: primaryKeyValue })
  if (rows.length !== 1) {
    return {
      failures: [
        fail(
          `${address}[${entryKey}]`,
          `expected 1 row for deferredRef verification, found ${rows.length}`,
          {
            kind: rows.length === 0 ? "row_missing" : "row_duplicate",
          },
        ),
      ],
      verified: 1,
    }
  }

  const failures: VerificationFailure[] = []
  for (const [column, expected] of Object.entries(expectedColumns)) {
    const columnMeta = meta.columns.get(column)
    const actual = parseJsonColumnValue(rows[0][column], columnMeta)
    failures.push(
      ...compareCell(expected, actual, {
        path: `${address}[${entryKey}].${column}`,
        colMeta: columnMeta,
        options,
      }),
    )
  }

  return { failures, verified: 1 }
}

async function dbVerify(
  address: string,
  rows: ReadonlyArray<ExpectedRow>,
  options: VerificationOptions,
): Promise<StoreVerificationResult> {
  const result = await dbVerifyRowsByPk(address, rows, options)
  return {
    failures: result.failures,
    verified: result.verified,
  }
}

export const dbStore: StoreAdapter = {
  kind: DB_STORE_KIND,
  insert: dbInsert,
  verify: dbVerify,
}
