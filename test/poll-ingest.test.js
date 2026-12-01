import test from 'node:test';
import assert from 'node:assert/strict';
import { makeStore, startPollProvider, makePoller, MATCH_ID, B_MATCH } from './helpers.js';

// These tests run the REAL mock provider in-process on an ephemeral port and
// step it through its scripted timeline, so they exercise the actual HTTP path
// the aggregator uses in production, not a stub.
//
// Provider B is made the PRIMARY here so the client-facing reads show its data
// directly. Precedence itself is covered in client-api.test.js.
function setup(t) {
  const store = makeStore({ precedence: ['provider-b', 'provider-a'] });
  t.after(() => store.close());
  return store;
}

const score = (store) => {
  const s = store.getScore(MATCH_ID);
  return { runs: s.runs, wickets: s.wickets, overs: s.overs, source: s.source };
};
const ballIds = (store) => store.getCommentary(MATCH_ID).items.map((i) => i.ballId);

// ---------------------------------------------------------------------------
test('a first poll ingests the provider score and commentary', async (t) => {
  const store = setup(t);
  const { base, provider } = await startPollProvider(t);
  const poller = makePoller(store, base);

  provider.goto(1); // newer score + two balls
  await poller.pollOnce();

  assert.deepEqual(score(store), { runs: 22, wickets: 1, overs: '2.2', source: 'provider-b' });
  assert.deepEqual(ballIds(store), ['b-inn1-2.1', 'b-inn1-2.2']);
});

// ---------------------------------------------------------------------------
test('repeated identical polls change nothing and never duplicate a ball', async (t) => {
  const store = setup(t);
  const { base, provider } = await startPollProvider(t);
  const poller = makePoller(store, base);

  provider.goto(1);
  await poller.pollOnce();
  const after1 = JSON.stringify([store.getScore(MATCH_ID), store.getCommentary(MATCH_ID)]);

  // Step 2 serves a byte-identical body; poll it several more times.
  provider.goto(2);
  for (let i = 0; i < 5; i += 1) {
    const results = await poller.pollOnce();
    const scoreResult = results.find((r) => r.endpoint === 'score');
    const commResult = results.find((r) => r.endpoint === 'commentary');
    assert.equal(scoreResult.snapshot, 'stale', 'an unchanged tuple is not strictly newer');
    assert.equal(commResult.applied, 0, 'no commentary row is rewritten');
    assert.equal(commResult.ignored, 2);
  }

  assert.equal(JSON.stringify([store.getScore(MATCH_ID), store.getCommentary(MATCH_ID)]), after1);
  assert.equal(store.getCommentary(MATCH_ID).items.length, 2, 'exactly one row per ball');
});

// ---------------------------------------------------------------------------
test('a stale poll loses even though it carries a brand new asOf timestamp', async (t) => {
  const store = setup(t);
  const { base, provider } = await startPollProvider(t);
  const poller = makePoller(store, base);

  provider.goto(1); // sequence 11, 22/1
  await poller.pollOnce();
  assert.equal(score(store).runs, 22);

  // Step 4 re-serves sequence 10 (older) stamped with the CURRENT time.
  provider.goto(4);
  const body = await (await fetch(`${base}/provider/matches/${B_MATCH}/score`)).json();
  assert.equal(body.snapshot.sequence, 10);
  assert.ok(Date.now() - Date.parse(body.snapshot.asOf) < 10_000, 'the stale body really does carry a recent asOf');

  const results = await poller.pollOnce();
  assert.equal(results.find((r) => r.endpoint === 'score').snapshot, 'stale');

  assert.deepEqual(score(store), { runs: 22, wickets: 1, overs: '2.2', source: 'provider-b' },
    'the newer stored tuple must survive a fresher-looking older one');
});

// ---------------------------------------------------------------------------
test('a provider error leaves the last good state in place and is recorded as unhealthy', async (t) => {
  const store = setup(t);
  const { base, provider } = await startPollProvider(t);
  const poller = makePoller(store, base);

  provider.goto(1);
  await poller.pollOnce();
  const good = JSON.stringify([store.getScore(MATCH_ID), store.getCommentary(MATCH_ID)]);

  // Step 3 returns 503 on both endpoints.
  provider.goto(3);
  for (let i = 0; i < 3; i += 1) {
    const results = await poller.pollOnce();
    assert.ok(results.every((r) => r.ok === false), 'every endpoint failed');
    assert.ok(results.every((r) => r.error === 'HTTP 503'));
  }

  assert.equal(JSON.stringify([store.getScore(MATCH_ID), store.getCommentary(MATCH_ID)]), good,
    'an outage must not clear, zero, or blank the stored match');

  const health = store.getProviderDetail(MATCH_ID).polling.filter((p) => p.provider === 'provider-b');
  assert.equal(health.length, 2);
  for (const h of health) {
    assert.equal(h.consecutiveFailures, 3);
    assert.equal(h.lastError, 'HTTP 503');
    assert.ok(h.lastSuccessAt, 'the last successful poll time is retained');
  }

  // And it recovers cleanly.
  provider.goto(5);
  await poller.pollOnce();
  assert.equal(score(store).runs, 26);
  const recovered = store.getProviderDetail(MATCH_ID).polling.filter((p) => p.provider === 'provider-b');
  assert.ok(recovered.every((h) => h.consecutiveFailures === 0 && h.lastError === null));
});

