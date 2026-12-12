# drizzle-seam

> Stitch independent test scenarios together with verifiable state contracts.

A **seam** is the boundary between two test scenarios — the end state of
one step and the start state of the next. A **state manifest** is the
declarative description of the persisted state at that seam. The same
definition is used in two directions:

- **setup** — insert the state as a fixture (`setupManifest`), so a test can
  start from the boundary without replaying earlier steps;
- **verification** — check that the real application produced exactly that
  state (`verifyManifest`) after a UI/API flow ran.

Because the fixture a later test starts from is the same manifest an
earlier test verified, fixtures cannot silently drift from what the app
really writes ([DESIGN.md](./DESIGN.md) §3).

Manifests cover MySQL tables through [Drizzle](https://orm.drizzle.team/)
schemas (statically typed) and non-DB state through pluggable stores
(GCS objects, MailPit messages, Firestore documents, Firebase Auth users, or
your own).

This package does not run tests or scenarios: it defines, sets up and
verifies state. Wire it into any runner (Playwright, Vitest, ...).

## Install

```sh
npm install --save-dev drizzle-seam drizzle-orm mysql2
```

Requirements: Node.js 22+, ESM, `drizzle-orm` and `mysql2` (peer
dependencies).

## Quick start

### 1. Register databases (runtime) and the schema (types)

```ts
import mysql from "mysql2/promise"
import { registerDatabase } from "drizzle-seam"
import * as schema from "./db/schema.ts"

registerDatabase({
  name: "primary",
  pool: mysql.createPool(process.env.DATABASE_URL!),
  schema,
})
// More databases: registerDatabase({ name: "archive", pool, schema? })
```

```ts
// seam-register.d.ts — enables static table / column / ref checks in `.table()`
import type * as schema from "./db/schema.ts"

declare module "drizzle-seam" {
  interface Register {
    schema: typeof schema
  }
}
```

The first registered database is the default (override with
`default: true`). Entries declared with `.table()` live in the default
database; `.dbTable(key, database, table, columns)` targets another one.

### 2. Define state manifests

```ts
import { defineManifest, extendManifest, rule } from "drizzle-seam"

// The initial state: an author and a draft article.
export const draft = defineManifest("draft", (m) =>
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

// The states the flow passes through after draft.
export const states = extendManifest(draft, (m) =>
  m.state("accessChanged", { article: { access_level: 2 } }).state("submitted", {
    article: { title: "Stitch" },
    author: { created_at: rule.timestamp() },
  }),
)
```

A **state** is the cumulative state expected at a point in the flow. The
callback receives a builder and returns its chain; `defineManifest` /
`extendManifest` finalize it, so there is no terminating call to write.

- `defineManifest("draft", m => ...)` returns a `ManifestDefinition` named
  `"draft"`. Omit the name (`defineManifest(m => ...)`) for a shared base
  that is not a state of its own.
- `.state(name, delta)` layers `delta` on the previous state and names the
  result. `extendManifest(parent, m => m.state(...)...)` returns one
  `ManifestDefinition` per declared name — here `states.accessChanged`
  and `states.submitted`; the parent stays reachable as `draft`.
  `states.submitted` inherits `access_level: 2`, and nothing flows backwards:
  `draft` keeps `access_level: 1`, `accessChanged` gains no
  `title`.
- `.state()` runs nothing — it declares what should hold once the app
  reaches that state.
- Without `.state()`, `extendManifest` returns a single unnamed definition:
  `extendManifest(draft, m => m.override("article", { access_level: 2 }))`.

Duplicate keys, `ref()` typos, unknown tables and columns, forward references,
unknown state names (`states.unknown`) and a state name declared twice in
one chain are compile errors. State names only known as `string` at compile
time are checked for duplicates at runtime instead.

On `.table()` entries, values are checked against the Drizzle column type
as well as column names: a rule must produce the column's kind of value, and
a `ref()` to another `.table()` column carries that column's value type.

```ts
.table("author", "authors", {
  author_id: rule.email("seam", "example.test"), // error: integer column, email rule
})
.table("article", "articles", ({ ref }) => ({
  author_id: ref("author", "email"), // error: integer column, string source
}))
```

Kinds are compared rather than exact types (`int` ↔ `bigint`, datetime
string ↔ `Date`, `$type<1 | 2>()` narrowings stay compatible). Refs from
`.dbTable()` / `.resource()` entries and cells inside untyped JSON columns
have no static value type and are accepted.

### 3. Set up and verify

```ts
import { manifestEntriesView, setupManifest, verifyManifest } from "drizzle-seam"

const precondition = await setupManifest(draft) // INSERTs; returns realized entries (ids, tokens, ...)
const articleId = manifestEntriesView(draft, precondition).requireInteger("article", "id")

const startedAt = new Date()
// ... drive the app (browser, API) against the article with ID `articleId` ...
const verification = await verifyManifest(states.submitted, precondition, {
  testWindow: { startedAt, endedAt: new Date() },
})
if (!verification.passed) throw new Error(verification.details)

// verification.observations feeds the next step's verifyManifest as its precondition.
```

`testWindow` is needed only when the verified state judges values by time:
`rule.timestamp()` cells it declares itself, or test-window stores such as
MailPit. Without such expectations it can be omitted
(`verifyManifest(definition, precondition, {})`). If one of them needs the
window and it is missing, verification throws and names the cell or store.
Timestamps inherited from earlier states compare against their observed values
and never need it.

The result is discriminated on `passed`: after `if (!verification.passed)`,
`verification.failures` (structured `VerificationFailure`s with `path`,
`message`, `kind`, `expected`, `actual`) and `verification.details` (the same
list formatted one per line) are always present, with no optional chaining.

```ts
if (!verification.passed) {
  console.error(verification.failures.map((failure) => failure.path))
}
```

### 4. Non-DB state

The `db` store is built in. Register other stores once, then declare
entries with `.resource(key, store, address, columns)`:

```ts
import { gcsStore, mailpitStore, registerStore } from "drizzle-seam"

registerStore(gcsStore({ baseUrl: "http://127.0.0.1:4443" }))
registerStore(mailpitStore({ apiUrl: "http://127.0.0.1:8025", smtpPort: 1025 }))

extendManifest(draft, (m) =>
  m
    .resource("coverImage", "gcs", "media", ({ ref }) => ({
      name: [ref("article", "id"), "/cover.png"],
      content_type: "image/png",
    }))
    .resource("submittedMail", "mailpit", "messages", ({ ref }) => ({
      to: "admin@example.test",
      subject_contains: "submitted",
      body_contains: ["article_id=", ref("article", "id")],
    })),
)
```

| Store                  | Factory                                      | Address       |
| ---------------------- | -------------------------------------------- | ------------- |
| MySQL (built in)       | `registerDatabase(...)`                      | table name    |
| GCS / fake-gcs-server  | `gcsStore({ baseUrl })`                      | bucket        |
| MailPit                | `mailpitStore({ apiUrl, smtpHost, ... })`    | `messages`    |
| Firestore emulator     | `firestoreStore({ emulatorUrl, projectId })` | document path |
| Firebase Auth emulator | `firebaseAuthStore({ emulatorUrl, apiKey })` | `users`       |

Each built-in store documents its entry columns in its source file
(`src/stores/*-store.ts`).

### 5. Custom stores

Implement `StoreAdapter` and register it with `registerStore`. Compare
cells with `compareCell` so value rules (`rule.*`) and nested values mean
the same as in the built-in stores:

```ts
import { randomUUID } from "node:crypto"
import {
  compareCell,
  defineManifest,
  extendManifest,
  registerStore,
  rule,
  type ExpectedRow,
  type ManifestEntry,
  type StoreAdapter,
  type StoreVerificationResult,
  type VerificationFailure,
  type VerificationOptions,
} from "drizzle-seam"

class MemoryStore implements StoreAdapter {
  readonly kind = "memory"
  readonly docs = new Map<string, Record<string, unknown>>()

  // Setup: persist one entry; return store-assigned values to patch back.
  async insert(entry: ManifestEntry, resolvedColumns: Record<string, unknown>) {
    const id = typeof resolvedColumns.id === "string" ? resolvedColumns.id : randomUUID()
    this.docs.set(`${entry.address}/${id}`, { ...resolvedColumns, id })
    return { id }
  }

  // Verification: compare the expected rows of one address with live state.
  async verify(
    address: string,
    rows: ReadonlyArray<ExpectedRow>,
    options: VerificationOptions,
  ): Promise<StoreVerificationResult> {
    const failures: VerificationFailure[] = []
    let verified = 0
    for (const row of rows) {
      const path = `memory:${address}[${row.key}]`
      const doc = this.docs.get(`${address}/${String(row.columns.id)}`)
      if (!doc) {
        failures.push({ path, message: "document not found", kind: "row_missing" })
        continue
      }
      verified++
      for (const [column, expected] of Object.entries(row.columns)) {
        failures.push(...compareCell(expected, doc[column], { path: `${path}.${column}`, options }))
      }
    }
    return { failures, verified }
  }
}

registerStore(new MemoryStore())

const queued = defineManifest("queued", (m) =>
  m.resource("welcome", "memory", "messages", { id: rule.uuid(), status: "queued" }),
)
const delivery = extendManifest(queued, (m) =>
  m.state("sent", {
    welcome: { status: "sent", sent_at: rule.timestamp(), meta: { attempts: 1 } },
  }),
)
```

A mismatch is reported per cell, e.g.
`memory:messages[welcome].sent_at: expected timestamp between ... got ...`.
Columns declared by the state being verified are compared by their rule; columns
inherited from earlier states compare against the values observed at setup
(so `row.columns.id` above is the concrete id when verifying `delivery.sent`).
`options.testWindow` may be undefined; a store that locates resources by time
should throw a descriptive error when it needs the window and it is missing.
Optional `verificationScope: "test-window"` limits re-verification to the
state that declares the entry, and optional `validate(entry)` rejects invalid
entries at definition time.

## Public API

Everything is imported from `drizzle-seam`:

| Purpose                     | Exports                                                                                                                                                  |
| --------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Define and run manifests    | `Register`, `defineManifest`, `extendManifest`, `rule`, `setupManifest`, `verifyManifest`, `manifestEntriesView`                                         |
| Fixture / helper types      | `ManifestDefinition`, `ManifestEntries`, `ManifestVerification`, `ManifestVerificationOptions`, `VerificationFailure`                                    |
| Environment                 | `registerDatabase`, `DatabaseConfig`, `registerStore`, `gcsStore`, `mailpitStore`, `firestoreStore`, `firebaseAuthStore` and their `*StoreOptions` types |
| Custom store implementation | `StoreAdapter`, `ManifestEntry`, `ExpectedRow`, `VerificationOptions`, `StoreVerificationResult`, `compareCell`                                          |

The sections below describe internals; module names such as `normalize.ts`
refer to the source, not to exports.

## The model

Every cell denotes the **set of values** a correctly behaving system may
persist at that position (`rules.ts`). The public lifecycle is
`defineManifest*` → `setupManifest` → `verifyManifest`, with two directions:

- **setup** — sample one point from each set and persist it. A store
  cannot insert a set, so this is full evaluation: every cell must collapse
  to a point.
- **verification** — test whether the live value is a **member** of each
  set. This is partial evaluation: every set that can soundly collapse to a
  point does (equality is then the membership test); the rest carry their
  membership predicate to comparison.

A set collapses to a point in exactly two ways:

1. **deterministic re-sampling** — `rule.dateOffset()` / `rule.datetimeOffset()`
   reproduce the same point, so they become literals on both paths;
2. **observation** — a realized point (a store-assigned id, a sampled token,
   a located row) is recorded in `Observations` (`observe.ts`) and refines
   the set for later consumers.

Non-deterministic rules without an observation (`rule.email()`, `rule.token()`,
`rule.integer()`) stay as shape/range membership predicates; `rule.timestamp()` is
inherently window-based (its set is decided by the verification test
window). Which markers survive normalization is derived from
`valueRules[kind].deterministic`.

## Concepts

- **Entry** — `(key, store?, database?, address, columns)`. `key` is a
  manifest-local identifier with no DB meaning; `ref()` and `.override()`
  address rows by it (`types.ts`).
- **Cell** — a literal (single-point set), a value-rule marker (`rule.email()`,
  `rule.dateOffset()`, `rule.datetimeOffset()`, `rule.token()`, `rule.uuid()`, `rule.integer()`,
  `rule.timestamp({ leewayMs })`), a reference (`ref(key, column)`,
  `deferredRef(key, column)`), a store-assigned id (`rule.autoIncrement()`), or
  a structural composition (nested JSON, `rule.objectFromEntries()`). Nested JSON
  accepts markers at any depth.
  - `deferredRef(...)` is a DB-only nullable back-reference. The referenced
    entry must contain a direct `ref(...)` back to the owner. Setup omits
    the column during INSERT and updates it after both generated IDs are
    known; verification evaluates it after both entries have been located.
  - Date/datetime rules sample in the process-local timezone; pin `TZ` to
    the zone your DB and app use (`rules.ts`).
- **Builder** — type-state chained builders handed to the
  `defineManifest(name?, m => ...)` / `extendManifest(parent, m => ...)`
  callback, which finalize whatever chain it returns. Schema-typed cells are
  `DeepCellable<column type>`: literals of the column's type or rule markers
  whose value kind fits it (`MarkerFor` in `types.ts`).
  `validateManifestEntries` re-checks at runtime, including ref cycle
  detection (`merge.ts`). Use `.table()` for tables of the registered schema; use
  `.dbTable(key, database, table, columns)` for other databases or tables
  ahead of the schema: keys stay typed, while columns are validated by live
  `information_schema` metadata during setup/verification.
- **Layers** — a definition carries its authored change-sets as plain data:
  `definition.layers`, ancestry first, own delta last (`layers.ts`). "Which
  state wrote this column" is answered by the structure itself; verification
  uses it to decide whether a column compares against an inherited
  observation or the rule declared by the current state (`refine.ts`).
- **Named states** — `.state(name, delta?)` layers a delta on the previous
  state and names the cumulative result (`definition.name === name`).
  `defineManifest(name, ...)` optionally names the initial state too; omit
  the name for an anonymous base shared by several flows. Extending a
  definition never inherits its name. Changes chained before the first
  `.state()` go into the shared baseline; changes after a `.state(name)`
  belong to that state until the next `.state()`. The chained form
  (`.state(name)` followed by `.override(...)` / `.table(...)` /
  `.dbTable(...)` / `.resource(...)`) remains for states that add entries.
  Each named state's layer records its commit position (naming the initial
  state does not shift it), so a runner can check that its steps use states
  in declaration order (not yet exported).
