/**
 * Store adapter for MailPit (SMTP setup, HTTP API verification).
 *
 * Entry contract — `.resource(key, "mailpit", "messages", columns)`:
 * - `to` / `cc` / `bcc`  recipient address or exact address list
 * - `from`               sender address
 * - `subject`            exact subject
 * - `subject_contains`   substring expected in the subject
 * - `text` / `html`      exact body content after line-ending normalization
 * - `text_contains` / `html_contains` / `body_contains` / `snippet_contains`
 *                        substring expected in the corresponding body field.
 *                        Arrays are joined, so refs can compose dynamic text.
 * - `attachments`        exact attachment count
 * - `created_leeway_ms`  optional window padding; defaults to 5 seconds
 *
 * Setup: send a simple RFC822 message to MailPit via SMTP. Verify: find
 * exactly one message created during the verification's test window that satisfies
 * every declared predicate. Unrelated messages in MailPit are ignored; duplicate
 * matching messages fail verification.
 */

import { Socket } from "node:net"
import { randomUUID } from "node:crypto"
import type { ManifestEntry, ExpectedRow } from "../types.js"
import { fail, formatFailure, type VerificationFailure } from "../failure.js"
import type { VerificationOptions, StoreAdapter, StoreVerificationResult } from "./registry.js"

const ALLOWED_COLUMNS = new Set([
  "to",
  "cc",
  "bcc",
  "from",
  "subject",
  "subject_contains",
  "text",
  "text_contains",
  "html",
  "html_contains",
  "body_contains",
  "snippet_contains",
  "attachments",
  "created_leeway_ms",
  "raw",
])

type MailpitAddress = {
  Name?: string
  Address?: string
}

type MailpitListMessage = {
  ID: string
  From?: MailpitAddress
  To?: MailpitAddress[] | null
  Cc?: MailpitAddress[] | null
  Bcc?: MailpitAddress[] | null
  Subject?: string
  Created?: string
  Date?: string
  Snippet?: string
  Attachments?: number
}

type MailpitMessage = MailpitListMessage & {
  Text?: string
  HTML?: string
}

type MailpitListResponse = {
  total?: number
  messages?: MailpitListMessage[]
}

export interface MailpitStoreOptions {
  /** MailPit HTTP API base URL. */
  readonly apiUrl?: string
  readonly smtpHost?: string
  readonly smtpPort?: number
  /** Most recent messages scanned per verification. */
  readonly assertLimit?: number
}

type MailpitConfig = Required<MailpitStoreOptions>

function rowLabel(address: string, row: ExpectedRow): string {
  return `mailpit:${address}[${row.key}]`
}

function joinSegments(value: unknown): string {
  if (Array.isArray(value)) return value.map((segment) => String(segment)).join("")
  return String(value)
}

function stringValue(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined
  return joinSegments(value)
}

function normalizeAddress(value: string): string {
  return value.trim().toLowerCase()
}

function expectedAddresses(value: unknown, column: string): string[] | undefined {
  if (value === undefined || value === null) return undefined
  const values = Array.isArray(value) ? value : [value]
  return values.map((v) => {
    if (typeof v !== "string") {
      throw new Error(`[mailpit] "${column}" expects string address values`)
    }
    return normalizeAddress(v)
  })
}

function actualAddresses(value: MailpitAddress[] | null | undefined): string[] {
  return (value ?? [])
    .map((addr) => addr.Address)
    .filter((addr): addr is string => typeof addr === "string" && addr.length > 0)
    .map(normalizeAddress)
}

function sameAddressSet(actual: string[], expected: string[]): boolean {
  if (actual.length !== expected.length) return false
  const a = [...actual].sort()
  const e = [...expected].sort()
  return e.every((value, index) => a[index] === value)
}

function normalizeText(value: string): string {
  return value.replace(/\r\n/g, "\n").replace(/\r/g, "\n").trimEnd()
}

function encodedHeader(value: string): string {
  return /^[\x20-\x7E]*$/.test(value)
    ? value
    : `=?UTF-8?B?${Buffer.from(value, "utf8").toString("base64")}?=`
}

function splitBase64(value: string): string {
  return value.replace(/.{1,76}/g, "$&\r\n").trimEnd()
}

