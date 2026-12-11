import { describe, expect, test } from "vitest"
import { defineManifest, registerStore, rule } from "../index.js"
import { prepareEntriesForVerification } from "../normalize.js"
import { verifyExpectation } from "../verify.js"
import { Observations } from "../observe.js"
import { setupManifest } from "../setup.js"
import type { ManifestEntry } from "../types.js"

const insertCalls: Array<{ key: string; address: string; resolved: Record<string, unknown> }> = []
const verificationCalls: Array<{
  address: string
  rows: ReadonlyArray<{ key: string; columns: Record<string, unknown> }>
}> = []

registerStore({
  kind: "memstore",
  async insert(entry: ManifestEntry, resolved: Record<string, unknown>) {
    insertCalls.push({ key: entry.key, address: entry.address, resolved })
    // Simulate a store-generated value (auto-increment analog).
    return { object_id: `obj-${entry.key}` }
  },
  async verify(address, rows) {
    verificationCalls.push({ address, rows })
    return { failures: [], verified: rows.length }
  },
})

const verificationOptions = {
  testWindow: { startedAt: new Date(0), endedAt: new Date() },
}

describe("custom store adapters", () => {
  test("setupManifest dispatches non-db entries to the registered store", async () => {
    const manifest = defineManifest((m) =>
      m
        .resource("coverImage", "memstore", "uploads", {
          path: "articles/x/cover.jpg",
          content_type: "image/jpeg",
        })
        .resource("inlineImage", "memstore", "uploads", ({ ref }) => ({
          path: "articles/x/inline.jpg",
          cover_object: ref("coverImage", "object_id"),
        })),
    )

    insertCalls.length = 0
    const data = await setupManifest(manifest)

    expect(insertCalls.map((c) => c.key)).toEqual(["coverImage", "inlineImage"])
    expect(insertCalls[0].resolved).toMatchObject({ path: "articles/x/cover.jpg" })

    // Store-generated patches are merged back into the post-insert data.
    const coverImage = data.find((e) => e.key === "coverImage")
    expect(coverImage?.columns).toMatchObject({ object_id: "obj-coverImage" })

    // The second entry's ref resolves to the store-generated value of the
    // first at insert time (entry columns keep the ref marker, matching the
    // db store's post-insert shape).
    expect(insertCalls[1].resolved).toMatchObject({ cover_object: "obj-coverImage" })
  })

  test("setupManifest resolves objectFromEntries before store insert", async () => {
    const manifest = defineManifest((m) =>
      m
        .resource("page", "memstore", "objects", {
          id: 101,
        })
        .resource("pageVersion", "memstore", "objects", ({ ref }) => ({
          id: 202,
          page_id: ref("page", "id"),
        }))
        .resource("lookup", "memstore", "objects", ({ ref }) => ({
          mapping: rule.objectFromEntries([[ref("page", "id"), ref("pageVersion", "id")]]),
        })),
    )

    insertCalls.length = 0
    await setupManifest(manifest)

    expect(insertCalls.find((c) => c.key === "lookup")?.resolved).toMatchObject({
      mapping: { "101": 202 },
    })
  })

  test("setupManifest writes resolved structural values back for downstream refs", async () => {
    const manifest = defineManifest((m) =>
      m
        .resource("page", "memstore", "objects", {
          id: rule.autoIncrement(),
        })
        .resource("mapping", "memstore", "objects", ({ ref }) => ({
          value: rule.objectFromEntries([[ref("page", "object_id"), 42]]),
        }))
        .resource("consumer", "memstore", "objects", ({ ref }) => ({
          copied: ref("mapping", "value"),
        })),
    )

    insertCalls.length = 0
    const data = await setupManifest(manifest)

    expect(insertCalls.find((c) => c.key === "consumer")?.resolved).toMatchObject({
      copied: { "obj-page": 42 },
    })
    expect(data.find((e) => e.key === "mapping")?.columns.value).toEqual({
      "obj-page": 42,
    })
  })

  test("setupManifest resolves runtime refs in custom-store addresses", async () => {
    const manifest = defineManifest((m) =>
      m
        .resource("cartOwner", "memstore", "objects", {
          token: rule.uuid(),
        })
        .resource("cart", "memstore", "carts/{{ cartOwner.token }}", {
          document: { results: [] },
        }),
    )

    insertCalls.length = 0
    const data = await setupManifest(manifest)
    const token = String(data.find((entry) => entry.key === "cartOwner")?.columns.token)

    expect(insertCalls.find((call) => call.key === "cart")?.address).toBe(
      `carts/${encodeURIComponent(token)}`,
    )
    expect(data.find((entry) => entry.key === "cart")?.address).toBe(
      `carts/${encodeURIComponent(token)}`,
    )
    expect(
      prepareEntriesForVerification(manifest, Observations.fromEntries(data)).find(
        (entry) => entry.key === "cart",
      )?.address,
    ).toBe(`carts/${encodeURIComponent(token)}`)
  })

  test("setupManifest generates UUIDs and offset UTC timestamps", async () => {
    const before = Date.now()
    const manifest = defineManifest((m) =>
      m.resource("generated", "memstore", "objects", {
        token: rule.uuid(),
        expires_at: rule.timestamp({ offsetMs: 60_000, dbTimezone: "utc" }),
      }),
    )

    insertCalls.length = 0
    const data = await setupManifest(manifest)
    const generated = data.find((e) => e.key === "generated")?.columns

    expect(generated?.token).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    )
    expect(
      Date.parse(`${String(generated?.expires_at).replace(" ", "T")}Z`),
    ).toBeGreaterThanOrEqual(before + 59_000)
  })

  test("setupManifest uses an explicit token setup value", async () => {
    const manifest = defineManifest((m) =>
      m.resource("generated", "memstore", "objects", {
        memo: {
          kind: "generated_token",
          options: {
            setupValue: "invoice generated by E2E",
            pattern: "^invoice generated by .+$",
          },
        },
      }),
    )

    insertCalls.length = 0
    await setupManifest(manifest)

    expect(insertCalls.find((c) => c.key === "generated")?.resolved.memo).toBe(
      "invoice generated by E2E",
    )
  })

  test("verifyExpectation dispatches store-qualified groups", async () => {
    verificationCalls.length = 0
    const result = await verifyExpectation(
      { "memstore:uploads": [{ key: "coverImage", columns: { path: "articles/x/cover.jpg" } }] },
      verificationOptions,
    )

    expect(result.passed).toBe(true)
    expect(verificationCalls).toHaveLength(1)
    expect(verificationCalls[0].address).toBe("uploads")
  })

  test("unregistered store kinds fail loudly", async () => {
    const manifest = defineManifest((m) => m.resource("thing", "no-such-store", "addr", { a: 1 }))

    await expect(setupManifest(manifest)).rejects.toThrow(/no store registered .* "no-such-store"/)
  })
})
