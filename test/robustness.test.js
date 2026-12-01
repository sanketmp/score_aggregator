import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { openDb } from '../src/db.js';
import { Store } from '../src/store.js';
import {
  makeStore, startAggregator, startPollProvider, makePoller, tempDbPath,
  pushEvent, snap, ball, get, postJson, listen, SEED, MATCH_ID, B_MATCH,
} from './helpers.js';
import { createApp } from '../src/app.js';

// Regression tests for defects found in review. Each one failed before the fix
// it guards.

// ---------------------------------------------------------------------------
// A background timer has no caller to propagate a rejection to, so anything
// escaping a poll tick becomes an unhandled rejection and kills the process —
// taking the read API down with it. targets() reads the database and used to
// sit outside the try.
test('a database error inside a poll tick cannot crash the process', async (t) => {
  const store = makeStore();
  t.after(() => store.close());

  store.providerMappings = () => { throw new Error('simulated SQLite failure'); };

  const rejections = [];
  const onRejection = (e) => rejections.push(e);
  process.on('unhandledRejection', onRejection);
  t.after(() => process.off('unhandledRejection', onRejection));

  const poller = makePoller(store, 'http://127.0.0.1:1', { intervalMs: 10 });
  poller.start();
  t.after(() => poller.stop());

  await new Promise((r) => setTimeout(r, 80));

  assert.deepEqual(rejections, [], 'a failing tick must not produce an unhandled rejection');
  assert.deepEqual(await poller.pollOnce(), [], 'pollOnce resolves rather than rejecting');
});

test('pollOnce keeps its contract when the store read fails', async (t) => {
  const store = makeStore();
  t.after(() => store.close());
  store.providerMappings = () => { throw new Error('boom'); };

  await assert.doesNotReject(() => makePoller(store, 'http://127.0.0.1:1').pollOnce());
});

// ---------------------------------------------------------------------------
// decodeURIComponent throws URIError on an invalid escape. That is a client
// error; it used to fall through to the generic handler as a 500, which on the
// webhook path tells a provider to retry a request that can never succeed.
test('a malformed percent-escape in the path is a 400, not a 500', async (t) => {
  const store = makeStore();
  t.after(() => store.close());
  const { base } = await startAggregator(t, store);

  for (const p of ['/matches/%', '/matches/%E0%A4%A', '/webhooks/%zz']) {
    const res = await get(base, p);
    assert.equal(res.status, 400, p);
    assert.equal(res.body.error, 'invalid_path');
  }

  // The server is still healthy afterwards.
  assert.equal((await get(base, '/health')).status, 200);
});

test('a malformed percent-escape does not kill the mock poll provider', async (t) => {
  const { base, provider } = await startPollProvider(t);

  const bad = await fetch(`${base}/provider/matches/%/score`);
  assert.equal(bad.status, 400);

  provider.goto(1);
  const good = await fetch(`${base}/provider/matches/${B_MATCH}/score`);
  assert.equal(good.status, 200, 'the provider is still serving');
  assert.equal((await good.json()).snapshot.sequence, 11);
});

test('the mock provider rejects an out-of-range step instead of crashing', async (t) => {
  const { base, provider } = await startPollProvider(t);

  assert.throws(() => provider.goto(99), RangeError);
  assert.throws(() => provider.goto(-1), RangeError);
  assert.equal(provider.state().step, 0, 'the cursor did not move');
  assert.equal((await fetch(`${base}/admin/goto/99`, { method: 'POST' })).status, 400);
});

// ---------------------------------------------------------------------------
// An over-sized body is a PERMANENT failure. Destroying the socket made the
// provider see a transport error, which its retry policy treats as retryable —
// so it would retry forever.
test('an over-sized body gets a real 413, not a connection reset', async (t) => {
  const store = makeStore();
  t.after(() => store.close());
  const { base } = await startAggregator(t, store);

  const huge = JSON.stringify(pushEvent('too-big', {
    snapshot: { ...snap(1, 1, 4, 0, 'x'.repeat(1_200_000)) },
  }));

  const res = await fetch(`${base}/webhooks/provider-a`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: huge,
  });

  assert.equal(res.status, 413);
  assert.equal((await res.json()).error, 'payload_too_large');
  assert.equal(store.getScore(MATCH_ID).source, null, 'nothing was stored');
});

