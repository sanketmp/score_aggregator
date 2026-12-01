/**
 * Deterministic push timelines for Provider A.
 *
 * NOTHING HERE IS RANDOM. Every scenario is a fixed array of webhook bodies in
 * a fixed arrival order, so the push generator and the automated tests drive
 * the aggregator with byte-identical input every run.
 */

const PROVIDER = 'provider-a';
const MATCH = 'a-match-1001';

// Fixed wall-clock base so occurredAt is deterministic too. Note that
// occurredAt NEVER decides a winner; it is carried through for display only,
// and the delayed events below deliberately carry an EARLIER occurredAt than
// the event that overtook them.
const T0 = Date.parse('2026-10-22T14:00:00.000Z');
const at = (sec) => new Date(T0 + sec * 1000).toISOString();

/** Build a webhook body. `snapshot` and/or `commentary` may be omitted. */
function event(deliveryId, occurredSec, { snapshot, commentary, note }) {
  const body = {
    provider: PROVIDER,
    deliveryId,
    occurredAt: at(occurredSec),
    providerMatchId: MATCH,
  };
  if (snapshot) body.snapshot = snapshot;
  if (commentary) body.commentary = commentary;
  return { note, body };
}

const snap = (sequence, revision, runs, wickets, overs, status = 'live', innings = 1) => ({
  sequence, revision, status, innings, runs, wickets, overs,
});

const ball = (ballId, sequence, over, b, text, revision = 1, innings = 1) => ({
  ballId, sequence, revision, innings, over, ball: b, text,
});

// ---------------------------------------------------------------------------
// demo — the third over of an innings in progress. Score before: 18/1 at 2.0.
//
// What actually happened on the field, in real order:
//   2.1  dot                       18/1   snapshot seq 2
//   2.2  FOUR through cover        22/1   snapshot seq 3
//   --   wide (overs stays "2.2")  23/1   snapshot seq 4
//   2.3  single to midwicket       24/1   snapshot seq 5
//   2.4  WICKET, bowled            24/2   snapshot seq 6
//   2.5  two runs                  26/2   snapshot seq 7
//   2.6  SIX over long-on          32/2   snapshot seq 8   over ends -> "3.0"
//   then the third umpire rules the six was a four: snapshot seq 8 REVISION 2
//
// What the network did to that: one delivery repeated, snapshot 8 overtaking
// snapshot 7, and two late commentary corrections.
// ---------------------------------------------------------------------------
const demo = {
  name: 'demo',
  description: 'One realistic over, delivered badly: ordered, duplicate, out-of-order, delayed snapshot, score correction, commentary corrections.',
  events: [
    event('a-d-101', 0, {
      note: 'ordered: snapshot-only event establishing current state (a status change may carry no commentary)',
      snapshot: snap(1, 1, 18, 1, '2.0'),
    }),
    event('a-d-102', 32, {
      note: 'ordered: ball 2.1, dot',
      snapshot: snap(2, 1, 18, 1, '2.1'),
      commentary: ball('inn1-2.1', 1, 2, 1, 'Length ball outside off, left alone. No run.'),
    }),
    event('a-d-103', 68, {
      note: 'ordered: ball 2.2, four',
      snapshot: snap(3, 1, 22, 1, '2.2'),
      commentary: ball('inn1-2.2', 2, 2, 2, 'Overpitched, driven handsomely through extra cover for FOUR.'),
    }),
    event('a-d-104', 95, {
      note: 'ordered: a wide. Note overs stays "2.2" while runs go up — proof that overs is an opaque string we never parse',
      snapshot: snap(4, 1, 23, 1, '2.2'),
      commentary: ball('inn1-2.2-wide', 3, 2, 2, 'Sprayed down the leg side, signalled wide. One extra.'),
    }),
    // --- required: a repeated deliveryId ---
    event('a-d-104', 95, {
      note: 'DUPLICATE: the provider retried a-d-104 after a timeout. Must change nothing.',
      snapshot: snap(4, 1, 23, 1, '2.2'),
      commentary: ball('inn1-2.2-wide', 3, 2, 2, 'Sprayed down the leg side, signalled wide. One extra.'),
    }),
    event('a-d-105', 130, {
      note: 'ordered: ball 2.3, single',
      snapshot: snap(5, 1, 24, 1, '2.3'),
      commentary: ball('inn1-2.3', 4, 2, 3, 'Tucked off the hip to deep midwicket, they come back for one.'),
    }),
    event('a-d-106', 166, {
      note: 'ordered: ball 2.4, wicket',
      snapshot: snap(6, 1, 24, 2, '2.4'),
      commentary: ball('inn1-2.4', 5, 2, 4, 'Bowled him! Through the gate, off stump knocked back.'),
    }),
    // --- required: out-of-order delivery (commentary sequence 7 before 6) ---
    event('a-d-108', 238, {
      note: 'OUT OF ORDER: snapshot 8 and commentary sequence 7 arrive before snapshot 7 / sequence 6',
      snapshot: snap(8, 1, 32, 2, '3.0'),
      commentary: ball('inn1-2.6', 7, 2, 6, 'Slog-swept into the crowd at long-on. SIX, and that ends the over.'),
    }),
    // --- required: delayed delivery of an older snapshot ---
    event('a-d-107', 202, {
      note: 'DELAYED: snapshot (7,1)=26/2 is older than the stored (8,1) so the SCORE IS NOT APPLIED, but the late ball (sequence 6) is still stored and shows up in sequence order',
      snapshot: snap(7, 1, 26, 2, '2.5'),
      commentary: ball('inn1-2.5', 6, 2, 5, 'Worked square on the leg side, two runs.'),
    }),
    // --- required: a correction of an earlier ball (commentary only) ---
    event('a-d-109', 250, {
      note: 'COMMENTARY-ONLY CORRECTION: ball 2.4 revision 2. No snapshot, so the score is untouched.',
      commentary: ball('inn1-2.4', 5, 2, 4, 'Bowled him! Beaten by the arm ball, off stump pegged back. Replays confirm no inside edge.', 2),
    }),
    // --- a GENUINE score correction: same sequence, higher revision ---
    event('a-d-110', 300, {
      note: 'SCORE CORRECTION: third umpire rules the six was a four. Snapshot (8,2) beats the stored (8,1) because the revision is higher, so 32/2 becomes 30/2. The ball text is corrected in the same event.',
      snapshot: snap(8, 2, 30, 2, '3.0'),
      commentary: ball('inn1-2.6', 7, 2, 6, 'Slog-swept to long-on — but the replay shows the boot brushed the rope. FOUR, not six.', 2),
    }),
    // --- Repeated snapshot tuple + newer commentary ---
    event('a-d-111', 320, {
      note: 'Snapshot (8,2) repeated — NOT strictly newer, so the score stays at 30/2 — while the ball 2.5 revision 2 IS applied.',
      snapshot: snap(8, 2, 30, 2, '3.0'),
      commentary: ball('inn1-2.5', 6, 2, 5, 'Worked square on the leg side, comfortably back for two.', 2),
    }),
  ],
  expected: {
    score: { status: 'live', innings: 1, runs: 30, wickets: 2, overs: '3.0' },
    commentaryBallIds: ['inn1-2.1', 'inn1-2.2', 'inn1-2.2-wide', 'inn1-2.3', 'inn1-2.4', 'inn1-2.5', 'inn1-2.6'],
  },
};


