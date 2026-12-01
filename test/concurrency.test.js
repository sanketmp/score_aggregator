import test from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.js';
import { Store } from '../src/store.js';
import {
  makeStore, startAggregator, tempDbPath, pushEvent, snap, ball, postJson, SEED, MATCH_ID,
} from './helpers.js';

// ---------------------------------------------------------------------------
test('100 concurrent webhook requests for the same match leave a result consistent with the rules', async (t) => {
  const store = makeStore();
  t.after(() => store.close());
  const { base } = await startAggregator(t, store);

  // Sequences 1..100 fired all at once, so they arrive in an order the test
  // does not control. Whatever that order, the end state must be sequence 100.
  const events = Array.from({ length: 100 }, (_, i) => pushEvent(`d${i + 1}`, {
    snapshot: snap(i + 1, 1, i + 1, 0, `0.${i + 1}`),
    commentary: ball(`b${i + 1}`, i + 1, `ball ${i + 1}`),
  }));

  const responses = await Promise.all(events.map((e) => postJson(base, '/webhooks/provider-a', e)));

  assert.ok(responses.every((r) => r.status === 200));
  assert.equal(responses.filter((r) => r.body.result === 'processed').length, 100);

  const score = store.getScore(MATCH_ID);
  assert.equal(score.runs, 100, 'the highest sequence must win regardless of interleaving');
  assert.equal(score.overs, '0.100');
  assert.equal(store.getCommentary(MATCH_ID).count, 100, 'every ball stored exactly once');
});

test('the same deliveryId sent 50 times concurrently is processed exactly once', async (t) => {
  const store = makeStore();
  t.after(() => store.close());
  const { base } = await startAggregator(t, store);

  const body = pushEvent('only-once', { snapshot: snap(1, 1, 4, 0, '0.4'), commentary: ball('b1', 1, 'four') });
  const responses = await Promise.all(Array.from({ length: 50 }, () => postJson(base, '/webhooks/provider-a', body)));

  assert.ok(responses.every((r) => r.status === 200));
  const processed = responses.filter((r) => r.body.result === 'processed');
  assert.equal(processed.length, 1, 'exactly one request may claim the deliveryId');
  assert.equal(responses.filter((r) => r.body.result === 'duplicate').length, 49);
  assert.equal(store.getCommentary(MATCH_ID).count, 1);
});

test('concurrent corrections of one ball converge on the highest revision', async (t) => {
  const store = makeStore();
  t.after(() => store.close());
  const { base } = await startAggregator(t, store);

  // Revisions 1..20 of the same ball, all in flight at once.
  const events = Array.from({ length: 20 }, (_, i) => pushEvent(`rev-${i + 1}`, {
    commentary: ball('b1', 1, `revision ${i + 1}`, i + 1),
  }));
  await Promise.all(events.map((e) => postJson(base, '/webhooks/provider-a', e)));

  const items = store.getCommentary(MATCH_ID).items;
  assert.equal(items.length, 1);
  assert.equal(items[0].revision, 20);
  assert.equal(items[0].text, 'revision 20');
});

// ---------------------------------------------------------------------------
test('two independent database connections writing the same rows still obey the rules', async (t) => {
  // This is the real concurrency test: two Store instances on two separate
  // SQLite connections to the SAME file, with no shared JavaScript state
  // between them. Only the conditional upserts and BEGIN IMMEDIATE protect the
  // invariants here, which is exactly the claim DESIGN.md makes.
  const dbPath = tempDbPath(t);

  const a = new Store(openDb(dbPath));
  const b = new Store(openDb(dbPath));
  t.after(() => { a.close(); b.close(); });
  a.seedMatches(SEED);

  // Interleave writes from the two connections, newest-first on connection A
  // and oldest-first on connection B.
  for (let i = 0; i < 25; i += 1) {
    a.applyPush(pushEvent(`a-${i}`, { snapshot: snap(50 - i, 1, 50 - i, 0, `${50 - i}.0`) }));
    b.applyPush(pushEvent(`b-${i}`, { snapshot: snap(i + 1, 1, i + 1, 0, `${i + 1}.0`) }));
  }

  // Both connections must agree, and the winner must be the highest sequence
  // either of them ever wrote.
  assert.equal(a.getScore(MATCH_ID).runs, 50);
  assert.equal(b.getScore(MATCH_ID).runs, 50);
  assert.equal(a.getScore(MATCH_ID).overs, '50.0');
});

test('the delivery ledger is enforced across connections, not just in one process', async (t) => {
  const dbPath = tempDbPath(t);
  const a = new Store(openDb(dbPath));
  const b = new Store(openDb(dbPath));
  t.after(() => { a.close(); b.close(); });
  a.seedMatches(SEED);

  const body = pushEvent('shared-delivery', { snapshot: snap(1, 1, 4, 0, '0.4'), commentary: ball('b1', 1, 'four') });

  assert.equal(a.applyPush(body).result, 'processed');
  assert.equal(b.applyPush(body).result, 'duplicate', 'a second process must see the ledger row');
  assert.equal(b.getCommentary(MATCH_ID).count, 1);
});
