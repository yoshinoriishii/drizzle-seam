/**
 * Table metadata (PK column, Drizzle table object, per-column default /
 * generated info). Static metadata comes from the Drizzle schema registered
 * with each database; live `information_schema` metadata covers tables the
 * schema does not (yet) know.
 */

import { SQL, getTableName, is } from "drizzle-orm"
import {
  MySqlTable,
  getTableConfig,
  type AnyMySqlTable,
  type MySqlColumn,
} from "drizzle-orm/mysql-core"
import type { RowDataPacket } from "mysql2"
import { defaultDatabaseName, getDbClient, isRegisteredDatabase } from "./database.js"

export interface ColumnMeta {
  name: string
  dataType: string
  hasDefault: boolean
  /** Literal default value when extractable (number, string, etc.). undefined for SQL expressions or $defaultFn. */
  defaultValue: unknown
  /** True when default is a SQL expression (e.g. CURRENT_TIMESTAMP) or a runtime `$defaultFn`. */
  defaultIsSql: boolean
  hasOnUpdate: boolean
  isAutoIncrement: boolean
  isGenerated: boolean
  notNull: boolean
}

export interface TableMeta {
  table?: AnyMySqlTable
  database: string
  tableName: string
  primaryKey: string
  columns: Map<string, ColumnMeta>
}

function isAutoIncrementColumn(col: MySqlColumn): boolean {
  return "autoIncrement" in col && Boolean((col as { autoIncrement?: unknown }).autoIncrement)
}

