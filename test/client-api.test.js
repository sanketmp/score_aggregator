import test from 'node:test';
import assert from 'node:assert/strict';
import {
  makeStore, startAggregator, startPollProvider, makePoller,
  pushEvent, snap, ball, get, postJson, MATCH_ID, A_MATCH,
} from './helpers.js';

// ---------------------------------------------------------------------------
test('GET /matches lists known matches, with a null score before anything is ingested', async (t) => {
  const store = makeStore();
  t.after(() => store.close());
  const { base } = await startAggregator(t, store);

  const empty = await get(base, '/matches');
  assert.equal(empty.status, 200);
  assert.equal(empty.body.matches.length, 1);
  assert.deepEqual(empty.body.matches[0], {
    id: MATCH_ID, name: 'Test XI vs Other XI', status: null, score: null, source: null, asOf: null, updatedAt: null,
  });

  store.applyPush(pushEvent('d1', { snapshot: snap(1, 1, 98, 2, '12.4') }));

  const filled = await get(base, '/matches');
  assert.equal(filled.body.matches[0].status, 'live');
  assert.deepEqual(filled.body.matches[0].score, { innings: 1, runs: 98, wickets: 2, overs: '12.4' });
  assert.equal(filled.body.matches[0].source, 'provider-a');
});

test('GET /matches/:id, /score and /commentary return the aggregated view', async (t) => {
  const store = makeStore();
  t.after(() => store.close());
  const { base } = await startAggregator(t, store);

  store.applyPush(pushEvent('d1', {
    snapshot: snap(42, 1, 98, 2, '12.4'),
    commentary: ball('inn1-12.4', 42, 'Full and straight, driven to long-on for four.', 1, { over: 12, ball: 4 }),
  }));

  const match = await get(base, `/matches/${MATCH_ID}`);
  assert.equal(match.status, 200);
  assert.equal(match.body.id, MATCH_ID);
  assert.equal(match.body.status, 'live');

  const score = await get(base, `/matches/${MATCH_ID}/score`);
  assert.equal(score.body.runs, 98);
  assert.equal(score.body.wickets, 2);
  assert.equal(score.body.overs, '12.4');
  assert.equal(score.body.innings, 1);
  assert.equal(score.body.source, 'provider-a');

  const commentary = await get(base, `/matches/${MATCH_ID}/commentary`);
  assert.equal(commentary.body.count, 1);
  assert.equal(commentary.body.items[0].ballId, 'inn1-12.4');
  assert.equal(commentary.body.items[0].over, 12);
  assert.equal(commentary.body.items[0].ball, 4);
});

test('commentary is empty, not an error, before any ball is stored', async (t) => {
  const store = makeStore();
  t.after(() => store.close());
  const { base } = await startAggregator(t, store);

  const res = await get(base, `/matches/${MATCH_ID}/commentary`);
  assert.equal(res.status, 200);
  assert.deepEqual(res.body.items, []);
});

test('an unknown match id is a 404 on every read route', async (t) => {
  const store = makeStore();
  t.after(() => store.close());
  const { base } = await startAggregator(t, store);

  for (const p of ['/matches/nope', '/matches/nope/score', '/matches/nope/commentary', '/matches/nope/providers']) {
    const res = await get(base, p);
    assert.equal(res.status, 404, p);
    assert.equal(res.body.error, 'unknown_match');
  }
});

test('commentary ?limit= returns the most recent N balls in sequence order', async (t) => {
  const store = makeStore();
  t.after(() => store.close());
  const { base } = await startAggregator(t, store);

  for (let i = 1; i <= 5; i += 1) {
    store.applyPush(pushEvent(`d${i}`, { commentary: ball(`b${i}`, i, `ball ${i}`) }));
  }

  const res = await get(base, `/matches/${MATCH_ID}/commentary?limit=2`);
  assert.equal(res.body.count, 5, 'count reports the full list length');
  assert.deepEqual(res.body.items.map((i) => i.ballId), ['b4', 'b5']);

  assert.equal((await get(base, `/matches/${MATCH_ID}/commentary?limit=0`)).status, 400);
  assert.equal((await get(base, `/matches/${MATCH_ID}/commentary?limit=abc`)).status, 400);
});