function buildRawMessage(columns: Record<string, unknown>): string {
  const from = stringValue(columns.from) ?? "drizzle-seam@example.local"
  const to = expectedAddresses(columns.to, "to") ?? []
  if (to.length === 0) {
    throw new Error(`[mailpit] setup entry requires at least one "to" address`)
  }
  const cc = expectedAddresses(columns.cc, "cc") ?? []
  const bcc = expectedAddresses(columns.bcc, "bcc") ?? []
  const subject = stringValue(columns.subject) ?? stringValue(columns.subject_contains) ?? ""
  const text =
    stringValue(columns.text) ??
    stringValue(columns.text_contains) ??
    stringValue(columns.body_contains) ??
    stringValue(columns.snippet_contains) ??
    ""
  const html = stringValue(columns.html)
  const messageId = `<${randomUUID()}@drizzle-seam.mailpit>`

  const headers = [
    `From: ${from}`,
    `To: ${to.join(", ")}`,
    ...(cc.length > 0 ? [`Cc: ${cc.join(", ")}`] : []),
    ...(bcc.length > 0 ? [`Bcc: ${bcc.join(", ")}`] : []),
    `Subject: ${encodedHeader(subject)}`,
    `Message-ID: ${messageId}`,
    `Date: ${new Date().toUTCString()}`,
    "MIME-Version: 1.0",
  ]

  if (html !== undefined) {
    const boundary = `drizzle-seam-${randomUUID()}`
    return [
      ...headers,
      `Content-Type: multipart/alternative; boundary="${boundary}"`,
      "",
      `--${boundary}`,
      "Content-Type: text/plain; charset=UTF-8",
      "Content-Transfer-Encoding: base64",
      "",
      splitBase64(Buffer.from(text, "utf8").toString("base64")),
      `--${boundary}`,
      "Content-Type: text/html; charset=UTF-8",
      "Content-Transfer-Encoding: base64",
      "",
      splitBase64(Buffer.from(html, "utf8").toString("base64")),
      `--${boundary}--`,
      "",
    ].join("\r\n")
  }

  return [
    ...headers,
    "Content-Type: text/plain; charset=UTF-8",
    "Content-Transfer-Encoding: base64",
    "",
    splitBase64(Buffer.from(text, "utf8").toString("base64")),
    "",
  ].join("\r\n")
}

function recipientAddresses(columns: Record<string, unknown>): string[] {
  return [
    ...(expectedAddresses(columns.to, "to") ?? []),
    ...(expectedAddresses(columns.cc, "cc") ?? []),
    ...(expectedAddresses(columns.bcc, "bcc") ?? []),
  ]
}

function dotStuff(raw: string): string {
  return raw
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .split("\n")
    .map((line) => (line.startsWith(".") ? `.${line}` : line))
    .join("\r\n")
}

function readSmtpResponse(socket: Socket): Promise<string> {
  return new Promise((resolve, reject) => {
    let buffer = ""
    const timer = setTimeout(() => {
      cleanup()
      reject(new Error("[mailpit] SMTP response timeout"))
    }, 5000)

    function cleanup(): void {
      clearTimeout(timer)
      socket.off("data", onData)
      socket.off("error", onError)
      socket.off("close", onClose)
    }
    function onError(error: Error): void {
      cleanup()
      reject(error)
    }
    function onClose(): void {
      cleanup()
      reject(new Error("[mailpit] SMTP connection closed"))
    }
    function onData(chunk: Buffer): void {
      buffer += chunk.toString("utf8")
      const lines = buffer.split(/\r?\n/).filter(Boolean)
      const last = lines.at(-1)
      if (last && /^\d{3} /.test(last)) {
        cleanup()
        resolve(buffer)
      }
    }

    socket.on("data", onData)
    socket.on("error", onError)
    socket.on("close", onClose)
  })
}

function smtpCode(response: string): number {
  const lines = response.split(/\r?\n/).filter(Boolean)
  const last = lines.at(-1) ?? ""
  return Number(last.slice(0, 3))
}

