import { parsePushEvent, parseSnapshot, parseCommentary, ValidationError } from './validate.js';

export class UnknownProviderError extends Error {
  constructor(provider) {
    super(`unknown provider: ${provider}`);
    this.name = 'UnknownProviderError';
  }
}

export class UnknownProviderMatchError extends Error {
  constructor(provider, id) {
    super(`provider ${provider} has no mapping for match ${id}`);
    this.name = 'UnknownProviderMatchError';
  }
}

/**
 * Every read and every write. Both ingestion paths (push and poll) funnel into
 * the same two conditional upserts, so the ordering rules cannot drift apart
 * between them.
 *
 * THE TWO RULES, both enforced in SQL rather than in JavaScript:
 *
 *   snapshot    applied  <=>  (sequence, revision) is lexicographically greater
 *                             than the stored pair for that (provider, match)
 *   commentary  applied  <=>  revision is greater than the stored revision for
 *                             that (provider, match, ballId)
 *
 * Putting the comparison in the WHERE clause of the upsert means the database
 * re-checks it while holding the row lock. Two writers racing on the same row
 * therefore cannot produce a result that violates the rules: the loser's UPDATE
 * matches zero rows and reports `changes === 0`. A read-then-write in
 * JavaScript would have a window between the read and the write; this has none.
 *
 * Arrival time and provider timestamps never participate. A stale message that
 * carries a recent `asOf` still loses.
 */
export class Store {
  #providerCache;

  /**
   * @param {import('node:sqlite').DatabaseSync} db
   * @param {{precedence?: string[], now?: () => string}} [opts]
   */
  constructor(db, { precedence = ['provider-a', 'provider-b'], now = () => new Date().toISOString() } = {}) {
    this.db = db;
    this.precedence = precedence;
    this.now = now;

    /** Test hook: throw here to simulate a crash after applying but before COMMIT. */
    this.beforeCommit = null;

    /** Memoised knownProviders(); invalidated by seedMatches(). */
    this.#providerCache = null;

    this.q = {
      insertDelivery: db.prepare(
        'INSERT OR IGNORE INTO deliveries(provider, delivery_id, match_id, received_at) VALUES (?, ?, ?, ?)',
      ),

      // ---- the snapshot rule ----
      upsertSnapshot: db.prepare(`
        INSERT INTO provider_snapshots
          (provider, match_id, sequence, revision, status, innings, runs, wickets, overs, provider_time, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(provider, match_id) DO UPDATE SET
          sequence      = excluded.sequence,
          revision      = excluded.revision,
          status        = excluded.status,
          innings       = excluded.innings,
          runs          = excluded.runs,
          wickets       = excluded.wickets,
          overs         = excluded.overs,
          provider_time = excluded.provider_time,
          updated_at    = excluded.updated_at
        WHERE excluded.sequence > provider_snapshots.sequence
           OR (excluded.sequence = provider_snapshots.sequence
               AND excluded.revision > provider_snapshots.revision)`),

      // ---- the commentary rule ----
      upsertCommentary: db.prepare(`
        INSERT INTO provider_commentary
          (provider, match_id, ball_id, sequence, revision, innings, over, ball, text, provider_time, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(provider, match_id, ball_id) DO UPDATE SET
          sequence      = excluded.sequence,
          revision      = excluded.revision,
          innings       = excluded.innings,
          over          = excluded.over,
          ball          = excluded.ball,
          text          = excluded.text,
          provider_time = excluded.provider_time,
          updated_at    = excluded.updated_at
        WHERE excluded.revision > provider_commentary.revision`),

      resolveMatch: db.prepare('SELECT match_id FROM provider_matches WHERE provider = ? AND provider_match_id = ?'),
      upsertMatch: db.prepare(
        'INSERT INTO matches(id, name) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET name = excluded.name',
      ),
      insertMapping: db.prepare(
        'INSERT OR IGNORE INTO provider_matches(provider, provider_match_id, match_id) VALUES (?, ?, ?)',
      ),
      mappingsForMatch: db.prepare('SELECT provider, provider_match_id FROM provider_matches WHERE match_id = ?'),
      deleteMapping: db.prepare('DELETE FROM provider_matches WHERE provider = ? AND provider_match_id = ?'),
      distinctProviders: db.prepare('SELECT DISTINCT provider FROM provider_matches ORDER BY provider'),
      matchRow: db.prepare('SELECT id, name FROM matches WHERE id = ?'),
      allMatches: db.prepare('SELECT id, name FROM matches ORDER BY id'),
      snapshotsFor: db.prepare('SELECT * FROM provider_snapshots WHERE match_id = ?'),
      commentaryFor: db.prepare(
        'SELECT * FROM provider_commentary WHERE provider = ? AND match_id = ? ORDER BY sequence, ball_id',
      ),
      commentaryCounts: db.prepare(
        'SELECT provider, COUNT(*) AS n FROM provider_commentary WHERE match_id = ? GROUP BY provider',
      ),
      allMappings: db.prepare('SELECT provider, provider_match_id, match_id FROM provider_matches ORDER BY provider, provider_match_id'),
      pollStatusFor: db.prepare('SELECT * FROM poll_status WHERE match_id = ? ORDER BY provider, endpoint'),

      upsertPollOk: db.prepare(`
        INSERT INTO poll_status(provider, match_id, endpoint, last_attempt_at, last_success_at, consecutive_failures, last_error)
        VALUES (?, ?, ?, ?, ?, 0, NULL)
        ON CONFLICT(provider, match_id, endpoint) DO UPDATE SET
          last_attempt_at      = excluded.last_attempt_at,
          last_success_at      = excluded.last_success_at,
          consecutive_failures = 0,
          last_error           = NULL`),

      upsertPollErr: db.prepare(`
        INSERT INTO poll_status(provider, match_id, endpoint, last_attempt_at, last_success_at, consecutive_failures, last_error)
        VALUES (?, ?, ?, ?, NULL, 1, ?)
        ON CONFLICT(provider, match_id, endpoint) DO UPDATE SET
          last_attempt_at      = excluded.last_attempt_at,
          consecutive_failures = poll_status.consecutive_failures + 1,
          last_error           = excluded.last_error`),
    };
  }