function firstSqlTypeToken(sqlType: string): string {
  const [head] = sqlType.toLowerCase().split(/[\s(]/)
  return head ?? ""
}

function toColumnMeta(col: MySqlColumn): ColumnMeta {
  const rawDefault = col.default
  const defaultIsSqlExpression = rawDefault !== undefined && is(rawDefault, SQL)
  // `$defaultFn(() => ...)` produces a function default that is opaque at
  // assertion time; treat it the same as a SQL expression default.
  const hasRuntimeDefault = col.defaultFn !== undefined
  const defaultIsSql = defaultIsSqlExpression || hasRuntimeDefault

  return {
    name: col.name,
    dataType: firstSqlTypeToken(col.getSQLType()),
    hasDefault: col.hasDefault,
    defaultValue: defaultIsSql ? undefined : rawDefault,
    defaultIsSql,
    hasOnUpdate: col.onUpdateFn !== undefined,
    isAutoIncrement: isAutoIncrementColumn(col),
    isGenerated: col.generated !== undefined,
    notNull: col.notNull,
  }
}

function resolvePrimaryKey(
  columns: MySqlColumn[],
  tableLevelPks: ReturnType<typeof getTableConfig>["primaryKeys"],
): string | undefined {
  const singleColumnTableLevelPk = tableLevelPks.find((pk) => pk.columns.length === 1)
  if (singleColumnTableLevelPk) return singleColumnTableLevelPk.columns[0].name

  const columnLevelPks = columns.filter((c) => c.primary)
  if (columnLevelPks.length === 1) return columnLevelPks[0].name

  return columns.find(isAutoIncrementColumn)?.name
}

function buildTableMeta(database: string, schema: Record<string, unknown>): Map<string, TableMeta> {
  const result = new Map<string, TableMeta>()

  for (const value of Object.values(schema)) {
    if (!is(value, MySqlTable)) continue

    const table = value as AnyMySqlTable
    const name = getTableName(table)
    const config = getTableConfig(table)

    const primaryKey = resolvePrimaryKey(config.columns, config.primaryKeys)
    if (!primaryKey) continue

    const columns = new Map<string, ColumnMeta>()
    for (const col of config.columns) {
      columns.set(col.name, toColumnMeta(col))
    }

    result.set(name, {
      table,
      database,
      tableName: name,
      primaryKey,
      columns,
    })
  }

  return result
}

const staticMetaCache = new Map<string, Map<string, TableMeta>>()
const dynamicMetaCache = new Map<string, TableMeta>()

/**
 * Static (schema-derived) metadata. Returns undefined when the database is
 * not registered yet or has no schema: callers defer to live metadata.
 */
export function getTableMetaSync(tableName: string, database?: string): TableMeta | undefined {
  const name = database ?? defaultDatabaseName()
  if (name === undefined || !isRegisteredDatabase(name)) return undefined
  const { schema } = getDbClient(name)
  if (!schema) return undefined
  let byName = staticMetaCache.get(name)
  if (!byName) {
    byName = buildTableMeta(name, schema)
    staticMetaCache.set(name, byName)
  }
  return byName.get(tableName)
}

export function clearTableMetaCache(): void {
  staticMetaCache.clear()
  dynamicMetaCache.clear()
}

interface InformationSchemaColumn extends RowDataPacket {
  COLUMN_NAME: string
  DATA_TYPE: string
  COLUMN_DEFAULT: unknown
  IS_NULLABLE: "YES" | "NO"
  EXTRA: string
  GENERATION_EXPRESSION: string | null
  COLUMN_KEY: string
}

function normalizeDynamicDefault(
  value: unknown,
  dataType: string,
): {
  defaultValue: unknown
  defaultIsSql: boolean
} {
  if (value === null || value === undefined) {
    return { defaultValue: null, defaultIsSql: false }
  }
  if (typeof value !== "string") {
    return { defaultValue: value, defaultIsSql: false }
  }
  const upper = value.toUpperCase()
  if (upper.includes("CURRENT_TIMESTAMP") || upper.includes("CURRENT_DATE")) {
    return { defaultValue: undefined, defaultIsSql: true }
  }
  if (
    [
      "bigint",
      "bit",
      "decimal",
      "double",
      "float",
      "int",
      "integer",
      "mediumint",
      "smallint",
      "tinyint",
    ].includes(dataType)
  ) {
    const numeric = Number(value)
    if (Number.isFinite(numeric)) return { defaultValue: numeric, defaultIsSql: false }
  }
  return { defaultValue: value, defaultIsSql: false }
}

async function loadDynamicTableMeta(
  tableName: string,
  database: string,
): Promise<TableMeta | undefined> {
  const client = getDbClient(database)
  const cacheKey = `${database}.${tableName}`
  const cached = dynamicMetaCache.get(cacheKey)
  if (cached) return cached

  const [rows] = await client.pool.query<InformationSchemaColumn[]>(
    `
      SELECT
        COLUMN_NAME,
        DATA_TYPE,
        COLUMN_DEFAULT,
        IS_NULLABLE,
        EXTRA,
        GENERATION_EXPRESSION,
        COLUMN_KEY
      FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE()
        AND TABLE_NAME = ?
      ORDER BY ORDINAL_POSITION
    `,
    [tableName],
  )
  if (rows.length === 0) return undefined

  const primary = rows.find((row) => row.COLUMN_KEY === "PRI")
  const autoIncrement = rows.find((row) => row.EXTRA.toLowerCase().includes("auto_increment"))
  const primaryKey = primary?.COLUMN_NAME ?? autoIncrement?.COLUMN_NAME
  if (!primaryKey) return undefined

  const columns = new Map<string, ColumnMeta>()
  for (const row of rows) {
    const extra = row.EXTRA.toLowerCase()
    const dataType = row.DATA_TYPE.toLowerCase()
    const defaultInfo = normalizeDynamicDefault(row.COLUMN_DEFAULT, dataType)
    columns.set(row.COLUMN_NAME, {
      name: row.COLUMN_NAME,
      dataType,
      hasDefault: row.COLUMN_DEFAULT !== null || extra.includes("auto_increment"),
      defaultValue: defaultInfo.defaultValue,
      defaultIsSql: defaultInfo.defaultIsSql,
      hasOnUpdate: extra.includes("on update"),
      isAutoIncrement: extra.includes("auto_increment"),
      isGenerated: Boolean(row.GENERATION_EXPRESSION),
      notNull: row.IS_NULLABLE === "NO",
    })
  }

  const meta: TableMeta = {
    database,
    tableName,
    primaryKey,
    columns,
  }
  dynamicMetaCache.set(cacheKey, meta)
  return meta
}

export async function getTableMeta(
  tableName: string,
  database?: string,
): Promise<TableMeta | undefined> {
  const name = getDbClient(database).name
  const staticMeta = getTableMetaSync(tableName, name)
  try {
    const dynamicMeta = await loadDynamicTableMeta(tableName, name)
    if (!dynamicMeta) return staticMeta
    return {
      ...dynamicMeta,
      table: staticMeta?.table,
    }
  } catch (error) {
    if (staticMeta) return staticMeta
    throw error
  }
}