async function smtpCommand(
  socket: Socket,
  command: string,
  expectedCodes: number[],
): Promise<void> {
  socket.write(`${command}\r\n`)
  const response = await readSmtpResponse(socket)
  const code = smtpCode(response)
  if (!expectedCodes.includes(code)) {
    throw new Error(`[mailpit] SMTP command "${command}" failed: ${response.trim()}`)
  }
}

function connectSmtp(cfg: MailpitConfig): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const socket = new Socket()
    const timer = setTimeout(() => {
      socket.destroy()
      reject(new Error("[mailpit] SMTP connection timeout"))
    }, 5000)
    socket.once("error", (error) => {
      clearTimeout(timer)
      reject(error)
    })
    socket.connect(cfg.smtpPort, cfg.smtpHost, () => {
      clearTimeout(timer)
      resolve(socket)
    })
  })
}

async function sendSmtpMail(
  cfg: MailpitConfig,
  raw: string,
  from: string,
  recipients: string[],
): Promise<void> {
  const socket = await connectSmtp(cfg)
  try {
    const greeting = await readSmtpResponse(socket)
    if (smtpCode(greeting) !== 220) {
      throw new Error(`[mailpit] SMTP greeting failed: ${greeting.trim()}`)
    }
    await smtpCommand(socket, "EHLO drizzle-seam", [250])
    await smtpCommand(socket, `MAIL FROM:<${from}>`, [250])
    for (const recipient of recipients) {
      await smtpCommand(socket, `RCPT TO:<${recipient}>`, [250, 251])
    }
    await smtpCommand(socket, "DATA", [354])
    socket.write(`${dotStuff(raw)}\r\n.\r\n`)
    const response = await readSmtpResponse(socket)
    if (smtpCode(response) !== 250) {
      throw new Error(`[mailpit] SMTP DATA failed: ${response.trim()}`)
    }
    await smtpCommand(socket, "QUIT", [221])
  } finally {
    socket.destroy()
  }
}

async function mailpitInsert(
  cfg: MailpitConfig,
  _entry: ManifestEntry,
  resolvedColumns: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const raw = stringValue(resolvedColumns.raw) ?? buildRawMessage(resolvedColumns)
  const from = stringValue(resolvedColumns.from) ?? "drizzle-seam@example.local"
  const recipients = recipientAddresses(resolvedColumns)
  if (recipients.length === 0) {
    throw new Error(`[mailpit] setup entry requires at least one recipient`)
  }
  await sendSmtpMail(cfg, raw, from, recipients)
  return {}
}

async function fetchMessageList(cfg: MailpitConfig): Promise<MailpitListMessage[]> {
  const pageSize = 100
  const maxMessages = cfg.assertLimit
  const messages: MailpitListMessage[] = []

  for (let start = 0; start < maxMessages; start += pageSize) {
    const url = `${cfg.apiUrl}/api/v1/messages?limit=${pageSize}&start=${start}`
    const res = await fetch(url)
    if (!res.ok) {
      throw new Error(`[mailpit] list messages failed: HTTP ${res.status} ${await res.text()}`)
    }
    const body = (await res.json()) as MailpitListResponse
    const page = body.messages ?? []
    messages.push(...page)
    if (page.length < pageSize || messages.length >= (body.total ?? 0)) break
  }

  return messages.slice(0, maxMessages)
}

async function fetchMessageDetail(cfg: MailpitConfig, id: string): Promise<MailpitMessage> {
  const res = await fetch(`${cfg.apiUrl}/api/v1/message/${encodeURIComponent(id)}`)
  if (!res.ok) {
    throw new Error(`[mailpit] get message "${id}" failed: HTTP ${res.status} ${await res.text()}`)
  }
  return (await res.json()) as MailpitMessage
}

function messageCreatedAt(message: MailpitListMessage): Date | undefined {
  const raw = message.Created ?? message.Date
  if (!raw) return undefined
  const date = new Date(raw)
  return Number.isNaN(date.getTime()) ? undefined : date
}

