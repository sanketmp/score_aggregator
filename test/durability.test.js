import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { openDb } from '../src/db.js';
import { Store } from '../src/store.js';
import { createApp } from '../src/app.js';
import {
  tempDbPath, listen, pushEvent, snap, ball, get, SEED, MATCH_ID,
} from './helpers.js';
import { SCENARIOS } from '../mocks/scenarios.js';

// ---------------------------------------------------------------------------
test('restarting the process against the same database preserves score, status and commentary', async (t) => {
  const dbPath = tempDbPath(t);

  // ---- "first run": ingest the whole demo over, then shut down cleanly ----
  const first = new Store(openDb(dbPath));
  first.seedMatches(SEED);
  for (const e of SCENARIOS.demo.events) first.applyPush(e.body);

  const before = {
    score: first.getScore(MATCH_ID),
    commentary: first.getCommentary(MATCH_ID),
    match: first.getMatch(MATCH_ID),
  };
  first.close(); // as the SIGTERM handler would

  assert.ok(fs.existsSync(dbPath), 'the database is a real file on disk');

  // ---- "second run": a brand new process would do exactly this ----
  const second = new Store(openDb(dbPath));
  second.seedMatches(SEED); // boot-time seeding must be idempotent
  t.after(() => second.close());

  assert.deepEqual(second.getScore(MATCH_ID), before.score);
  assert.deepEqual(second.getCommentary(MATCH_ID), before.commentary);
  assert.deepEqual(second.getMatch(MATCH_ID), before.match);

  // And the data is reachable through the read API after the restart.
  const base = await listen(t, createApp(second));
  const score = await get(base, `/matches/${MATCH_ID}/score`);
  assert.equal(score.body.runs, 30);
  assert.equal(score.body.wickets, 2);
  assert.equal(score.body.overs, '3.0');
  assert.equal(score.body.status, 'live');

  const commentary = await get(base, `/matches/${MATCH_ID}/commentary`);
  assert.deepEqual(commentary.body.items.map((i) => i.ballId), SCENARIOS.demo.expected.commentaryBallIds);
  assert.match(commentary.body.items.at(-1).text, /FOUR, not six/, 'corrections survive the restart too');
});

test('the delivery ledger survives a restart, so a retry after a crash is still a duplicate', async (t) => {
  const dbPath = tempDbPath(t);
  const body = pushEvent('d-crash', { snapshot: snap(1, 1, 4, 0, '0.4'), commentary: ball('b1', 1, 'four') });

  const first = new Store(openDb(dbPath));
  first.seedMatches(SEED);
  assert.equal(first.applyPush(body).result, 'processed');
  first.close();

  // The provider never saw the 200 and retries against the restarted process.
  const second = new Store(openDb(dbPath));
  second.seedMatches(SEED);
  t.after(() => second.close());

  assert.equal(second.applyPush(body).result, 'duplicate');
  assert.equal(second.getCommentary(MATCH_ID).count, 1, 'the retry did not duplicate the ball');
  assert.equal(second.getScore(MATCH_ID).runs, 4);
});

test('continuing to ingest after a restart works normally', async (t) => {
  const dbPath = tempDbPath(t);

  const first = new Store(openDb(dbPath));
  first.seedMatches(SEED);
  first.applyPush(pushEvent('d1', { snapshot: snap(5, 1, 40, 1, '7.1'), commentary: ball('b1', 1, 'four') }));
  first.close();

  const second = new Store(openDb(dbPath));
  second.seedMatches(SEED);
  t.after(() => second.close());

  // An older snapshot still loses against state loaded from disk...
  assert.equal(second.applyPush(pushEvent('d2', { snapshot: snap(4, 1, 30, 1, '6.1') })).snapshot, 'stale');
  assert.equal(second.getScore(MATCH_ID).runs, 40);

  // ...and a newer one still wins.
  assert.equal(second.applyPush(pushEvent('d3', { snapshot: snap(6, 1, 46, 1, '8.1') })).snapshot, 'applied');
  assert.equal(second.getScore(MATCH_ID).runs, 46);
});

// ---------------------------------------------------------------------------
test('a crash between applying and committing leaves NO partial state', async (t) => {
  const dbPath = tempDbPath(t);

  const store = new Store(openDb(dbPath));
  store.seedMatches(SEED);
  store.applyPush(pushEvent('d1', { snapshot: snap(1, 1, 4, 0, '0.4'), commentary: ball('b1', 1, 'four') }));

  // Simulate the process dying after the rows are written but before COMMIT.
  store.beforeCommit = () => { throw new Error('simulated crash before commit'); };

  assert.throws(
    () => store.applyPush(pushEvent('d2', { snapshot: snap(2, 1, 10, 1, '1.1'), commentary: ball('b2', 2, 'out') })),
    /simulated crash before commit/,
  );

  store.beforeCommit = null;
  store.close();

  // A restarted process must see none of the half-applied event.
  const restarted = new Store(openDb(dbPath));
  restarted.seedMatches(SEED);
  t.after(() => restarted.close());

  assert.equal(restarted.getScore(MATCH_ID).runs, 4, 'the rolled-back snapshot is absent');
  assert.equal(restarted.getCommentary(MATCH_ID).count, 1, 'the rolled-back ball is absent');

  // Crucially, the deliveryId was rolled back with everything else, so the
  // provider's retry is NOT mistaken for a duplicate and does apply.
  const retry = restarted.applyPush(pushEvent('d2', {
    snapshot: snap(2, 1, 10, 1, '1.1'), commentary: ball('b2', 2, 'out'),
  }));
  assert.equal(retry.result, 'processed', 'the ledger row must not outlive the rollback');
  assert.equal(restarted.getScore(MATCH_ID).runs, 10);
  assert.equal(restarted.getCommentary(MATCH_ID).count, 2);
});

test('a rejected payload consumes nothing, so a corrected resend still applies', async (t) => {
  const dbPath = tempDbPath(t);
  const store = new Store(openDb(dbPath));
  store.seedMatches(SEED);
  t.after(() => store.close());

  // The provider sends a broken payload under deliveryId "d9".
  assert.throws(() => store.applyPush({
    provider: 'provider-a', deliveryId: 'd9', providerMatchId: 'a-match-1001',
    snapshot: { sequence: 1, revision: 1, status: 'nonsense', innings: 1, runs: 4, wickets: 0, overs: '0.4' },
  }));

  // It fixes the bug and resends under the same id. That must work.
  const fixed = store.applyPush(pushEvent('d9', { snapshot: snap(1, 1, 4, 0, '0.4') }));
  assert.equal(fixed.result, 'processed');
  assert.equal(store.getScore(MATCH_ID).runs, 4);
});
