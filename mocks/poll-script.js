/**
 * Provider B — the scripted timeline the mock POLL provider walks through.
 *
 * Each step is the ENTIRE response the provider will serve until it is advanced,
 * because a poll response is a current state, not a delta. The script
 * deterministically produces every case the task lists:
 *
 *   step 1  newer score + new commentary items
 *   step 2  an unchanged response        (repeated identical poll)
 *   step 3  a temporary error, HTTP 503
 *   step 4  a stale response             (older snapshot tuple, FRESH asOf)
 *   step 5  recovery with a newer score and more commentary
 *   step 6  a correction                 (same sequence, higher revision)
 *   step 7  the final state
 *
 * Provider B numbers its own sequences (10, 11, 12 …) and uses its own ballIds.
 * These numbers have NOTHING to do with Provider A's and are never compared
 * with them.
 */

export const PROVIDER_B = 'provider-b';
export const PROVIDER_B_MATCH = 'b-match-1001';

const T0 = Date.parse('2026-10-22T14:00:00.000Z');
const at = (sec) => new Date(T0 + sec * 1000).toISOString();

const snap = (sequence, revision, runs, wickets, overs, asOfSec, status = 'live', innings = 1) => ({
  sequence, revision, status, innings, runs, wickets, overs, asOf: at(asOfSec),
});

const item = (ballId, sequence, over, ball, text, occurredSec, revision = 1, innings = 1) => ({
  ballId, sequence, revision, innings, over, ball, text, occurredAt: at(occurredSec),
});

// Provider B's view of the same over. It lags Provider A slightly, which is
// what makes the precedence rule observable at GET /matches/:id/providers.
const I = {
  b1: item('b-inn1-2.1', 101, 2, 1, 'No run.', 32),
  b2: item('b-inn1-2.2', 102, 2, 2, 'Driven through cover for four.', 68),
  bw: item('b-inn1-2.2w', 103, 2, 2, 'Wide down leg.', 95),
  b3: item('b-inn1-2.3', 104, 2, 3, 'Single to midwicket.', 130),
  b4: item('b-inn1-2.4', 105, 2, 4, 'Bowled him.', 166),
  b5: item('b-inn1-2.5', 106, 2, 5, 'Two runs.', 202),
  b5v2: item('b-inn1-2.5', 106, 2, 5, 'Two runs, worked off the hip.', 202, 2),
  b6: item('b-inn1-2.6', 107, 2, 6, 'Four, off the rope.', 238),
};

/**
 * @typedef {object} Step
 * @property {string} label        human description, shown at GET /admin/state
 * @property {number} [httpStatus] serve this status instead of a body (503 case)
 * @property {object} [snapshot]   the score body
 * @property {object[]} [items]    the commentary body
 * @property {boolean} [freshAsOf] stamp asOf with the CURRENT time when served
 */

/** @type {Step[]} */
export const STEPS = [
  {
    label: 'initial state: 18/1 after 2 overs, no commentary yet',
    snapshot: snap(10, 1, 18, 1, '2.0', 0),
    items: [],
  },
  {
    label: 'NEWER SCORE + NEW COMMENTARY: sequence 11, two balls appear',
    snapshot: snap(11, 1, 22, 1, '2.2', 68),
    items: [I.b1, I.b2],
  },
  {
    label: 'UNCHANGED: byte-identical to the previous step. Must not re-apply, must not duplicate a ball.',
    snapshot: snap(11, 1, 22, 1, '2.2', 68),
    items: [I.b1, I.b2],
  },
  {
    label: 'TEMPORARY ERROR: HTTP 503 on both endpoints. The aggregator must keep serving the last good state.',
    httpStatus: 503,
  },
  {
    label: 'STALE: snapshot sequence 10 again — older than the stored 11 — but stamped with a BRAND NEW asOf. The fresh timestamp must not save it.',
    snapshot: snap(10, 1, 18, 1, '2.0', 0),
    items: [I.b1, I.b2],
    freshAsOf: true,
  },
  {
    label: 'RECOVERY: sequence 12, 26/2, four more balls',
    snapshot: snap(12, 1, 26, 2, '2.5', 202),
    items: [I.b1, I.b2, I.bw, I.b3, I.b4, I.b5],
  },
  {
    label: 'CORRECTION: same sequence 12, REVISION 2 (25/2), and ball 2.5 at revision 2',
    snapshot: snap(12, 2, 25, 2, '2.5', 210),
    items: [I.b1, I.b2, I.bw, I.b3, I.b4, I.b5v2],
  },
  {
    label: 'FINAL: sequence 13, over complete at 31/2',
    snapshot: snap(13, 1, 31, 2, '3.0', 238),
    items: [I.b1, I.b2, I.bw, I.b3, I.b4, I.b5v2, I.b6],
  },
];
