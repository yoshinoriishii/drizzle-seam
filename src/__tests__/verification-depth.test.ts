import { beforeEach, describe, expect, test, vi } from "vitest"
import "./fixtures/stores.js"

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
      ["depth_parent", table("depth_parent", [column("id", { auto: true })])],
      [
        "depth_child",
        table("depth_child", [column("id", { auto: true }), column("parent_id"), column("status")]),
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
import { defineManifest, extendManifest, rule } from "../index.js"
import type { ManifestEntries } from "../index.js"

const verificationOptions = {
  testWindow: { startedAt: new Date(0), endedAt: new Date() },
}

const base = defineManifest((m) =>
  m
    .dbTable("parent", "primary", "depth_parent", { id: 7 })
    .dbTable("child", "primary", "depth_child", ({ ref }) => ({
      id: rule.autoIncrement(),
      parent_id: ref("parent", "id"),
      status: 1,
    })),
)

const states = extendManifest(base, (m) =>
  m.state("statusUpdated", { child: { status: 2 } }).state("noop"),
)

/** Same flow from a named initial state; naming it must not shift delta scope. */
const namedStates = extendManifest(
  defineManifest("draft", (m) =>
    m
      .dbTable("parent", "primary", "depth_parent", { id: 7 })
      .dbTable("child", "primary", "depth_child", ({ ref }) => ({
        id: rule.autoIncrement(),
        parent_id: ref("parent", "id"),
        status: 1,
      })),
  ),
  (m) => m.state("statusUpdated", { child: { status: 2 } }),
)

const windowScopedStates = extendManifest(
  defineManifest((m) =>
    m
      .resource("notice", "mailpit", "messages", {
        to: "admin@example.com",
        subject: "created by the parent step",
      })
      .dbTable("parent", "primary", "depth_parent", { id: 7 })
      .dbTable("child", "primary", "depth_child", ({ ref }) => ({
        id: rule.autoIncrement(),
        parent_id: ref("parent", "id"),
        status: 1,
      })),
  ),
  (m) => m.state("statusUpdated", { child: { status: 2 } }),
)

/** Realized state after the previous step: PKs observed, status still 1. */
const precondition: ManifestEntries = [
  { key: "parent", address: "depth_parent", columns: { id: 7 } },
  { key: "child", address: "depth_child", columns: { id: 100, parent_id: 7, status: 1 } },
]

function mockLiveRows() {
  mocks.execute.mockImplementation(async (sql: string) => {
    if (sql.includes("FROM `depth_parent`")) return [[{ id: 7 }], []]
    if (sql.includes("FROM `depth_child`")) {
      return [[{ id: 100, parent_id: 7, status: 2 }], []]
    }
    throw new Error(`unexpected SQL: ${sql}`)
  })
}

function queriedTables(): string[] {
  return mocks.execute.mock.calls
    .map(([sql]) => String(sql).match(/FROM `([a-z_]+)`/)?.[1])
    .filter((t): t is string => t !== undefined)
}

describe("verification depth", () => {
  beforeEach(() => {
    registerTestDatabases()
    mocks.execute.mockReset()
  })

  test.each([
    [1, true],
    [2, false],
  ] as const)(
    "a returned primary key locates the row while status %i still verifies against the authored rule",
    async (status, passed) => {
      mocks.execute.mockImplementation(async (sql: string) => {
        if (sql.includes("FROM `depth_parent`")) return [[{ id: 7 }], []]
        if (sql.includes("FROM `depth_child`")) return [[{ id: 100, parent_id: 7, status }], []]
        throw new Error(`unexpected SQL: ${sql}`)
      })
      const result = await verifyManifest(
        base,
        [precondition[0]!, { key: "child", address: "depth_child", columns: { id: 100 } }],
        { ...verificationOptions, depth: "full" },
      )
      expect(result.passed).toBe(passed)
      expect(
        mocks.execute.mock.calls.find(([sql]) => String(sql).includes("FROM `depth_child`")),
      ).toEqual([expect.stringContaining("WHERE `id` = ?"), [100]])
      if (!passed) expect(result.details).toContain("status")
    },
  )

  test.each([
    ["an anonymous", () => states.statusUpdated],
    ["a named", () => namedStates.statusUpdated],
  ] as const)(
    "delta verifies only the own layer's entries (%s initial state)",
    async (_, state) => {
      mockLiveRows()

      const result = await verifyManifest(state(), precondition, {
        ...verificationOptions,
        depth: "delta",
      })

      expect(result.passed).toBe(true)
      // Only the child (this step's write) is read; the inherited parent is not.
      expect(queriedTables()).toEqual(["depth_child"])
      // Inherited entries still flow forward for the next step.
      expect(result.observations.map((entry) => entry.key).sort()).toEqual(["child", "parent"])
    },
  )

  test("full re-verifies inherited entries too", async () => {
    mockLiveRows()

    const result = await verifyManifest(states.statusUpdated, precondition, {
      ...verificationOptions,
      depth: "full",
    })

    expect(result.passed).toBe(true)
    expect(queriedTables().sort()).toEqual(["depth_child", "depth_parent"])
  })

  test("full does not re-verify inherited test-window store entries", async () => {
    mockLiveRows()

    const result = await verifyManifest(windowScopedStates.statusUpdated, precondition, {
      ...verificationOptions,
      depth: "full",
    })

    expect(result.passed).toBe(true)
    expect(queriedTables().sort()).toEqual(["depth_child", "depth_parent"])
  })

  test("a delta with no writes passes without touching the store", async () => {
    const result = await verifyManifest(states.noop, precondition, {
      ...verificationOptions,
      depth: "delta",
    })

    expect(result.passed).toBe(true)
    expect(result.details).toContain("delta contains no entries")
    expect(mocks.execute).not.toHaveBeenCalled()
  })
})
