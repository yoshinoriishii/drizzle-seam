/** Firebase Auth emulator users (email/password) as manifest entries. */

import type { ManifestEntry, ExpectedRow } from "../types.js"
import { fail, type VerificationFailure } from "../failure.js"
import type { VerificationOptions, StoreAdapter, StoreVerificationResult } from "./registry.js"

const ALLOWED_COLUMNS = new Set(["email", "password"])

export interface FirebaseAuthStoreOptions {
  /** Firebase Auth emulator base URL. */
  readonly emulatorUrl?: string
  readonly apiKey?: string
}

type FirebaseAuthConfig = Required<FirebaseAuthStoreOptions>

function credentials(
  key: string,
  columns: Record<string, unknown>,
): { email: string; password: string } {
  const email = columns.email
  const password = columns.password
  if (typeof email !== "string" || !email.includes("@")) {
    throw new Error(`[firebase-auth] entry "${key}": "email" must be an email address`)
  }
  if (typeof password !== "string" || password.length < 6) {
    throw new Error(`[firebase-auth] entry "${key}": "password" must be at least 6 characters`)
  }
  return { email, password }
}

async function signUp(cfg: FirebaseAuthConfig, email: string, password: string): Promise<void> {
  const response = await fetch(
    `${cfg.emulatorUrl}/identitytoolkit.googleapis.com/v1/accounts:signUp?key=${cfg.apiKey}`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email, password, returnSecureToken: false }),
    },
  )
  if (response.ok) return

  const detail = await response.text().catch(() => "")
  if (response.status === 400 && detail.includes("EMAIL_EXISTS")) return
  throw new Error(
    `[firebase-auth] create user "${email}" failed: HTTP ${response.status} ${detail}`,
  )
}

async function signIn(cfg: FirebaseAuthConfig, email: string, password: string): Promise<Response> {
  return fetch(
    `${cfg.emulatorUrl}/identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=${cfg.apiKey}`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email, password, returnSecureToken: false }),
    },
  )
}

async function firebaseAuthInsert(
  cfg: FirebaseAuthConfig,
  entry: ManifestEntry,
  resolvedColumns: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const { email, password } = credentials(entry.key, resolvedColumns)
  await signUp(cfg, email, password)
  return {}
}

async function firebaseAuthVerify(
  cfg: FirebaseAuthConfig,
  address: string,
  rows: ReadonlyArray<ExpectedRow>,
  _options: VerificationOptions,
): Promise<StoreVerificationResult> {
  const failures: VerificationFailure[] = []
  let verified = 0

  for (const row of rows) {
    verified++
    const { email, password } = credentials(row.key, row.columns)
    const response = await signIn(cfg, email, password)
    if (!response.ok) {
      failures.push(
        fail(
          `firebase-auth:${address}[${row.key}]`,
          `sign-in failed for "${email}" (HTTP ${response.status})`,
          { kind: "store" },
        ),
      )
    }
  }

  return { failures, verified }
}

function firebaseAuthValidate(entry: ManifestEntry): void {
  if (entry.address !== "users") {
    throw new Error(`[seam] firebase-auth entry "${entry.key}": address must be "users"`)
  }
  for (const column of Object.keys(entry.columns)) {
    if (!ALLOWED_COLUMNS.has(column)) {
      throw new Error(
        `[seam] firebase-auth entry "${entry.key}": unknown column "${column}" (allowed: ${[...ALLOWED_COLUMNS].join(", ")})`,
      )
    }
  }
  if (entry.columns.email === undefined || entry.columns.password === undefined) {
    throw new Error(
      `[seam] firebase-auth entry "${entry.key}": "email" and "password" are required`,
    )
  }
}

export function firebaseAuthStore(options: FirebaseAuthStoreOptions = {}): StoreAdapter {
  const cfg: FirebaseAuthConfig = {
    emulatorUrl: (options.emulatorUrl ?? "http://127.0.0.1:9099").replace(/\/$/, ""),
    apiKey: options.apiKey ?? "dummy",
  }
  return {
    kind: "firebase-auth",
    insert: (entry, resolvedColumns) => firebaseAuthInsert(cfg, entry, resolvedColumns),
    verify: (address, rows, options) => firebaseAuthVerify(cfg, address, rows, options),
    validate: firebaseAuthValidate,
  }
}
