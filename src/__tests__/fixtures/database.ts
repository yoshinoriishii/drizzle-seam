import type { Pool } from "mysql2/promise"
import { registerDatabase } from "../../index.js"
import { unregisterDatabases } from "../../database.js"
import { clearTableMetaCache } from "../../table-meta.js"
import * as schema from "./schema.js"

/** Register fake (never-queried) pools: enough for static metadata and group keys. */
export function registerTestDatabases(...extra: string[]): void {
  unregisterDatabases()
  clearTableMetaCache()
  registerDatabase({ name: "primary", pool: {} as Pool, schema, default: true })
  for (const name of extra) registerDatabase({ name, pool: {} as Pool })
}
