import { loadConfig } from './config.js';
import { openDb } from './db.js';
import { Store } from './store.js';
import { Poller } from './poller.js';
import { createApp } from './app.js';

const cfg = loadConfig();
const log = (...a) => console.log(new Date().toISOString(), '[aggregator]', ...a);

const store = new Store(openDb(cfg.dbPath), { precedence: cfg.precedence });

// Idempotent: on a restart against an existing database this re-asserts the
// mapping and leaves all stored match state untouched.
store.seedMatches(cfg.matches);

const server = createApp(store, { log });

server.listen(cfg.port, () => {
  log(`listening on :${cfg.port}`);
  log(`db=${cfg.dbPath}  precedence=${cfg.precedence.join(' > ')}`);
  log(`webhook: POST http://localhost:${cfg.port}/webhooks/provider-a`);
});

let poller = null;
if (cfg.pollEnabled) {
  poller = new Poller(store, {
    providers: cfg.pollProviders,
    intervalMs: cfg.pollIntervalMs,
    timeoutMs: cfg.pollTimeoutMs,
    log,
  });
  poller.start();
  const where = Object.entries(cfg.pollProviders).map(([p, u]) => `${p} @ ${u}`).join(', ');
  log(`polling ${where} every ${cfg.pollIntervalMs}ms`);
}

let shuttingDown = false;
function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  log(`${signal} received, shutting down`);
  poller?.stop();
  server.close(() => {
    store.close(); // checkpoints the WAL
    process.exit(0);
  });
  // Don't hang forever on a stuck keep-alive connection.
  setTimeout(() => process.exit(1), 5000).unref();
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
