# Live Sports Match Data Aggregator

Ingests one live cricket match from two kinds of third-party provider — a **push**
(webhook) provider and a **poll** (HTTP) provider — normalises what they send into
one internal model, stores it durably, and serves a single client-facing read API.

Providers retry, delay, duplicate, reorder and correct their messages. The whole
point of this service is that the stored state ends up correct regardless, and
that it stays correct across restarts and provider outages.

- **Design rationale, trade-offs and limits:** [DESIGN.md](DESIGN.md)
- **Zero npm dependencies.** Only Node's built-in `node:http`, `node:sqlite` and
  `node:test`. There is no `npm install`, no lockfile and no native build step.

---

## Contents

| Path | What it is |
|---|---|
| `src/` | The aggregator: ingest rules, storage, poller, read API |
| `mocks/push-generator.js` | **Provider A** — mock push provider, POSTs scripted webhooks |
| `mocks/poll-provider.js` | **Provider B** — mock poll provider, HTTP endpoints |
| `mocks/scenarios.js` | Provider A's deterministic event timelines |
| `mocks/poll-script.js` | Provider B's deterministic step script |
| `test/` | 68 automated tests |

---

## Quick start with Docker (recommended)

```bash
docker compose up --build
```

That starts three things:

1. **`provider-b`** on `:4001` — the mock poll provider. It auto-advances through
   its scripted timeline every 6 seconds: *new score → unchanged response → HTTP
   503 → stale response → recovery → correction → final*.
2. **`aggregator`** on `:3000` — polls provider B every 2 seconds and accepts
   provider A's webhooks.
3. **`provider-a`** — plays its 12-event timeline into the webhook, prints what
   the aggregator decided about each event, then exits 0.

Give it about 45 seconds for provider B to walk its whole script, then:

```bash
curl -s localhost:3000/matches/match-1001/score
```

```json
{"matchId":"match-1001","status":"live","innings":1,"runs":30,"wickets":2,
 "overs":"3.0","asOf":"2026-10-22T14:05:00.000Z","source":"provider-a",
 "updatedAt":"2026-11-29T10:55:44.590Z"}
```

Replay provider A's timeline at any time:

```bash
docker compose run --rm provider-a
```

On a **second** run against the same volume every event comes back
`"result":"duplicate"` and the stored score does not move. That is the
idempotency guarantee working, not a failure. For a clean replay, reset the
database first with `docker compose down -v`.

Run the tests inside the image:

```bash
docker compose run --rm --no-deps aggregator npm test
```

Tear down (`-v` also drops the database volume):

```bash
docker compose down -v
```

---

## Quick start without Docker

Requires **Node.js 22.13 or newer** (on the 23.x line, 23.4 or newer) for the
built-in `node:sqlite`. Earlier versions back to 22.5 have the module but only
behind the `--experimental-sqlite` flag, so `node src/server.js` fails on them
with a "no such built-in module" error. Check with `node --version`. Verified on
Node 24 and 26. Nothing to install.

Three terminals:

```bash
node mocks/poll-provider.js
```

```bash
node src/server.js
```

```bash
node mocks/push-generator.js --scenario demo
```

The poll provider defaults to manual stepping so you control it; advance it with
`curl -XPOST localhost:4001/admin/advance`. Set `STEP_MODE=auto` to have it walk
the script on a timer, as docker-compose does.

---

## Verifying the behaviour that matters

### 1. The ordering rules, end to end

`node mocks/push-generator.js --scenario demo` prints the aggregator's decision
for each of its 12 events. The interesting lines:

```
a-d-104   <- 200 {"result":"duplicate","snapshot":"skipped","commentary":"skipped"}
a-d-107   <- 200 {"result":"processed","snapshot":"stale","commentary":"applied"}
a-d-110   <- 200 {"result":"processed","snapshot":"applied","commentary":"applied"}
a-d-111   <- 200 {"result":"processed","snapshot":"stale","commentary":"applied"}
```

Reading those: the repeated delivery changed nothing; the **delayed** older
snapshot lost while its late ball was still stored; the **genuine correction**
`(8,2)` was applied; and the repeated `(8,2)` tuple lost while the newer ball
revision it carried was applied.

Then confirm the late ball is served in **sequence** order, not arrival order:

```bash
curl -s localhost:3000/matches/match-1001/commentary
```

Ball `inn1-2.5` (sequence 6) arrived *after* `inn1-2.6` (sequence 7) but is
returned before it.

### 2. A provider outage leaves the last good state

Watch the aggregator's log while provider B serves its 503 step:

```
poll provider-b/b-match-1001/score failed: HTTP 503 (last good state retained)
```

Stored data is untouched. Confirm with:

