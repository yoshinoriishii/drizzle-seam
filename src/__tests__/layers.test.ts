import { describe, expect, test } from "vitest"
import { defineManifest, extendManifest, rule } from "../builders.js"
import { columnHistories, currentLayerId, definitionLayers, lastWriteFor } from "../layers.js"

function history(def: Parameters<typeof columnHistories>[0], entry: string, column: string) {
  return columnHistories(def).get(`${entry}.${column}`) ?? []
}

describe("layers: defineManifest (root)", () => {
  test("carries a single own layer with table writes", () => {
    const def = defineManifest((m) =>
      m.table("author", "authors", {
        author_id: rule.autoIncrement(),
        access_level: 2,
      }),
    )

    const layerId = currentLayerId(def)
    expect(layerId).toMatch(/^[0-9a-f-]{36}$/)
    expect(definitionLayers(def)).toHaveLength(1)

    expect(history(def, "author", "author_id")).toEqual([{ buildId: layerId, source: "table" }])
    expect(history(def, "author", "access_level")).toEqual([{ buildId: layerId, source: "table" }])
  })

  test("does not mutate the parent's layers when extending", () => {
    const root = defineManifest((m) =>
      m.table("author", "authors", { author_id: rule.autoIncrement(), access_level: 2 }),
    )
    const rootLayersBefore = root.layers

    extendManifest(root, (m) => m.override("author", { access_level: 1 }))

    expect(root.layers).toBe(rootLayersBefore)
    expect(definitionLayers(root)).toHaveLength(1)
  })
})

describe("layers: extendManifest (single override)", () => {
  test("appends an override write on the child's own layer", () => {
    const root = defineManifest((m) =>
      m.table("author", "authors", { author_id: rule.autoIncrement(), access_level: 2 }),
    )
    const rootLayerId = currentLayerId(root)!

    const child = extendManifest(root, (m) => m.override("author", { access_level: 1 }))
    const childLayerId = currentLayerId(child)!
    expect(childLayerId).not.toBe(rootLayerId)

    expect(history(child, "author", "access_level")).toEqual([
      { buildId: rootLayerId, source: "table" },
      { buildId: childLayerId, source: "override" },
    ])
  })

  test("does not touch unrelated columns", () => {
    const root = defineManifest((m) =>
      m.table("author", "authors", { author_id: rule.autoIncrement(), access_level: 2 }),
    )
    const rootLayerId = currentLayerId(root)!

    const child = extendManifest(root, (m) => m.override("author", { access_level: 1 }))

    expect(history(child, "author", "author_id")).toEqual([
      { buildId: rootLayerId, source: "table" },
    ])
    expect(lastWriteFor(child, "author", "author_id")).toEqual({
      layerId: rootLayerId,
      source: "table",
    })
  })
})

describe("layers: multi-generation chain", () => {
  test("3-deep override stacks 3 writes in history", () => {
    const root = defineManifest((m) =>
      m.table("article", "articles", {
        id: rule.autoIncrement(),
        title: "First Draft",
      }),
    )
    const child = extendManifest(root, (m) => m.override("article", { title: "Revised Draft" }))
    const grandchild = extendManifest(child, (m) => m.override("article", { title: "Final Draft" }))

    const ids = [currentLayerId(root), currentLayerId(child), currentLayerId(grandchild)] as const
    expect(new Set(ids).size).toBe(3) // all unique
    expect(definitionLayers(grandchild)).toHaveLength(3)

    const writes = history(grandchild, "article", "title")
    expect(writes).toHaveLength(3)
    expect(writes.map((w) => w.buildId)).toEqual(ids)
    expect(writes.map((w) => w.source)).toEqual(["table", "override", "override"])
  })
})

describe("layers: named-manifest chain", () => {
  test("each .state(name) commit produces its own layer", () => {
    const root = defineManifest((m) =>
      m.table("article", "articles", {
        id: rule.autoIncrement(),
        access_level: 2,
        is_featured: 0,
      }),
    )

    const named = extendManifest(root, (m) =>
      m
        .state("first")
        .override("article", { access_level: 1 })
        .state("second")
        .override("article", { is_featured: 1 }),
    )

    const firstLayerId = currentLayerId(named.first)!
    const secondLayerId = currentLayerId(named.second)!
    expect(firstLayerId).not.toBe(secondLayerId)
    expect(firstLayerId).not.toBe(currentLayerId(root))

    expect(
      history(named.first, "article", "access_level").map((w) => ({
        source: w.source,
        buildId: w.buildId,
      })),
    ).toEqual([
      { source: "table", buildId: currentLayerId(root) },
      { source: "override", buildId: firstLayerId },
    ])

    // access_level override happened in first; second only added is_featured
    expect(
      history(named.second, "article", "is_featured").map((w) => ({
        source: w.source,
        buildId: w.buildId,
      })),
    ).toEqual([
      { source: "table", buildId: currentLayerId(root) },
      { source: "override", buildId: secondLayerId },
    ])

    // second cumulatively contains first's override too
    expect(history(named.second, "article", "access_level").map((w) => w.buildId)).toEqual([
      currentLayerId(root),
      firstLayerId,
    ])
  })

  test("table() inside named manifest records source: 'table' on that commit's layer", () => {
    const root = defineManifest((m) =>
      m.table("author", "authors", { author_id: rule.autoIncrement() }),
    )

    const named = extendManifest(root, (m) =>
      m.state("first").table("article", "articles", {
        id: rule.autoIncrement(),
        access_level: 2,
      }),
    )

    const firstLayerId = currentLayerId(named.first)!
    expect(history(named.first, "article", "access_level")).toEqual([
      { buildId: firstLayerId, source: "table" },
    ])
  })
})