test('an over-sized CHUNKED body (no content-length) also gets a 413 on the wire', async (t) => {
  const store = makeStore();
  t.after(() => store.close());
  const { base } = await startAggregator(t, store);
  const { port } = new URL(base);

  // A raw socket, because a client that keeps streaming after the server has
  // answered will see its own write fail with EPIPE. What matters is that the
  // server WROTE the 413 rather than resetting the connection silently, so the
  // read side is observed independently of the write side.
  const received = await new Promise((resolve, reject) => {
    const sock = net.connect(Number(port), '127.0.0.1');
    let data = '';
    let done = false;
    const finish = (v) => { if (!done) { done = true; sock.destroy(); resolve(v); } };

    sock.on('data', (c) => { data += c.toString('utf8'); if (data.includes('\r\n\r\n')) finish(data); });
    sock.on('close', () => finish(data));
    sock.on('error', () => finish(data)); // EPIPE / ECONNRESET on our own write
    sock.setTimeout(5000, () => { done = true; sock.destroy(); reject(new Error('timed out')); });

    sock.write(
      'POST /webhooks/provider-a HTTP/1.1\r\n'
      + 'Host: 127.0.0.1\r\n'
      + 'Content-Type: application/json\r\n'
      + 'Transfer-Encoding: chunked\r\n\r\n',
    );

    // Stream well past the 1 MB cap in chunked framing.
    const payload = 'x'.repeat(64 * 1024);
    const chunk = `${(64 * 1024).toString(16)}\r\n${payload}\r\n`;
    let sent = 0;
    const pump = () => {
      while (!done && sent < 2_000_000) {
        sent += 64 * 1024;
        if (!sock.write(chunk)) { sock.once('drain', pump); return; }
      }
    };
    pump();
  });

  assert.match(received, /^HTTP\/1\.1 413 /, `expected a 413 status line, got: ${JSON.stringify(received.slice(0, 120))}`);
  assert.match(received, /payload_too_large/);
  assert.equal(store.getScore(MATCH_ID).source, null, 'nothing was stored');
});

test('a client that ignores the 413 and keeps streaming is cut off, not drained forever', async (t) => {
  const store = makeStore();
  t.after(() => store.close());
  const { base } = await startAggregator(t, store);
  const { port } = new URL(base);

  const LIMIT = 64 * 1024 * 1024; // far past the server's drain allowance
  const outcome = await new Promise((resolve, reject) => {
    const sock = net.connect(Number(port), '127.0.0.1');
    let data = '';
    let sent = 0;
    let done = false;
    const finish = (how) => { if (!done) { done = true; sock.destroy(); resolve({ how, sent, data }); } };

    sock.on('data', (c) => { data += c.toString('utf8'); }); // read, but keep sending regardless
    sock.on('close', () => finish('closed-by-server'));
    sock.on('error', () => finish('closed-by-server'));
    sock.setTimeout(10_000, () => { done = true; sock.destroy(); reject(new Error('server never closed the connection')); });

    sock.write(
      'POST /webhooks/provider-a HTTP/1.1\r\nHost: 127.0.0.1\r\n'
      + 'Content-Type: application/json\r\nTransfer-Encoding: chunked\r\n\r\n',
    );
    const payload = 'x'.repeat(64 * 1024);
    const chunk = `${(64 * 1024).toString(16)}\r\n${payload}\r\n`;
    const pump = () => {
      while (!done && sent < LIMIT) {
        sent += 64 * 1024;
        if (!sock.write(chunk)) { sock.once('drain', pump); return; }
      }
      if (!done) finish('client-sent-everything');
    };
    pump();
  });

  assert.equal(outcome.how, 'closed-by-server', `server kept draining all ${outcome.sent} bytes`);
  assert.ok(outcome.sent < LIMIT);
  assert.match(outcome.data, /^HTTP\/1\.1 413 /, 'the 413 still arrived before the cut-off');
});

