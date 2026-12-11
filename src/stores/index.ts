/**
 * Store registry entrypoint. Importing this module guarantees the built-in
 * `db` store is registered; other stores are registered by the caller, e.g.
 * `registerStore(gcsStore({ baseUrl }))`.
 */

import { hasStore, registerStore } from "./registry.js"
import { dbStore } from "./db-store.js"

// Idempotent: multiple module-loader instances may each evaluate this file
// against a shared registry instance.
if (!hasStore(dbStore.kind)) {
  registerStore(dbStore)
}

export type {
  LocateTrace,
  VerificationOptions,
  StoreAdapter,
  StoreVerificationResult,
} from "./registry.js"
export { DB_STORE_KIND, entryStoreKind, getStore, hasStore, registerStore } from "./registry.js"
export { dbStore } from "./db-store.js"
