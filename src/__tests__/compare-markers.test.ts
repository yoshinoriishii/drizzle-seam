import { describe, expect, test } from "vitest"
import { compareCell, rule } from "../index.js"
import { formatFailures } from "../failure.js"

const verificationOptions = {
  testWindow: { startedAt: new Date(0), endedAt: new Date() },
}

function localWallClock(value: Date): string {
  const pad = (part: number) => String(part).padStart(2, "0")
  return `${value.getFullYear()}-${pad(value.getMonth() + 1)}-${pad(value.getDate())} ${pad(value.getHours())}:${pad(value.getMinutes())}:${pad(value.getSeconds())}`
}

describe("manifest marker verification", () => {
  test("normalizes datetime-shaped fixture values for DATE columns", () => {
    const colMeta = {
      name: "token_expired_at",
      dataType: "date",
      hasDefault: false,
      defaultValue: undefined,
      defaultIsSql: false,
      hasOnUpdate: false,
      isAutoIncrement: false,
      isGenerated: false,
      notNull: true,
    }

    expect(
      compareCell("2026-07-22 07:37:44", "2026-07-22", {
        path: "creditCardPayment.token_expired_at",
        colMeta,
        options: verificationOptions,
      }),
    ).toEqual([])
  })

  test("normalizes runtime numeric refs for varchar columns", () => {
    const colMeta = {
      name: "category_ids",
      dataType: "varchar",
      hasDefault: false,
      defaultValue: undefined,
      defaultIsSql: false,
      hasOnUpdate: false,
      isAutoIncrement: false,
      isGenerated: false,
      notNull: false,
    }

    expect(
      compareCell(13066, "13066", {
        path: "draft.category_ids",
        colMeta,
        options: verificationOptions,
      }),
    ).toEqual([])
  })

  test("normalizes runtime numeric refs stored as strings inside JSON", () => {
    const colMeta = {
      name: "categories",
      dataType: "json",
      hasDefault: false,
      defaultValue: undefined,
      defaultIsSql: false,
      hasOnUpdate: false,
      isAutoIncrement: false,
      isGenerated: false,
      notNull: false,
    }

    expect(
      compareCell([13066], ["13066"], {
        path: "article.categories",
        colMeta,
        options: verificationOptions,
      }),
    ).toEqual([])
    expect(
      formatFailures(
        compareCell([13066], ["013066"], {
          path: "article.categories",
          colMeta,
          options: verificationOptions,
        }),
      ),
    ).toContain('expected 13066, got "013066"')
  })

  test("token marker validates runtime-generated token shape", () => {
    const marker = rule.token({ minLength: 4, maxLength: 8, pattern: "^[a-f0-9]+$" })

    expect(
      compareCell(marker, "abc123", {
        path: "draft.token",
        colMeta: undefined,
        options: verificationOptions,
      }),
    ).toEqual([])
    expect(
      formatFailures(
        compareCell(marker, "not-hex-token", {
          path: "draft.token",
          colMeta: undefined,
          options: verificationOptions,
        }),
      ),
    ).toContain("token length")
  })

  test("email marker validates generated email prefix and domain", () => {
    const marker = rule.email("e2e-", "example.com")

    expect(
      compareCell(marker, "e2e-ab12@example.com", {
        path: "author.email",
        colMeta: undefined,
        options: verificationOptions,
      }),
    ).toEqual([])
    expect(
      formatFailures(
        compareCell(marker, "other@example.com", {
          path: "author.email",
          colMeta: undefined,
          options: verificationOptions,
        }),
      ),
    ).toContain("expected generated email")
  })

  test("integer marker validates runtime-generated integer range", () => {
    const marker = rule.integer({ min: 10, max: 20 })

    expect(
      compareCell(marker, 12, {
        path: "issue.id",
        colMeta: undefined,
        options: verificationOptions,
      }),
    ).toEqual([])
    expect(
      formatFailures(
        compareCell(marker, 9, {
          path: "issue.id",
          colMeta: undefined,
          options: verificationOptions,
        }),
      ),
    ).toContain("integer 9 < min 10")
  })

  test("timestamp marker compares local DB wall-clock by default", () => {
    const marker = rule.timestamp({ leewayMs: 1000 })
    const actual = new Date("2026-07-01T03:00:30.000Z")
    const window = {
      testWindow: {
        startedAt: new Date("2026-07-01T03:00:00.000Z"),
        endedAt: new Date("2026-07-01T03:01:00.000Z"),
      },
    }

    expect(
      compareCell(marker, localWallClock(actual), {
        path: "row.created_at",
        colMeta: undefined,
        options: window,
      }),
    ).toEqual([])
  })

  test("timestamp marker can compare UTC wall-clock DB values explicitly", () => {
    const marker = rule.timestamp({ dbTimezone: "utc", leewayMs: 1000 })
    const window = {
      testWindow: {
        startedAt: new Date("2026-07-01T03:00:00.000Z"),
        endedAt: new Date("2026-07-01T03:01:00.000Z"),
      },
    }

    expect(
      compareCell(marker, "2026-07-01 03:00:30", {
        path: "seal_use_application.applied_datetime",
        colMeta: undefined,
        options: window,
      }),
    ).toEqual([])
  })
})