  /** Idempotent: safe to call from both a signal handler and a test hook. */
  close() {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }

  // ---------------------------------------------------------------- config --

  /**
   * Writes the configured matches and id mappings. Idempotent, and
   * AUTHORITATIVE: the configuration is the source of truth, so a renamed match
   * is renamed and a mapping the config no longer lists is removed.
   *
   * Insert-only seeding would leave a stale (provider, provider_match_id) row
   * behind whenever a provider changed its id for a match. The poller would
   * then poll both ids forever, the dead one 404ing every pass, and because
   * poll_status is keyed by match_id the dead id's failures would overwrite the
   * live feed's health and make a healthy provider look broken.
   */
  seedMatches(matches) {
    this.tx(() => {
      for (const m of matches) {
        this.q.upsertMatch.run(m.id, m.name);

        const wanted = Object.entries(m.providers);
        const keep = new Set(wanted.map(([provider, pid]) => `${provider}\u0000${pid}`));

        // Drop mappings for this match that the configuration no longer lists.
        // Done first, so a provider that changed its id for this match does not
        // collide with the unique (provider, match_id) index below.
        for (const row of this.q.mappingsForMatch.all(m.id)) {
          if (!keep.has(`${row.provider}\u0000${row.provider_match_id}`)) {
            this.q.deleteMapping.run(row.provider, row.provider_match_id);
          }
        }
        for (const [provider, providerMatchId] of wanted) {
          this.q.insertMapping.run(provider, providerMatchId, m.id);
        }
      }
    });
    this.#providerCache = null;
  }

