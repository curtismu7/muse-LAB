// PingOne Recognize, Mock: a simulated face check that approves one held call (spec docs/specs/2026-12-04-recognize.md).
// No camera, no SDK, no network. The transaction is built on the server from the hold when the approval starts, never from a request.
// A face match "signs" it, and the Mock gateway checks the signed copy against the current call (the hold id in the path, the user signed
// in now, the hold's tool and arguments) with the same rules the real gateway will use: every field equal, not older than
// APPROVAL_MAX_AGE_S, and each nonce used once.
import { randomBytes } from 'node:crypto';
import { MOCK_AGENT_CLIENT, fareFor, flightId } from './fares.js';

export const APPROVAL_MAX_AGE_S = 300;
export const RECOGNIZE_SOURCE = 'PingOne Recognize (simulated)';
const FIELDS = ['v', 'purpose', 'challengeId', 'tool', 'flight_number', 'amount', 'payee', 'sub', 'agent'];

// The fields an approval of this call must carry: from the hold's tool and arguments, the hold id in the request path, and the user `sub`.
// The gateway builds this from the CURRENT request and session (sub = who is signed in now), then compares the signed approval with it.
export function approvalFields({ holdId, hold, sub }) {
  const args = hold.args ?? {};
  const details = hold.tool === 'flights.book' ? { flight_number: flightId(args.flightId), amount: fareFor(args.flightId) }
    : hold.tool === 'payments.send' ? { payee: String(args.payee ?? '').slice(0, 80), amount: Number(args.amount) }
      : {};
  return {
    v: 1,
    purpose: hold.tool === 'flights.book' ? 'approve_booking' : 'approve_call',
    challengeId: holdId,
    tool: hold.tool,
    ...details,
    sub,
    agent: hold.actor === 'agent' ? MOCK_AGENT_CLIENT : null,
  };
}

// What the face check is asked to sign, issued when the approval STARTS (not when the call was held): the fields for the user the call was
// held for, a fresh issue time and a fresh nonce. A hold can wait any length of time; each approval attempt has its own 300 s window.
export function approvalTransaction({ holdId, hold, sub, now = Date.now() }) {
  return { ...approvalFields({ holdId, hold, sub }), iat: Math.floor(now / 1000), nonce: randomBytes(12).toString('hex') };
}

// The simulated face check. A match returns the transaction it signed; no match returns nothing to present.
export function simulatedFaceCheck(transaction, { match }) {
  return match === true ? { simulated: true, match: true, signed: { ...transaction } } : { simulated: true, match: false, signed: null };
}

// The gateway's check of a presented approval. `expected` is approvalFields() for the current request and session plus the nonce the gateway
// issued for this attempt; `signed` is what the face check signed. Never throws.
export function checkApproval(signed, expected, { now = Date.now(), used = new Set() } = {}) {
  if (!signed || typeof signed !== 'object') return { ok: false, field: 'approval', reason: 'no approval was presented' };
  for (const f of FIELDS) {
    if (signed[f] !== expected[f]) return { ok: false, field: f, reason: `the approval's ${f} does not match this call` };
  }
  const age = Math.floor(now / 1000) - signed.iat;
  if (!Number.isFinite(age) || age < 0 || age > APPROVAL_MAX_AGE_S) return { ok: false, field: 'iat', reason: `the approval is older than ${APPROVAL_MAX_AGE_S} seconds` };
  if (typeof signed.nonce !== 'string' || signed.nonce !== expected.nonce) return { ok: false, field: 'nonce', reason: 'the approval was made for another request' };
  if (used.has(signed.nonce)) return { ok: false, field: 'nonce', reason: 'the approval was already used' };
  return { ok: true, field: null, reason: 'bound to this call, this user and this agent; fresh; not used before' };
}

// ---- Real: the face check page (web/public/face-check.html) --------------------------------------------------------------
// Off unless MUSE_RECOGNIZE=1 with a customer name and an https/wss service URL on *.keyless.technology (both from the Recognize dashboard's Access
// Control tab; neither is a secret: the browser SDK needs them). Muse holds no Recognize API key. Bad values = off.
export const RECOGNIZE_CUSTOMER_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
export function recognizeWebConfig(env = {}) {
  if (env.MUSE_RECOGNIZE !== '1') return null;
  const customer = String(env.MUSE_RECOGNIZE_CUSTOMER ?? '').trim();
  if (!RECOGNIZE_CUSTOMER_RE.test(customer)) return null;
  let u;
  try { u = new URL(String(env.MUSE_RECOGNIZE_SERVICE_URL ?? '').trim()); } catch { return null; }
  if (!['https:', 'wss:'].includes(u.protocol) || u.username || u.password || u.search || u.hash || (u.pathname && u.pathname !== '/')) return null;
  // The face check page's CSP lets the SDK reach *.keyless.technology only; any other host would be refused there.
  if (!/^[a-z0-9-]+(\.[a-z0-9-]+)*\.keyless\.technology$/.test(u.hostname)) return null;
  return { customer, serviceUrl: `${u.protocol}//${u.host}` };
}

// Real: a booking the real gateway held (HTTP 428). Muse keeps one such hold per workspace, built from the call it sent and the gateway's answer,
// never from a request. `realApprovalFields` is what the dialog shows; `realApprovalTransaction` is what PingOne Recognize is asked to sign (the
// SDK's transaction-data, returned in the JWT's `td` claim), with a fresh time and nonce on every call (each Start). The gateway's check of the
// signed result (spec criteria 6-11) is not built, so a match leaves the booking held.
export function realApprovalFields(hold) {
  return { v: 1, purpose: 'approve_booking', challengeId: hold.challengeId, tool: hold.tool, flight_number: hold.args.flight_number, amount: hold.args.amount, sub: hold.sub, agent: hold.agent };
}
export function realApprovalTransaction(hold, now = Date.now()) {
  return { ...realApprovalFields(hold), iat: Math.floor(now / 1000), nonce: randomBytes(12).toString('hex') };
}
