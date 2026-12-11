import { describe, expect, test } from "vitest"
import { defineManifest, extendManifest, type ManifestDefinition, rule } from "../index.js"
import { columnHistories } from "../layers.js"
import { currentCommitIndex } from "../layers.js"

// Type-only conformance cases must never execute as runtime fixtures.
// eslint-disable-next-line no-constant-condition
if (false) {
  const typedParent = defineManifest((m) =>
    m.table("author", "authors", ({ ref: _ref }) => ({ author_id: 1 })),
  )

  extendManifest(typedParent, (m) =>
    m
      // @ts-expect-error known duplicate keys remain forbidden
      .dbTable("author", "primary", "authors", { author_id: 2 }),
  )
  extendManifest(typedParent, (m) =>
    m.dbTable("another", "primary", "authors", ({ ref }) => ({
      // @ts-expect-error known source columns remain checked
      author_id: ref("author", "not_a_column"),
    })),
  )
  const erased: ManifestDefinition = typedParent
  extendManifest(erased, (m) =>
    m
      .override("author", { author_id: 2 })
      .dbTable("runtimeChild", "primary", "authors", ({ ref }) => ({
        author_id: ref("author", "author_id"),
      })),
  )

  defineManifest((m) =>
    m
      // @ts-expect-error table callbacks reject columns absent from the schema
      .table("author", "authors", ({ ref: _ref }) => ({
        author_id: 1,
        definitely_not_a_column: "invalid",
      })),
  )

  extendManifest(typedParent, (m) =>
    m
      // @ts-expect-error extended manifest callbacks keep strict table columns
      .table("secondAuthor", "authors", ({ ref: _ref }) => ({
        author_id: 2,
        definitely_not_a_column: "invalid",
      })),
  )

  extendManifest(typedParent, (m) =>
    m
      .state("next")
      // @ts-expect-error named manifest callbacks keep strict table columns
      .table("secondAuthor", "authors", ({ ref: _ref }) => ({
        author_id: 2,
        definitely_not_a_column: "invalid",
      })),
  )
}

function parent() {
  return defineManifest((m) =>
    m
      .dbTable("author", "archive", "writers", {
        id: 9,
        email: "author@example.com",
      })
      .dbTable("article", "archive", "posts", {
        id: 1,
        access_level: 0,
        email: "base@example.com",
      }),
  )
}

describe(".state(name, delta) shorthand", () => {
  test("delta form produces the same entries as the chained override form", () => {
    const chained = extendManifest(parent(), (m) =>
      m
        .state("accessLevel")
        .override("article", { access_level: 2 })
        .state("completed")
        .override("article", { email: "done@example.com" }),
    )

    const shorthand = extendManifest(parent(), (m) =>
      m
        .state("accessLevel", { article: { access_level: 2 } })
        .state("completed", { article: { email: "done@example.com" } }),
    )

    expect(shorthand.accessLevel.entries).toEqual(chained.accessLevel.entries)
    expect(shorthand.completed.entries).toEqual(chained.completed.entries)
    expect(shorthand.accessLevel.name).toBe("accessLevel")
    expect(shorthand.completed.name).toBe("completed")
  })

  test("delta values may be ref callbacks", () => {
    const manifests = extendManifest(parent(), (m) =>
      m.state("authorLinked", {
        article: ({ ref }) => ({ email: ref("author", "email") }),
      }),
    )

    const article = manifests.authorLinked.entries.find((e) => e.key === "article")
    expect(article?.columns.email).toEqual({
      kind: "ref",
      key: "author",
      column: "email",
    })
  })

  test("delta overrides record layer writes with source: override", () => {
    const manifests = extendManifest(parent(), (m) =>
      m.state("accessLevel", { article: { access_level: 2 } }),
    )

    const history = columnHistories(manifests.accessLevel).get("article.access_level") ?? []
    expect(history.at(-1)?.source).toBe("override")
  })

  test("delta commits keep increasing commit indexes", () => {
    const manifests = extendManifest(parent(), (m) =>
      m
        .state("a", { article: { access_level: 1 } })
        .state("b", { article: { access_level: 2 } })
        .state("c")
        .override("article", { access_level: 3 }),
    )

    expect(currentCommitIndex(manifests.a)).toBe(0)
    expect(currentCommitIndex(manifests.b)).toBe(1)
    expect(currentCommitIndex(manifests.c)).toBe(2)
  })
})

describe("runtime-validated entries", () => {
  test("support cross-database refs and markers nested in JSON without casts", () => {
    const base = defineManifest((m) =>
      m.dbTable("payment", "primary", "payments", {
        id: rule.autoIncrement(),
        status: 0,
        history: [],
      }),
    )

    const manifest = extendManifest(base, (m) =>
      m
        .dbTable("account", "archive", "accounts", {
          id: rule.autoIncrement(),
        })
        .override("payment", ({ ref }) => ({
          status: 6,
          account_id: ref("account", "id"),
          history: [{ label: "registered", datetime: rule.timestamp({ leewayMs: 5000 }) }],
        })),
    )

    expect(manifest.entries.find((entry) => entry.key === "payment")?.columns).toMatchObject({
      status: 6,
      account_id: { kind: "ref", key: "account", column: "id" },
      history: [{ label: "registered", datetime: { kind: "generated_timestamp" } }],
    })
  })
})