// ---------------------------------------------------------------------------
// precedence is READ-side configuration. It must not double as the ingestion
// allow-list: narrowing it to pin the client view used to silently stop storing
// the other provider's data while the poller kept fetching it.
test('narrowing PROVIDER_PRECEDENCE does not stop the other provider being ingested', async (t) => {
  const store = makeStore({ precedence: ['provider-a'] });
  t.after(() => store.close());
  const { base: providerBase, provider } = await startPollProvider(t);
  const { base } = await startAggregator(t, store);

  provider.goto(5);
  const results = await makePoller(store, providerBase).pollOnce();

  assert.ok(results.every((r) => r.ok), `polling must succeed: ${JSON.stringify(results)}`);

  // provider-a is still the client-facing source once it has data...
  store.applyPush(pushEvent('d1', { snapshot: snap(1, 1, 10, 0, '1.0') }));
  assert.equal((await get(base, `/matches/${MATCH_ID}/score`)).body.source, 'provider-a');

  // ...and provider-b's data was stored all along, not discarded.
  const detail = await get(base, `/matches/${MATCH_ID}/providers`);
  const b = detail.body.providers.find((p) => p.provider === 'provider-b');
  assert.ok(b.snapshot, 'provider-b data must be stored even when it is not in precedence');
  assert.equal(b.snapshot.runs, 26);
});

test('a provider missing from precedence is still readable when it is the only source', async (t) => {
  const store = makeStore({ precedence: ['provider-a'] });
  t.after(() => store.close());
  const { base } = await startAggregator(t, store);

  store.applyPolledSnapshot('provider-b', B_MATCH, snap(5, 1, 60, 3, '9.1'));

  const score = await get(base, `/matches/${MATCH_ID}/score`);
  assert.equal(score.body.source, 'provider-b', 'stored data must not be unreachable');
  assert.equal(score.body.runs, 60);
});

test('a genuinely unknown provider is still rejected', (t) => {
  const store = makeStore();
  t.after(() => store.close());

  assert.throws(() => store.applyPush(pushEvent('d1', { provider: 'provider-z', snapshot: snap(1, 1, 1, 0, '0.1') })),
    /unknown provider/);
});

// ---------------------------------------------------------------------------
// Seeding is authoritative. Insert-only seeding left a stale mapping behind
// when a provider changed its id, and the poller then polled a dead id forever
// while its 404s overwrote the live feed's health.
test('re-seeding with changed configuration renames the match and replaces the mapping', async (t) => {
  const dbPath = tempDbPath(t);

  const first = new Store(openDb(dbPath));
  first.seedMatches([{ id: MATCH_ID, name: 'Old Name', providers: { 'provider-a': 'a-match-1001', 'provider-b': 'b-match-1001' } }]);
  first.close();

  const second = new Store(openDb(dbPath));
  t.after(() => second.close());
  second.seedMatches([{ id: MATCH_ID, name: 'New Name', providers: { 'provider-a': 'a-match-1001', 'provider-b': 'b-match-2002' } }]);

  assert.equal(second.getMatch(MATCH_ID).name, 'New Name', 'a rename must take effect');

  const mappings = second.providerMappings();
  assert.equal(mappings.length, 2, 'the obsolete mapping must be gone, not kept alongside the new one');
  assert.deepEqual(
    mappings.map((m) => `${m.provider}=${m.providerMatchId}`).sort(),
    ['provider-a=a-match-1001', 'provider-b=b-match-2002'],
  );

  // The dead id no longer resolves; the new one does.
  assert.equal(second.resolveMatch('provider-b', 'b-match-1001'), null);
  assert.equal(second.resolveMatch('provider-b', 'b-match-2002'), MATCH_ID);
});

test('re-seeding leaves stored match data untouched', async (t) => {
  const dbPath = tempDbPath(t);

  const first = new Store(openDb(dbPath));
  first.seedMatches(SEED);
  first.applyPush(pushEvent('d1', { snapshot: snap(5, 1, 40, 1, '7.1'), commentary: ball('b1', 1, 'four') }));
  const before = JSON.stringify([first.getScore(MATCH_ID), first.getCommentary(MATCH_ID)]);
  first.close();

  const second = new Store(openDb(dbPath));
  t.after(() => second.close());
  second.seedMatches(SEED);

  assert.equal(JSON.stringify([second.getScore(MATCH_ID), second.getCommentary(MATCH_ID)]), before);
});

