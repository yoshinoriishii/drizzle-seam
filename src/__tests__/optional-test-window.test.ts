import { beforeEach, describe, expect, test, vi } from "vitest"
import "./fixtures/stores.js"

const mocks = vi.hoisted(() => {
  const column = (name: string, options: { auto?: boolean; dataType?: string } = {}) => ({
    name,
    dataType: options.dataType ?? "int",
    hasDefault: options.auto === true,
    defaultValue: undefined,
    defaultIsSql: false,
    hasOnUpdate: false,
    isAutoIncrement: options.auto === true,
    isGenerated: false,
    notNull: true,
  })
  return {
    execute: vi.fn(),
    metas: new Map([
      [
        "tw_parents",
        {
          database: "primary" as const,
          tableName: "tw_parents",
          primaryKey: "id",
          columns: new Map([column("id", { auto: true })].map((value) => [value.name, value])),
        },
      ],
      [
        "tw_children",
        {
          database: "primary" as const,
          tableName: "tw_children",
          primaryKey: "id",
          columns: new Map(
            [
              column("id", { auto: true }),
              column("parent_id"),
              column("label"),
              column("stamped_at", { dataType: "datetime" }),
            ].map((value) => [value.name, value]),
          ),
        },
      ],
      [
        "tw_rows",
        {
          database: "primary" as const,
          tableName: "tw_rows",
          primaryKey: "id",
          columns: new Map(
            [
              column("id", { auto: true }),
              column("status"),
              column("stamped_at", { dataType: "datetime" }),
            ].map((value) => [value.name, value]),
          ),
        },
      ],
    ]),
  }
})

vi.mock("../database.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../database.js")>()),
  getDbClient: () => ({ name: "primary", pool: { execute: mocks.execute } }),
}))

vi.mock("../table-meta.js", () => ({
  getTableMetaSync: (tableName: string) => mocks.metas.get(tableName),
  getTableMeta: async (tableName: string) => mocks.metas.get(tableName),
  clearTableMetaCache: () => {},
}))

import { registerTestDatabases } from "./fixtures/database.js"
import { defineManifest, extendManifest, mailpitStore, rule, verifyManifest } from "../index.js"
import type { ManifestEntries } from "../index.js"

const STAMPED_AT = "2026-01-02 03:04:05"

function liveRow(columns: Record<string, unknown>) {
  mocks.execute.mockImplementation(async (sql: string) => {
    if (sql.includes("FROM `tw_rows`")) return [[{ id: 1, ...columns }], []]
    throw new Error(`unexpected SQL: ${sql}`)
  })
}

