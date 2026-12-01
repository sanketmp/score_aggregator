import http from 'node:http';
import crypto from 'node:crypto';
import { ValidationError } from './validate.js';
import { UnknownProviderError, UnknownProviderMatchError } from './store.js';

const MAX_BODY_BYTES = 1_000_000;

class HttpError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

/**ΩΩ
 * Split a path into decoded segments, or return null if the client sent an
 * invalid percent-escape. decodeURIComponent throws URIError on input like
 * "/matches/%", which is a CLIENT error: letting it reach the generic handler
 * would report a 500 and tell a push provider to retry a request that can
 * never succeed.
 */
function decodeSegments(pathname) {
  const raw = pathname.split('/').filter(Boolean);
  try {
    return raw.map(decodeURIComponent);
  } catch {
    return null;
  }
}

// After refusing an over-sized body, keep reading (and discarding) the rest of
// the upload for a bounded time before the socket closes. See lingerAndDiscard.
const LINGER_MS = 2_000;
const LINGER_MAX_BYTES = 8 * MAX_BODY_BYTES;

/**
 * "Lingering close" (RFC 9112 §9.6). When we answer 413 the client is usually
 * still uploading. If we close a socket that has unread data arriving, the
 * kernel sends a TCP reset, and a reset can discard the 413 we already wrote
 * before the client reads it — the provider then sees a transport error, which
 * its retry policy treats as retryable, instead of the permanent 4xx it is.
 *
 * So: keep draining the upload and throwing it away while the 413 flushes. If
 * the client finishes its upload, the connection is intact and reusable. The
 * drain is bounded in time and bytes so a client cannot hold the connection
 * open by streaming forever; past either bound the socket is destroyed.
 */
function lingerAndDiscard(req) {
  const sock = req.socket;
  let discarded = 0;
  const timer = setTimeout(() => sock.destroy(), LINGER_MS);
  timer.unref();
  const stop = () => clearTimeout(timer);
  sock.once('close', stop);
  req.once('end', stop); // upload finished: the connection may be reused, leave it alone
  req.on('data', (c) => {
    discarded += c.length;
    if (discarded > LINGER_MAX_BYTES) sock.destroy();
  });
  req.resume();
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    // Reject on the declared length before reading a byte, so an over-sized
    // request is refused while the client is still at the start of its upload.
    const declared = Number.parseInt(req.headers['content-length'] ?? '', 10);
    if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
      lingerAndDiscard(req);
      reject(new HttpError(413, 'payload_too_large', `request body exceeds ${MAX_BODY_BYTES} bytes`));
      return;
    }

    let size = 0;
    let overflowed = false;
    const chunks = [];

    req.on('data', (c) => {
      if (overflowed) return;
      size += c.length;
      if (size > MAX_BODY_BYTES) {
        overflowed = true;
        chunks.length = 0; // nothing we have buffered will ever be used
        lingerAndDiscard(req);
        reject(new HttpError(413, 'payload_too_large', `request body exceeds ${MAX_BODY_BYTES} bytes`));
        return;
      }
      chunks.push(c);
    });

    req.on('end', () => {
      if (overflowed) return;
      if (chunks.length === 0) return reject(new HttpError(400, 'empty_body', 'request body is empty'));
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(new HttpError(400, 'invalid_json', 'request body is not valid JSON'));
      }
    });

    req.on('error', reject);
    req.on('aborted', () => reject(new HttpError(400, 'client_aborted', 'client aborted the request')));
  });
}

/**
 * CACHING. The only caching in the system is HTTP revalidation: GET responses
 * carry a weak ETag over the serialised body, and `Cache-Control: no-cache`
 * tells clients to always revalidate. An unchanged score therefore costs a 304
 * with no body instead of a full payload — which matters because live-score
 * clients poll hard and the score is unchanged most of the time.
 *
 * There is deliberately no in-process or shared response cache; DESIGN.md
 * explains what would be added under real read load and why it is not here.
 */
/**
 * RFC 9110 If-None-Match: the header is a LIST of entity-tags, or `*`. Both
 * browsers and intermediary caches send those forms, so an exact string
 * comparison against a single tag silently disables the 304 path for them.
 * Comparison is weak (the `W/` prefix is ignored), which is correct for GET.
 */