// ---------------------------------------------------------------------------
test('the webhook route reports what it did and is idempotent over HTTP', async (t) => {
  const store = makeStore();
  t.after(() => store.close());
  const { base } = await startAggregator(t, store);

  const body = pushEvent('d1', { snapshot: snap(1, 1, 4, 0, '0.4'), commentary: ball('b1', 1, 'four') });

  const first = await postJson(base, '/webhooks/provider-a', body);
  assert.equal(first.status, 200);
  assert.deepEqual(first.body, { result: 'processed', matchId: MATCH_ID, snapshot: 'applied', commentary: 'applied' });

  const retry = await postJson(base, '/webhooks/provider-a', body);
  assert.equal(retry.status, 200, 'a retry is a success, not an error');
  assert.equal(retry.body.result, 'duplicate');
});

test('the webhook route rejects bad input permanently, with 4xx', async (t) => {
  const store = makeStore();
  t.after(() => store.close());
  const { base } = await startAggregator(t, store);

  const malformed = await postJson(base, '/webhooks/provider-a', pushEvent('x', { snapshot: { sequence: 1 } }));
  assert.equal(malformed.status, 400);
  assert.equal(malformed.body.error, 'invalid_payload');
  assert.ok(Array.isArray(malformed.body.details));

  const mismatch = await postJson(base, '/webhooks/provider-b', pushEvent('x', { snapshot: snap(1, 1, 1, 0, '0.1') }));
  assert.equal(mismatch.status, 400);
  assert.equal(mismatch.body.error, 'provider_mismatch');

  const unmapped = await postJson(base, '/webhooks/provider-a',
    pushEvent('x', { providerMatchId: 'a-match-9999', snapshot: snap(1, 1, 1, 0, '0.1') }));
  assert.equal(unmapped.status, 404);

  const badJson = await fetch(`${base}/webhooks/provider-a`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: '{not json',
  });
  assert.equal(badJson.status, 400);
});

// ---------------------------------------------------------------------------
test('precedence: the configured primary wins while it has data, and sequences are never compared across providers', async (t) => {
  const store = makeStore({ precedence: ['provider-a', 'provider-b'] });
  t.after(() => store.close());
  const { base } = await startAggregator(t, store);

  // Provider B is far "ahead" by its own numbering, and was ingested first.
  store.applyPolledSnapshot('provider-b', 'b-match-1001', snap(900, 1, 150, 4, '18.2'));
  // Provider A has a much lower sequence number but is the primary.
  store.applyPush(pushEvent('d1', { snapshot: snap(2, 1, 98, 2, '12.4') }));

  const score = await get(base, `/matches/${MATCH_ID}/score`);
  assert.equal(score.body.source, 'provider-a');
  assert.equal(score.body.runs, 98, "B's larger sequence must not win: the numbers are not comparable");

  // Both providers' data is still stored and visible side by side.
  const detail = await get(base, `/matches/${MATCH_ID}/providers`);
  assert.equal(detail.body.selected.score, 'provider-a');
  const byName = Object.fromEntries(detail.body.providers.map((p) => [p.provider, p]));
  assert.equal(byName['provider-a'].snapshot.runs, 98);
  assert.equal(byName['provider-b'].snapshot.runs, 150);
});

test('precedence falls through to the secondary when the primary has nothing at all', async (t) => {
  const store = makeStore({ precedence: ['provider-a', 'provider-b'] });
  t.after(() => store.close());
  const { base } = await startAggregator(t, store);

  store.applyPolledSnapshot('provider-b', 'b-match-1001', snap(5, 1, 60, 3, '9.1'));

  const score = await get(base, `/matches/${MATCH_ID}/score`);
  assert.equal(score.body.source, 'provider-b');
  assert.equal(score.body.runs, 60);
});

