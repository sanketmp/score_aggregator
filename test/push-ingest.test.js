import test from 'node:test';
import assert from 'node:assert/strict';
import { makeStore, pushEvent, snap, ball, A_MATCH, MATCH_ID } from './helpers.js';
import { SCENARIOS } from '../mocks/scenarios.js';
import { UnknownProviderError, UnknownProviderMatchError } from '../src/store.js';
import { ValidationError } from '../src/validate.js';

const texts = (store) => store.getCommentary(MATCH_ID).items.map((i) => i.text);
const ballIds = (store) => store.getCommentary(MATCH_ID).items.map((i) => i.ballId);
const score = (store) => {
  const s = store.getScore(MATCH_ID);
  return { runs: s.runs, wickets: s.wickets, overs: s.overs, status: s.status, innings: s.innings };
};

// ---------------------------------------------------------------------------
test('ordered ingestion applies every snapshot and stores every ball in order', (t) => {
  const store = makeStore();
  t.after(() => store.close());

  for (let i = 1; i <= 4; i += 1) {
    const out = store.applyPush(pushEvent(`d${i}`, {
      snapshot: snap(i, 1, i * 4, 0, `0.${i}`),
      commentary: ball(`b${i}`, i, `ball ${i}`),
    }));
    assert.equal(out.result, 'processed');
    assert.equal(out.snapshot, 'applied');
    assert.equal(out.commentary, 'applied');
  }

  assert.deepEqual(score(store), { runs: 16, wickets: 0, overs: '0.4', status: 'live', innings: 1 });
  assert.deepEqual(ballIds(store), ['b1', 'b2', 'b3', 'b4']);
});

// ---------------------------------------------------------------------------
test('duplicate push delivery leaves stored state unchanged', (t) => {
  const store = makeStore();
  t.after(() => store.close());

  const ev = pushEvent('d1', { snapshot: snap(1, 1, 4, 0, '0.4'), commentary: ball('b1', 1, 'four') });
  assert.equal(store.applyPush(ev).result, 'processed');

  const before = JSON.stringify([store.getScore(MATCH_ID), store.getCommentary(MATCH_ID)]);

  // The same deliveryId again, three times over.
  for (let i = 0; i < 3; i += 1) {
    const out = store.applyPush(ev);
    assert.equal(out.result, 'duplicate');
    assert.equal(out.snapshot, 'skipped');
    assert.equal(out.commentary, 'skipped');
  }

  assert.equal(JSON.stringify([store.getScore(MATCH_ID), store.getCommentary(MATCH_ID)]), before);
  assert.equal(store.getCommentary(MATCH_ID).items.length, 1, 'no duplicate ball row');
});

test('a retry carrying DIFFERENT content is still ignored: deliveryId is the identity', (t) => {
  const store = makeStore();
  t.after(() => store.close());

  store.applyPush(pushEvent('d1', { snapshot: snap(1, 1, 4, 0, '0.4') }));
  // Same deliveryId, much newer snapshot. The ledger wins; the event is a
  // duplicate by contract, so none of it is applied.
  const out = store.applyPush(pushEvent('d1', { snapshot: snap(99, 1, 200, 5, '19.6') }));

  assert.equal(out.result, 'duplicate');
  assert.equal(score(store).runs, 4);
});

// ---------------------------------------------------------------------------
test('an older snapshot arriving after a newer one loses, and the late ball still appears in sequence order', (t) => {
  const store = makeStore();
  t.after(() => store.close());

  store.applyPush(pushEvent('d1', { snapshot: snap(1, 1, 4, 0, '0.4'), commentary: ball('b1', 1, 'four') }));
  store.applyPush(pushEvent('d2', { snapshot: snap(2, 1, 4, 1, '0.5'), commentary: ball('b2', 2, 'out') }));

  // Sequence 4 overtakes sequence 3.
  store.applyPush(pushEvent('d4', { snapshot: snap(4, 1, 10, 1, '1.1'), commentary: ball('b4', 4, 'two') }));
  assert.deepEqual(score(store), { runs: 10, wickets: 1, overs: '1.1', status: 'live', innings: 1 });

  // The delayed one arrives.
  const late = store.applyPush(pushEvent('d3', { snapshot: snap(3, 1, 8, 1, '1.0'), commentary: ball('b3', 3, 'four') }));
  assert.equal(late.result, 'processed');
  assert.equal(late.snapshot, 'stale', 'the older score must NOT be applied');
  assert.equal(late.commentary, 'applied', 'the late ball must still be stored');

  assert.deepEqual(score(store), { runs: 10, wickets: 1, overs: '1.1', status: 'live', innings: 1 });
  assert.deepEqual(ballIds(store), ['b1', 'b2', 'b3', 'b4'], 'late ball is returned in SEQUENCE order, not arrival order');
});

