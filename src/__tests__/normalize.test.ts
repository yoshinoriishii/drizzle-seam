import { describe, expect, test } from "vitest"
import { registerTestDatabases } from "./fixtures/database.js"
import { defineManifest, extendManifest, rule } from "../index.js"
import { normalizeExpectation, prepareSamples, resolveManifestForInsert } from "../normalize.js"
import { prepareEntriesForVerification } from "../normalize.js"
import { Observations } from "../observe.js"
import type { ManifestEntries } from "../index.js"

// `dbTable("...", "archive", ...)` entries skip static schema validation, so the
// tests can use synthetic tables without depending on a registered schema.

describe("normalizeExpectation marker handling", () => {
  test("deferredRef breaks an intentional back-reference cycle and resolves after IDs exist", () => {
    const parent = defineManifest((m) =>
      m.dbTable("parent", "archive", "parents", {
        id: rule.autoIncrement(),
        child_id: null,
      }),
    )
    const manifest = extendManifest(parent, (m) =>
      m
        .dbTable("child", "archive", "children", ({ ref }) => ({
          id: rule.autoIncrement(),
          parent_id: ref("parent", "id"),
        }))
        .override("parent", ({ deferredRef }) => ({
          child_id: deferredRef("child", "id"),
        })),
    )

    const setupData = resolveManifestForInsert(manifest, prepareSamples(manifest))
    expect(setupData.find((entry) => entry.key === "parent")?.columns.child_id).toEqual({
      kind: "deferred_ref",
      key: "child",
      column: "id",
    })

    const observedManifest = extendManifest(manifest, (m) => m)
    const materialized = normalizeExpectation(observedManifest, [
      {
        key: "parent",
        database: "archive",
        address: "parents",
        columns: { id: 10, child_id: 20 },
      },
      {
        key: "child",
        database: "archive",
        address: "children",
        columns: { id: 20, parent_id: 10 },
      },
    ])
    expect(materialized["archive.parents"][0].columns.child_id).toBe(20)
  })

  test("an unmarked reference cycle remains invalid", () => {
    const parent = defineManifest((m) =>
      m.dbTable("parent", "archive", "parents", {
        id: rule.autoIncrement(),
        child_id: null,
      }),
    )

    expect(() =>
      extendManifest(parent, (m) =>
        m
          .dbTable("child", "archive", "children", ({ ref }) => ({
            id: rule.autoIncrement(),
            parent_id: ref("parent", "id"),
          }))
          .override("parent", ({ ref }) => ({
            child_id: ref("child", "id"),
          })),
      ),
    ).toThrow(/dependency cycle/)
  })

  test("deferredRef is rejected when it is not the root DB column value", () => {
    const parent = defineManifest((m) =>
      m.dbTable("parent", "archive", "parents", {
        id: rule.autoIncrement(),
        payload: null,
      }),
    )

    expect(() =>
      extendManifest(parent, (m) =>
        m
          .dbTable("child", "archive", "children", ({ ref }) => ({
            id: rule.autoIncrement(),
            parent_id: ref("parent", "id"),
          }))
          .override("parent", ({ deferredRef }) => ({
            payload: { child_id: deferredRef("child", "id") },
          })),
      ),
    ).toThrow(/only supported as a DB column value/)
  })

  test("deferredRef requires a direct ref back from the target entry", () => {
    const parent = defineManifest((m) =>
      m.dbTable("parent", "archive", "parents", {
        id: rule.autoIncrement(),
        child_id: null,
      }),
    )

    expect(() =>
      extendManifest(parent, (m) =>
        m
          .dbTable("child", "archive", "children", {
            id: rule.autoIncrement(),
          })
          .override("parent", ({ deferredRef }) => ({
            child_id: deferredRef("child", "id"),
          })),
      ),
    ).toThrow(/requires a direct ref back/)
  })

  test("deferredRef rejects a statically known non-nullable owner column", () => {
    registerTestDatabases()
    const parent = defineManifest((m) =>
      m.table("article", "articles", {
        id: rule.autoIncrement(),
        access_level: 0,
      }),
    )

    expect(() =>
      extendManifest(parent, (m) =>
        m
          .table("author", "authors", ({ ref }) => ({
            author_id: rule.autoIncrement(),
            access_level: ref("article", "id"),
          }))
          .override("article", ({ deferredRef }) => ({
            access_level: deferredRef("author", "author_id"),
          })),
      ),
    ).toThrow(/requires a nullable DB column/)
  })

  test("keeps a current-step ref when the ancestor column has an old value", () => {
    const parent = defineManifest((m) =>
      m.dbTable("parent", "archive", "parents", {
        id: 1,
        child_id: null,
      }),
    )
    const manifest = extendManifest(parent, (m) =>
      m
        .dbTable("child", "archive", "children", {
          id: rule.autoIncrement(),
          parent_id: 1,
        })
        .override("parent", ({ ref }) => ({
          child_id: ref("child", "id"),
        })),
    )
    const precondition: ManifestEntries = [
      {
        key: "parent",
        database: "archive",
        address: "parents",
        columns: { id: 1, child_id: null },
      },
    ]

    const prepared = prepareEntriesForVerification(manifest, Observations.fromEntries(precondition))
    expect(prepared.find((entry) => entry.key === "parent")?.columns.child_id).toEqual({
      kind: "ref",
      key: "child",
      column: "id",
    })
  })

  test("rule.timestamp(...) markers survive normalization as membership rules", () => {
    const manifest = defineManifest((m) =>
      m.dbTable("row", "archive", "timestamps", {
        id: 1,
        agreed_at: rule.timestamp({ leewayMs: 1000, offsetMs: 60_000 }),
      }),
    )

    const out = normalizeExpectation(manifest, [])
    expect(out["archive.timestamps"][0]).toMatchObject({
      key: "row",
      columns: {
        id: 1,
        agreed_at: { kind: "generated_timestamp", leewayMs: 1000, offsetMs: 60_000 },
      },
    })
  })

  test("rule.timestamp(...) preserves explicit DB timezone verification semantics", () => {
    const manifest = defineManifest((m) =>
      m.dbTable("row", "archive", "timestamps", {
        id: 1,
        agreed_at: rule.timestamp({ dbTimezone: "utc" }),
      }),
    )

    const out = normalizeExpectation(manifest, [])
    expect(out["archive.timestamps"][0]).toMatchObject({
      key: "row",
      columns: {
        agreed_at: { kind: "generated_timestamp", dbTimezone: "utc" },
      },
    })
  })

  test("rule.timestamp(...) override is not replaced by an ancestor value", () => {
    const manifest = defineManifest((m) =>
      m.dbTable("row", "archive", "timestamps", {
        id: 1,
        agreed_at: rule.timestamp({ leewayMs: 1000 }),
      }),
    )
    const precondition: ManifestEntries = [
      {
        key: "row",
        database: "archive",
        address: "timestamps",
        columns: { id: 1, agreed_at: null },
      },
    ]

    const out = normalizeExpectation(manifest, precondition)
    expect(out["archive.timestamps"][0].columns.agreed_at).toEqual({
      kind: "generated_timestamp",
      leewayMs: 1000,
      offsetMs: undefined,
      dbTimezone: undefined,
    })
  })

  test("applies inherited runtime bindings while keeping current-step markers", () => {
    const parent = defineManifest((m) =>
      m.dbTable("row", "archive", "runtime_markers", {
        id: rule.autoIncrement(),
        inherited_at: rule.timestamp({ leewayMs: 1000 }),
        current_value: null,
      }),
    )
    const manifest = extendManifest(parent, (m) =>
      m.override("row", {
        current_value: rule.integer({ min: 1, max: 100 }),
      }),
    )
    const precondition: ManifestEntries = [
      {
        key: "row",
        database: "archive",
        address: "runtime_markers",
        columns: {
          id: 42,
          inherited_at: "2026-07-14 12:00:00",
          current_value: null,
        },
      },
    ]

    const prepared = prepareEntriesForVerification(manifest, Observations.fromEntries(precondition))
    const preparedRow = prepared.find((entry) => entry.key === "row")
    expect(preparedRow?.columns.id).toEqual({ kind: "auto_increment" })
    expect(preparedRow?.columns.inherited_at).toEqual({
      kind: "generated_timestamp",
      leewayMs: 1000,
      offsetMs: undefined,
      dbTimezone: undefined,
    })
    expect(preparedRow?.columns.current_value).toEqual({
      kind: "generated_integer",
      options: { min: 1, max: 100 },
    })

    const materialized = normalizeExpectation(manifest, precondition)
    const materializedRow = materialized["archive.runtime_markers"][0]
    expect(materializedRow.columns.id).toBe(42)
    expect(materializedRow.columns.inherited_at).toBe("2026-07-14 12:00:00")
    expect(materializedRow.columns.current_value).toEqual({
      kind: "generated_integer",
      options: { min: 1, max: 100 },
    })
  })

  test("deterministic date overrides are not replaced by ancestor values", () => {
    const manifest = defineManifest((m) =>
      m.dbTable("row", "archive", "dates", {
        id: 1,
        due_on: rule.dateOffset(0),
        due_at: rule.datetimeOffset(0, "12:00:00"),
      }),
    )
    const precondition: ManifestEntries = [
      {
        key: "row",
        database: "archive",
        address: "dates",
        columns: { id: 1, due_on: null, due_at: null },
      },
    ]

    const prepared = prepareEntriesForVerification(manifest, Observations.fromEntries(precondition))
    const row = prepared.find((entry) => entry.key === "row")
    expect(row?.columns.due_on).toMatch(/^\d{4}-\d{2}-\d{2}$/)
    expect(row?.columns.due_at).toMatch(/^\d{4}-\d{2}-\d{2} 12:00:00$/)
  })

  test("ref to an explicit null literal resolves to null", () => {
    const manifest = defineManifest((m) =>
      m
        .dbTable("author", "archive", "writers", {
          id: 1,
          email: null,
        })
        .dbTable("article", "archive", "posts", ({ ref }) => ({
          id: 2,
          author_email: ref("author", "email"),
        })),
    )

    const out = normalizeExpectation(manifest, [])
    expect(out["archive.posts"][0]).toMatchObject({
      key: "article",
      columns: { id: 2, author_email: null },
    })
  })

  test("unresolved ref throws instead of leaking the marker", () => {
    const manifest = defineManifest((m) =>
      m
        .dbTable("author", "archive", "writers", {
          id: 1,
        })
        .dbTable("article", "archive", "posts", ({ ref }) => ({
          id: 2,
          // `email` is never declared on `author`, so the ref cannot resolve.
          author_email: ref("author", "email"),
        })),
    )

    expect(() => normalizeExpectation(manifest, [])).toThrow(
      /unresolved ref\("author", "email"\) at "article.author_email"/,
    )
  })

  test("generated_token not supplied by the precondition survives as a membership rule", () => {
    const manifest = defineManifest((m) =>
      m.dbTable("article", "archive", "posts", {
        id: 1,
        token: rule.token({ minLength: 20 }),
      }),
    )

    const out = normalizeExpectation(manifest, [])
    expect(out["archive.posts"][0]).toMatchObject({
      key: "article",
      columns: { token: { kind: "generated_token", options: { minLength: 20 } } },
    })
  })

  test("generated_email not supplied by the precondition survives as a membership rule", () => {
    const manifest = defineManifest((m) =>
      m.dbTable("article", "archive", "posts", {
        id: 1,
        email: rule.email("e2e", "example.com"),
      }),
    )

    const out = normalizeExpectation(manifest, [])
    expect(out["archive.posts"][0]).toMatchObject({
      key: "article",
      columns: { email: { kind: "generated_email", prefix: "e2e", domain: "example.com" } },
    })
  })

  test("current generated_email remains a membership rule despite a runtime value", () => {
    const manifest = defineManifest((m) =>
      m.dbTable("article", "archive", "posts", {
        id: 1,
        email: rule.email("e2e", "example.com"),
      }),
    )

    const precondition: ManifestEntries = [
      {
        key: "article",
        database: "archive",
        address: "posts",
        columns: { id: 1, email: "e2e-abc123@example.com" },
      },
    ]

    const out = normalizeExpectation(manifest, precondition)
    expect(out["archive.posts"][0]).toMatchObject({
      key: "article",
      columns: { email: { kind: "generated_email", prefix: "e2e", domain: "example.com" } },
    })
  })

  test("inherited generated_email resolves from runtime bindings", () => {
    const parent = defineManifest((m) =>
      m.dbTable("article", "archive", "posts", {
        id: 1,
        email: rule.email("e2e", "example.com"),
        status: 0,
      }),
    )
    const manifest = extendManifest(parent, (m) => m.override("article", { status: 1 }))
    const observations: ManifestEntries = [
      {
        key: "article",
        database: "archive",
        address: "posts",
        columns: { id: 1, email: "e2e-abc123@example.com", status: 0 },
      },
    ]

    const out = normalizeExpectation(manifest, observations)
    expect(out["archive.posts"][0]).toMatchObject({
      key: "article",
      columns: { email: "e2e-abc123@example.com", status: 1 },
    })
  })

  test("dateOffset resolves against the local timezone, not UTC", () => {
    const manifest = defineManifest((m) =>
      m.dbTable("row", "archive", "dates", {
        id: 1,
        due_on: rule.dateOffset(3),
      }),
    )

    const expected = new Date(Date.now() + 3 * 86400000)
    const pad = (v: number) => String(v).padStart(2, "0")
    const expectedDate = `${expected.getFullYear()}-${pad(expected.getMonth() + 1)}-${pad(expected.getDate())}`

    const out = normalizeExpectation(manifest, [])
    expect(out["archive.dates"][0].columns).toMatchObject({ due_on: expectedDate })
  })

  test("dateOffset can resolve against UTC for UTC-backed DATE columns", () => {
    const manifest = defineManifest((m) =>
      m.dbTable("row", "archive", "dates", {
        id: 1,
        due_on: rule.dateOffset(0, { timezone: "utc" }),
      }),
    )

    const out = normalizeExpectation(manifest, [])
    expect(out["archive.dates"][0].columns).toMatchObject({
      due_on: new Date().toISOString().slice(0, 10),
    })
  })

  test("generated setup markers resolve inside JSON objects", () => {
    const manifest = defineManifest((m) =>
      m.dbTable("row", "archive", "json_docs", {
        id: 1,
        payload: {
          due_on: rule.dateOffset(3),
        },
      }),
    )

    const expected = new Date(Date.now() + 3 * 86400000)
    const pad = (v: number) => String(v).padStart(2, "0")
    const expectedDate = `${expected.getFullYear()}-${pad(expected.getMonth() + 1)}-${pad(expected.getDate())}`

    const out = normalizeExpectation(manifest, [])
    expect(out["archive.json_docs"][0].columns).toMatchObject({
      payload: { due_on: expectedDate },
    })
  })

  test("objectFromEntries resolves refs in JSON object keys and values", () => {
    const manifest = defineManifest((m) =>
      m
        .dbTable("page", "archive", "pages", {
          id: 101,
        })
        .dbTable("pageVersion", "archive", "page_versions", ({ ref }) => ({
          id: 202,
          page_id: ref("page", "id"),
        }))
        .dbTable("lookup", "archive", "lookups", ({ ref }) => ({
          id: 303,
          mapping: rule.objectFromEntries([[ref("page", "id"), ref("pageVersion", "id")]]),
        })),
    )

    const out = normalizeExpectation(manifest, [])
    expect(out["archive.lookups"][0].columns).toMatchObject({
      id: 303,
      mapping: { "101": 202 },
    })
  })

  test("rows keep their entry keys regardless of declaration order", () => {
    const build = (flip: boolean) =>
      defineManifest((b) =>
        flip
          ? b
              .dbTable("tag2", "archive", "tags", { id: 17, name: "beta" })
              .dbTable("tag1", "archive", "tags", { id: 15, name: "alpha" })
          : b
              .dbTable("tag1", "archive", "tags", { id: 15, name: "alpha" })
              .dbTable("tag2", "archive", "tags", { id: 17, name: "beta" }),
      )

    for (const flip of [false, true]) {
      const out = normalizeExpectation(build(flip), [])
      const tag1 = out["archive.tags"].find((r) => r.key === "tag1")
      expect(tag1?.columns).toMatchObject({ id: 15, name: "alpha" })
    }
  })
})