function inTestWindow(
  message: MailpitListMessage,
  row: ExpectedRow,
  options: Required<VerificationOptions>,
): boolean {
  const createdAt = messageCreatedAt(message)
  if (!createdAt) return false
  const leewayMs =
    typeof row.columns.created_leeway_ms === "number" ? row.columns.created_leeway_ms : 5000
  return (
    createdAt >= new Date(options.testWindow.startedAt.getTime() - leewayMs) &&
    createdAt <= new Date(options.testWindow.endedAt.getTime() + leewayMs)
  )
}

function compareStringField(
  failures: VerificationFailure[],
  label: string,
  column: string,
  actual: string | undefined,
  expected: unknown,
  mode: "exact" | "contains",
): void {
  const expectedText = stringValue(expected)
  if (expectedText === undefined) return
  const actualText = actual ?? ""
  if (mode === "exact") {
    if (normalizeText(actualText) !== normalizeText(expectedText)) {
      failures.push(
        fail(
          `${label}.${column}`,
          `expected ${JSON.stringify(expectedText)}, got ${JSON.stringify(actualText)}`,
          {
            kind: "cell_mismatch",
            expected: expectedText,
            actual: actualText,
          },
        ),
      )
    }
    return
  }
  if (!actualText.includes(expectedText)) {
    failures.push(
      fail(
        `${label}.${column}`,
        `expected to contain ${JSON.stringify(expectedText)}, got ${JSON.stringify(actualText)}`,
        {
          kind: "cell_mismatch",
          expected: expectedText,
          actual: actualText,
        },
      ),
    )
  }
}

function compareAddressField(
  failures: VerificationFailure[],
  label: string,
  column: "to" | "cc" | "bcc",
  actual: string[],
  expectedRaw: unknown,
): void {
  const expected = expectedAddresses(expectedRaw, column)
  if (!expected) return
  if (!sameAddressSet(actual, expected)) {
    failures.push(
      fail(
        `${label}.${column}`,
        `expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`,
        {
          expected,
          actual,
        },
      ),
    )
  }
}

function compareMessage(
  row: ExpectedRow,
  message: MailpitMessage,
  address: string,
): VerificationFailure[] {
  const failures: VerificationFailure[] = []
  const label = rowLabel(address, row)
  const cols = row.columns

  const expectedFrom = stringValue(cols.from)
  if (expectedFrom !== undefined) {
    const actualFrom = message.From?.Address ? normalizeAddress(message.From.Address) : ""
    const from = normalizeAddress(expectedFrom)
    if (actualFrom !== from) {
      failures.push(
        fail(
          `${label}.from`,
          `expected ${JSON.stringify(from)}, got ${JSON.stringify(actualFrom)}`,
          {
            expected: from,
            actual: actualFrom,
          },
        ),
      )
    }
  }

  compareAddressField(failures, label, "to", actualAddresses(message.To), cols.to)
  compareAddressField(failures, label, "cc", actualAddresses(message.Cc), cols.cc)
  compareAddressField(failures, label, "bcc", actualAddresses(message.Bcc), cols.bcc)
  compareStringField(failures, label, "subject", message.Subject, cols.subject, "exact")
  compareStringField(
    failures,
    label,
    "subject_contains",
    message.Subject,
    cols.subject_contains,
    "contains",
  )
  compareStringField(failures, label, "text", message.Text, cols.text, "exact")
  compareStringField(failures, label, "text_contains", message.Text, cols.text_contains, "contains")
  compareStringField(failures, label, "html", message.HTML, cols.html, "exact")
  compareStringField(failures, label, "html_contains", message.HTML, cols.html_contains, "contains")

  if (cols.body_contains !== undefined) {
    const expected = stringValue(cols.body_contains) ?? ""
    if (!(message.Text ?? "").includes(expected) && !(message.HTML ?? "").includes(expected)) {
      failures.push(
        fail(`${label}.body_contains`, `expected body to contain ${JSON.stringify(expected)}`, {
          kind: "cell_mismatch",
        }),
      )
    }
  }
  compareStringField(
    failures,
    label,
    "snippet_contains",
    message.Snippet,
    cols.snippet_contains,
    "contains",
  )

  if (cols.attachments !== undefined) {
    const expected = Number(cols.attachments)
    if (message.Attachments !== expected) {
      failures.push(
        fail(`${label}.attachments`, `expected ${expected}, got ${message.Attachments ?? 0}`, {
          kind: "cell_mismatch",
        }),
      )
    }
  }

  return failures
}