test('a snapshot with an equal tuple is not strictly newer, so it is not applied', (t) => {
  const store = makeStore();
  t.after(() => store.close());

  store.applyPush(pushEvent('d1', { snapshot: snap(4, 1, 10, 1, '1.1') }));
  const out = store.applyPush(pushEvent('d2', { snapshot: snap(4, 1, 999, 9, 'bogus') }));

  assert.equal(out.snapshot, 'stale');
  assert.equal(score(store).runs, 10);
  assert.equal(score(store).overs, '1.1');
});

test('a higher snapshot revision at the same sequence IS a correction and is applied', (t) => {
  const store = makeStore();
  t.after(() => store.close());

  store.applyPush(pushEvent('d1', { snapshot: snap(4, 1, 10, 1, '1.1') }));
  const out = store.applyPush(pushEvent('d2', { snapshot: snap(4, 2, 8, 1, '1.1') }));

  assert.equal(out.snapshot, 'applied');
  assert.equal(score(store).runs, 8, 'a genuine score correction must land');
});

test('a higher sequence beats a higher revision: sequence is compared first', (t) => {
  const store = makeStore();
  t.after(() => store.close());

  store.applyPush(pushEvent('d1', { snapshot: snap(4, 9, 10, 1, '1.1') }));
  const out = store.applyPush(pushEvent('d2', { snapshot: snap(5, 1, 12, 1, '1.2') }));

  assert.equal(out.snapshot, 'applied', '(5,1) is newer than (4,9)');
  assert.equal(score(store).runs, 12);
});

// ---------------------------------------------------------------------------
test('a commentary correction replaces the text for that ballId and creates no second row', (t) => {
  const store = makeStore();
  t.after(() => store.close());

  store.applyPush(pushEvent('d1', { commentary: ball('b2', 2, 'out') }));
  const out = store.applyPush(pushEvent('d2', { commentary: ball('b2', 2, 'out, review stays out', 2) }));

  assert.equal(out.commentary, 'applied');
  assert.equal(out.snapshot, 'absent', 'a commentary-only event must not touch the score');
  assert.deepEqual(texts(store), ['out, review stays out']);
  assert.equal(store.getCommentary(MATCH_ID).items.length, 1, 'one row per logical ball');
  assert.equal(store.getCommentary(MATCH_ID).items[0].revision, 2);
});

test('an equal or lower commentary revision leaves the stored text alone', (t) => {
  const store = makeStore();
  t.after(() => store.close());

  store.applyPush(pushEvent('d1', { commentary: ball('b2', 2, 'corrected text', 3) }));

  assert.equal(store.applyPush(pushEvent('d2', { commentary: ball('b2', 2, 'same revision', 3) })).commentary, 'ignored');
  assert.equal(store.applyPush(pushEvent('d3', { commentary: ball('b2', 2, 'older revision', 1) })).commentary, 'ignored');

  assert.deepEqual(texts(store), ['corrected text']);
});

test('a commentary correction may change the ball sequence, and ordering follows the new value', (t) => {
  const store = makeStore();
  t.after(() => store.close());

  store.applyPush(pushEvent('d1', { commentary: ball('b1', 1, 'first') }));
  store.applyPush(pushEvent('d2', { commentary: ball('b2', 2, 'second') }));
  // The provider corrects b1 and re-sequences it after b2.
  store.applyPush(pushEvent('d3', { commentary: ball('b1', 3, 'first, re-sequenced', 2) }));

  assert.deepEqual(ballIds(store), ['b2', 'b1']);
});

// ---------------------------------------------------------------------------
test('snapshot-only and commentary-only events are both accepted', (t) => {
  const store = makeStore();
  t.after(() => store.close());

  const a = store.applyPush(pushEvent('d1', { snapshot: snap(1, 1, 0, 0, '0.0', 'scheduled') }));
  assert.deepEqual([a.snapshot, a.commentary], ['applied', 'absent']);

  const b = store.applyPush(pushEvent('d2', { commentary: ball('b1', 1, 'first ball') }));
  assert.deepEqual([b.snapshot, b.commentary], ['absent', 'applied']);

  assert.equal(score(store).status, 'scheduled');
  assert.deepEqual(texts(store), ['first ball']);
});

test('occurredAt never decides a winner', (t) => {
  const store = makeStore();
  t.after(() => store.close());

  store.applyPush(pushEvent('d1', {
    snapshot: snap(5, 1, 50, 2, '8.1'),
    occurredAt: '2026-10-22T14:00:00.000Z',
  }));
  // An older tuple carrying a much LATER timestamp.
  const out = store.applyPush(pushEvent('d2', {
    snapshot: snap(4, 1, 40, 1, '7.1'),
    occurredAt: '2099-01-01T00:00:00.000Z',
  }));

  assert.equal(out.snapshot, 'stale');
  assert.equal(score(store).runs, 50);
});

test('overs is opaque: runs can change while overs does not, and no value is rejected', (t) => {
  const store = makeStore();
  t.after(() => store.close());

  store.applyPush(pushEvent('d1', { snapshot: snap(1, 1, 22, 1, '2.2') }));
  // A wide: runs go up, overs stays put. We must not police this.
  store.applyPush(pushEvent('d2', { snapshot: snap(2, 1, 23, 1, '2.2') }));
  // A provider that formats overs differently is still stored verbatim.
  store.applyPush(pushEvent('d3', { snapshot: snap(3, 1, 24, 1, '2 overs 3 balls') }));

  assert.equal(score(store).overs, '2 overs 3 balls');
});

