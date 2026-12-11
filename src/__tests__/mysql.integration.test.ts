import mysql from "mysql2/promise"
import { afterAll, beforeAll, describe, expect, test } from "vitest"
import {
  defineManifest,
  extendManifest,
  registerDatabase,
  setupManifest,
  verifyManifest,
  rule,
} from "../index.js"
import { unregisterDatabases } from "../database.js"
import { clearTableMetaCache } from "../table-meta.js"
import * as schema from "./fixtures/schema.js"

// e.g. SEAM_TEST_MYSQL_URL=mysql://root@127.0.0.1:3306/drizzle_seam_test
const url = process.env.SEAM_TEST_MYSQL_URL

describe.skipIf(!url)("MySQL integration", () => {
  let pool: mysql.Pool

  beforeAll(async () => {
    pool = mysql.createPool({ uri: url, connectionLimit: 2 })
    await pool.query("DROP TABLE IF EXISTS articles, authors")
    await pool.query(`
      CREATE TABLE authors (
        author_id INT AUTO_INCREMENT PRIMARY KEY,
        display_name VARCHAR(255),
        email VARCHAR(255),
        access_level TINYINT,
        created_at DATETIME
      )`)
    await pool.query(`
      CREATE TABLE articles (
        id INT AUTO_INCREMENT PRIMARY KEY,
        access_level TINYINT NOT NULL DEFAULT 0,
        is_featured TINYINT DEFAULT 0,
        title VARCHAR(255),
        reviewer_email VARCHAR(255),
        token VARCHAR(255),
        author_id INT,
        payload JSON
      )`)
    unregisterDatabases()
    clearTableMetaCache()
    registerDatabase({ name: "primary", pool, schema })
  })

  afterAll(async () => {
    unregisterDatabases()
    await pool?.end()
  })

  const before = defineManifest((m) =>
    m
      .table("author", "authors", {
        author_id: rule.autoIncrement(),
        display_name: "Seam",
        email: rule.email("seam", "example.test"),
      })
      .table("article", "articles", ({ ref }) => ({
        id: rule.autoIncrement(),
        access_level: 1,
        author_id: ref("author", "author_id"),
        token: rule.token(),
        payload: { author: ref("author", "author_id"), tags: ["a"] },
      })),
  )

  const after = extendManifest(before, (m) =>
    m.state("submitted", {
      article: { title: "Stitch", access_level: 2 },
      author: { created_at: rule.timestamp({ leewayMs: 5_000 }) },
    }),
  ).submitted

  test("setup inserts, then verification observes an app-side change", async () => {
    const precondition = await setupManifest(before)
    const authorId = precondition.find((e) => e.key === "author")?.columns.author_id
    const articleId = precondition.find((e) => e.key === "article")?.columns.id
    expect(typeof authorId).toBe("number")
    expect(typeof articleId).toBe("number")

    const startedAt = new Date()
    await pool.query("UPDATE articles SET title = 'Stitch', access_level = 2 WHERE id = ?", [
      articleId,
    ])
    // mysql2 writes Date values as process-local wall clock, matching rule.timestamp()'s default.
    await pool.query("UPDATE authors SET created_at = ? WHERE author_id = ?", [
      new Date(),
      authorId,
    ])
    const endedAt = new Date()

    const result = await verifyManifest(after, precondition, {
      testWindow: { startedAt, endedAt },
      depth: "full",
    })
    expect(result.details).toBeUndefined()
    expect(result.passed).toBe(true)
  })

  test("a diverging live value fails as a cell mismatch", async () => {
    const precondition = await setupManifest(before)
    const articleId = precondition.find((e) => e.key === "article")?.columns.id
    await pool.query("UPDATE articles SET access_level = 3 WHERE id = ?", [articleId])

    const result = await verifyManifest(before, precondition, {
      testWindow: { startedAt: new Date(), endedAt: new Date() },
    })
    expect(result.passed).toBe(false)
    expect(result.failures?.map((f) => f.kind)).toContain("cell_mismatch")
  })
})