function ifNoneMatchSatisfied(headerValue, etag) {
  if (!headerValue) return false;
  const bare = (t) => t.trim().replace(/^W\//, '');
  const tags = headerValue.split(',').map((t) => t.trim());
  if (tags.includes('*')) return true;
  return tags.some((t) => bare(t) === bare(etag));
}

function send(res, status, body, req) {
  const text = JSON.stringify(body);
  const headers = { 'content-type': 'application/json; charset=utf-8' };

  if (req?.method === 'GET' && status === 200) {
    const etag = `W/"${crypto.createHash('sha1').update(text).digest('base64url')}"`;
    headers.etag = etag;
    headers['cache-control'] = 'no-cache';
    if (ifNoneMatchSatisfied(req.headers['if-none-match'], etag)) {
      res.writeHead(304, headers);
      res.end();
      return;
    }
  }

  // No `Connection: close` on a 413, deliberately: Node destroys a socket the
  // moment a close-marked response flushes, read side included, which brings
  // back exactly the TCP reset lingerAndDiscard exists to avoid. The upload is
  // being drained instead, so the connection stays well-framed and reusable;
  // the drain's own time/byte bounds close it if the client never stops.
  headers['content-length'] = Buffer.byteLength(text);
  res.writeHead(status, headers);
  res.end(text);
}

/**
 * The aggregator's HTTP surface: one webhook ingest route and the client reads.
 *
 * @param {import('./store.js').Store} store
 */
export function createApp(store, { log = () => {} } = {}) {
  const requireMatch = (id) => {
    if (!store.matchExists(id)) throw new HttpError(404, 'unknown_match', `no such match: ${id}`);
    return id;
  };

  async function route(req, res) {
    const url = new URL(req.url, 'http://localhost');
    const parts = decodeSegments(url.pathname);
    if (parts === null) throw new HttpError(400, 'invalid_path', 'request path contains an invalid percent-escape');

    if (req.method === 'GET' && url.pathname === '/health') {
      return send(res, 200, { ok: true, matches: store.listMatches().length }, req);
    }

    // ---------------------------------------------------- push ingestion --
    // POST /webhooks/:provider
    //
    // Response contract (documented in README + DESIGN.md):
    //   200 -> the transaction COMMITTED. The body says what the event did:
    //          result "processed" or "duplicate"; snapshot "applied"/"stale";
    //          commentary "applied"/"ignored". Do not retry.
    //   400 / 404 -> permanent. The payload is malformed or the match is not
    //          mapped. Retrying will fail identically; do not retry.
    //   5xx / no response -> unknown. The provider MUST retry with the SAME
    //          deliveryId; the ledger makes the retry safe.
    if (req.method === 'POST' && parts[0] === 'webhooks' && parts.length === 2) {
      const body = await readJsonBody(req);
      if (body?.provider !== parts[1]) {
        throw new HttpError(400, 'provider_mismatch', `body.provider must equal "${parts[1]}"`);
      }
      const out = store.applyPush(body);
      log(`push ${body.provider}/${body.deliveryId} -> ${out.result} snapshot=${out.snapshot} commentary=${out.commentary}`);
      return send(res, 200, out, req);
    }

    // -------------------------------------------------------- client reads --
    if (req.method === 'GET' && parts[0] === 'matches') {
      if (parts.length === 1) {
        return send(res, 200, { matches: store.listMatches() }, req);
      }
      const id = requireMatch(parts[1]);

      if (parts.length === 2) return send(res, 200, store.getMatch(id), req);

      if (parts.length === 3) {
        if (parts[2] === 'score') return send(res, 200, store.getScore(id), req);
        if (parts[2] === 'commentary') {
          const limitRaw = url.searchParams.get('limit');
          let limit;
          if (limitRaw !== null) {
            // Strict digits only. Number.parseInt happily reads a numeric
            // PREFIX, so "1e3" would silently become 1 and "3abc" become 3 —
            // the client would get a 200 and the wrong number of balls.
            if (!/^\d+$/.test(limitRaw)) {
              throw new HttpError(400, 'invalid_limit', 'limit must be a positive integer');
            }
            limit = Number.parseInt(limitRaw, 10);
            if (!Number.isSafeInteger(limit) || limit <= 0) {
              throw new HttpError(400, 'invalid_limit', 'limit must be a positive integer');
            }
          }
          return send(res, 200, store.getCommentary(id, { limit }), req);
        }
        // Diagnostic, not part of the client contract. See DESIGN.md.
        if (parts[2] === 'providers') return send(res, 200, store.getProviderDetail(id), req);
      }
    }

    throw new HttpError(404, 'not_found', `no route for ${req.method} ${url.pathname}`);
  }

  return http.createServer((req, res) => {
    route(req, res).catch((e) => {
      if (res.headersSent) return;
      if (e instanceof HttpError) {
        return send(res, e.status, { error: e.code, message: e.message });
      }
      if (e instanceof ValidationError) {
        return send(res, 400, { error: 'invalid_payload', message: e.message, details: e.errors });
      }
      if (e instanceof UnknownProviderError || e instanceof UnknownProviderMatchError) {
        return send(res, 404, { error: 'unknown_provider_match', message: e.message });
      }
      log('unhandled error:', e);
      // Unknown failure: tell the provider it is safe to retry (the ledger
      // guarantees the retry is idempotent).
      return send(res, 500, { error: 'internal_error', message: 'internal error; retry with the same deliveryId' });
    });
  });
}
