// Privilege-shaped gateway: Personal Agent check first, then the coarse tool check, then the fine business rule.
// The most restrictive answer wins: blocked beats held for approval, which beats allowed.
import { TOOLS } from './tools.js';
import { runDetectionFlow } from './detect.js';
import { assessCaller } from './protect.js';
import { evaluateBooking, fareFor, flightId, mockMember } from './fares.js';

export const PAYMENT_APPROVAL_LIMIT = 500;
export const EXPORT_ROW_CAP = 100;
export const DRAFT_BODY_CAP = 2000;

export function coarseCheck(persona, tool) {
  const allowed = TOOLS[tool].personas.includes(persona);
  return {
    result: allowed ? 'allow' : 'deny',
    rule: `${TOOLS[tool].label} is open to: ${TOOLS[tool].personas.join(', ')}`,
  };
}

export function fineCheck(tool, args = {}, ctx = {}) {
  if (tool === 'payments.send') {
    const amount = Number(args.amount);
    const payee = String(args.payee ?? '').trim();
    if (!Number.isFinite(amount) || amount <= 0) return { result: 'deny', rule: 'Amount must be a positive number' };
    if (!payee || payee.length > 80) return { result: 'deny', rule: 'Payee is required (80 characters or fewer)' };
    if (amount > PAYMENT_APPROVAL_LIMIT) {
      return { result: 'step_up', rule: `Payments over ${PAYMENT_APPROVAL_LIMIT} need a person to approve` };
    }
    return { result: 'allow', rule: `Payments up to ${PAYMENT_APPROVAL_LIMIT} go straight through` };
  }
  if (tool === 'flights.book') {
    // The fare is the catalogue's, looked up by flight. args.fare, args.amount, args.quoted, args.tier and args.limit are never read (the limit is ctx.limit, the Mock user's own setting):
    // a caller cannot lower the price that is judged, claim a tier, or raise its own limit. Who is calling and which member record
    // applies come from the session (ctx). The Mock member record stands in for the PingOne user (attribute airlineMemberTier), which in Real
    // PingOne Authorize reads itself; the gateway does not send a tier.
    const fare = fareFor(args.flightId);
    if (fare === null) return { result: 'deny', rule: `Unknown flight "${flightId(args.flightId).slice(0, 12)}": no fare in the catalogue` };
    // Mock stands in for two Authorize rules. Both are evaluated and every failure is reported. Over is a deny, never a step-up; exactly the limit passes.
    // The only step-up is the consent gate below, after both rules pass.
    const ev = evaluateBooking({ fare, actor: ctx.actor === 'human' ? 'human' : 'agent', member: mockMember(ctx.member, ctx.limit) });
    if (ev.failed.length) return { result: 'deny', rules: ev.failed, rule: ev.failed.map((r) => `Authorize rule (simulated) "${r.name}": ${r.message}`).join(' | ') };
    const passed = `Both booking rules pass (fare $${fare}, agent limit $${ev.limit}, member tier ${ev.tier})`;
    // As in Real, the consent gate then holds an agent's booking for a person (Real answers HTTP 428). A person booking directly is not held.
    if (ctx.actor !== 'human') return { result: 'step_up', consent: true, rule: `${passed}. The consent gate holds an agent's booking until Sam approves it (simulated HTTP 428)` };
    return { result: 'allow', rule: passed };
  }
  if (tool === 'records.export') {
    const rows = Number(args.rows);
    if (!Number.isFinite(rows) || rows < 1) return { result: 'deny', rule: 'Rows must be at least 1' };
    if (rows > EXPORT_ROW_CAP) return { result: 'deny', rule: `Exports are capped at ${EXPORT_ROW_CAP} rows` };
    return { result: 'allow', rule: `Exports up to ${EXPORT_ROW_CAP} rows are allowed` };
  }
  if (tool === 'mail.draft') {
    const length = String(args.body ?? '').length;
    if (length > DRAFT_BODY_CAP) return { result: 'deny', rule: `Drafts are capped at ${DRAFT_BODY_CAP} characters` };
  }
  return { result: 'allow', rule: 'No business rule applies to this call' };
}

// Records the call on the workspace (for the burst check) and returns the decision. It does not run the tool.
// Protect and consent happen earlier, when the caller is authorized (see /api/authorize). The verdict rides in on the token.
export function decide(ws, { tool, args = {}, now = Date.now(), via = 'muse', protect = assessCaller(via) }) {
  // Booking calls sit outside the velocity (burst) check: they neither count toward it nor are held by it, so the ten booking rows
  // run in any order, even right after the burst demo. The instruction check still applies to them.
  const countsForBurst = tool !== 'flights.book';
  const detect = runDetectionFlow({ ws: countsForBurst ? ws : { calls: [] }, args, now });
  if (countsForBurst) {
    ws.calls.push(now);
    if (ws.calls.length > 50) ws.calls.splice(0, ws.calls.length - 50);
  }

  const coarse = coarseCheck(ws.user, tool);
  const fine = coarse.result === 'allow' ? fineCheck(tool, args, { actor: protect.actor, member: ws.member, limit: ws.agentLimit }) : null;

  let outcome = 'allowed';
  if (protect.deny || detect.verdict === 'block' || coarse.result === 'deny' || fine?.result === 'deny') outcome = 'blocked';
  else if (detect.verdict === 'step_up' || fine?.result === 'step_up') outcome = 'held';

  return { outcome, protect, detect, coarse, fine };
}
