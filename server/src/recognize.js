// PingOne Recognize, Mock: a simulated face check that approves one held call (spec docs/specs/2026-12-04-recognize.md).
// No camera, no SDK, no network. The transaction is built on the server from the hold, never from a request. A face match
// "signs" it, and the Mock gateway checks the signed copy against the hold with the same rules the real gateway will use:
// every field equal, not older than APPROVAL_MAX_AGE_S, and each nonce used once.
import { randomBytes } from 'node:crypto';
import { MOCK_AGENT_CLIENT, fareFor, flightId } from './fares.js';

export const APPROVAL_MAX_AGE_S = 300;
export const RECOGNIZE_SOURCE = 'PingOne Recognize (simulated)';
const FIELDS = ['v', 'purpose', 'challengeId', 'tool', 'flight_number', 'amount', 'payee', 'sub', 'agent'];

// What the face check approves for a held call. Only the details that matter for that tool.
export function approvalTransaction({ holdId, hold, sub, now = Date.now() }) {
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
    iat: Math.floor(now / 1000),
    nonce: randomBytes(12).toString('hex'),
  };
}

// The simulated face check. A match returns the transaction it signed; no match returns nothing to present.
export function simulatedFaceCheck(transaction, { match }) {
  return match === true ? { simulated: true, match: true, signed: { ...transaction } } : { simulated: true, match: false, signed: null };
}

// The gateway's check of a presented approval against the hold it claims to approve. Never throws.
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