// ---------------------------------------------------------------------------
test('invalid payloads are rejected before any state changes', (t) => {
  const store = makeStore();
  t.after(() => store.close());

  store.applyPush(pushEvent('good', { snapshot: snap(1, 1, 4, 0, '0.4') }));
  const before = JSON.stringify(store.getScore(MATCH_ID));

  const bad = [
    [{}, 'empty body'],
    [pushEvent('x', {}), 'neither snapshot nor commentary'],
    [pushEvent('x', { snapshot: { ...snap(2, 1, 4, 0, '0.4'), status: 'rain' } }), 'bad status'],
    [pushEvent('x', { snapshot: { ...snap(2, 1, 4, 0, '0.4'), revision: 0 } }), 'revision < 1'],
    [pushEvent('x', { snapshot: { ...snap(2, 1, 4, 0, '0.4'), runs: -1 } }), 'negative runs'],
    [pushEvent('x', { snapshot: { ...snap(2, 1, 4, 0, '0.4'), overs: 12.4 } }), 'overs must be a string'],
    [pushEvent('x', { commentary: { ...ball('b', 1, 'hi'), ballId: '' } }), 'empty ballId'],
    [{ ...pushEvent('x', { snapshot: snap(2, 1, 4, 0, '0.4') }), deliveryId: undefined }, 'missing deliveryId'],
  ];

  for (const [payload, why] of bad) {
    assert.throws(() => store.applyPush(payload), ValidationError, why);
  }
  // A rejected event must not consume its deliveryId either.
  assert.equal(JSON.stringify(store.getScore(MATCH_ID)), before);
});

test('unknown provider and unmapped match are rejected', (t) => {
  const store = makeStore();
  t.after(() => store.close());

  assert.throws(
    () => store.applyPush(pushEvent('d1', { provider: 'provider-z', snapshot: snap(1, 1, 1, 0, '0.1') })),
    UnknownProviderError,
  );
  assert.throws(
    () => store.applyPush(pushEvent('d1', { providerMatchId: 'a-match-9999', snapshot: snap(1, 1, 1, 0, '0.1') })),
    UnknownProviderMatchError,
  );
});

test('the same deliveryId from two different providers are two different events', (t) => {
  const store = makeStore({ precedence: ['provider-a', 'provider-b'] });
  t.after(() => store.close());

  const a = store.applyPush(pushEvent('shared-id', { snapshot: snap(1, 1, 10, 0, '1.0') }));
  const b = store.applyPush(pushEvent('shared-id', {
    provider: 'provider-b', providerMatchId: 'b-match-1001', snapshot: snap(1, 1, 20, 1, '2.0'),
  }));

  assert.equal(a.result, 'processed');
  assert.equal(b.result, 'processed', 'the ledger key is (provider, deliveryId)');
});

// ---------------------------------------------------------------------------
test("the worked example produces exactly the documented end state", (t) => {
  const store = makeStore();
  t.after(() => store.close());

  const decisions = SCENARIOS['worked-example'].events.map((e) => store.applyPush(e.body));

  assert.deepEqual(
    decisions.map((d) => `${d.result}/${d.snapshot}/${d.commentary}`),
    [
      'processed/applied/applied', // 1: (1,1) 4/0, b1
      'processed/applied/applied', // 2: (2,1) 4/1, b2
      'duplicate/skipped/skipped', // 3: d2 again
      'processed/applied/applied', // 4: (4,1) 10/1, b4
      'processed/stale/applied',   // 5: delayed (3,1) loses; b3 still stored
      'processed/stale/applied',   // 6: (4,1) repeat loses; b2 rev 2 replaces text
    ],
  );

  assert.deepEqual(score(store), { runs: 10, wickets: 1, overs: '1.1', status: 'live', innings: 1 });
  assert.deepEqual(ballIds(store), ['b1', 'b2', 'b3', 'b4']);
  assert.equal(store.getCommentary(MATCH_ID).items[1].text, 'out, review stays out');
});

test('the demo scenario (one realistic over) ends in the state it documents', (t) => {
  const store = makeStore();
  t.after(() => store.close());

  for (const e of SCENARIOS.demo.events) store.applyPush(e.body);

  const expected = SCENARIOS.demo.expected;
  assert.deepEqual(score(store), {
    runs: expected.score.runs,
    wickets: expected.score.wickets,
    overs: expected.score.overs,
    status: expected.score.status,
    innings: expected.score.innings,
  });
  assert.deepEqual(ballIds(store), expected.commentaryBallIds);
  // The third-umpire correction and both commentary corrections all landed.
  assert.equal(store.getScore(MATCH_ID).runs, 30, 'six corrected to four by snapshot (8,2)');
  assert.match(store.getCommentary(MATCH_ID).items.at(-1).text, /FOUR, not six/);
});