test('a provider that is completely unreachable is handled the same way', async (t) => {
  const store = setup(t);
  const { base, provider } = await startPollProvider(t);

  provider.goto(1);
  await makePoller(store, base).pollOnce();
  const good = JSON.stringify(store.getScore(MATCH_ID));

  // Point the poller at a port where nothing is listening.
  const results = await makePoller(store, 'http://127.0.0.1:1', { timeoutMs: 500 }).pollOnce();

  assert.ok(results.every((r) => r.ok === false));
  assert.equal(JSON.stringify(store.getScore(MATCH_ID)), good);
});

// ---------------------------------------------------------------------------
test('a poll correction applies at a higher snapshot revision and a higher ball revision', async (t) => {
  const store = setup(t);
  const { base, provider } = await startPollProvider(t);
  const poller = makePoller(store, base);

  provider.goto(5); // sequence 12 revision 1, 26/2
  await poller.pollOnce();
  assert.equal(score(store).runs, 26);
  const before = store.getCommentary(MATCH_ID).items.find((i) => i.ballId === 'b-inn1-2.5');
  assert.equal(before.revision, 1);

  provider.goto(6); // sequence 12 revision 2, 25/2, ball 2.5 revision 2
  const results = await poller.pollOnce();

  assert.equal(results.find((r) => r.endpoint === 'score').snapshot, 'applied');
  assert.equal(results.find((r) => r.endpoint === 'commentary').applied, 1, 'only the corrected ball is rewritten');
  assert.equal(score(store).runs, 25);

  const after = store.getCommentary(MATCH_ID).items.find((i) => i.ballId === 'b-inn1-2.5');
  assert.equal(after.revision, 2);
  assert.match(after.text, /off the hip/);
  assert.equal(store.getCommentary(MATCH_ID).items.length, 6, 'the correction added no row');
});

// ---------------------------------------------------------------------------
test('the whole scripted timeline, walked end to end, lands on the final state', async (t) => {
  const store = setup(t);
  const { base, provider } = await startPollProvider(t);
  const poller = makePoller(store, base);

  for (let i = 0; i < provider.steps.length; i += 1) {
    provider.goto(i);
    await poller.pollOnce();
  }

  assert.deepEqual(score(store), { runs: 31, wickets: 2, overs: '3.0', source: 'provider-b' });
  assert.deepEqual(ballIds(store), [
    'b-inn1-2.1', 'b-inn1-2.2', 'b-inn1-2.2w', 'b-inn1-2.3', 'b-inn1-2.4', 'b-inn1-2.5', 'b-inn1-2.6',
  ]);
});

// ---------------------------------------------------------------------------
test('one malformed item in a polled list does not block the rest of the list', async (t) => {
  const store = setup(t);

  const out = store.applyPolledCommentary('provider-b', B_MATCH, [
    { ballId: 'ok-1', sequence: 1, revision: 1, innings: 1, over: 0, ball: 1, text: 'fine' },
    { ballId: '', sequence: 2, revision: 1, innings: 1, over: 0, ball: 2, text: 'broken' },
    { ballId: 'ok-2', sequence: 3, revision: 1, innings: 1, over: 0, ball: 3, text: 'also fine' },
  ]);

  assert.equal(out.applied, 2);
  assert.equal(out.rejected, 1);
  assert.deepEqual(ballIds(store), ['ok-1', 'ok-2']);
});

test('the poller refuses a response that identifies a different match', async (t) => {
  const store = setup(t);

  // A provider that answers every request with someone else's match.
  const liar = async () => new Response(
    JSON.stringify({ provider: 'provider-b', providerMatchId: 'b-match-9999', snapshot: { sequence: 99, revision: 1, status: 'live', innings: 1, runs: 999, wickets: 9, overs: '99.9' } }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  );

  const results = await makePoller(store, 'http://example.invalid', { fetchImpl: liar }).pollOnce();

  assert.ok(results.every((r) => r.ok === false));
  assert.equal(store.getScore(MATCH_ID).source, null, 'nothing was written');
});
