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
      ["amb_parent", table("amb_parent", [column("id", { auto: true })])],
      [
        "amb_child",
        table("amb_child", [column("id", { auto: true }), column("parent_id"), column("status")]),
      ],
      ["amb_consumer", table("amb_consumer", [column("id", { auto: true }), column("child_id")])],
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
import { defineManifest, extendManifest, rule } from "../index.js"

const verificationOptions = {
  testWindow: { startedAt: new Date(0), endedAt: new Date() },
}

/** Two app-created children that are identical except for their PK. */
function duplicateChildren() {
  return defineManifest((m) =>
    m
      .dbTable("parent", "primary", "amb_parent", { id: 7 })
      .dbTable("childA", "primary", "amb_child", ({ ref }) => ({
        id: rule.autoIncrement(),
        parent_id: ref("parent", "id"),
        status: 1,
      }))
      .dbTable("childB", "primary", "amb_child", ({ ref }) => ({
        id: rule.autoIncrement(),
        parent_id: ref("parent", "id"),
        status: 1,
      })),
  )
}

function mockLiveRows() {
  mocks.execute.mockImplementation(async (sql: string) => {
    if (sql.includes("FROM `amb_parent`")) return [[{ id: 7 }], []]
    if (sql.includes("FROM `amb_child`")) {
      return [
        [
          { id: 100, parent_id: 7, status: 1 },
          { id: 101, parent_id: 7, status: 1 },
        ],
        [],
      ]
    }
    throw new Error(`unexpected SQL: ${sql}`)
  })
}

describe("ambiguous identities", () => {
  beforeEach(() => {
    registerTestDatabases()
    mocks.execute.mockReset()
  })

  test("duplicate rows verify when nothing needs their identity", async () => {
    mockLiveRows()

    const result = await verifyManifest(duplicateChildren(), [], verificationOptions)

    expect(result.passed).toBe(true)
    // No identity was guessed: both children stay unbound (pk null).
    const childRows = result.expectation.amb_child
    expect(childRows.map((row) => row.columns.id)).toEqual([null, null])
  })

  test("a ref to an ambiguous identity fails lazily with an explicit error", async () => {
    mockLiveRows()

    const manifest = extendManifest(duplicateChildren(), (m) =>
      m.dbTable("consumer", "primary", "amb_consumer", ({ ref }) => ({
        id: rule.autoIncrement(),
        child_id: ref("childA", "id"),
      })),
    )

    const result = await verifyManifest(manifest, [], verificationOptions)

    expect(result.passed).toBe(false)
    expect(result.details).toContain("identity is ambiguous")
    expect(result.details).toContain("childA")
  })
})
