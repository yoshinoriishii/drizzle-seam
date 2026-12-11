import { describe, expect, test } from "vitest"
import "./fixtures/stores.js"
import {
  defineManifest,
  extendManifest,
  type ManifestDefinition,
  rule,
  verifyManifest,
} from "../index.js"
import { currentCommitIndex, currentLayerEntryKeys, definitionLayers } from "../layers.js"

function cell(definition: ManifestDefinition, key: string, column: string): unknown {
  return definition.entries.find((entry) => entry.key === key)?.columns[column]
}

/** The README's central example, verbatim. */
function readmeExample() {
  const draft = defineManifest("draft", (m) =>
    m
      .table("author", "authors", {
        author_id: rule.autoIncrement(),
      })
      .table("article", "articles", ({ ref }) => ({
        id: rule.autoIncrement(),
        author_id: ref("author", "author_id"),
        access_level: 1,
      })),
  )

  const states = extendManifest(draft, (m) =>
    m.state("accessChanged", { article: { access_level: 2 } }).state("submitted", {
      article: { title: "Stitch" },
      author: { created_at: rule.timestamp() },
    }),
  )

  return { draft, states }
}

describe("manifest DSL: README example", () => {
  test("names the initial state and each declared state", () => {
    const { draft, states } = readmeExample()

    expect(draft.name).toBe("draft")
    expect(Object.keys(states)).toEqual(["accessChanged", "submitted"])
    expect(states.accessChanged.name).toBe("accessChanged")
    expect(states.submitted.name).toBe("submitted")
  })

  test("each state inherits the previous one; later changes never flow backwards", () => {
    const { draft, states } = readmeExample()

    expect(cell(draft, "article", "access_level")).toBe(1)
    expect(cell(states.accessChanged, "article", "access_level")).toBe(2)
    expect(cell(states.submitted, "article", "access_level")).toBe(2)

    expect(cell(states.submitted, "article", "title")).toBe("Stitch")
    expect(cell(states.submitted, "author", "created_at")).toEqual({
      kind: "generated_timestamp",
    })
    expect(cell(states.accessChanged, "article", "title")).toBeUndefined()
    expect(cell(states.accessChanged, "author", "created_at")).toBeUndefined()
    expect(cell(draft, "article", "title")).toBeUndefined()
  })

  test("deriving never mutates the parent", () => {
    const { draft } = readmeExample()
    const snapshot = structuredClone({ entries: draft.entries, layers: draft.layers })

    extendManifest(draft, (m) => m.override("article", { access_level: 9 }))
    extendManifest(draft, (m) => m.state("other", { article: { access_level: 8 } }))

    expect({ entries: draft.entries, layers: draft.layers }).toEqual(snapshot)
  })
})

describe("manifest DSL: builder contract", () => {
  test("an unnamed defineManifest(callback) defines a shared fixture", () => {
    const base = defineManifest((m) => m.dbTable("article", "archive", "posts", { id: 1 }))

    expect(base.name).toBeUndefined()
    expect(base.entries.map((entry) => entry.key)).toEqual(["article"])
  })

  test("extendManifest without .state() returns one unnamed definition", () => {
    const { draft } = readmeExample()

    const changed = extendManifest(draft, (m) => m.override("article", { access_level: 2 }))

    expect(changed.name).toBeUndefined()
    expect(cell(changed, "article", "access_level")).toBe(2)
    expect(cell(draft, "article", "access_level")).toBe(1)
  })

  test("changes before the first .state() form the shared baseline", () => {
    const base = defineManifest((m) =>
      m.dbTable("article", "archive", "posts", { id: 1, access_level: 0, email: "a@example.com" }),
    )

    const states = extendManifest(base, (m) =>
      m
        .override("article", { access_level: 1 })
        .state("first")
        .override("article", { email: "first@example.com" })
        .dbTable("note", "archive", "notes", { id: 5 })
        .state("second")
        .resource("notice", "mailpit", "messages", { to: "second@example.com" }),
    )

    expect(cell(states.first, "article", "access_level")).toBe(1)
    expect(cell(states.second, "article", "access_level")).toBe(1)
    expect(cell(states.first, "article", "email")).toBe("first@example.com")
    expect(states.first.entries.map((entry) => entry.key)).toEqual(["article", "note"])
    expect(states.second.entries.map((entry) => entry.key)).toEqual(["article", "note", "notice"])

    // Each state's own layer holds only what was written after its .state().
    expect(currentLayerEntryKeys(states.first)).toEqual(new Set(["article", "note"]))
    expect(currentLayerEntryKeys(states.second)).toEqual(new Set(["notice"]))
  })

  test("duplicate state names computed at runtime are rejected at runtime", () => {
    const { draft } = readmeExample()
    // Literal duplicates are compile errors (see the type-only block below);
    // names only known as `string` fall through to the runtime check.
    const first: string = "same"
    const second: string = "same"

    expect(() =>
      extendManifest(draft, (m) =>
        m
          .state(first, { article: { access_level: 2 } })
          .state(second, { article: { access_level: 3 } }),
      ),
    ).toThrow('duplicate manifest name "same"')
  })

  test("a callback that does not return the builder is rejected", () => {
    expect(() => defineManifest(() => ({}) as never)).toThrow("callback must return the builder")
    const { draft } = readmeExample()
    expect(() => extendManifest(draft, () => undefined as never)).toThrow(
      "callback must return the builder",
    )
  })

  test("the old .done() / .step() surface is gone", () => {
    defineManifest((m) => {
      expect("done" in m).toBe(false)
      return m
    })
    const { draft } = readmeExample()
    extendManifest(draft, (m) => {
      expect("done" in m).toBe(false)
      expect("step" in m).toBe(false)
      const named = m.state("x")
      expect("done" in named).toBe(false)
      expect("step" in named).toBe(false)
      return named
    })
  })

  test("naming the initial state changes neither commit order nor delta scope", () => {
    const build = (name?: string) => {
      const root =
        name === undefined
          ? defineManifest((m) => m.dbTable("article", "archive", "posts", { id: 1, status: 0 }))
          : defineManifest(name, (m) =>
              m.dbTable("article", "archive", "posts", { id: 1, status: 0 }),
            )
      return extendManifest(root, (m) =>
        m
          .state("a", { article: { status: 1 } })
          .state("b")
          .dbTable("log", "archive", "logs", { id: 2 }),
      )
    }
    const anonymous = build()
    const named = build("draft")

    for (const state of ["a", "b"] as const) {
      expect(currentCommitIndex(named[state])).toBe(currentCommitIndex(anonymous[state]))
      expect(currentLayerEntryKeys(named[state])).toEqual(currentLayerEntryKeys(anonymous[state]))
      expect(definitionLayers(named[state]).map((layer) => layer.writes)).toEqual(
        definitionLayers(anonymous[state]).map((layer) => layer.writes),
      )
    }
    expect([currentCommitIndex(named.a), currentCommitIndex(named.b)]).toEqual([0, 1])
  })
})

