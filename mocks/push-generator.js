#!/usr/bin/env node
/**
 * Provider A — the mock PUSH provider.
 *
 * POSTs a deterministic timeline of webhook events at the aggregator and prints
 * what the aggregator decided about each one, so you can watch the ordering
 * rules work. The webhook URL is configuration, never hard-coded behaviour.
 *
 *   node mocks/push-generator.js --list
 *   node mocks/push-generator.js --scenario demo
 *   node mocks/push-generator.js --scenario worked-example --url http://localhost:3000/webhooks/provider-a
 *
 * Env: WEBHOOK_URL, SCENARIO, EVENT_DELAY_MS
 */
import { SCENARIOS, DEFAULT_SCENARIO } from './scenarios.js';

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--list') out.list = true;
    else if (a === '--scenario') out.scenario = argv[++i];
    else if (a === '--url') out.url = argv[++i];
    else if (a === '--delay') out.delay = Number.parseInt(argv[++i], 10);
    else if (a === '--help' || a === '-h') out.help = true;
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));

if (args.help) {
  console.log(`Provider A push generator

  --scenario <name>   which timeline to play (default: ${DEFAULT_SCENARIO})
  --url <url>         aggregator webhook URL (default: $WEBHOOK_URL or http://localhost:3000/webhooks/provider-a)
  --delay <ms>        pause between events (default: $EVENT_DELAY_MS or 250)
  --list              list scenarios and exit
`);
  process.exit(0);
}

if (args.list) {
  for (const s of Object.values(SCENARIOS)) {
    console.log(`${s.name.padEnd(16)} ${s.events.length} events  ${s.description}`);
  }
  process.exit(0);
}

const url = args.url ?? process.env.WEBHOOK_URL ?? 'http://localhost:3000/webhooks/provider-a';
const delayMs = Number.isFinite(args.delay) ? args.delay : Number.parseInt(process.env.EVENT_DELAY_MS ?? '250', 10);
const name = args.scenario ?? process.env.SCENARIO ?? DEFAULT_SCENARIO;

const scenario = SCENARIOS[name];
if (!scenario) {
  console.error(`unknown scenario "${name}". Known: ${Object.keys(SCENARIOS).join(', ')}`);
  process.exit(1);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Wait for the aggregator to accept connections. Under docker-compose the
 * aggregator is already healthy before this container starts, but when run by
 * hand the two are often started a second apart.
 */
async function waitForAggregator(healthUrl, attempts = 30) {
  for (let i = 0; i < attempts; i += 1) {
    try {
      const r = await fetch(healthUrl, { signal: AbortSignal.timeout(1000) });
      if (r.ok) return true;
    } catch { /* not up yet */ }
    await sleep(500);
  }
  return false;
}

/**
 * A real push provider retries on anything that is not a definitive answer.
 * It retries with the SAME deliveryId, which is exactly what makes the
 * aggregator's ledger necessary. 4xx is permanent and never retried.
 */
async function deliver(body, attempt = 1) {
  const MAX_ATTEMPTS = 4;
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(5000),
    });
    const text = await res.text();
    if (res.status >= 500 && attempt < MAX_ATTEMPTS) {
      await sleep(200 * attempt);
      return deliver(body, attempt + 1);
    }
    return { status: res.status, body: text, attempts: attempt };
  } catch (e) {
    if (attempt < MAX_ATTEMPTS) {
      await sleep(200 * attempt);
      return deliver(body, attempt + 1);
    }
    return { status: 0, body: String(e?.message ?? e), attempts: attempt };
  }
}

async function main() {
  const healthUrl = new URL('/health', url).toString();
  console.log(`[provider-a] target   ${url}`);
  console.log(`[provider-a] scenario ${scenario.name} — ${scenario.description}`);

  if (!(await waitForAggregator(healthUrl))) {
    console.error(`[provider-a] aggregator not reachable at ${healthUrl}`);
    process.exit(1);
  }

  let failures = 0;
  for (const [i, ev] of scenario.events.entries()) {
    const step = String(i + 1).padStart(2, '0');
    console.log(`\n[provider-a] ${step}/${scenario.events.length}  ${ev.body.deliveryId}`);
    if (ev.note) console.log(`             why: ${ev.note}`);

    const res = await deliver(ev.body);
    const retried = res.attempts > 1 ? ` (after ${res.attempts} attempts)` : '';
    console.log(`             <- ${res.status}${retried} ${res.body}`);
    if (res.status !== 200) failures += 1;

    if (delayMs > 0 && i < scenario.events.length - 1) await sleep(delayMs);
  }

  if (scenario.expected) {
    console.log(`\n[provider-a] expected end state for provider-a: ${JSON.stringify(scenario.expected.score)}`);
  }
  console.log(`[provider-a] done — ${scenario.events.length - failures}/${scenario.events.length} delivered with 200`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error('[provider-a] fatal', e);
  process.exit(1);
});