- **Stores** — the persistence backend per entry (see above). Group keys in
  the normalized expectation are `<table>` (default database) /
  `<database>.<table>` for `db` and `<kind>:<address>` otherwise. Resource
  addresses may include `{{ entryKey.column }}` — the address-position
  spelling of `ref()` (`address.ts`); setup resolves and URL-encodes the
  referenced runtime value before invoking the store.
- **Observations** — the recorded sample points of a run (`observe.ts`).
  Definitions are never mutated; observations flow forward beside them and
  become the next verification's input as definition-shaped `ManifestEntries`.
- **Expectation** — the verification path's normal form (`types.ts`):
  expected rows grouped per store address, cells collapsed to literals
  except surviving membership rules. Produced by `normalizeExpectation()`.

## Pipelines

Both pipelines are one cell fold (`mapManifestCell` in `cell-walk.ts`) with a
different marker transform — the structure recursion exists exactly once.

Setup (`setup.ts`): `prepareSamples` → `resolveManifestForInsert` → topological
order by immediate ref deps → per entry: realize cells (tokens sampled
here) → `store.insert` → patch store-assigned values (auto-increment ids,
tokens) back into the entries → apply DB `deferredRef` updates. The
resulting entries become the test's `precondition`.

Verification (`verify.ts`) returns a `ManifestVerification` (a flattened verdict
plus the normalized `Expectation` and observations) without throwing merely
because state differs. Give each verified step its own test window (opened
where the previous verification ended), so `rule.timestamp()` means "written
during THIS step". `depth: "delta"` verifies only the definition's own
layer (DESIGN.md §6). Three phases per entry:

1. **normalize** (`normalize.ts`) — partial evaluation: refine each cell with
   layers + observations, collapse deterministic rules, resolve refs through
   observed points. Unresolved refs throw.
2. **locate** (`identity.ts`) — a concrete PK fetches directly; a
   store-assigned PK locates by relation scope (the entry's direct `ref()`
   columns). Identity is bound only when forced — rows identical except for
   their PK verify fine but stay **unbound**, and a later `ref()` to them
   fails with an explicit ambiguity error (DESIGN.md §1).
3. **membership** (`compare.ts`) — leaf-wise comparison: literals by
   equality after normalization; surviving rules run their membership
   predicate. Failures are structured and classified (`failure.ts`).

## Development

```sh
pnpm install
pnpm typecheck
pnpm test
# MySQL integration tests (creates/drops its own tables in the given database):
SEAM_TEST_MYSQL_URL=mysql://root@127.0.0.1:3306/drizzle_seam_test pnpm test
```

Store integration tests run when the emulators answer; endpoints are set
with `SEAM_TEST_GCS_URL`, `SEAM_TEST_MAILPIT_API_URL`,
`SEAM_TEST_MAILPIT_SMTP_HOST`, `SEAM_TEST_MAILPIT_SMTP_PORT` and
`SEAM_TEST_FIREBASE_AUTH_URL`.

## Releasing

Releases are automated with [release-please](https://github.com/googleapis/release-please).
Commits on `main` follow [Conventional Commits](https://www.conventionalcommits.org/):
`fix:` → patch, `feat:` → minor (pre-1.0: patch), `feat!:` / `BREAKING CHANGE:` →
breaking (pre-1.0: minor). release-please keeps a release PR open; merging it tags
the release, updates `CHANGELOG.md` and publishes to npm from GitHub Actions via
npm Trusted Publishing (with provenance).

## License

[MIT](./LICENSE)