// Type-only conformance cases must never execute as runtime fixtures.
// eslint-disable-next-line no-constant-condition
if (false) {
  const { draft, states } = readmeExample()
  const accept = (_definition: ManifestDefinition) => {}

  accept(draft)
  accept(states.submitted)
  accept(extendManifest(draft, (m) => m.override("article", { access_level: 2 })))

  type StateNames = keyof typeof states
  const exact: [StateNames] extends ["accessChanged" | "submitted"]
    ? ["accessChanged" | "submitted"] extends [StateNames]
      ? true
      : false
    : false = true
  void exact

  // @ts-expect-error unknown state names are compile errors
  void states.unknown
  // @ts-expect-error a definition without .state() is not a record of states
  void extendManifest(draft, (m) => m.override("article", { access_level: 2 })).submitted

  // @ts-expect-error unknown tables are compile errors
  defineManifest((m) => m.table("x", "no_such_table", {}))
  // @ts-expect-error unknown columns are compile errors
  defineManifest((m) => m.table("x", "authors", { no_such_column: 1 }))
  defineManifest((m) =>
    m.table("author", "authors", { author_id: 1 }).table("article", "articles", ({ ref }) => ({
      // @ts-expect-error unknown ref columns are compile errors
      author_id: ref("author", "no_such_column"),
    })),
  )
  extendManifest(states.submitted, (m) =>
    m.state("next", {
      // @ts-expect-error unknown keys in a state delta are compile errors
      no_such_key: { access_level: 3 },
    }),
  )
  extendManifest(states.submitted, (m) =>
    // @ts-expect-error unknown columns in a state delta are compile errors
    m.state("next", { article: { no_such_column: 3 } }),
  )

  // --- duplicate state names
  extendManifest(draft, (m) =>
    // @ts-expect-error a literal state name may be declared only once
    m.state("same").state("same"),
  )
  extendManifest(draft, (m) =>
    m
      .state("first")
      .state("second")
      // @ts-expect-error duplicates are caught across non-adjacent states too
      .state("first"),
  )
  const dynamicName: string = "dynamic"
  extendManifest(draft, (m) => m.state(dynamicName).state("next").state("other"))

  // --- column value types (schema-typed .table())
  defineManifest((m) =>
    m.table("author", "authors", {
      // @ts-expect-error an email rule cannot fill an integer column
      author_id: rule.email("test", "example.test"),
    }),
  )
  defineManifest((m) =>
    // @ts-expect-error an integer rule cannot fill a string column
    m.table("author", "authors", { email: rule.autoIncrement() }),
  )
  defineManifest((m) =>
    m
      .table("author", "authors", { author_id: rule.autoIncrement(), email: "a@example.test" })
      // @ts-expect-error an integer column cannot reference a string column
      .table("article", "articles", ({ ref }) => ({ author_id: ref("author", "email") })),
  )
  extendManifest(draft, (m) =>
    // @ts-expect-error overrides check value types too
    m.override("article", ({ ref }) => ({ access_level: ref("article", "title") })),
  )
  extendManifest(draft, (m) =>
    // @ts-expect-error state deltas check value types too
    m.state("next", { article: { access_level: rule.token() } }),
  )
  // Matching kinds, JSON payloads and runtime-validated sources stay accepted.
  defineManifest((m) =>
    m
      .table("author", "authors", {
        author_id: rule.autoIncrement(),
        email: rule.email("seam", "example.test"),
        display_name: rule.token(),
        access_level: rule.integer({ min: 1, max: 3 }),
        created_at: rule.timestamp(),
      })
      .dbTable("legacy", "archive", "legacy_items", { code: "A1" })
      .table("article", "articles", ({ ref }) => ({
        author_id: ref("author", "author_id"),
        access_level: ref("author", "access_level"),
        reviewer_email: ref("author", "email"),
        token: ref("legacy", "code"),
        payload: { at: rule.timestamp(), to: ref("author", "email"), n: rule.integer() },
      })),
  )

  // --- verification result narrowing
  void (async () => {
    const result = await verifyManifest(states.submitted, [], {
      testWindow: { startedAt: new Date(), endedAt: new Date() },
    })
    if (!result.passed) {
      const paths: string[] = result.failures.map((failure) => failure.path)
      const details: string = result.details
      void paths
      void details
    } else {
      const none: undefined = result.failures
      void none
    }
  })
}