```bash
curl -s localhost:3000/matches/match-1001/providers
```

### 3. A restart keeps everything

```bash
docker compose stop aggregator && docker compose rm -f aggregator && docker compose up -d aggregator
```

A completely new container on the same volume still serves `30/2` in `3.0` with
all 7 commentary items.

Without Docker: press Ctrl-C in the aggregator's terminal and run
`node src/server.js` again. It reopens `./data/aggregator.db` and serves the
same state. Replaying the push demo afterwards
(`node mocks/push-generator.js --scenario demo --delay 0`) returns
`duplicate` for all 12 deliveries, because the idempotency ledger survives the
restart too. Delete `./data/` to start from an empty database.

### 4. The two providers disagree, and precedence decides

`GET /matches/:id/providers` shows provider A at `30/2` and provider B at `31/2`
at the same moment, with `selected.score: "provider-a"`. Provider A is the
configured primary; provider B's higher sequence number is **not** considered,
because sequence numbers are provider-local.

---

## Client API

Base URL `http://localhost:3000`. All responses are JSON. GET responses carry a
weak `ETag` and honour `If-None-Match` with a `304`.

| Method | Path | Purpose |
|---|---|---|
| `GET` | `/matches` | Every known match, with status and a summary score once one exists |
| `GET` | `/matches/:id` | One match: status and score |
| `GET` | `/matches/:id/score` | Current status, innings, runs, wickets, overs |
| `GET` | `/matches/:id/commentary` | One entry per logical ball, in sequence order, newest revision. Accepts `?limit=N` for the most recent N |
| `GET` | `/matches/:id/providers` | **Diagnostic.** Per-provider state, which one precedence selected, and poll health |
| `GET` | `/health` | Liveness |
| `POST` | `/webhooks/:provider` | Push ingestion (provider-facing) |

An unknown match id is `404`. Commentary is an empty list, not an error, before
any ball is stored.

### curl examples

```bash
curl -s localhost:3000/matches
```

```bash
curl -s localhost:3000/matches/match-1001
```

```bash
curl -s localhost:3000/matches/match-1001/score
```

```bash
curl -s "localhost:3000/matches/match-1001/commentary?limit=3"
```

```bash
curl -s localhost:3000/matches/match-1001/providers
```

```bash
curl -s -o /dev/null -w '%{http_code}\n' localhost:3000/matches/does-not-exist
```

Send a webhook by hand:

```bash
curl -s -X POST localhost:3000/webhooks/provider-a -H 'content-type: application/json' -d '{"provider":"provider-a","deliveryId":"manual-1","occurredAt":"2026-10-22T14:03:11.000Z","providerMatchId":"a-match-1001","snapshot":{"sequence":99,"revision":1,"status":"live","innings":1,"runs":98,"wickets":2,"overs":"12.4"},"commentary":{"ballId":"inn1-12.4","sequence":99,"revision":1,"innings":1,"over":12,"ball":4,"text":"Full and straight, driven to long-on for four."}}'
```

Send it again and the response changes to `"result":"duplicate"` with nothing
else altered.

---

## Webhook response contract

This is the contract the push provider must code against.

| Response | Meaning | What the provider should do |
|---|---|---|
| `200` | The transaction **committed**. The body reports what the event did. | Nothing. Do not retry. |
| `400` | Malformed payload (`invalid_payload`, `invalid_json`, `provider_mismatch`, `invalid_path`). | **Permanent.** Do not retry; fix and resend under a new or the same id. |
| `413` | Body over 1 MB. Sent as a real response, not a connection reset, so it is distinguishable from a transport failure. | **Permanent.** Do not retry. |
| `404` | The provider or its match id is not mapped. | **Permanent.** Do not retry; this is a configuration problem. |
| `5xx` or no response | Unknown. The transaction may or may not have committed. | **Retry with the same `deliveryId`.** |

A `200` body looks like:

```json
{"result":"processed","matchId":"match-1001","snapshot":"applied","commentary":"stale"}
```

- `result` — `processed` (first time this `deliveryId` was seen) or `duplicate`
- `snapshot` — `applied`, `stale` (not strictly newer), `absent`, or `skipped` (duplicate)
- `commentary` — `applied`, `ignored` (revision not higher), `absent`, or `skipped`

**If the aggregator crashes around the acknowledgement:** the delivery-ledger row
is written inside the same transaction as the state change, so the two can never
disagree. A crash *before* the commit stores nothing and sends no `200`, so the
provider's retry applies normally. A crash *after* the commit but before the
response leaves the provider with no answer, so it retries; the ledger row is
already there and the retry returns `200 duplicate` without changing anything.
Delivery is therefore **at-least-once with idempotent handling**; the provider
must retry anything that is not a definitive answer, always with the same
`deliveryId`. `test/durability.test.js` covers both halves of this.

