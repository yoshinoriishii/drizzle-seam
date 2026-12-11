import { beforeEach, describe, expect, test, vi } from "vitest"

const mocks = vi.hoisted(() => {
  const column = (
    name: string,
    options: { auto?: boolean; notNull?: boolean; dataType?: string } = {},
  ) => ({
    name,
    dataType: options.dataType ?? "int",
    hasDefault: options.auto === true,
    defaultValue: undefined,
    defaultIsSql: false,
    hasOnUpdate: false,
    isAutoIncrement: options.auto === true,
    isGenerated: false,
    notNull: options.notNull !== false,
  })
  const table = (tableName: string, columns: ReturnType<typeof column>[]) => ({
    database: "primary" as const,
    tableName,
    primaryKey: "id",
    columns: new Map(columns.map((value) => [value.name, value])),
  })

  return {
    execute: vi.fn(),
    metas: new Map([
      ["deferred_anchor", table("deferred_anchor", [column("id", { auto: true })])],
      [
        "deferred_parent",
        table("deferred_parent", [
          column("id", { auto: true }),
          column("anchor_id"),
          column("child_id", { notNull: false }),
        ]),
      ],
      [
        "deferred_child",
        table("deferred_child", [
          column("id", { auto: true }),
          column("parent_id"),
          column("observed_at", { dataType: "datetime" }),
        ]),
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
import { verifyManifest } from "../verify.js"
import { normalizeObservedValue } from "../observe.js"
import { defineManifest, extendManifest, rule } from "../index.js"
import { setupManifest } from "../setup.js"

const verificationOptions = {
  testWindow: { startedAt: new Date(0), endedAt: new Date() },
}

function deferredManifest() {
  const parent = defineManifest((m) =>
    m
      .dbTable("anchor", "primary", "deferred_anchor", { id: 7 })
      .dbTable("parent", "primary", "deferred_parent", ({ ref }) => ({
        id: rule.autoIncrement(),
        anchor_id: ref("anchor", "id"),
        child_id: null,
      })),
  )

  return extendManifest(parent, (m) =>
    m
      .dbTable("child", "primary", "deferred_child", ({ ref }) => ({
        id: rule.autoIncrement(),
        parent_id: ref("parent", "id"),
        observed_at: rule.timestamp(),
      }))
      .override("parent", ({ deferredRef }) => ({
        child_id: deferredRef("child", "id"),
      })),
  )
}

describe("deferredRef", () => {
  beforeEach(() => {
    registerTestDatabases()
    mocks.execute.mockReset()
  })

  test("materializes the back-reference with one post-insert update", async () => {
    mocks.execute.mockImplementation(async (sql: string) => {
      if (sql.startsWith("INSERT INTO `deferred_anchor`")) {
        return [{ insertId: 7, affectedRows: 1 }, []]
      }
      if (sql.startsWith("INSERT INTO `deferred_parent`")) {
        return [{ insertId: 10, affectedRows: 1 }, []]
      }
      if (sql.startsWith("INSERT INTO `deferred_child`")) {
        return [{ insertId: 20, affectedRows: 1 }, []]
      }
      if (sql.startsWith("UPDATE `deferred_parent`")) {
        return [{ insertId: 0, affectedRows: 1 }, []]
      }
      throw new Error(`unexpected SQL: ${sql}`)
    })

    const data = await setupManifest(deferredManifest())

    expect(data.find((entry) => entry.key === "parent")?.columns).toMatchObject({
      id: 10,
      child_id: 20,
    })
    expect(data.find((entry) => entry.key === "child")?.columns).toMatchObject({
      id: 20,
      parent_id: 10,
    })

    const update = mocks.execute.mock.calls.find(([sql]) =>
      String(sql).startsWith("UPDATE `deferred_parent`"),
    )
    expect(update?.[1]).toEqual([20, 10])
  })

  test("verifies the deferred column after both runtime IDs are bound", async () => {
    const observedAt = new Date("2026-07-15T00:00:00Z")
    mocks.execute.mockImplementation(async (sql: string) => {
      if (sql.includes("FROM `deferred_anchor`")) return [[{ id: 7 }], []]
      if (sql.includes("FROM `deferred_parent`")) {
        return [[{ id: 10, anchor_id: 7, child_id: 20 }], []]
      }
      if (sql.includes("FROM `deferred_child`")) {
        return [[{ id: 20, parent_id: 10, observed_at: observedAt }], []]
      }
      throw new Error(`unexpected SQL: ${sql}`)
    })

    const result = await verifyManifest(deferredManifest(), [], verificationOptions)

    expect(result.passed).toBe(true)
    expect(result.expectation.deferred_parent[0].columns.child_id).toBe(20)
    expect(result.observations.find((entry) => entry.key === "parent")?.columns).toMatchObject({
      id: 10,
      child_id: 20,
    })
    expect(result.observations.find((entry) => entry.key === "child")?.columns).toMatchObject({
      id: 20,
      parent_id: 10,
      observed_at: normalizeObservedValue(observedAt),
    })
  })

  test("reports a mismatched deferred back-reference", async () => {
    const observedAt = new Date("2026-07-15T00:00:00Z")
    mocks.execute.mockImplementation(async (sql: string) => {
      if (sql.includes("FROM `deferred_anchor`")) return [[{ id: 7 }], []]
      if (sql.includes("FROM `deferred_parent`")) {
        return [[{ id: 10, anchor_id: 7, child_id: 99 }], []]
      }
      if (sql.includes("FROM `deferred_child`")) {
        return [[{ id: 20, parent_id: 10, observed_at: observedAt }], []]
      }
      throw new Error(`unexpected SQL: ${sql}`)
    })

    const result = await verifyManifest(deferredManifest(), [], verificationOptions)

    expect(result.passed).toBe(false)
    expect(result.details).toContain("deferred_parent[parent].child_id")
  })
})
