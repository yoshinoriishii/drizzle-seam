/**
 * Public API of drizzle-seam. Everything a consumer imports comes from the
 * package root; other modules are internal.
 *
 * - Define and run manifests: `Register`, `defineManifest`,
 *   `extendManifest`, `rule`, `setupManifest`, `verifyManifest`,
 *   `manifestEntriesView`.
 * - Type shared fixtures and verification helpers: `ManifestDefinition`,
 *   `ManifestEntries`, `ManifestVerification`,
 *   `ManifestVerificationOptions`, `VerificationFailure`.
 * - Configure the environment: `registerDatabase`, `registerStore` and the
 *   built-in store factories.
 * - Implement a custom store: `StoreAdapter`, `ManifestEntry`,
 *   `ExpectedRow`, `VerificationOptions`, `StoreVerificationResult`,
 *   `compareCell`.
 */

/**
 * Type registration point. Augment it with the Drizzle schema module of the
 * default database so `.table()` checks tables, columns and refs statically:
 *
 *   import type * as schema from "./db/schema"
 *   declare module "drizzle-seam" {
 *     interface Register { schema: typeof schema }
 *   }
 *
 * Declared here (not re-exported) because module augmentation only reaches
 * declarations of the augmented module itself.
 */
// eslint-disable-next-line @typescript-eslint/no-empty-object-type
export interface Register {}

// Define and run manifests.
export { defineManifest, extendManifest, rule } from "./builders.js"
export { setupManifest } from "./setup.js"
export { verifyManifest } from "./verify.js"
export { manifestEntriesView } from "./entries-view.js"

// Types for shared fixtures and verification helpers.
export type { ManifestDefinition, ManifestEntries } from "./types.js"
export type { ManifestVerification, ManifestVerificationOptions } from "./verify.js"
export type { VerificationFailure } from "./failure.js"

// Environment configuration.
export { registerDatabase, type DatabaseConfig } from "./database.js"
export { registerStore } from "./stores/index.js"
export { gcsStore, type GcsStoreOptions } from "./stores/gcs-store.js"
export { mailpitStore, type MailpitStoreOptions } from "./stores/mailpit-store.js"
export { firestoreStore, type FirestoreStoreOptions } from "./stores/firestore-store.js"
export { firebaseAuthStore, type FirebaseAuthStoreOptions } from "./stores/firebase-auth-store.js"

// Custom store implementation.
export type { StoreAdapter, StoreVerificationResult, VerificationOptions } from "./stores/index.js"
export type { ManifestEntry, ExpectedRow } from "./types.js"
export { compareCell } from "./compare.js"
