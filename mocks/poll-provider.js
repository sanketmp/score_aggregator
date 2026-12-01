#!/usr/bin/env node
/**
 * Provider B — the mock POLL provider.
 *
 * Public (provider-shaped) endpoints:
 *   GET  /provider/matches/:id/score
 *   GET  /provider/matches/:id/commentary
 *
 * Mock-only control surface. A real provider has nothing like this; it exists
 * so the scripted timeline can be driven deterministically from tests instead
 * of by waiting on a clock:
 *   GET  /admin/state          where the script is now
 *   POST /admin/advance        move to the next step
 *   POST /admin/goto/:n        jump to step n
 *   POST /admin/reset          back to step 0
 *   GET  /health
 *
 * Env:
 *   PORT       default 4001
 *   STEP_MODE  "manual" (default; tests drive it) or "auto" (walks on a timer)
 *   STEP_MS    auto-mode interval, default 6000
 */
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { STEPS, PROVIDER_B, PROVIDER_B_MATCH } from './poll-script.js';

function json(res, status, body) {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(text),
  });
  res.end(text);
}

/**
 * Builds the provider. Exported so the tests can run the REAL mock in-process
 * on an ephemeral port instead of a stub, and step it deterministically.
 *
 * @param {{stepMode?: 'manual'|'auto', stepMs?: number, log?: Function}} [opts]
 */
export function createPollProvider({ stepMode = 'manual', stepMs = 6000, log = () => {} } = {}) {
  let cursor = 0;
  let requestCount = 0;
  let autoTimer = null;

  const current = () => STEPS[cursor];

  const state = () => {
    const step = current();
    return {
      step: cursor,
      totalSteps: STEPS.length,
      label: step.label,
      mode: stepMode,
      requestsServed: requestCount,
      serving: step.httpStatus
        ? `HTTP ${step.httpStatus}`
        : `snapshot (${step.snapshot.sequence}, ${step.snapshot.revision})`,
    };
  };

  function scoreBody(step) {
    const snapshot = { ...step.snapshot };
    // The stale step deliberately re-stamps asOf with the CURRENT time. A
    // recent timestamp on an old (sequence, revision) must still lose.
    if (step.freshAsOf) snapshot.asOf = new Date().toISOString();
    return { provider: PROVIDER_B, providerMatchId: PROVIDER_B_MATCH, snapshot };
  }

  function commentaryBody(step) {
    return { provider: PROVIDER_B, providerMatchId: PROVIDER_B_MATCH, items: step.items ?? [] };
  }

  function handle(req, res) {
    const url = new URL(req.url, 'http://localhost');

    // decodeURIComponent throws on an invalid escape such as "/provider/%".
    // This handler is synchronous, so an uncaught throw here would kill the
    // mock process and end the demo.
    let parts;
    try {
      parts = url.pathname.split('/').filter(Boolean).map(decodeURIComponent);
    } catch {
      return json(res, 400, { error: 'invalid_path', message: 'invalid percent-escape in path' });
    }

    if (req.method === 'GET' && url.pathname === '/health') return json(res, 200, { ok: true, ...state() });

    // ---- mock control surface ----
    if (parts[0] === 'admin') {
      if (req.method === 'GET' && parts[1] === 'state') return json(res, 200, state());
      if (req.method === 'POST' && parts[1] === 'advance') {
        cursor = Math.min(cursor + 1, STEPS.length - 1);
        log(`advance -> step ${cursor}: ${current().label}`);
        return json(res, 200, state());
      }
      if (req.method === 'POST' && parts[1] === 'goto' && parts[2] !== undefined) {
        const n = Number.parseInt(parts[2], 10);
        if (!Number.isInteger(n) || n < 0 || n >= STEPS.length) {
          return json(res, 400, { error: 'bad_step', message: `step must be 0..${STEPS.length - 1}` });
        }
        cursor = n;
        log(`goto -> step ${cursor}: ${current().label}`);
        return json(res, 200, state());
      }
      if (req.method === 'POST' && parts[1] === 'reset') {
        cursor = 0;
        requestCount = 0;
        log('reset -> step 0');
        return json(res, 200, state());
      }
    }

    // ---- provider endpoints: GET /provider/matches/:id/{score|commentary} ----
    if (req.method === 'GET' && parts[0] === 'provider' && parts[1] === 'matches' && parts.length === 4) {
      const [, , id, endpoint] = parts;
      if (id !== PROVIDER_B_MATCH) {
        return json(res, 404, { error: 'unknown_match', message: `provider-b does not know ${id}` });
      }

      requestCount += 1;
      const step = current();

      if (step.httpStatus) {
        log(`${endpoint} -> ${step.httpStatus} (step ${cursor})`);
        // A real provider's error body carries no match data. The aggregator
        // must read this as "no information", not as "the match is empty".
        return json(res, step.httpStatus, {
          error: 'temporarily_unavailable',
          message: 'upstream scoring feed unavailable, retry shortly',
        });
      }

      if (endpoint === 'score') return json(res, 200, scoreBody(step));
      if (endpoint === 'commentary') return json(res, 200, commentaryBody(step));
    }

    json(res, 404, { error: 'not_found', message: `no route for ${req.method} ${url.pathname}` });
  }

  const server = http.createServer((req, res) => {
    try {
      handle(req, res);
    } catch (e) {
      log(`unhandled error: ${e?.stack ?? e}`);
      if (!res.headersSent) json(res, 500, { error: 'internal_error' });
    }
  });

  return {
    server,
    state,
    steps: STEPS,
    advance() { cursor = Math.min(cursor + 1, STEPS.length - 1); return state(); },
    goto(n) {
      // Bounds-checked like the HTTP route, so a bad step number in a test is
      // a clear error rather than an obscure crash inside state().
      if (!Number.isInteger(n) || n < 0 || n >= STEPS.length) {
        throw new RangeError(`step must be an integer 0..${STEPS.length - 1}, got ${n}`);
      }
      cursor = n;
      return state();
    },
    reset() { cursor = 0; requestCount = 0; return state(); },
    startAuto() {
      if (stepMode !== 'auto' || autoTimer) return;
      autoTimer = setInterval(() => {
        if (cursor >= STEPS.length - 1) {
          clearInterval(autoTimer);
          autoTimer = null;
          log('reached the final step; staying here');
          return;
        }
        cursor += 1;
        log(`step ${cursor}: ${current().label}`);
      }, stepMs);
      autoTimer.unref?.();
    },
    stopAuto() { if (autoTimer) clearInterval(autoTimer); autoTimer = null; },
  };
}

// --- run as a standalone process (docker-compose / npm run provider:b) ------
const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  const port = Number.parseInt(process.env.PORT ?? '4001', 10);
  const stepMode = process.env.STEP_MODE === 'auto' ? 'auto' : 'manual';
  const stepMs = Number.parseInt(process.env.STEP_MS ?? '6000', 10);
  const log = (...a) => console.log(new Date().toISOString(), '[provider-b]', ...a);

  const provider = createPollProvider({ stepMode, stepMs, log });
  provider.server.listen(port, () => {
    log(`listening on :${port}  match=${PROVIDER_B_MATCH}  mode=${stepMode}`);
    log(`step 0: ${provider.state().label}`);
    if (stepMode === 'auto') {
      log(`auto-advancing every ${stepMs}ms through ${STEPS.length} steps`);
      provider.startAuto();
    } else {
      log('manual mode: POST /admin/advance to move through the script');
    }
  });

  const shutdown = () => { provider.stopAuto(); provider.server.close(() => process.exit(0)); };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
