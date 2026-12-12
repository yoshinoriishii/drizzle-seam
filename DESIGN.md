# drizzle-seam — design properties

Companion to [README.md](./README.md) (the map of modules and pipelines).
This document records the engine's load-bearing properties and the
trade-offs behind them, so future changes can be judged against the model
instead of against habit. Vocabulary: a cell denotes a **set of acceptable
values**; setup = **sample** a point, verification = **membership** test
(see README "The model").

## 1. Verification and identity binding are separate questions

For rows whose PK is store-assigned (`rule.autoIncrement()` on rows the app
creates), the verifier locates candidates by relation scope and then answers
two different questions:

- **Verification** — is the state correct? True iff the expected rows and
  the candidate rows can be paired one-to-one (a perfect matching exists in
  the compatibility graph). Rows that are identical except for their PK are
  a legal state and verify fine.
- **Binding** — which live row is which entry? An identity observation is
  recorded only when it is _forced_: when every valid pairing assigns the
  same actual row to an entry (computed by peeling degree-1 vertices from
  both sides of the graph). Nothing is ever guessed.

Entries whose identity stays ambiguous are verified but **unbound**: they
carry no PK observation, and a later `ref()` to them fails lazily with an
explicit ambiguity error ("add a distinguishing column"), at the point where
the identity is actually needed — not before. This keeps two invariants at
once: legal duplicate rows are expressible, and a wrong id can never leak
into the observation chain.

## 2. The attributability regime (why exact counts, and what they assume)

A relation-scope verification requires the scope's candidate row count to equal the
expected row count. This is not optional strictness — it is what makes the
declared state a _complete_ contract at the row-set level (duplicate-INSERT bugs
are detectable) and what keeps identity binding sound (a foreign row could
otherwise capture a binding).

The engine cannot guarantee the precondition this needs — that every row in
the scope is attributable to (precondition + the step under verification). The
operating conventions manufacture that attributability:

- **Unique generated data, not cleanup** — scope keys are freshly generated
  parent ids, so scopes start empty by construction; leftover rows from
  earlier runs live in other scopes. (Workspace disposability and the DB
  reset absorb the resulting growth.)
- **Declare every row the app writes into a declared scope** — undeclared
  _tables_ are entirely ignored (declare only what the test cares
  about); but once a scope is touched, it is all-or-nothing, by design.
- **Writes must be persisted by verification time** — row presence has no leeway
  window; asynchronous persistence must be awaited by the step itself.

The regime **fails closed**: when a convention is violated verification turns
red (count mismatch, ambiguity) — it never turns silently green. Correctness
does not depend on the conventions; operability does.

This is the intrinsic price of asserting through the UI against a shared
live runtime, where transaction-level isolation is impossible. The classic
alternatives (rollback-wrapped tests, per-test databases, subset semantics)
each give up the thing this engine exists for.

## 3. Fixtures are self-certifying

The same definition that inserts a fixture (`setupManifest`) is verified as an
expectation (`verifyManifest`) after the real UI/API flow that produces it.
When a test chain verifies manifest _N_ and a later test starts from a fixture
of manifest _N_, the inserted state is not an author's guess — it is a state
_proven reachable by the real application_ as recently as that chain last
passed. Hand-maintained datasets drift from the application; these cannot,
structurally.

Vocabulary:

- a **seam** is a boundary between steps (the end of one step and the start
  of the next);
- a **state manifest** declares the state expected at a seam;
- a **state** is the cumulative state expected at one point of a flow, as a
  named manifest: `defineManifest(name, m => ...)` may name the initial
  state, and each `.state(name, delta)` inside `extendManifest(parent, m => ...)`
  layers a delta on the previous state and names the result. A step is what
  the app does; a state is what should hold after it;
- a **fixture** is the concrete data `setupManifest` inserts to reproduce a
  manifest's state;
- **materialization** is the lower-level operation that evaluates setup
  rules into concrete cell values.

Known fidelity gaps (inherent, documented rather than solved):

- columns excluded from comparison (`shouldSkipColumn`: SQL defaults,
  `onUpdate`, generated) take DB defaults on insert rather than
  app-produced values;
- app sessions and in-memory state are not reproduced;
- state not modeled as a store is not reproduced.

## 4. Test windows are per step

`rule.timestamp()` denotes "written during the step under verification". Each verified
step's window should open where the previous verification ended (the caller
threads `testWindow` across steps; it is optional when nothing in the
verified state judges time), so a value written by an earlier step
cannot satisfy a later step's window — a guardrail that also lets stores
with window-scoped identity (Mailpit's exactly-one-message rule) stay
strict without forcing authors to make every message globally unique across
a chain. Corollary of the authoring rule: declare a `rule.timestamp()` on the
step that persists it; inherited timestamp columns compare against the
observed value, not a window.

## 5. Strain belongs in stores

Stores may need store-specific discipline to locate resources (Mailpit's
test-window match, GCS ref-composed object names, Firestore token paths).
The design rule is not "no discipline" but "the discipline must not leak
into manifest content": when authors have to contort declared data to help
a store locate things, fix the store (or the options the orchestrator
feeds it), not the manifests.

## 6. Verification depth is a policy, not a constant

The cumulative definition does not have to be re-verified in full at every
step. `verifyManifest(..., { depth })` supports:

- `"full"` — every entry (the default);
- `"delta"` — only entries the definition's own layer wrote, derived from
  `definition.layers` with no extra authoring. Inherited entries were
  verified by the previous step and their realized values flow in
  through the precondition; they still template the observed-entries
  output, but are neither located nor compared.

A recommended runner policy is "boundary-full": delta on intermediate
steps, full on the last verified step of a flow. Trade-off: a regression on
an inherited row surfaces at the flow boundary instead of mid-flow; in
exchange, verification cost drops from O(steps × cumulative rows) to
roughly O(steps × delta rows).

## 7. Failures are classified, not just described

Every `VerificationFailure` carries a `kind` (`cell_mismatch`, `row_missing`,
`row_duplicate`, `scope_count`, `scope_unpairable`, `unresolved`,
`ambiguous_identity`, `unlocatable`, `schema`, `store`) so consumers branch
on the class instead of parsing messages, plus a `hint` where the engine
can tell the likely fix (regime violations mostly: an undeclared row in a
scope, a write not persisted by verification time, a missing scope column).
Scope-count failures embed the full unmatched candidate rows — the verifier
already fetched them — and Mailpit's no-match failure names the nearest
in-window candidate with its first field diffs. `VerificationVerdict.failures`
exposes the structured list (run logs include it); `details` stays the
human-readable flattening.