---

## Provider mocks

### Provider A — push (`mocks/push-generator.js`)

```bash
node mocks/push-generator.js --list
node mocks/push-generator.js --scenario demo
node mocks/push-generator.js --scenario worked-example --url http://localhost:3000/webhooks/provider-a --delay 0
```

| Option | Env | Default |
|---|---|---|
| `--url` | `WEBHOOK_URL` | `http://localhost:3000/webhooks/provider-a` |
| `--scenario` | `SCENARIO` | `demo` |
| `--delay` | `EVENT_DELAY_MS` | `250` ms between events |

Scenarios are fixed arrays of webhook bodies in a fixed order. **Nothing is
random.**

| Scenario | What it demonstrates |
|---|---|
| `demo` | One realistic over, containing all five required behaviours plus a genuine score correction |
| `worked-example` | The assignment's six-step table, reproduced exactly |
| `ordered` | Three in-order events |
| `duplicate` | A repeated `deliveryId` |
| `out-of-order` | A higher sequence arriving before a lower one |
| `correction` | A ball, then a higher-revision correction of it |

The focused scenarios assume a fresh database. Replaying one over existing state
is mostly ignored as stale, which is itself the correct behaviour.

#### What `demo` actually is

The third over of an innings, score `18/1` after 2 overs. On the field:

| Ball | Event | Score | Snapshot seq |
|---|---|---|---|
| 2.1 | dot | 18/1 | 2 |
| 2.2 | FOUR through cover | 22/1 | 3 |
| — | wide (`overs` stays `"2.2"`) | 23/1 | 4 |
| 2.3 | single | 24/1 | 5 |
| 2.4 | WICKET, bowled | 24/2 | 6 |
| 2.5 | two runs | 26/2 | 7 |
| 2.6 | SIX, over ends | 32/2 | 8 |
| — | third umpire: that six was a four | 30/2 | **8 rev 2** |

What the network does to it: `a-d-104` is delivered twice, snapshot 8 overtakes
snapshot 7, and two commentary corrections arrive late. Final state: **30/2 in
3.0, seven balls in sequence order.**

The wide is deliberate — runs increase while `overs` does not. `overs` is an
opaque provider string; the service never parses it.

### Provider B — poll (`mocks/poll-provider.js`)

Provider endpoints:

```bash
curl -s localhost:4001/provider/matches/b-match-1001/score
curl -s localhost:4001/provider/matches/b-match-1001/commentary
```

Mock-only control surface (a real provider has nothing like this; it exists so
tests can be deterministic instead of clock-dependent):

```bash
curl -s localhost:4001/admin/state
curl -s -XPOST localhost:4001/admin/advance
curl -s -XPOST localhost:4001/admin/goto/3
curl -s -XPOST localhost:4001/admin/reset
```

| Step | What it serves |
|---|---|
| 0 | Initial state, sequence 10 |
| 1 | **Newer score** + new commentary items |
| 2 | **Unchanged** — byte-identical to step 1 |
| 3 | **HTTP 503** on both endpoints |
| 4 | **Stale** — sequence 10 again, stamped with a *brand new* `asOf` |
| 5 | Recovery, sequence 12 |
| 6 | **Correction** — sequence 12 revision 2, and a ball at revision 2 |
| 7 | Final, sequence 13 |

Step 4 is the sharp one: a stale body carrying a recent timestamp must still
lose to the newer stored tuple.

| Env | Default | Meaning |
|---|---|---|
| `PORT` | `4001` | |
| `STEP_MODE` | `manual` | `auto` walks the script on a timer |
| `STEP_MS` | `6000` | auto-mode interval |

---

## Tests

```bash
npm test
```

68 tests, no network access beyond `127.0.0.1`, no fixed ports (every server
binds an ephemeral port). The poll tests drive the **real** mock provider
in-process rather than a stub.

| File | Covers |
|---|---|
| `test/push-ingest.test.js` | Ordered ingestion; duplicate delivery; an older snapshot after a newer one with the late ball still in sequence order; commentary corrections; snapshot-only and commentary-only events; `occurredAt` never deciding; `overs` opacity; validation; the assignment's worked example |
| `test/poll-ingest.test.js` | Repeated identical polls; a stale poll with a fresh `asOf`; a 503 leaving the last good state; an unreachable provider; poll corrections; the full scripted timeline |
| `test/client-api.test.js` | Every read route; unknown-match 404s; precedence; a primary outage; non-interleaving of commentary; ETag/304; webhook response codes |
| `test/concurrency.test.js` | 100 concurrent webhooks; the same `deliveryId` 50 times at once; concurrent corrections; **two separate database connections** racing on the same rows |
| `test/durability.test.js` | Restart against the same database; the ledger surviving a restart; a simulated crash between applying and committing |
| `test/robustness.test.js` | Regression tests for defects found in review: a failing poll tick not killing the process; malformed percent-escapes; over-sized bodies getting a real `413` (and a client that ignores it being cut off); precedence not gating ingestion; authoritative re-seeding; strict `?limit=`; RFC-compliant `If-None-Match` |

