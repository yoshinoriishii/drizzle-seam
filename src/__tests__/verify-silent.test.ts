import { afterEach, beforeEach, describe, expect, test, vi, type MockInstance } from "vitest"
import {
  compareCell,
  defineManifest,
  registerStore,
  setupManifest,
  verifyManifest,
} from "../index.js"

/** Live documents of the "silentstore" store, keyed by entry key. */
const docs = new Map<string, Record<string, unknown>>()

registerStore({
  kind: "silentstore",
  async insert(entry, resolved) {
    docs.set(entry.key, { ...resolved })
    return {}
  },
  async verify(address, rows, options) {
    const failures = []
    let verified = 0
    for (const row of rows) {
      const path = `silentstore:${address}[${row.key}]`
      const doc = docs.get(row.key)
      if (!doc) {
        failures.push({ path, message: "document not found", kind: "row_missing" as const })
        continue
      }
      verified++
      for (const [column, expected] of Object.entries(row.columns)) {
        failures.push(...compareCell(expected, doc[column], { path: `${path}.${column}`, options }))
      }
    }
    return { failures, verified }
  },
})

const manifest = defineManifest((m) =>
  m.resource("note", "silentstore", "notes", { title: "hello", status: "draft" }),
)

const options = { testWindow: { startedAt: new Date(), endedAt: new Date() } }

describe("verifyManifest does not write to the console", () => {
  const spies: MockInstance[] = []

  beforeEach(() => {
    docs.clear()
    for (const method of ["log", "info", "warn", "error", "debug"] as const) {
      spies.push(vi.spyOn(console, method).mockImplementation(() => {}))
    }
  })

  afterEach(() => {
    for (const spy of spies) expect(spy).not.toHaveBeenCalled()
    for (const spy of spies.splice(0)) spy.mockRestore()
  })

  test("pass", async () => {
    const precondition = await setupManifest(manifest)
    const result = await verifyManifest(manifest, precondition, options)

    expect(result.passed).toBe(true)
    expect(result.details).toBeUndefined()
    expect(result.failures).toBeUndefined()
  })

  test("mismatch", async () => {
    const precondition = await setupManifest(manifest)
    docs.get("note")!.status = "published"
    const result = await verifyManifest(manifest, precondition, options)

    expect(result.passed).toBe(false)
    expect(result.failures).toEqual([
      expect.objectContaining({
        path: "silentstore:notes[note].status",
        kind: "cell_mismatch",
        expected: "draft",
        actual: "published",
      }),
    ])
    expect(result.details).toBe('silentstore:notes[note].status: expected "draft", got "published"')
  })

  test("zero verified rows still fails", async () => {
    const precondition = await setupManifest(manifest)
    docs.clear()
    const result = await verifyManifest(manifest, precondition, options)

    expect(result.passed).toBe(false)
    expect(result.failures).toEqual([
      expect.objectContaining({ path: "silentstore:notes[note]", kind: "row_missing" }),
    ])
    expect(result.details).toBe("silentstore:notes[note]: document not found")
  })
})
