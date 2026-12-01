import { ValidationError } from './validate.js';

/**
 * Pulls score + commentary from polled providers and feeds them to the Store.
 *
 * FAILURE POLICY, and it is the whole point of this class:
 * any transport error, HTTP error, timeout or parse failure is recorded in
 * `poll_status` and otherwise swallowed. Stored match data is never cleared,
 * never zeroed and never marked unavailable on failure, so the read API keeps
 * serving the last good snapshot and commentary through a provider outage.
 *
 * A poll is not an event with an identity, so there is no deliveryId here. The
 * snapshot/revision rules alone make repeated identical polls a no-op.
 */
export class Poller {
  /**
   * @param {import('./store.js').Store} store
   * @param {{providers: Record<string,string>, intervalMs?: number,
   *          timeoutMs?: number, fetchImpl?: typeof fetch, log?: Function}} opts
   */
  constructor(store, { providers, intervalMs = 2000, timeoutMs = 3000, fetchImpl = fetch, log = () => {} }) {
    this.store = store;
    this.providers = providers; // provider name -> base URL
    this.intervalMs = intervalMs;
    this.timeoutMs = timeoutMs;
    this.fetch = fetchImpl;
    this.log = log;
    this.timer = null;
    this.inFlight = false;
  }

  /** Only the mappings whose provider we actually poll. */
  targets() {
    return this.store.providerMappings().filter((m) => this.providers[m.provider]);
  }

  /**
   * One full pass over every polled (provider, match). Resolves; never rejects.
   *
   * `targets()` reads the database, so it can fail too (a closed connection, a
   * lock held past the timeout, an I/O error). It is inside the try for the
   * same reason the per-endpoint calls are: a background timer has no caller to
   * propagate a rejection to, so anything that escapes here would become an
   * unhandled rejection and take the whole process — including the read API —
   * down with it.
   */
  async pollOnce() {
    const results = [];
    let targets;
    try {
      targets = this.targets();
    } catch (e) {
      this.log(`poll pass skipped: could not read provider mappings: ${e?.message ?? e}`);
      return results;
    }
    for (const t of targets) {
      results.push(await this.#pollScore(t));
      results.push(await this.#pollCommentary(t));
    }
    return results;
  }

  start() {
    if (this.timer) return;
    const tick = async () => {
      // Never let passes overlap: a slow provider must not stack up requests.
      if (this.inFlight) return;
      this.inFlight = true;
      try {
        await this.pollOnce();
      } catch (e) {
        // pollOnce is not supposed to reach here. If it ever does, a polling
        // bug must not be able to kill the process.
        this.log(`poll pass failed unexpectedly: ${e?.stack ?? e}`);
      } finally {
        this.inFlight = false;
      }
    };
    // `tick` swallows its own failures, but an unhandled rejection from a timer
    // callback is fatal by default, so neither call site is left bare.
    const safeTick = () => { tick().catch(() => {}); };
    safeTick();
    this.timer = setInterval(safeTick, this.intervalMs);
    this.timer.unref?.();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  async #get(t, endpoint) {
    const base = this.providers[t.provider];
    const url = `${base}/provider/matches/${encodeURIComponent(t.providerMatchId)}/${endpoint}`;
    const res = await this.fetch(url, { signal: AbortSignal.timeout(this.timeoutMs) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const body = await res.json();
    // Guard against a misrouted or misconfigured provider writing into the
    // wrong match's rows.
    if (body?.provider !== t.provider || body?.providerMatchId !== t.providerMatchId) {
      throw new Error(`response identifies ${body?.provider}/${body?.providerMatchId}, expected ${t.provider}/${t.providerMatchId}`);
    }
    return body;
  }

  async #pollScore(t) {
    try {
      const body = await this.#get(t, 'score');
      const out = this.store.applyPolledSnapshot(t.provider, t.providerMatchId, body.snapshot);
      this.store.recordPoll(t.provider, t.providerMatchId, 'score');
      return { ...t, endpoint: 'score', ok: true, snapshot: out.snapshot };
    } catch (e) {
      return this.#fail(t, 'score', e);
    }
  }

  async #pollCommentary(t) {
    try {
      const body = await this.#get(t, 'commentary');
      if (!Array.isArray(body.items)) throw new ValidationError(['items must be an array']);
      const out = this.store.applyPolledCommentary(t.provider, t.providerMatchId, body.items);
      this.store.recordPoll(t.provider, t.providerMatchId, 'commentary');
      return { ...t, endpoint: 'commentary', ok: true, ...out };
    } catch (e) {
      return this.#fail(t, 'commentary', e);
    }
  }

  #fail(t, endpoint, e) {
    const msg = e?.name === 'TimeoutError' ? `timeout after ${this.timeoutMs}ms` : (e?.message ?? String(e));
    this.log(`poll ${t.provider}/${t.providerMatchId}/${endpoint} failed: ${msg} (last good state retained)`);
    try {
      this.store.recordPoll(t.provider, t.providerMatchId, endpoint, msg);
    } catch { /* health bookkeeping is best-effort; never mask the original failure */ }
    return { ...t, endpoint, ok: false, error: msg };
  }
}
