# DESIGN

Setup and verification instructions are in [README.md](README.md). This document
covers the choices behind the code and the limits of what was built.

---

## 1. The problem, stated precisely

Two providers describe the same match. Their messages arrive late, twice, out of
order, and sometimes corrected. The service must converge on correct state
regardless of arrival order, and must not lose that state across restarts or
provider outages.

Everything below follows from two ordering rules and one identity rule:

| Rule | Statement |
|---|---|
| **Snapshot** | Apply iff `(sequence, revision)` is lexicographically greater than the stored pair **for that same provider**. |
| **Commentary** | Apply iff `revision` is greater than the stored revision **for that `ballId`**. |
| **Delivery** | Processing the same `(provider, deliveryId)` again must change nothing. |

Arrival time and provider timestamps participate in none of them.

---

## 2. Database choice

**SQLite** (via Node's built-in `node:sqlite`), one file, WAL mode.

The workload is one match, a handful of writes per second, and reads that are
all point lookups by `match_id`. The assignment explicitly says a single local
process with one database is a complete solution. Under those terms the
interesting question is not "which database scales furthest" but "which one lets
a reviewer run this in one command and still demonstrates real transactional
correctness". SQLite wins on both:

- **Real ACID transactions with real row-level conflict resolution.** The
  ordering rules are enforced in `WHERE` clauses on conditional upserts, which is
  the same technique I would use on Postgres. The logic ports unchanged.
- **Zero setup.** No daemon, no connection string, no container to wait on. The
  Docker image is Node plus the source, because there are no npm dependencies at
  all (`node:sqlite` is built in). The whole build is a `COPY`.
- **Durability is testable.** The restart test opens the same file from a second
  `Store` instance, which is exactly what a restarted process does.

Pragmas, and why:

| Pragma | Value | Reason |
|---|---|---|
| `journal_mode` | `WAL` | Readers never block the writer, so the read API stays responsive during ingest. |
| `synchronous` | `FULL` | The webhook `200` is a durability promise. An acknowledged write must be on disk, even at the cost of an fsync per transaction. |
| `busy_timeout` | `5000` | A second connection waits for the write lock instead of failing. |
| `foreign_keys` | `ON` | Commentary and snapshots cannot reference a match that does not exist. |

**What I would pick instead at scale:** PostgreSQL. Not because SQLite is wrong
here, but because the first real constraint is SQLite's single writer. See §10.

---

## 3. Data model

Five tables. Full DDL and commentary in [src/db.js](src/db.js).

```
matches(id, name)
provider_matches(provider, provider_match_id) -> match_id
deliveries(provider, delivery_id) -> match_id, received_at
provider_snapshots(provider, match_id) -> sequence, revision, status, innings,
                                          runs, wickets, overs, provider_time, updated_at
provider_commentary(provider, match_id, ball_id) -> sequence, revision, innings,
                                          over, ball, text, provider_time, updated_at
poll_status(provider, match_id, endpoint) -> attempt/success times, failure count, last error
```

### The central decision: provider data is stored separately, merged at read time

`provider_snapshots` and `provider_commentary` are keyed **by provider**. There
is no single merged `match_state` row.

This falls directly out of the rule that sequence numbers are not comparable
across providers. If both providers wrote to one row, applying the snapshot rule
would require comparing A's sequence 42 with B's sequence 15, which is
meaningless. Keeping them apart means each provider's stream is ordered against
*itself*, which is the only ordering that exists.

Three further benefits:

- A provider outage cannot damage the other provider's data.
- Changing `PROVIDER_PRECEDENCE` changes the client view immediately, with no
  migration and no re-ingestion.
- `GET /matches/:id/providers` can show both views side by side, which makes
  disagreement observable rather than hidden.

The cost is that every read performs the precedence selection. For one match
that is a single indexed lookup per provider; it is not measurable here.

### Why only the newest snapshot is kept

A snapshot is the whole scoreboard, not a delta. `10/1` already contains
everything that happened before it, so a superseded snapshot carries no
information the current one lacks. Keeping one row per provider makes the
snapshot rule a single-row conditional upsert.

The consequence is that there is **no score history**. If the product later wants
a win-probability graph or an audit trail, this becomes an append-only
`snapshot_events` table with the current state as a materialised view or a
`latest` pointer. That is a deliberate deferral, not an oversight.

### Why commentary is one row per ball

The opposite reasoning. Every ball is independently meaningful and must survive,
including one that arrives after the balls that follow it. The primary key
`(provider, match_id, ball_id)` is what makes a correction an update rather than
an insert, and it is why polling the same list repeatedly cannot duplicate
anything.

Ordering is by the stored `sequence`, never by arrival or by `rowid`. The index
`(match_id, provider, sequence, ball_id)` covers that read exactly. `ball_id`
is included as a tiebreaker so the order is total and therefore stable.

### Fields stored but never used for decisions

`overs` is an opaque string, stored and returned byte-for-byte. It is never
parsed, never validated against `over`/`ball`, and never compared. The `demo`
scenario includes a wide specifically to show runs increasing while `overs`
stays at `"2.2"`.

`provider_time` holds `occurredAt` (push) or `asOf` (poll). It is returned to
clients and useful for reasoning about lag. It never decides a winner. Provider
B's script has a step that re-stamps a stale snapshot with the current time, and
a test asserts that it still loses.

---

## 4. Concurrency

### The rules live in SQL, not in JavaScript

```sql
INSERT INTO provider_snapshots (...) VALUES (...)
ON CONFLICT(provider, match_id) DO UPDATE SET ...
WHERE excluded.sequence > provider_snapshots.sequence
   OR (excluded.sequence = provider_snapshots.sequence
       AND excluded.revision > provider_snapshots.revision)
```

This is the most important line in the project. The obvious alternative —
`SELECT` the current tuple, compare in application code, then `UPDATE` — has a
window between the read and the write in which another writer can land. This has
none: the database re-evaluates the predicate while holding the row lock, and
the loser's update matches zero rows. `changes === 0` is then a *reliable*
signal that the message was stale, which is what the API reports back to the
provider.

The same shape handles commentary (`WHERE excluded.revision > ...`) and
idempotency (`INSERT OR IGNORE` against the `deliveries` primary key).

Because the rules are declarative and idempotent, concurrent writers converge:
applying the same set of messages in any order yields the same final state.

### Transactions

Every ingest runs inside `BEGIN IMMEDIATE`. That takes the write lock up front
rather than on first write, converting a possible mid-transaction `SQLITE_BUSY`
into a clean wait at the start. With `busy_timeout`, concurrent writers queue
rather than fail.

One webhook event is **one transaction**: ledger row, snapshot and commentary
commit together or not at all. §6 explains why that matters.

### What is actually tested

- 100 concurrent webhooks for one match → the highest sequence wins, every ball
  stored exactly once.
- The same `deliveryId` sent 50 times concurrently → exactly one `processed`,
  49 `duplicate`.
- 20 concurrent corrections of one ball → converges on revision 20.
- **Two separate `Store` instances on two separate SQLite connections to the
  same file**, interleaving writes with no shared JavaScript state. Only the SQL
  guards protect the invariants there, which is the strongest version of the
  claim. The ledger is also shown to work across connections.

### The honest limitation

`node:sqlite` is synchronous, so within one process an ingest runs
start-to-finish without interleaving — the single-process case is safe almost by
construction. The cross-connection test is what demonstrates the guards
themselves work, independent of that. But SQLite permits only one writer at a
time: a second instance would be correct and serialised, not faster. **Correctness
does not assume a single process; throughput does.** See §10.

---

## 5. Idempotency

| Path | Mechanism |
|---|---|
| Push | `(provider, deliveryId)` primary key in `deliveries`, written in the same transaction as the state change. |
| Poll | The ordering rules alone. A poll has no message identity. |

### Push

`INSERT OR IGNORE` reporting `changes === 0` means "already seen", and the event
is skipped in full. The ledger key is `(provider, deliveryId)`, so the same id
from two different providers is two different events.

A retry carrying *different* content under an already-seen `deliveryId` is
ignored entirely. The contract says a retry is the same message; honouring the
id is more predictable than trying to detect that a provider violated its own
contract.

The ledger grows without bound. For one match over one day that is irrelevant;
at scale it needs a retention policy — see §10.

### Poll

Re-reading an unchanged body re-presents the same `(sequence, revision)` and the
same ball revisions, which are not strictly newer, so nothing is written. No
dedupe table is needed. Provider B's script serves a byte-identical body on
consecutive steps and a test polls it five times, asserting zero writes and no
duplicated rows.

This is why the ordering rules are the primary mechanism and the ledger is a
supplement: the rules make *every* path naturally idempotent, including paths
that have no message id to deduplicate on.

---

## 6. Failure recovery

### Crash around the acknowledgement

Because the ledger row and the state change share one transaction, there is no
interleaving in which they disagree:

| Crash point | Stored | Provider sees | On retry |
|---|---|---|---|
| Before `COMMIT` | nothing | no response | Applies normally — the ledger row rolled back too. |
| After `COMMIT`, before the response | everything | no response | `200 duplicate`, nothing changes. |

The subtle case is the first one. If the ledger were written outside the
transaction (or committed first), a crash in between would leave the id recorded
but the data missing, and the retry would be rejected as a duplicate — silent,
permanent data loss. `test/durability.test.js` simulates a throw between applying
and committing and asserts that the retry is `processed`, not `duplicate`.

This makes the contract **at-least-once delivery with idempotent handling**. The
provider must retry anything that is not a definitive answer, always with the
same `deliveryId`. Response codes are tabulated in the README.

`synchronous = FULL` is what makes the `200` honest: the data is on disk before
the response goes out, so the promise survives power loss and not just process
death.

### Keeping the process alive

Durability is worthless if the process dies, so three paths that could take the
whole service down are closed deliberately:

- **A failing poll tick.** The poller runs on a timer, and a timer callback has
  no caller to propagate a rejection to — an unhandled rejection is fatal by
  default. Reading the provider mappings touches the database and can fail, so
  it is inside the try alongside the HTTP calls, and both timer call sites are
  guarded. A polling fault must never take the read API down with it.
- **Malformed percent-escapes in a path.** `decodeURIComponent` throws on input
  like `/matches/%`. That is a client error and is answered `400`. Left
  unhandled it was a `500` on the aggregator — which on the webhook path tells a
  provider to retry a request that can never succeed — and an outright process
  kill in the mock provider, whose handler is synchronous.
- **Over-sized bodies.** A body past the 1 MB cap gets a real `413`, and the
  server then keeps reading and discarding the rest of the upload (a "lingering
  close", RFC 9112 §9.6), bounded at 2 s and 8 MB. Closing straight away looks
  equivalent but is not: closing a socket with unread upload arriving makes the
  kernel send a TCP reset, which can wipe out the `413` before the client reads
  it. The provider then sees a transport failure, which its retry policy
  correctly treats as retryable, so a permanently-too-large payload would be
  retried forever. The response deliberately omits `Connection: close`, because
  Node fully destroys a socket as soon as a close-marked response flushes, and
  that brings the reset back. The failure was intermittent — it depends on
  whether the client reads the `413` before the reset lands — which is why it
  is tested at the socket level, against a client that keeps streaming.

The theme is the same in all three: a client or provider must be able to tell a
**permanent** failure from a **transient** one, because that distinction is what
drives its retry behaviour. A reset connection and a `4xx` mean opposite things.

### Provider errors

Any transport error, HTTP error, timeout or parse failure on the poll path is
recorded in `poll_status` and otherwise swallowed. Stored match data is never
cleared, zeroed or marked unavailable. The read API keeps serving the last good
snapshot and commentary throughout.

A failing provider is therefore *invisible to clients* and *visible to
operators* (`consecutiveFailures`, `lastError`, `lastSuccessAt` at
`GET /matches/:id/providers`). That is the right split: a fan should not see the
score disappear because a provider had a bad minute.

Tested with the mock's 503 step and with a completely unreachable host.

### Restart

All state is in the SQLite file, so a restart is just reopening it. Verified
three ways: in the test suite, against a real process, and in Docker by
**deleting the container entirely** and starting a new one on the same volume.

Boot-time seeding is idempotent *and authoritative*: the configuration is the
source of truth, so a renamed match is renamed and a mapping the config no
longer lists is deleted. Insert-only seeding looks idempotent but is not — when
a provider changes its id for a match, the stale `(provider, provider_match_id)`
row survives, the poller then polls both ids forever, and because `poll_status`
is keyed by `match_id` the dead id's 404s overwrite the live feed's health and
make a healthy provider look broken. A unique index on
`(provider, match_id)` now makes the "one id per provider per match" rule a
database invariant rather than a convention.

Surviving a *wiped* database is out of scope, as the assignment allows. There is
no backfill-from-provider path.

---

## 7. Push path versus poll path

They share the store and the rules, and differ in everything else.

| | Push (Provider A) | Poll (Provider B) |
|---|---|---|
| Who initiates | The provider | Us, every `POLL_INTERVAL_MS` |
| Message identity | `deliveryId` | None |
| Idempotency | Ledger **and** the rules | The rules alone |
| Granularity | One event: at most one snapshot and one commentary item | A full snapshot and the full commentary list |
| Malformed input | Reject the whole event, `400` | Skip the bad item, apply the rest, count it |
| Backpressure | None; the provider decides the rate | We decide; passes never overlap |
| Failure handling | Return `5xx`, the provider retries | Record in `poll_status`, retry next tick |
| Latency | As fast as the provider pushes | Up to one interval behind |
| Timestamp field | `occurredAt` | `asOf` |

Two differences are deliberate and worth defending:

**Malformed-input policy differs.** A push event is a unit of delivery: if part
of it is bad, rejecting the whole thing gives the provider a clear signal and a
retry path. A poll response is a *list*, and the aggregator is the only party who
can act on it — there is no one to tell. Dropping one malformed row and applying
the rest keeps the feed flowing; the count is returned so the failure is not
silent.

**A polled commentary list applies in one transaction**, so a list is never half
applied. Within it, each item is still evaluated against the commentary rule
individually.

The poller also guards against a misrouted response: if the body's
`provider`/`providerMatchId` do not match what was requested, it is treated as a
failure rather than written to the wrong match's rows.

---

## 8. Provider precedence and conflict handling

**The rule: a configured, ordered list. The first provider that has data wins,
and its fields are served as a set.** Default `provider-a,provider-b`, set by
`PROVIDER_PRECEDENCE`.

Precedence is **read-side only**. Which providers may be ingested is derived
from the configured id mappings instead (`Store.knownProviders()`). Conflating
the two would mean that narrowing precedence to pin the client view to one
provider also silently stopped storing the other's data — while the poller kept
fetching it every two seconds. For the same reason the read path consults
precedence first and then any other known provider, so stored data can never
become unreachable because someone forgot to list a provider.

Score and commentary select independently, but neither is ever merged
field-by-field. Serving `runs` from A and `overs` from B would produce a
scoreboard that no provider ever published, and could show a state that never
existed in the match. A client always sees a coherent snapshot from one source,
and `source` in the response says which.

**Commentary is not merged across providers**, and this is the most significant
deliberate limitation. `ballId`s and sequence numbers are provider-local: there
is no sound way to determine that A's `inn1-2.4` and B's `b-inn1-2.4` describe
the same delivery. Fuzzy matching on `(innings, over, ball)` would break on
wides, no-balls and re-numbered corrections — precisely the cases that matter.
Interleaving two independent sequence spaces would produce an order neither
provider intended. So the whole list comes from one provider.

The cost is real: if A is behind B on commentary, clients see A's shorter list.
`GET /matches/:id/providers` exposes both counts so the lag is measurable.

**During a primary outage**, A's last good snapshot keeps being served even when
B is further ahead. The assignment permits this, and a test asserts it (A at
`22/1`, B at `31/2`, client sees A).

### Automatic failover — discussed, not implemented

The mechanism would be: treat a provider as unhealthy when
`consecutiveFailures >= N` or when `now - lastSuccessAt > staleness_threshold`,
and skip it in the precedence walk. The plumbing already exists in `poll_status`;
it is roughly a ten-line change to `getScore`.

It is not implemented because the failure modes are worse than the problem:

- **Flapping.** A provider on the edge of the threshold would make the client
  score oscillate between two sources, and because the two providers disagree
  (30/2 against 31/2 in the demo), the score would visibly jump back and forth.
  Avoiding that needs hysteresis and a minimum dwell time.
- **Backwards time travel.** Failing over to a provider that is *behind* makes
  the score go down. Preventing that needs a cross-provider monotonicity guard —
  a comparison the model deliberately forbids, so it would need a separate
  "client-visible score" concept with its own ordering.
- **Silent degradation.** Clients would need to know the source changed; `source`
  exists but no client contract is defined around it changing mid-match.

Each of those is tractable, and none is a ten-line change. A fixed rule whose
limits are documented and observable is the more honest deliverable at this size.

### Longer correction chains

The model already handles arbitrary chains: revisions 1 → 2 → 3 … converge on
the highest, in any arrival order, because the rule is a comparison and not a
sequence of applications. A test fires 20 concurrent revisions of one ball and
asserts the result is revision 20. What is *not* kept is the chain itself — only
the newest revision is stored, so there is no "this was corrected" history and no
way to show a client what changed. That needs the append-only table from §3.

---

## 9. Caching

**What is implemented:** HTTP revalidation. Every `GET` carries a weak `ETag`
over the serialised body, with `Cache-Control: no-cache`. An unchanged score
costs a `304` with no body.

This is the cheapest useful caching for this workload. Live-score clients poll
hard, and the score is unchanged most of the time: between balls, nothing moves
for thirty seconds or more. Revalidation collapses that traffic to empty
responses without introducing any staleness, because the client always asks.

**What is deliberately absent:** any stored cache — no in-process memo, no Redis,
no `max-age`. At one match the read is a single indexed SQLite lookup, so a cache
would add invalidation complexity and a staleness window to save work that is
already negligible. The ETag is computed over the response body, which means it
is correct by construction and cannot go stale.

**Under real read load**, the order I would add caching:

1. **`Cache-Control: max-age=1` plus a CDN.** One second of staleness is
   imperceptible for a live score and collapses an unbounded number of clients
   into one origin request per second per match. This is the single highest-value
   change and it needs no code.
2. **An in-process read-through cache of the assembled client view**, invalidated
   on write rather than by TTL — the write path already knows exactly which match
   changed and whether anything was applied (`changes > 0`), so invalidation is
   precise and cheap.
3. **A shared cache (Redis)** only once there are multiple instances, with the
   same write-driven invalidation published over pub/sub.
4. **Precompute the client view on write**, not on read, once the precedence
   selection stops being free.

Cache behaviour under heavy load is where I would expect the first *subtle* bug
rather than the first slowdown: a stale entry that outlives a correction is far
worse than a slow response, because it shows a score that was explicitly
retracted. Write-driven invalidation over TTLs is the mitigation.

---

## 10. The first bottleneck, and scaling to hundreds of matches

### The first bottleneck: SQLite's single writer

Ingest is the constraint, not reads. SQLite allows one writer at a time, and
`synchronous = FULL` makes each transaction wait for an fsync. One match is far
below that ceiling. Hundreds of concurrent live matches, each pushing several
events per second plus a poll cycle each, would serialise behind one lock.

Two things would show up before that, and both are cheap to fix:

- **Polling is sequential**, one provider-match at a time per pass, and a pass
  never overlaps itself. At hundreds of matches one slow provider delays
  everything behind it. Fixing this is a bounded-concurrency pass, not a
  redesign.
- **The `deliveries` ledger grows without bound.** It needs a retention policy
  (delete rows older than the longest provider retry window, say 24 hours) and an
  index on `received_at` to make that cheap.

### What I would change for hundreds of live matches and heavy read traffic

**1. PostgreSQL in place of SQLite.** Row-level locking means writes to different
matches proceed in parallel; the conditional-upsert statements port unchanged,
which is exactly why they were written that way. `BEGIN IMMEDIATE` becomes a
plain transaction.

**2. Partition ingest by match.** Make `match_id` the partition key and route
every event for a match to the same consumer — a hash over Kafka partitions, or
a queue per shard. All contention in this system is *within* a match; across
matches there is none. With that routing, writers scale horizontally and the
per-match ordering rules still hold. They also remain the correctness backstop
if routing ever misbehaves, which is the property worth keeping.

**3. Separate ingest from read.** Webhook handlers acknowledge to a durable log
and return immediately; a pool of consumers applies the rules. The webhook then
promises "durably queued" rather than "applied", which is a weaker contract —
acceptable only because the ledger still makes replay idempotent. Reads move to
replicas.

**4. Push the read view out.** Precompute the assembled client view on write,
cache it with write-driven invalidation (§9), and put a CDN with a one-second TTL
in front. Reads stop touching the database on the common path.

**5. Replace polling with a scheduler.** A work queue of due polls with
bounded concurrency and per-provider rate limits, rather than one loop walking a
list. Add jitter so hundreds of matches do not poll on the same tick, and
exponential backoff with a circuit breaker per provider so an outage costs one
probe rather than hundreds of timeouts.

**6. Fan-out for live clients.** Polling clients are the wrong shape at this
scale. A WebSocket or SSE layer subscribed to a per-match topic, fed by the same
write path that invalidates the cache, turns N pollers into one publish. This is
also where the "serve the score immediately, insert the late ball when it
arrives" rule becomes visible to the client as two separate pushes.

**7. Observability.** Per-provider lag (`now - provider_time`), applied-versus-
stale ratios per provider, poll success rate, ingest-to-visible latency, and
correction counts. The applied/stale ratio is the interesting one: a provider
whose messages are suddenly mostly stale is either misbehaving or being
out-raced, and that would otherwise be silent — the system is *designed* to
discard those messages quietly.

**8. Multiple instances.** Nothing in the model forbids it once the database
supports concurrent writers; the rules are already safe across connections. The
poller is what needs changing — today every instance would poll every match.
That needs leader election or, better, the sharded scheduler from point 5.

---

## 11. Summary of deliberate omissions

| Omitted | Why | What it would take |
|---|---|---|
| Automatic failover | Flapping and backwards time travel; see §8 | Health thresholds, hysteresis, a client-visible-score concept |
| Cross-provider commentary merge | `ballId`s are not comparable; §8 | A ball-identity resolution strategy, with a defined failure mode |
| Score history / correction chains | Only the newest state is needed to serve the API | An append-only event table plus a `latest` pointer |
| Multiple instances | SQLite's single writer | PostgreSQL, plus a sharded poll scheduler |
| Cache beyond ETags | Unnecessary at one match; adds a staleness window | CDN TTL, then write-invalidated read-through |
| WebSocket/SSE fan-out | No client requirement at this size | Pub/sub fed by the existing write path |
| Authentication | Explicitly out of scope | Shared secret or signature verification on the webhook |
| Ledger retention | Irrelevant at this volume | TTL delete plus an index on `received_at` |
