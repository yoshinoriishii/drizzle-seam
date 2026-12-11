import type { Pool } from "mysql2/promise"

/**
 * A MySQL database manifests can address. `name` is the manifest-local database
 * name used by `.dbTable(key, database, ...)` and in group keys
 * (`<database>.<table>`); `schema` is the Drizzle schema module whose tables
 * `.table()` entries and static validation use.
 */
export interface DatabaseConfig {
  readonly name: string
  readonly pool: Pool
  readonly schema?: Record<string, unknown>
  /** Entries without an explicit `database` live here. Defaults to the first registered database. */
  readonly default?: boolean
}

export interface DbClient {
  readonly name: string
  readonly pool: Pool
  readonly schema?: Record<string, unknown>
}

const databases = new Map<string, DbClient>()
let defaultName: string | undefined

export function registerDatabase(config: DatabaseConfig): void {
  if (databases.has(config.name)) {
    throw new Error(`[seam] database "${config.name}" is already registered`)
  }
  databases.set(config.name, { name: config.name, pool: config.pool, schema: config.schema })
  if (config.default || defaultName === undefined) defaultName = config.name
}

export function unregisterDatabases(): void {
  databases.clear()
  defaultName = undefined
}

export function defaultDatabaseName(): string | undefined {
  return defaultName
}

export function isRegisteredDatabase(name: string): boolean {
  return databases.has(name)
}

export function getDbClient(database?: string): DbClient {
  const name = database ?? defaultName
  const client = name === undefined ? undefined : databases.get(name)
  if (!client) {
    throw new Error(
      `[seam] database "${name ?? "(default)"}" is not registered ` +
        `(registered: ${[...databases.keys()].join(", ") || "none"}); call registerDatabase first`,
    )
  }
  return client
}

export function registeredDatabases(): ReadonlyArray<DbClient> {
  return [...databases.values()]
}
