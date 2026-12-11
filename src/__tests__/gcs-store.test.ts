import { describe, expect, test } from "vitest"
import { defineManifest, rule } from "../index.js"
import { verifyExpectation } from "../verify.js"
import { setupManifest } from "../setup.js"

import { GCS_BASE } from "./fixtures/stores.js"
const TEST_BUCKET = "drizzle-seam-gcs-store-test"

// 1×1 black PNG.
const TINY_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=="

async function fakeGcsAvailable(): Promise<boolean> {
  try {
    const res = await fetch(`${GCS_BASE}/storage/v1/b`, { signal: AbortSignal.timeout(1500) })
    return res.ok
  } catch {
    return false
  }
}

async function ensureTestBucket(): Promise<void> {
  await fetch(`${GCS_BASE}/storage/v1/b`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: TEST_BUCKET }),
  })
}

const available = await fakeGcsAvailable()
if (available) await ensureTestBucket()

const verificationOptions = {
  testWindow: { startedAt: new Date(0), endedAt: new Date() },
}

describe.skipIf(!available)("gcs store adapter (against fake-gcs-server)", () => {
  test("insert uploads the object and patches the joined name back", async () => {
    const manifest = defineManifest((m) =>
      m.resource("doc", "gcs", TEST_BUCKET, {
        name: ["42", "/img-000001.png"],
        content_type: "image/png",
        content_base64: TINY_PNG_BASE64,
      }),
    )

    const data = await setupManifest(manifest)
    const doc = data.find((e) => e.key === "doc")
    expect(doc?.columns.name).toBe("42/img-000001.png")

    const res = await fetch(
      `${GCS_BASE}/storage/v1/b/${TEST_BUCKET}/o/${encodeURIComponent("42/img-000001.png")}`,
    )
    expect(res.ok).toBe(true)
    const info = (await res.json()) as { contentType?: string; size?: string }
    expect(info.contentType).toBe("image/png")
    expect(Number(info.size)).toBeGreaterThan(0)
  })

  test("normalizes runtime metadata values to the GCS string map", async () => {
    const manifest = defineManifest((m) =>
      m.resource("doc", "gcs", TEST_BUCKET, {
        name: "42/img-000003.png",
        metadata: {
          "image-caption": "Author portrait",
          articleId: 12345,
        },
      }),
    )

    const data = await setupManifest(manifest)
    const doc = data.find((entry) => entry.key === "doc")
    expect(doc?.columns.metadata).toEqual({
      "image-caption": "Author portrait",
      articleId: "12345",
    })

    const response = await fetch(
      `${GCS_BASE}/storage/v1/b/${TEST_BUCKET}/o/${encodeURIComponent("42/img-000003.png")}`,
    )
    const info = (await response.json()) as { metadata?: Record<string, string> }
    expect(info.metadata).toEqual({
      "image-caption": "Author portrait",
      articleId: "12345",
    })

    const verification = await verifyExpectation(
      {
        [`gcs:${TEST_BUCKET}`]: [
          {
            key: "doc",
            columns: {
              name: "42/img-000003.png",
              metadata: {
                "image-caption": "Author portrait",
                articleId: 12345,
              },
            },
          },
        ],
      },
      verificationOptions,
    )
    expect(verification.passed).toBe(true)
  })

  test("re-materializing the same name is idempotent (overwrite, no duplicates)", async () => {
    const manifest = defineManifest((m) =>
      m.resource("doc", "gcs", TEST_BUCKET, {
        name: "7/img-000009.png",
        content_type: "image/png",
        content_base64: TINY_PNG_BASE64,
      }),
    )

    await setupManifest(manifest)
    await setupManifest(manifest)

    const listRes = await fetch(
      `${GCS_BASE}/storage/v1/b/${TEST_BUCKET}/o?prefix=${encodeURIComponent("7/")}`,
    )
    const list = (await listRes.json()) as { items?: Array<{ name: string }> }
    const matches = (list.items ?? []).filter((o) => o.name === "7/img-000009.png")
    expect(matches).toHaveLength(1)
  })

  test("verification passes for the uploaded object and fails for wrong expectations", async () => {
    const manifest = defineManifest((m) =>
      m.resource("doc", "gcs", TEST_BUCKET, {
        name: "13/img-000002.png",
        content_type: "image/png",
        content_base64: TINY_PNG_BASE64,
      }),
    )
    await setupManifest(manifest)

    const ok = await verifyExpectation(
      {
        [`gcs:${TEST_BUCKET}`]: [
          {
            key: "doc",
            columns: {
              name: "13/img-000002.png",
              content_type: "image/png",
              content_base64: TINY_PNG_BASE64,
            },
          },
        ],
      },
      verificationOptions,
    )
    expect(ok.passed).toBe(true)

    const missing = await verifyExpectation(
      { [`gcs:${TEST_BUCKET}`]: [{ key: "doc", columns: { name: "13/does-not-exist.png" } }] },
      verificationOptions,
    )
    expect(missing.passed).toBe(false)
    expect(missing.details).toMatch(/\[doc\].*not found/)

    const wrongType = await verifyExpectation(
      {
        [`gcs:${TEST_BUCKET}`]: [
          {
            key: "doc",
            columns: {
              name: "13/img-000002.png",
              content_type: "image/jpeg",
            },
          },
        ],
      },
      verificationOptions,
    )
    expect(wrongType.passed).toBe(false)
    expect(wrongType.details).toMatch(/\[doc\]\.content_type/)
  })

  test("verifies runtime object names with an existing token marker", async () => {
    const actualName = "88/img-482913.png"
    await setupManifest(
      defineManifest((m) =>
        m.resource("actual", "gcs", TEST_BUCKET, {
          name: actualName,
          content_type: "image/png",
          content_base64: TINY_PNG_BASE64,
        }),
      ),
    )

    const result = await verifyExpectation(
      {
        [`gcs:${TEST_BUCKET}`]: [
          {
            key: "runtimeUpload",
            columns: {
              name: [
                "88/",
                rule.token({
                  setupValue: "img-000001.png",
                  pattern: "^img-[0-9]{6}\\.png$",
                }),
              ],
              content_type: "image/png",
              content_base64: rule.token({ setupValue: TINY_PNG_BASE64, minLength: 1 }),
            },
          },
        ],
      },
      verificationOptions,
    )

    expect(result.passed).toBe(true)
  })
})

describe("gcs store validation (no server needed)", () => {
  test("rejects entries without a name at build time", () => {
    expect(() =>
      defineManifest((m) => m.resource("doc", "gcs", TEST_BUCKET, { content_type: "image/png" })),
    ).toThrow(/required column "name"/)
  })

  test("rejects unknown columns at build time", () => {
    expect(() =>
      defineManifest((m) => m.resource("doc", "gcs", TEST_BUCKET, { name: "x", body: "nope" })),
    ).toThrow(/unknown column "body"/)
  })
})
