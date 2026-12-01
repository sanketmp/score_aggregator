// Payload validation. Everything is checked BEFORE any state is touched, so a
// malformed event can never leave the store half-updated.
//
// Deliberately NOT validated:
//   - `overs` is an opaque provider string. We never parse it, and we never
//     check it against `over` / `ball`.
//   - `over` and `ball` are descriptive integers, not cross-checked with `overs`.
//   - We never compute runs/wickets/overs from commentary text.

export const STATUSES = ['scheduled', 'live', 'innings_break', 'completed', 'abandoned'];

export class ValidationError extends Error {
  constructor(errors) {
    super(`invalid payload: ${errors.join('; ')}`);
    this.name = 'ValidationError';
    this.errors = errors;
  }
}

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isInt = (v, min) => Number.isSafeInteger(v) && v >= min;
const isStr = (v) => typeof v === 'string' && v.length > 0;

export function parseSnapshot(s, at = 'snapshot') {
  if (!isObj(s)) throw new ValidationError([`${at} must be an object`]);
  const errors = [];
  if (!isInt(s.sequence, 0)) errors.push(`${at}.sequence must be a non-negative integer`);
  if (!isInt(s.revision, 1)) errors.push(`${at}.revision must be an integer >= 1`);
  if (!STATUSES.includes(s.status)) errors.push(`${at}.status must be one of: ${STATUSES.join(', ')}`);
  if (!isInt(s.innings, 1)) errors.push(`${at}.innings must be an integer >= 1`);
  if (!isInt(s.runs, 0)) errors.push(`${at}.runs must be a non-negative integer`);
  if (!isInt(s.wickets, 0)) errors.push(`${at}.wickets must be a non-negative integer`);
  if (!isStr(s.overs)) errors.push(`${at}.overs must be a non-empty string`);
  if (errors.length) throw new ValidationError(errors);

  return {
    sequence: s.sequence,
    revision: s.revision,
    status: s.status,
    innings: s.innings,
    runs: s.runs,
    wickets: s.wickets,
    overs: s.overs, // stored and returned unchanged
    asOf: typeof s.asOf === 'string' ? s.asOf : null,
  };
}

export function parseCommentary(c, at = 'commentary') {
  if (!isObj(c)) throw new ValidationError([`${at} must be an object`]);
  const errors = [];
  if (!isStr(c.ballId)) errors.push(`${at}.ballId must be a non-empty string`);
  if (!isInt(c.sequence, 0)) errors.push(`${at}.sequence must be a non-negative integer`);
  if (!isInt(c.revision, 1)) errors.push(`${at}.revision must be an integer >= 1`);
  if (!isInt(c.innings, 1)) errors.push(`${at}.innings must be an integer >= 1`);
  if (!isInt(c.over, 0)) errors.push(`${at}.over must be a non-negative integer`);
  if (!isInt(c.ball, 0)) errors.push(`${at}.ball must be a non-negative integer`);
  if (typeof c.text !== 'string') errors.push(`${at}.text must be a string`);
  if (errors.length) throw new ValidationError(errors);

  return {
    ballId: c.ballId,
    sequence: c.sequence,
    revision: c.revision,
    innings: c.innings,
    over: c.over,
    ball: c.ball,
    text: c.text, // stored as given
    occurredAt: typeof c.occurredAt === 'string' ? c.occurredAt : null,
  };
}

export function parsePushEvent(e) {
  if (!isObj(e)) throw new ValidationError(['body must be a JSON object']);
  const errors = [];

  if (!isStr(e.provider)) errors.push('provider must be a non-empty string');
  if (!isStr(e.deliveryId)) errors.push('deliveryId must be a non-empty string');
  if (!isStr(e.providerMatchId)) errors.push('providerMatchId must be a non-empty string');
  if (e.occurredAt !== undefined && (typeof e.occurredAt !== 'string' || Number.isNaN(Date.parse(e.occurredAt)))) {
    errors.push('occurredAt must be an ISO-8601 string when present');
  }
  // Either part may be absent (a status change may be snapshot-only; a
  // commentary correction may be commentary-only) but not both.
  if (e.snapshot === undefined && e.commentary === undefined) {
    errors.push('event must carry a snapshot, commentary, or both');
  }

  let snapshot = null;
  let commentary = null;
  try { if (e.snapshot !== undefined) snapshot = parseSnapshot(e.snapshot); } catch (x) { errors.push(...x.errors); }
  try { if (e.commentary !== undefined) commentary = parseCommentary(e.commentary); } catch (x) { errors.push(...x.errors); }

  if (errors.length) throw new ValidationError(errors);

  return {
    provider: e.provider,
    deliveryId: e.deliveryId,
    providerMatchId: e.providerMatchId,
    occurredAt: e.occurredAt ?? null,
    snapshot,
    commentary,
  };
}
