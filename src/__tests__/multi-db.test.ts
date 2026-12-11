import { beforeEach, describe, expect, test } from "vitest"
import { registerTestDatabases } from "./fixtures/database.js"
import { defineManifest, extendManifest } from "../index.js"
import { groupEntriesByAddress, parseDbAddress } from "../merge.js"

describe("multi database manifests", () => {
  beforeEach(() => registerTestDatabases("archive", "reports", "metrics"))

  test("keeps default-database table grouping keys unqualified", () => {
    const manifest = defineManifest((m) =>
      m.table("author", "authors", {
        author_id: 1,
      }),
    )

    expect(groupEntriesByAddress(manifest.entries)).toHaveProperty("authors")
    expect(groupEntriesByAddress(manifest.entries)).not.toHaveProperty("primary.authors")
  })

  test("qualifies non-default database table grouping keys", () => {
    const manifest = defineManifest((m) =>
      m.dbTable("account", "archive", "accounts", {
        id: 1,
        owner_id: 2,
      }),
    )

    expect(manifest.entries[0].database).toBe("archive")
    expect(groupEntriesByAddress(manifest.entries)).toHaveProperty("archive.accounts")
  })

  test("supports a non-default database through the existing db store", () => {
    const manifest = defineManifest((m) =>
      m.dbTable("feedback", "reports", "feedback", {
        id: 1,
        reviewer_email: "member@example.test",
      }),
    )

    expect(manifest.entries[0].database).toBe("reports")
    expect(groupEntriesByAddress(manifest.entries)).toHaveProperty("reports.feedback")
  })

  test("routes isolated metrics manifests back to the metrics database", () => {
    const manifest = defineManifest((m) => m.dbTable("views", "metrics", "page_views", { id: 1 }))
    expect(groupEntriesByAddress(manifest.entries)).toHaveProperty("metrics.page_views")
    expect(parseDbAddress("metrics.page_views")).toEqual({
      database: "metrics",
      table: "page_views",
    })
  })

  test("preserves database metadata through overrides", () => {
    const parent = defineManifest((m) =>
      m.dbTable("account", "archive", "accounts", {
        id: 1,
        owner_id: 2,
      }),
    )

    const child = extendManifest(parent, (m) =>
      m.override("account", {
        owner_id: 3,
      }),
    )

    expect(child.entries[0]).toMatchObject({
      key: "account",
      database: "archive",
      address: "accounts",
      columns: {
        id: 1,
        owner_id: 3,
      },
    })
  })
})
