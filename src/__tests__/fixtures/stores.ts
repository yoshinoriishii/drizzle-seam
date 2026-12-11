import {
  firebaseAuthStore,
  firestoreStore,
  gcsStore,
  mailpitStore,
  registerStore,
  type StoreAdapter,
} from "../../index.js"
import { hasStore } from "../../stores/registry.js"

export const GCS_BASE = (process.env.SEAM_TEST_GCS_URL ?? "http://127.0.0.1:4443").replace(
  /\/$/,
  "",
)
export const MAILPIT_API = (
  process.env.SEAM_TEST_MAILPIT_API_URL ?? "http://127.0.0.1:8025"
).replace(/\/$/, "")
export const MAILPIT_SMTP_HOST = process.env.SEAM_TEST_MAILPIT_SMTP_HOST ?? "127.0.0.1"
export const MAILPIT_SMTP_PORT = Number(process.env.SEAM_TEST_MAILPIT_SMTP_PORT ?? "1025")
export const AUTH_EMULATOR = (
  process.env.SEAM_TEST_FIREBASE_AUTH_URL ?? "http://127.0.0.1:9099"
).replace(/\/$/, "")

function register(store: StoreAdapter): void {
  if (!hasStore(store.kind)) registerStore(store)
}

register(gcsStore({ baseUrl: GCS_BASE }))
register(
  mailpitStore({ apiUrl: MAILPIT_API, smtpHost: MAILPIT_SMTP_HOST, smtpPort: MAILPIT_SMTP_PORT }),
)
register(firestoreStore({ projectId: "drizzle-seam-test" }))
register(firebaseAuthStore({ emulatorUrl: AUTH_EMULATOR }))
