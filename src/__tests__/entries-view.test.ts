import { describe, expect, test } from "vitest"
import { manifestEntriesView, defineManifest, rule } from "../index.js"

const definition = defineManifest((m) =>
  m.dbTable("author", "primary", "authors", {
    author_id: rule.autoIncrement(),
    display_name: "Seam User",
  }),
)

describe("ManifestEntriesView", () => {
  test("reads and validates materialized values with typed addresses", () => {
    const view = manifestEntriesView(definition, [
      {
        key: "author",
        database: "primary",
        address: "authors",
        columns: { author_id: "42", display_name: "Seam User" },
      },
    ])

    expect(view.requireInteger("author", "author_id")).toBe(42)
    expect(view.requireString("author", "display_name")).toBe("Seam User")
    expect(view.string("author", "missing")).toBeUndefined()
  })

  test("reports the manifest-local address on type mismatches", () => {
    const view = manifestEntriesView(definition, [
      {
        key: "author",
        database: "primary",
        address: "authors",
        columns: { author_id: null },
      },
    ])

    expect(() => view.requireInteger("author", "author_id")).toThrow(
      "[manifest entries] author.author_id must be an integer",
    )
  })
})