describe("optional testWindow", () => {
  beforeEach(() => {
    registerTestDatabases()
    mocks.execute.mockReset()
  })

  test("is not needed when nothing judges time", async () => {
    liveRow({ status: 2, stamped_at: STAMPED_AT })
    const manifest = defineManifest((m) =>
      m.dbTable("row", "primary", "tw_rows", { id: 1, status: 2, stamped_at: STAMPED_AT }),
    )

    const result = await verifyManifest(manifest, [], {})

    expect(result.passed).toBe(true)
  })

  test("is required by a rule.timestamp() the verified state declares", async () => {
    liveRow({ status: 2, stamped_at: STAMPED_AT })
    const base = defineManifest((m) =>
      m.dbTable("row", "primary", "tw_rows", { id: 1, status: 1, stamped_at: STAMPED_AT }),
    )
    const states = extendManifest(base, (m) =>
      m.state("stamped", { row: { status: 2, stamped_at: rule.timestamp() } }),
    )
    const precondition: ManifestEntries = [
      { key: "row", address: "tw_rows", columns: { id: 1, status: 1, stamped_at: STAMPED_AT } },
    ]

    await expect(verifyManifest(states.stamped, precondition, {})).rejects.toThrow(
      /tw_rows\[row\]\.stamped_at: rule\.timestamp\(\) needs a test window; pass options\.testWindow/,
    )
  })

  test("is required by a declared rule.timestamp() even when the live row is missing", async () => {
    mocks.execute.mockImplementation(async () => [[], []])
    const manifest = defineManifest((m) =>
      m.dbTable("row", "primary", "tw_rows", { id: 1, status: 2, stamped_at: rule.timestamp() }),
    )

    await expect(verifyManifest(manifest, [], {})).rejects.toThrow(
      /tw_rows\[row\]\.stamped_at: rule\.timestamp\(\) needs a test window/,
    )
    expect(mocks.execute).not.toHaveBeenCalled()
  })

  test("is required by any row of a relation-scope batch, regardless of order", async () => {
    mocks.execute.mockImplementation(async (sql: string) => {
      if (sql.includes("FROM `tw_parents`")) return [[{ id: 7 }], []]
      return [[], []]
    })
    const manifest = defineManifest((m) =>
      m
        .dbTable("parent", "primary", "tw_parents", { id: 7 })
        .dbTable("first", "primary", "tw_children", ({ ref }) => ({
          id: rule.autoIncrement(),
          parent_id: ref("parent", "id"),
          label: "first",
        }))
        .dbTable("second", "primary", "tw_children", ({ ref }) => ({
          id: rule.autoIncrement(),
          parent_id: ref("parent", "id"),
          label: "second",
          stamped_at: rule.timestamp(),
        })),
    )

    await expect(verifyManifest(manifest, [], {})).rejects.toThrow(
      /tw_children\[second\]\.stamped_at: rule\.timestamp\(\) needs a test window/,
    )
    expect(mocks.execute.mock.calls.some(([sql]) => String(sql).includes("tw_children"))).toBe(
      false,
    )
  })

  test("is required before reference resolution, even when a referenced parent is missing", async () => {
    mocks.execute.mockImplementation(async () => [[], []])
    const manifest = defineManifest((m) =>
      m
        .dbTable("parent", "primary", "tw_parents", { id: rule.autoIncrement() })
        .dbTable("child", "primary", "tw_children", ({ ref }) => ({
          id: rule.autoIncrement(),
          parent_id: ref("parent", "id"),
          stamped_at: rule.timestamp(),
        })),
    )

    await expect(verifyManifest(manifest, [], {})).rejects.toThrow(
      /tw_children\[child\]\.stamped_at: rule\.timestamp\(\) needs a test window/,
    )
    expect(mocks.execute).not.toHaveBeenCalled()
  })

  test("is required by a test-window store before any lookup", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch")
    const manifest = defineManifest((m) =>
      m.resource("notice", "mailpit", "messages", { to: "a@example.test" }),
    )

    await expect(verifyManifest(manifest, [], {})).rejects.toThrow(
      /\[seam\] mailpit:messages\[notice\]: the mailpit store locates resources by the test window/,
    )
    expect(fetchSpy).not.toHaveBeenCalled()
    fetchSpy.mockRestore()
  })

  test("is not needed for an inherited timestamp, which compares against the observation", async () => {
    liveRow({ status: 2, stamped_at: STAMPED_AT })
    const base = defineManifest((m) =>
      m.dbTable("row", "primary", "tw_rows", { id: 1, status: 1, stamped_at: rule.timestamp() }),
    )
    const states = extendManifest(base, (m) => m.state("updated", { row: { status: 2 } }))
    const precondition: ManifestEntries = [
      { key: "row", address: "tw_rows", columns: { id: 1, status: 1, stamped_at: STAMPED_AT } },
    ]

    const result = await verifyManifest(states.updated, precondition, { depth: "full" })

    expect(result.passed).toBe(true)
  })

  test("still judges rule.timestamp() against the window when one is given", async () => {
    liveRow({ status: 2, stamped_at: STAMPED_AT })
    const manifest = defineManifest((m) =>
      m.dbTable("row", "primary", "tw_rows", { id: 1, status: 2, stamped_at: rule.timestamp() }),
    )

    const result = await verifyManifest(manifest, [], {
      testWindow: { startedAt: new Date("2030-01-01"), endedAt: new Date("2030-01-02") },
    })

    expect(result.passed).toBe(false)
    if (!result.passed) expect(result.details).toContain("expected timestamp between")
  })

  test("is required by the MailPit store before it contacts the server", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch")
    const store = mailpitStore({ apiUrl: "http://mailpit.invalid" })

    await expect(
      store.verify("messages", [{ key: "notice", columns: { to: "a@example.test" } }], {}),
    ).rejects.toThrow(/\[mailpit\] messages: messages are located by the test window/)
    expect(fetchSpy).not.toHaveBeenCalled()
    fetchSpy.mockRestore()
  })
})
