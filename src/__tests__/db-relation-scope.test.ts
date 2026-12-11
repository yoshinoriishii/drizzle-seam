import { describe, expect, test } from "vitest"
import type { TableMeta } from "../table-meta.js"
import { matchRowsWithinScope } from "../stores/db-store.js"
import { formatFailures } from "../failure.js"

const verificationOptions = {
  testWindow: { startedAt: new Date(0), endedAt: new Date() },
}

const meta: TableMeta = {
  database: "primary",
  tableName: "runtime_child",
  primaryKey: "id",
  columns: new Map([
    [
      "id",
      {
        name: "id",
        dataType: "int",
        hasDefault: true,
        defaultValue: undefined,
        defaultIsSql: false,
        hasOnUpdate: false,
        isAutoIncrement: true,
        isGenerated: false,
        notNull: true,
      },
    ],
    [
      "parent_id",
      {
        name: "parent_id",
        dataType: "int",
        hasDefault: false,
        defaultValue: undefined,
        defaultIsSql: false,
        hasOnUpdate: false,
        isAutoIncrement: false,
        isGenerated: false,
        notNull: true,
      },
    ],
    [
      "status",
      {
        name: "status",
        dataType: "int",
        hasDefault: false,
        defaultValue: undefined,
        defaultIsSql: false,
        hasOnUpdate: false,
        isAutoIncrement: false,
        isGenerated: false,
        notNull: true,
      },
    ],
  ]),
}

describe("DB relation-scope matching", () => {
  test("matches the exact actual set inside a relation scope", () => {
    const result = matchRowsWithinScope(
      "runtime_child",
      { parent_id: 10 },
      [
        { key: "draft", columns: { id: null, parent_id: 10, status: 1 } },
        { key: "approved", columns: { id: null, parent_id: 10, status: 4 } },
      ],
      [
        { id: 101, parent_id: 10, status: 4 },
        { id: 100, parent_id: 10, status: 1 },
      ],
      meta,
      verificationOptions,
    )

    expect(result.failures).toEqual([])
    expect(result.matches.map((m) => [m.key, m.actual.id])).toEqual([
      ["draft", 100],
      ["approved", 101],
    ])
  })

  test("fails when the scope contains an extra runtime row", () => {
    const result = matchRowsWithinScope(
      "runtime_child",
      { parent_id: 10 },
      [{ key: "draft", columns: { id: null, parent_id: 10, status: 1 } }],
      [
        { id: 100, parent_id: 10, status: 1 },
        { id: 101, parent_id: 10, status: 9 },
      ],
      meta,
      verificationOptions,
    )

    expect(formatFailures(result.failures)).toContain("expected 1 row(s), found 2")
    expect(result.matches).toEqual([])
  })

  test("excludes ancestor rows whose primary keys came from the precondition", () => {
    const result = matchRowsWithinScope(
      "runtime_child",
      { parent_id: 10 },
      [{ key: "approved", columns: { id: null, parent_id: 10, status: 4 } }],
      [
        { id: 100, parent_id: 10, status: 1 },
        { id: 101, parent_id: 10, status: 4 },
      ],
      meta,
      verificationOptions,
      { excludePrimaryKeys: [100] },
    )

    expect(result.failures).toEqual([])
    expect(result.matches.map((match) => [match.key, match.actual.id])).toEqual([["approved", 101]])
  })

  test("verifies indistinguishable duplicate rows without binding identities", () => {
    const result = matchRowsWithinScope(
      "runtime_child",
      { parent_id: 10 },
      [
        { key: "draftA", columns: { id: null, parent_id: 10, status: 1 } },
        { key: "draftB", columns: { id: null, parent_id: 10, status: 1 } },
      ],
      [
        { id: 100, parent_id: 10, status: 1 },
        { id: 101, parent_id: 10, status: 1 },
      ],
      meta,
      verificationOptions,
    )

    // Duplicate rows that differ only by their store-assigned PK are a legal
    // state: a one-to-one pairing exists, so verification passes — but no
    // identity is guessed, so neither entry is bound.
    expect(result.failures).toEqual([])
    expect(result.matches).toEqual([])
    expect(result.unbound.sort()).toEqual(["draftA", "draftB"])
  })

  test("binds forced identities while leaving indistinguishable ones unbound", () => {
    // approved is the only match for id 102 (bound); draftA/draftB are
    // interchangeable over ids 100/101 (verified, unbound).
    const result = matchRowsWithinScope(
      "runtime_child",
      { parent_id: 10 },
      [
        { key: "draftA", columns: { id: null, parent_id: 10, status: 1 } },
        { key: "draftB", columns: { id: null, parent_id: 10, status: 1 } },
        { key: "approved", columns: { id: null, parent_id: 10, status: 4 } },
      ],
      [
        { id: 100, parent_id: 10, status: 1 },
        { id: 101, parent_id: 10, status: 1 },
        { id: 102, parent_id: 10, status: 4 },
      ],
      meta,
      verificationOptions,
    )

    expect(result.failures).toEqual([])
    expect(result.matches.map((m) => [m.key, m.actual.id])).toEqual([["approved", 102]])
    expect(result.unbound.sort()).toEqual(["draftA", "draftB"])
  })

  test("fails when no complete one-to-one assignment exists", () => {
    // Both expected rows can only match id 100; id 101 matches nothing.
    const result = matchRowsWithinScope(
      "runtime_child",
      { parent_id: 10 },
      [
        { key: "draftA", columns: { id: null, parent_id: 10, status: 1 } },
        { key: "draftB", columns: { id: null, parent_id: 10, status: 1 } },
      ],
      [
        { id: 100, parent_id: 10, status: 1 },
        { id: 101, parent_id: 10, status: 9 },
      ],
      meta,
      verificationOptions,
    )

    expect(formatFailures(result.failures)).toContain("matched no expected row")
    expect(result.matches).toEqual([])
    expect(result.unbound).toEqual([])
  })
})
