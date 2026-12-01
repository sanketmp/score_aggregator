// Central configuration. Every value has a working default, and every value is
// overridable with an environment variable, so the same image runs locally,
// under docker-compose, and under the tests.

/**
 * The provider-id -> client-id mapping. This be
 * configuration or seed data; this is the configuration. `seedMatches()` writes
 * it into the `matches` / `provider_matches` tables at boot, idempotently.
 */
export const DEFAULT_MATCHES = [
  {
    id: 'match-1001', // the id clients use
    name: 'Mumbai Indians vs Chennai Super Kings (T20)',
    providers: {
      'provider-a': 'a-match-1001',
      'provider-b': 'b-match-1001',
    },
  },
];

const int = (v, d) => {
  if (v === undefined || v === '') return d;
  const n = Number.parseInt(v, 10);
  if (!Number.isFinite(n)) throw new Error(`expected an integer, got ${JSON.stringify(v)}`);
  return n;
};

export function loadConfig(env = process.env) {
  return {
    port: int(env.PORT, 3000),
    dbPath: env.DB_PATH ?? './data/aggregator.db',

    // Provider precedence, highest first. The read API serves the first provider
    // in this list that actually has data. This is the documented, deterministic
    // conflict rule; see DESIGN.md.
    precedence: (env.PROVIDER_PRECEDENCE ?? 'provider-a,provider-b')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),

    matches: DEFAULT_MATCHES,

    // Providers we pull from, and where their HTTP API lives. Anything not
    // listed here is push-only.
    pollProviders: { 'provider-b': env.PROVIDER_B_URL ?? 'http://localhost:4001' },
    pollEnabled: env.POLL_ENABLED !== 'false',
    pollIntervalMs: int(env.POLL_INTERVAL_MS, 2000),
    pollTimeoutMs: int(env.POLL_TIMEOUT_MS, 3000),
  };
}