test('the poller never polls a provider id that configuration has dropped', async (t) => {
  const dbPath = tempDbPath(t);

  const first = new Store(openDb(dbPath));
  first.seedMatches([{ id: MATCH_ID, name: 'M', providers: { 'provider-b': 'b-match-1001' } }]);
  first.close();

  const second = new Store(openDb(dbPath));
  t.after(() => second.close());
  second.seedMatches([{ id: MATCH_ID, name: 'M', providers: { 'provider-b': 'b-match-2002' } }]);

  const requested = [];
  const spy = async (url) => {
    requested.push(new URL(url).pathname);
    return new Response('{}', { status: 503 });
  };
  await makePoller(second, 'http://example.invalid', { fetchImpl: spy }).pollOnce();

  assert.equal(requested.length, 2, 'two endpoints for one mapping, not four for two');
  assert.ok(requested.every((p) => p.includes('b-match-2002')), requested.join(', '));
});

// ---------------------------------------------------------------------------
// Number.parseInt reads a numeric PREFIX, so "1e3" silently became 1: the
// client asked for 1000 balls, got one, and received a 200.
test('?limit= rejects anything that is not a plain positive integer', async (t) => {
  const store = makeStore();
  t.after(() => store.close());
  const { base } = await startAggregator(t, store);

  for (let i = 1; i <= 5; i += 1) store.applyPush(pushEvent(`d${i}`, { commentary: ball(`b${i}`, i, `ball ${i}`) }));

  for (const bad of ['1e3', '3abc', '+5', '-2', '0', '2.5', ' 3', '0x2', '']) {
    const res = await get(base, `/matches/${MATCH_ID}/commentary?limit=${encodeURIComponent(bad)}`);
    assert.equal(res.status, 400, `limit=${JSON.stringify(bad)} must be rejected`);
    assert.equal(res.body.error, 'invalid_limit');
  }

  const ok = await get(base, `/matches/${MATCH_ID}/commentary?limit=2`);
  assert.equal(ok.status, 200);
  assert.deepEqual(ok.body.items.map((i) => i.ballId), ['b4', 'b5']);
});

// ---------------------------------------------------------------------------
// If-None-Match is a LIST, or `*`. Exact string comparison silently disabled
// the 304 path for browsers and intermediary caches.
test('If-None-Match honours a tag list and the * form', async (t) => {
  const store = makeStore();
  t.after(() => store.close());
  const { base } = await startAggregator(t, store);

  store.applyPush(pushEvent('d1', { snapshot: snap(1, 1, 4, 0, '0.4') }));

  const path = `/matches/${MATCH_ID}/score`;
  const etag = (await get(base, path)).headers.get('etag');

  const cases = [
    [etag, 'the exact tag'],
    [`"zzz", ${etag}`, 'a list containing the tag'],
    [`${etag}, "zzz"`, 'a list beginning with the tag'],
    ['*', 'the wildcard'],
    [etag.replace(/^W\//, ''), 'the strong form of the same tag'],
  ];
  for (const [header, why] of cases) {
    const res = await fetch(`${base}${path}`, { headers: { 'if-none-match': header } });
    assert.equal(res.status, 304, `${why} must revalidate to 304`);
  }

  const miss = await fetch(`${base}${path}`, { headers: { 'if-none-match': '"zzz", "yyy"' } });
  assert.equal(miss.status, 200, 'a list with no match must still return the body');
});

// ---------------------------------------------------------------------------
test('a request aborted mid-body does not disturb the server', async (t) => {
  const store = makeStore();
  t.after(() => store.close());
  const { base } = await startAggregator(t, store);

  const controller = new AbortController();
  const pending = fetch(`${base}/webhooks/provider-a`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(pushEvent('aborted', { snapshot: snap(1, 1, 4, 0, '0.4') })),
    signal: controller.signal,
  }).catch(() => 'aborted');
  controller.abort();
  await pending;

  assert.equal((await get(base, '/health')).status, 200);
  const ok = await postJson(base, '/webhooks/provider-a', pushEvent('after', { snapshot: snap(2, 1, 8, 0, '0.5') }));
  assert.equal(ok.status, 200);
});

test('a store built on a fresh database with no seed answers reads without throwing', async (t) => {
  const store = new Store(openDb(':memory:'));
  t.after(() => store.close());
  const base = await listen(t, createApp(store));

  assert.deepEqual((await get(base, '/matches')).body, { matches: [] });
  assert.equal((await get(base, `/matches/${MATCH_ID}`)).status, 404);
});