test('a primary outage keeps serving the primary\'s last good score, and the lag is visible', async (t) => {
  const store = makeStore({ precedence: ['provider-a', 'provider-b'] });
  t.after(() => store.close());
  const { base } = await startAggregator(t, store);
  const { base: providerBase, provider } = await startPollProvider(t);
  const poller = makePoller(store, providerBase);

  // Provider A reports, then goes silent.
  store.applyPush(pushEvent('d1', { snapshot: snap(1, 1, 22, 1, '2.2') }));
  // Provider B keeps going and overtakes it in real terms.
  provider.goto(7);
  await poller.pollOnce();

  const score = await get(base, `/matches/${MATCH_ID}/score`);
  assert.equal(score.body.source, 'provider-a');
  assert.equal(score.body.runs, 22, "the primary's last good score is still served");

  // The operator endpoint shows that B is further along. This is the documented
  // cost of a fixed precedence rule; automatic failover is discussed in DESIGN.md.
  const detail = await get(base, `/matches/${MATCH_ID}/providers`);
  const byName = Object.fromEntries(detail.body.providers.map((p) => [p.provider, p]));
  assert.equal(byName['provider-b'].snapshot.runs, 31);
  assert.equal(byName['provider-a'].snapshot.runs, 22);
});

test('commentary comes from one provider as a whole list, never interleaved', async (t) => {
  const store = makeStore({ precedence: ['provider-a', 'provider-b'] });
  t.after(() => store.close());
  const { base } = await startAggregator(t, store);

  store.applyPush(pushEvent('d1', { commentary: ball('a-ball-1', 1, 'from A') }));
  store.applyPolledCommentary('provider-b', 'b-match-1001', [
    { ballId: 'b-ball-1', sequence: 1, revision: 1, innings: 1, over: 0, ball: 1, text: 'from B' },
    { ballId: 'b-ball-2', sequence: 2, revision: 1, innings: 1, over: 0, ball: 2, text: 'also from B' },
  ]);

  const res = await get(base, `/matches/${MATCH_ID}/commentary`);
  assert.equal(res.body.source, 'provider-a');
  assert.deepEqual(res.body.items.map((i) => i.text), ['from A'], 'no interleaving of two sequence spaces');
});

// ---------------------------------------------------------------------------
test('GET responses carry an ETag and revalidate to 304', async (t) => {
  const store = makeStore();
  t.after(() => store.close());
  const { base } = await startAggregator(t, store);

  store.applyPush(pushEvent('d1', { snapshot: snap(1, 1, 4, 0, '0.4') }));

  const first = await get(base, `/matches/${MATCH_ID}/score`);
  const etag = first.headers.get('etag');
  assert.ok(etag, 'an ETag is present');

  const revalidated = await fetch(`${base}/matches/${MATCH_ID}/score`, { headers: { 'if-none-match': etag } });
  assert.equal(revalidated.status, 304);

  // After a real change the ETag must differ.
  store.applyPush(pushEvent('d2', { snapshot: snap(2, 1, 8, 0, '0.5') }));
  const changed = await fetch(`${base}/matches/${MATCH_ID}/score`, { headers: { 'if-none-match': etag } });
  assert.equal(changed.status, 200);
});

test('unknown routes are 404 and /health is 200', async (t) => {
  const store = makeStore();
  t.after(() => store.close());
  const { base } = await startAggregator(t, store);

  assert.equal((await get(base, '/health')).status, 200);
  assert.equal((await get(base, '/nope')).status, 404);
  assert.equal((await get(base, `/matches/${MATCH_ID}/nope`)).status, 404);
  assert.equal((await postJson(base, '/webhooks', {})).status, 404);
});