function candidateSummary(message: MailpitListMessage): string {
  return `${message.ID} ${message.Created ?? message.Date ?? "no-date"} ${JSON.stringify(message.Subject ?? "")}`
}

async function mailpitVerify(
  cfg: MailpitConfig,
  address: string,
  rows: ReadonlyArray<ExpectedRow>,
  options: VerificationOptions,
): Promise<StoreVerificationResult> {
  const { testWindow } = options
  if (!testWindow) {
    throw new Error(
      `[mailpit] ${address}: messages are located by the test window; pass options.testWindow to verifyManifest`,
    )
  }
  const failures: VerificationFailure[] = []
  let verified = 0
  const list = await fetchMessageList(cfg)

  for (const row of rows) {
    verified += 1
    const label = rowLabel(address, row)
    const candidates = list.filter((message) => inTestWindow(message, row, { testWindow }))
    const matches: MailpitMessage[] = []
    const evaluations: Array<{ summary: string; failures: VerificationFailure[] }> = []

    for (const candidate of candidates) {
      const detail = await fetchMessageDetail(cfg, candidate.ID)
      const candidateFailures = compareMessage(row, detail, address)
      if (candidateFailures.length === 0) {
        matches.push(detail)
      } else {
        evaluations.push({ summary: candidateSummary(candidate), failures: candidateFailures })
      }
    }

    if (matches.length === 1) continue
    if (matches.length > 1) {
      failures.push(
        fail(
          label,
          `expected exactly one matching message, got ${matches.length}: ${matches.map(candidateSummary).join("; ")}`,
          {
            kind: "row_duplicate",
            hint: "narrow the expected mail (subject/body) or verify the step's test window",
          },
        ),
      )
      continue
    }

    // Nearest candidate: the in-window message with the fewest mismatches,
    // so a near-miss (one wrong field) reads as a diff instead of a puzzle.
    const nearest = evaluations.sort((a, b) => a.failures.length - b.failures.length)[0]
    const nearestDiff = nearest
      ? ` — nearest candidate ${nearest.summary}: ${nearest.failures
          .slice(0, 3)
          .map(formatFailure)
          .join("; ")}`
      : ""
    failures.push(
      fail(
        label,
        "no matching message in test window" +
          (candidates.length === 0 ? " (no messages in window)" : "") +
          nearestDiff,
        { kind: "row_missing" },
      ),
    )
  }

  return { failures, verified }
}

function mailpitValidate(entry: ManifestEntry): void {
  if (entry.address !== "messages") {
    throw new Error(`[seam] mailpit entry "${entry.key}": address must be "messages"`)
  }
  for (const column of Object.keys(entry.columns)) {
    if (!ALLOWED_COLUMNS.has(column)) {
      throw new Error(
        `[seam] mailpit entry "${entry.key}": unknown column "${column}" (allowed: ${[...ALLOWED_COLUMNS].join(", ")})`,
      )
    }
  }
  if (
    entry.columns.to === undefined &&
    entry.columns.subject === undefined &&
    entry.columns.subject_contains === undefined &&
    entry.columns.text_contains === undefined &&
    entry.columns.body_contains === undefined &&
    entry.columns.snippet_contains === undefined
  ) {
    throw new Error(
      `[seam] mailpit entry "${entry.key}": declare at least one stable scope column such as "to" or "subject"`,
    )
  }
}

export function mailpitStore(options: MailpitStoreOptions = {}): StoreAdapter {
  const cfg: MailpitConfig = {
    apiUrl: (options.apiUrl ?? "http://127.0.0.1:8025").replace(/\/$/, ""),
    smtpHost: options.smtpHost ?? "127.0.0.1",
    smtpPort: options.smtpPort ?? 1025,
    assertLimit: options.assertLimit ?? 1000,
  }
  return {
    kind: "mailpit",
    verificationScope: "test-window",
    insert: (entry, resolvedColumns) => mailpitInsert(cfg, entry, resolvedColumns),
    verify: (address, rows, options) => mailpitVerify(cfg, address, rows, options),
    validate: mailpitValidate,
  }
}
