import { randomUUID } from "node:crypto"
import { describe, expect, test } from "vitest"
import { verifyManifest } from "../verify.js"
import { defineManifest } from "../index.js"
import { setupManifest } from "../setup.js"

import { AUTH_EMULATOR } from "./fixtures/stores.js"

async function emulatorAvailable(): Promise<boolean> {
  try {
    const response = await fetch(`${AUTH_EMULATOR}/`, { signal: AbortSignal.timeout(1500) })
    return response.status < 500
  } catch {
    return false
  }
}

describe.skipIf(!(await emulatorAvailable()))("firebase-auth store adapter", () => {
  test("materializes and authenticates a static emulator user", async () => {
    const manifest = defineManifest((m) =>
      m.resource("member", "firebase-auth", "users", {
        email: `seam-${randomUUID()}@example.test`,
        password: "aaaaaa",
      }),
    )

    const precondition = await setupManifest(manifest)
    const result = await verifyManifest(manifest, precondition, {
      testWindow: { startedAt: new Date(Date.now() - 1000), endedAt: new Date() },
    })

    expect(result.passed).toBe(true)
  })
})

describe("firebase-auth manifest validation", () => {
  test("requires the users address", () => {
    expect(() =>
      defineManifest((m) =>
        m.resource("member", "firebase-auth", "accounts", {
          email: "member@example.test",
          password: "aaaaaa",
        }),
      ),
    ).toThrow(/address must be "users"/)
  })

  test("rejects unknown columns", () => {
    expect(() =>
      defineManifest((m) =>
        m.resource("member", "firebase-auth", "users", {
          email: "member@example.test",
          password: "aaaaaa",
          displayName: "Member",
        }),
      ),
    ).toThrow(/unknown column "displayName"/)
  })
})