Required-case map:

| Required by the assignment | Test |
|---|---|
| ordered ingestion | `push-ingest`: "ordered ingestion applies every snapshot…" |
| duplicate push delivery | `push-ingest`: "duplicate push delivery leaves stored state unchanged" |
| older snapshot after newer, late ball in sequence order | `push-ingest`: "an older snapshot arriving after a newer one loses…" |
| commentary correction | `push-ingest`: "a commentary correction replaces the text…" |
| repeated identical polls | `poll-ingest`: "repeated identical polls change nothing…" |
| stale poll | `poll-ingest`: "a stale poll loses even though it carries a brand new asOf" |
| provider error leaves last good state | `poll-ingest`: "a provider error leaves the last good state in place…" |
| restart against the same database | `durability`: "restarting the process against the same database…" |

---

## Configuration

| Variable | Default | Meaning |
|---|---|---|
| `PORT` | `3000` | Aggregator HTTP port |
| `DB_PATH` | `./data/aggregator.db` | SQLite file. The directory is created if missing |
| `PROVIDER_PRECEDENCE` | `provider-a,provider-b` | Read-time precedence, highest first. Read-side only: it does **not** gate ingestion, so narrowing it pins the client view without discarding the other provider's data. A provider omitted from it is still stored, and is still served if it is the only source |
| `PROVIDER_B_URL` | `http://localhost:4001` | Where the poll provider lives |
| `POLL_ENABLED` | `true` | Set `false` to disable polling |
| `POLL_INTERVAL_MS` | `2000` | Poll interval |
| `POLL_TIMEOUT_MS` | `3000` | Per-request timeout |

The match-id mapping lives in `DEFAULT_MATCHES` in [src/config.js](src/config.js):

| Role | Identifier |
|---|---|
| Client-facing id | `match-1001` |
| Provider A | `a-match-1001` |
| Provider B | `b-match-1001` |

It is written into the database at boot, idempotently, so a restart re-asserts
the mapping without disturbing stored state.

---

## Assumptions

Fuller reasoning is in [DESIGN.md](DESIGN.md); these are the ones that most
affect how the service behaves.

1. **A snapshot is the complete scoreboard, not a delta.** So skipping a
   snapshot loses nothing, and only the newest applied one per provider is kept.
   Older snapshots are not retained; there is no score history table.
2. **Sequence numbers are provider-local** and never compared across providers.
   Provider B's sequence 900 does not outrank provider A's sequence 2.
3. **Commentary is served from one provider as a whole list, never merged.**
   There is no reliable way to tell that A's `inn1-2.4` and B's `b-inn1-2.4` are
   the same delivery, and interleaving two independent sequence spaces would
   produce an order neither provider meant.
4. **`deliveryId` is the identity of a push message.** A retry carrying
   *different* content under an already-seen `deliveryId` is ignored in full.
5. **Timestamps never decide a winner.** `occurredAt` and `asOf` are stored and
   returned for display only.
6. **Gaps in commentary sequence are permitted and are not waited for.** A newer
   score is served immediately; a late ball is inserted when it arrives. The API
   does not signal that a gap exists.
7. **Correctness assumes a single aggregator process.** The ordering rules are
   enforced in SQL and hold across connections (there is a test for that), but
   SQLite's single-writer model means more than one instance would serialise
   writes rather than scale them.
8. **No authentication.** The webhook accepts any caller that can reach it. A
   real deployment needs a shared secret or signature check.
9. **A polled provider returns its full commentary list each time.** No cursor is
   implemented; the assignment makes it optional.
10. **One match.** The schema and code are not single-match-specific — adding
    entries to `DEFAULT_MATCHES` is enough — but only one is configured and
    exercised.

---

## Known limits

- A fixed precedence rule means a primary that goes silent keeps being served
  while the secondary is further ahead. This is visible at
  `/matches/:id/providers` and discussed, unimplemented, in DESIGN.md.
- No automatic failover, no cross-provider commentary merge, no WebSocket or
  SSE fan-out, no metrics endpoint, no multi-instance support.
- Surviving a wiped database is out of scope: there is no replay-from-provider
  backfill.