// worked-example
const workedExample = {
  name: 'worked-example',
  events: [
    event('d1', 0, {
      note: 'step 1: snapshot (1,1) = 4/0 in 0.4, ball b1 rev 1',
      snapshot: snap(1, 1, 4, 0, '0.4'),
      commentary: ball('b1', 1, 0, 4, 'four'),
    }),
    event('d2', 10, {
      note: 'step 2: snapshot (2,1) = 4/1 in 0.5, ball b2 rev 1',
      snapshot: snap(2, 1, 4, 1, '0.5'),
      commentary: ball('b2', 2, 0, 5, 'out'),
    }),
    event('d2', 10, {
      note: 'step 3: d2 again -> unchanged',
      snapshot: snap(2, 1, 4, 1, '0.5'),
      commentary: ball('b2', 2, 0, 5, 'out'),
    }),
    event('d4', 30, {
      note: 'step 4: snapshot (4,1) = 10/1 in 1.1, ball b4',
      snapshot: snap(4, 1, 10, 1, '1.1'),
      commentary: ball('b4', 4, 1, 1, 'two runs'),
    }),
    event('d3', 20, {
      note: 'step 5: delayed snapshot (3,1) = 8/1 -> score stays 10/1, ball b3 still stored',
      snapshot: snap(3, 1, 8, 1, '1.0'),
      commentary: ball('b3', 3, 0, 6, 'four'),
    }),
    event('d5', 40, {
      note: 'step 6: snapshot (4,1) repeated -> score unchanged; ball b2 rev 2 -> text replaced',
      snapshot: snap(4, 1, 10, 1, '1.1'),
      commentary: ball('b2', 2, 0, 5, 'out, review stays out', 2),
    }),
  ],
  expected: {
    score: { status: 'live', innings: 1, runs: 10, wickets: 1, overs: '1.1' },
    commentaryBallIds: ['b1', 'b2', 'b3', 'b4'],
  },
};

// --- focused single-behaviour scenarios, useful for a quick manual check ----
// Each slices the `demo` timeline, so they stay in step with it automatically.
// They assume a FRESH database; replaying one over existing state will mostly
// be ignored as stale, which is itself the correct behaviour.

const ordered = {
  name: 'ordered',
  description: 'Three in-order events, nothing unusual.',
  events: demo.events.slice(0, 3),
  expected: { score: { status: 'live', innings: 1, runs: 22, wickets: 1, overs: '2.2' } },
};

const duplicate = {
  name: 'duplicate',
  description: 'One event, then the same deliveryId again.',
  events: [demo.events[1], demo.events[1]],
  expected: { score: { status: 'live', innings: 1, runs: 18, wickets: 1, overs: '2.1' } },
};

const outOfOrder = {
  name: 'out-of-order',
  description: 'Snapshot 8 arrives before snapshot 7; the older score loses, the late ball is still stored in sequence order.',
  events: [demo.events[7], demo.events[8]],
  expected: { score: { status: 'live', innings: 1, runs: 32, wickets: 2, overs: '3.0' } },
};

const correction = {
  name: 'correction',
  description: 'A ball, then a higher-revision correction of that ball.',
  events: [demo.events[6], demo.events[9]],
  expected: { score: { status: 'live', innings: 1, runs: 24, wickets: 2, overs: '2.4' } },
};

export const SCENARIOS = Object.fromEntries(
  [demo, workedExample, ordered, duplicate, outOfOrder, correction].map((s) => [s.name, s]),
);

export const DEFAULT_SCENARIO = 'demo';
export { PROVIDER as PROVIDER_A, MATCH as PROVIDER_A_MATCH };