  /**
   * Providers this service is configured to accept data from, derived from the
   * mappings rather than from `precedence`.
   *
   * These are two different things and must not be conflated: `precedence` is
   * READ-side ordering. If it also gated ingestion, then narrowing it to pin
   * the client view to one provider would silently stop storing the other
   * provider's data while the poller kept fetching it.
   */
  knownProviders() {
    this.#providerCache ??= this.q.distinctProviders.all().map((r) => r.provider);
    return this.#providerCache;
  }

  /**
   * The order to consult providers on the read path: configured precedence
   * first, then any other known provider, so data is stored and reachable even
   * if someone forgets to list a provider in PROVIDER_PRECEDENCE.
   */
  #readOrder() {
    const rest = this.knownProviders().filter((p) => !this.precedence.includes(p));
    return [...this.precedence, ...rest];
  }

  resolveMatch(provider, providerMatchId) {
    return this.q.resolveMatch.get(provider, providerMatchId)?.match_id ?? null;
  }

  /** Every (provider, providerMatchId) pair we know about. Drives the poller. */
  providerMappings() {
    return this.q.allMappings.all().map((r) => ({
      provider: r.provider,
      providerMatchId: r.provider_match_id,
      matchId: r.match_id,
    }));
  }

  // ---------------------------------------------------------- transactions --

  /**
   * BEGIN IMMEDIATE takes SQLite's write lock up front rather than on first
   * write, which turns a potential mid-transaction SQLITE_BUSY into a clean
   * wait at the start. Combined with busy_timeout, concurrent writers queue
   * instead of failing.
   */
  tx(fn) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const out = fn();
      if (this.beforeCommit) this.beforeCommit();
      this.db.exec('COMMIT');
      return out;
    } catch (e) {
      try { this.db.exec('ROLLBACK'); } catch { /* connection already torn down */ }
      throw e;
    }
  }

  // --------------------------------------------------------- ingest: push --

  /**
   * Apply one webhook event atomically.
   *
   * The delivery-ledger row, the snapshot and the commentary all commit together
   * or not at all. That is what makes the retry story airtight:
   *
   *   crash BEFORE commit -> nothing stored, no 200 sent, provider retries,
   *                          the retry applies normally.
   *   crash AFTER commit, before the 200 -> provider retries, the ledger row is
   *                          already there, the retry is a no-op and returns 200.
   *
   * Validation and mapping errors are raised BEFORE the transaction opens: they
   * are permanent failures and the provider should not retry them.
   *
   * @returns {{result: 'processed'|'duplicate', matchId: string,
   *            snapshot: 'applied'|'stale'|'absent'|'skipped',
   *            commentary: 'applied'|'ignored'|'absent'|'skipped'}}
   */
  applyPush(raw) {
    const ev = parsePushEvent(raw);
    this.#assertKnownProvider(ev.provider);
    const matchId = this.resolveMatch(ev.provider, ev.providerMatchId);
    if (!matchId) throw new UnknownProviderMatchError(ev.provider, ev.providerMatchId);

    return this.tx(() => {
      // INSERT OR IGNORE + changes===0 is the duplicate check. It is a single
      // atomic statement against a PRIMARY KEY, so two concurrent deliveries
      // with the same id cannot both see "new".
      const fresh = this.q.insertDelivery.run(ev.provider, ev.deliveryId, matchId, this.now());
      if (fresh.changes === 0) {
        return { result: 'duplicate', matchId, snapshot: 'skipped', commentary: 'skipped' };
      }

      return {
        result: 'processed',
        matchId,
        snapshot: ev.snapshot
          ? this.#applySnapshot(ev.provider, matchId, ev.snapshot, ev.occurredAt)
          : 'absent',
        commentary: ev.commentary
          ? this.#applyCommentary(ev.provider, matchId, ev.commentary, ev.occurredAt ?? ev.commentary.occurredAt)
          : 'absent',
      };
    });
  }

  // --------------------------------------------------------- ingest: poll --

  /**
   * Apply a polled score body. There is no deliveryId on the poll path, so the
   * snapshot rule alone provides idempotency: re-reading an unchanged body
   * re-presents the same (sequence, revision), which is not strictly newer, so
   * nothing is written.
   */
  applyPolledSnapshot(provider, providerMatchId, rawSnapshot) {
    this.#assertKnownProvider(provider);
    const matchId = this.#mustResolve(provider, providerMatchId);
    const snap = parseSnapshot(rawSnapshot);
    return this.tx(() => ({
      matchId,
      snapshot: this.#applySnapshot(provider, matchId, snap, snap.asOf),
    }));
  }

  /**
   * Apply a polled commentary list in ONE transaction, so a list is never half
   * applied. Items that fail validation are skipped and counted rather than
   * aborting the batch: on the poll path one malformed row should not block the
   * rest of the feed, and the provider will keep returning the good rows.
   */
  applyPolledCommentary(provider, providerMatchId, rawItems) {
    this.#assertKnownProvider(provider);
    const matchId = this.#mustResolve(provider, providerMatchId);

    const items = [];
    let rejected = 0;
    for (const raw of rawItems) {
      try {
        items.push(parseCommentary(raw, 'item'));
      } catch (e) {
        if (!(e instanceof ValidationError)) throw e;
        rejected += 1;
      }
    }

    return this.tx(() => {
      let applied = 0;
      for (const item of items) {
        if (this.#applyCommentary(provider, matchId, item, item.occurredAt) === 'applied') applied += 1;
      }
      return { matchId, applied, ignored: items.length - applied, rejected };
    });
  }

  /** Records poll health. Never touches match data, so it is safe on failure. */
  recordPoll(provider, providerMatchId, endpoint, error = null) {
    const matchId = this.resolveMatch(provider, providerMatchId);
    if (!matchId) return;
    const now = this.now();
    if (error) this.q.upsertPollErr.run(provider, matchId, endpoint, now, String(error).slice(0, 500));
    else this.q.upsertPollOk.run(provider, matchId, endpoint, now, now);
  }

  // ------------------------------------------------------------- internals --

  #assertKnownProvider(provider) {
    if (!this.knownProviders().includes(provider)) throw new UnknownProviderError(provider);
  }

  #mustResolve(provider, providerMatchId) {
    const id = this.resolveMatch(provider, providerMatchId);
    if (!id) throw new UnknownProviderMatchError(provider, providerMatchId);
    return id;
  }

  /** @returns {'applied'|'stale'} */
  #applySnapshot(provider, matchId, s, providerTime) {
    const r = this.q.upsertSnapshot.run(
      provider, matchId, s.sequence, s.revision, s.status, s.innings, s.runs, s.wickets, s.overs,
      providerTime ?? null, this.now(),
    );
    return r.changes > 0 ? 'applied' : 'stale';
  }

  /** @returns {'applied'|'ignored'} */
  #applyCommentary(provider, matchId, c, providerTime) {
    const r = this.q.upsertCommentary.run(
      provider, matchId, c.ballId, c.sequence, c.revision, c.innings, c.over, c.ball, c.text,
      providerTime ?? null, this.now(),
    );
    return r.changes > 0 ? 'applied' : 'ignored';
  }

  // --------------------------------------------------- reads: client view --

  matchExists(matchId) {
    return !!this.q.matchRow.get(matchId);
  }

  /**
   * The one score clients see. Precedence rule: the first provider in the
   * configured list that has ANY snapshot for this match wins outright. Its
   * fields are served as a set, never merged field-by-field with another
   * provider, so clients always see a scoreboard that one provider actually
   * published.
   *
   * During a primary-provider outage this keeps serving the primary's last good
   * snapshot; `source` tells the client which
   * provider they are reading, and GET /matches/:id/providers shows the lag.
   */
  getScore(matchId) {
    const rows = this.q.snapshotsFor.all(matchId);
    for (const provider of this.#readOrder()) {
      const s = rows.find((r) => r.provider === provider);
      if (s) {
        return {
          matchId,
          status: s.status,
          innings: s.innings,
          runs: s.runs,
          wickets: s.wickets,
          overs: s.overs,
          asOf: s.provider_time,
          source: provider,
          updatedAt: s.updated_at,
        };
      }
    }
    // Known match, nothing ingested yet.
    return {
      matchId, status: null, innings: null, runs: null, wickets: null,
      overs: null, asOf: null, source: null, updatedAt: null,
    };
  }

  /**
   * One entry per logical ball, in commentary-sequence order, newest applied
   * revision only.
   *
   * The whole list comes from ONE provider (the first in precedence that has any
   * balls). Lists are not merged across providers because ballIds and sequence
   * numbers are provider-local: there is no sound way to tell that A's
   * "inn1-2.4" and B's "ball-2-4" are the same delivery, and interleaving two
   * independent sequence spaces would produce an order neither provider meant.
   */
  getCommentary(matchId, { source, limit } = {}) {
    const providers = source ? [source] : this.#readOrder();
    for (const provider of providers) {
      const rows = this.q.commentaryFor.all(provider, matchId);
      if (rows.length > 0) {
        const items = rows.map((r) => ({
          ballId: r.ball_id,
          sequence: r.sequence,
          revision: r.revision,
          innings: r.innings,
          over: r.over,
          ball: r.ball,
          text: r.text,
          occurredAt: r.provider_time,
        }));
        return {
          matchId,
          source: provider,
          count: items.length,
          items: limit ? items.slice(-limit) : items,
        };
      }
    }
    return { matchId, source: null, count: 0, items: [] };
  }

  getMatch(matchId) {
    const m = this.q.matchRow.get(matchId);
    if (!m) return null;
    const score = this.getScore(matchId);
    return {
      id: m.id,
      name: m.name,
      status: score.status,
      score: score.source
        ? { innings: score.innings, runs: score.runs, wickets: score.wickets, overs: score.overs }
        : null,
      source: score.source,
      asOf: score.asOf,
      updatedAt: score.updatedAt,
    };
  }

  listMatches() {
    return this.q.allMatches.all().map((m) => this.getMatch(m.id));
  }

  /**
   * Per-provider view: what each provider thinks, which one precedence picked,
   * and poll health. Not part of the client contract; it exists so a reviewer
   * can SEE the two providers disagreeing and watch the precedence rule choose.
   */
  getProviderDetail(matchId) {
    if (!this.matchExists(matchId)) return null;
    const snaps = this.q.snapshotsFor.all(matchId);
    const counts = Object.fromEntries(this.q.commentaryCounts.all(matchId).map((r) => [r.provider, r.n]));
    const mappings = Object.fromEntries(
      this.q.allMappings.all().filter((r) => r.match_id === matchId).map((r) => [r.provider, r.provider_match_id]),
    );

    return {
      matchId,
      precedence: this.precedence,
      selected: {
        score: this.getScore(matchId).source,
        commentary: this.getCommentary(matchId).source,
      },
      providers: this.#readOrder().map((provider) => {
        const s = snaps.find((r) => r.provider === provider);
        return {
          provider,
          providerMatchId: mappings[provider] ?? null,
          snapshot: s
            ? {
                sequence: s.sequence,
                revision: s.revision,
                status: s.status,
                innings: s.innings,
                runs: s.runs,
                wickets: s.wickets,
                overs: s.overs,
                providerTime: s.provider_time,
                appliedAt: s.updated_at,
              }
            : null,
          commentaryCount: counts[provider] ?? 0,
        };
      }),
      polling: this.q.pollStatusFor.all(matchId).map((r) => ({
        provider: r.provider,
        endpoint: r.endpoint,
        lastAttemptAt: r.last_attempt_at,
        lastSuccessAt: r.last_success_at,
        consecutiveFailures: r.consecutive_failures,
        lastError: r.last_error,
      })),
    };
  }
}
