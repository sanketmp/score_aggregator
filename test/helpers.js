import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDb } from '../src/db.js';
import { Store } from '../src/store.js';
import { createApp } from '../src/app.js';
import { Poller } from '../src/poller.js';
import { createPollProvider } from '../mocks/poll-provider.js';

export const MATCH_ID = 'match-1001';
export const A_MATCH = 'a-match-1001';
export const B_MATCH = 'b-match-1001';

export const SEED = [
  {
    id: MATCH_ID,
    name: 'Test XI vs Other XI',
    providers: { 'provider-a': A_MATCH, 'provider-b': B_MATCH },
  },
];

/** An in-memory store, seeded. Use for pure ingest-rule tests. */
export function makeStore(opts = {}) {
  const store = new Store(openDb(':memory:'), opts);
  store.seedMatches(SEED);
  return store;
}

/** A unique temp directory, removed when the test ends. */
export function tempDbPath(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lma-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, 'aggregator.db');
}

/** Minimal webhook body builder. */
export function pushEvent(deliveryId, { snapshot, commentary, provider = 'provider-a', providerMatchId = A_MATCH, occurredAt } = {}) {
  const body = { provider, deliveryId, providerMatchId };
  if (occurredAt) body.occurredAt = occurredAt;
  if (snapshot) body.snapshot = snapshot;
  if (commentary) body.commentary = commentary;
  return body;
}

export const snap = (sequence, revision, runs, wickets, overs, status = 'live', innings = 1) => ({
  sequence, revision, status, innings, runs, wickets, overs,
});

export const ball = (ballId, sequence, text, revision = 1, { over = 1, ball: b = 1, innings = 1 } = {}) => ({
  ballId, sequence, revision, innings, over, ball: b, text,
});

/** Starts an HTTP server on an ephemeral port; stopped automatically. */
export function listen(t, server) {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      t.after(() => new Promise((r) => server.close(r)));
      resolve(`http://127.0.0.1:${port}`);
    });
  });
}

/** Starts the aggregator over a given store. Returns { base, store }. */
export async function startAggregator(t, store) {
  const base = await listen(t, createApp(store));
  return { base, store };
}

/** Starts the REAL mock poll provider in-process. Returns { base, provider }. */
export async function startPollProvider(t) {
  const provider = createPollProvider({ stepMode: 'manual' });
  const base = await listen(t, provider.server);
  t.after(() => provider.stopAuto());
  return { base, provider };
}

/** A Poller wired to a running mock provider, with no timer running. */
export function makePoller(store, baseUrl, opts = {}) {
  return new Poller(store, { providers: { 'provider-b': baseUrl }, timeoutMs: 2000, ...opts });
}

export async function get(base, pathname, init) {
  const res = await fetch(`${base}${pathname}`, init);
  const text = await res.text();
  return { status: res.status, headers: res.headers, body: text ? JSON.parse(text) : null };
}

export async function postJson(base, pathname, body) {
  const res = await fetch(`${base}${pathname}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}
