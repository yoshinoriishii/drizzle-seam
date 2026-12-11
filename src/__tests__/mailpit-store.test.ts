import { randomUUID } from "node:crypto"
import { Socket } from "node:net"
import { describe, expect, test } from "vitest"
import { defineManifest } from "../index.js"
import { verifyExpectation } from "../verify.js"
import { setupManifest } from "../setup.js"

import { MAILPIT_API, MAILPIT_SMTP_HOST, MAILPIT_SMTP_PORT } from "./fixtures/stores.js"

async function mailpitApiAvailable(): Promise<boolean> {
  try {
    const res = await fetch(`${MAILPIT_API}/api/v1/messages?limit=1`, {
      signal: AbortSignal.timeout(1500),
    })
    return res.ok
  } catch {
    return false
  }
}

function smtpAvailable(): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = new Socket()
    const timer = setTimeout(() => {
      socket.destroy()
      resolve(false)
    }, 1500)
    socket.once("error", () => {
      clearTimeout(timer)
      resolve(false)
    })
    socket.connect(MAILPIT_SMTP_PORT, MAILPIT_SMTP_HOST, () => {
      clearTimeout(timer)
      socket.destroy()
      resolve(true)
    })
  })
}

const available = (await mailpitApiAvailable()) && (await smtpAvailable())

describe.skipIf(!available)("mailpit store adapter (against MailPit)", () => {
  test("setup sends mail and verification finds exactly one matching message in the test window", async () => {
    const subject = `drizzle seam mailpit ${randomUUID()}`
    const to = `mailpit-${randomUUID()}@example.com`
    const from = "drizzle-seam@example.com"
    const bodyContains = `hello from seam ${randomUUID()}`
    const manifest = defineManifest((m) =>
      m.resource("notice", "mailpit", "messages", {
        to,
        from,
        subject,
        body_contains: bodyContains,
      }),
    )

    const startedAt = new Date(Date.now() - 1000)
    await setupManifest(manifest)
    const endedAt = new Date(Date.now() + 1000)

    const result = await verifyExpectation(
      {
        "mailpit:messages": [
          {
            key: "notice",
            columns: {
              to,
              from,
              subject,
              body_contains: bodyContains,
            },
          },
        ],
      },
      { testWindow: { startedAt, endedAt } },
    )

    expect(result.passed).toBe(true)
  })

  test("duplicate matching messages fail instead of silently passing", async () => {
    const subject = `drizzle seam duplicate ${randomUUID()}`
    const to = `mailpit-dup-${randomUUID()}@example.com`
    const manifest = defineManifest((m) =>
      m.resource("notice", "mailpit", "messages", {
        to,
        from: "drizzle-seam@example.com",
        subject,
        text: "duplicate body",
      }),
    )

    const startedAt = new Date(Date.now() - 1000)
    await setupManifest(manifest)
    await setupManifest(manifest)
    const endedAt = new Date(Date.now() + 1000)

    const result = await verifyExpectation(
      {
        "mailpit:messages": [
          {
            key: "notice",
            columns: {
              to,
              subject,
              text_contains: "duplicate body",
            },
          },
        ],
      },
      { testWindow: { startedAt, endedAt } },
    )

    expect(result.passed).toBe(false)
    expect(result.details).toContain("expected exactly one matching message")
  })
})

describe("mailpit store validation (no server needed)", () => {
  test("rejects unknown columns", () => {
    expect(() =>
      defineManifest((m) =>
        m.resource("notice", "mailpit", "messages", { to: "a@example.com", body: "nope" }),
      ),
    ).toThrow(/unknown column "body"/)
  })

  test("rejects broad expectations without a stable scope", () => {
    expect(() =>
      defineManifest((m) => m.resource("notice", "mailpit", "messages", { from: "a@example.com" })),
    ).toThrow(/stable scope/)
  })

  test("rejects unsupported addresses", () => {
    expect(() =>
      defineManifest((m) =>
        m.resource("notice", "mailpit", "inbox", { to: "a@example.com", subject: "hello" }),
      ),
    ).toThrow(/address must be "messages"/)
  })
})
