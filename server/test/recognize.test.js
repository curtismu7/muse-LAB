// PingOne Recognize in Mock (spec docs/specs/2026-12-04-recognize.md): the simulated face approval of a held call, the gateway's check of that
// approval, and the simulated face step in the sign-in (MEDIUM risk and agent consent). No camera, no SDK, no network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createApp } from '../src/index.js';
import { APPROVAL_MAX_AGE_S, approvalTransaction, checkApproval, simulatedFaceCheck } from '../src/recognize.js';
import { assessCaller } from '../src/protect.js';

async function boot(env = {}) {
  const server = createApp(env).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  return { base, close: () => new Promise((r) => server.close(r)) };
}
function visitor(base) {
  let cookie = null;
  const call = async (method, path, body) => {
    const res = await fetch(base + path, { method, headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
    const set = res.headers.get('set-cookie'); if (set) cookie = set.split(';')[0];
    const text = await res.text(); let json = null; try { json = JSON.parse(text); } catch { /* not JSON */ }
    return { status: res.status, json };
  };
  return { get: (p) => call('GET', p), post: (p, b) => call('POST', p, b ?? {}) };
}
// Signed in, with the agent's token (consent given with a face match), then an agent booking that passes both rules: held at the consent gate.
async function heldBooking(base, flightId = 'SH103') {
  const v = visitor(base);
  await v.post('/api/signin');
  const a = await v.post('/api/authorize', { client: 'muse' });
  assert.equal(a.json.status, 'consent_required');
  assert.equal((await v.post('/api/consent', { client: 'muse', approve: true, face: 'match' })).json.status, 'issued');
  const r = await v.post('/api/request', { tool: 'flights.book', args: { flightId }, via: 'muse' });
  assert.equal(r.json.outcome, 'held');
  return { v, r };
}

// ---- the approval and its check (pure) ----------------------------------------------------------------------------------
const hold = { tool: 'flights.book', args: { flightId: 'SH103', fare: 1, amount: 1 }, actor: 'agent' };
const NOW = Date.UTC(2026, 11, 4, 12);

test('the transaction is built from the hold: catalogue fare, flight, user, agent and hold id; arguments that try to lie are not read', () => {
  const t = approvalTransaction({ holdId: 'h1', hold, sub: 'finance', now: NOW });
  assert.deepEqual({ ...t, nonce: undefined }, { v: 1, purpose: 'approve_booking', challengeId: 'h1', tool: 'flights.book', flight_number: 'SH103', amount: 480, sub: 'finance', agent: t.agent, iat: NOW / 1000, nonce: undefined });
  assert.ok(t.agent, 'an agent hold names the agent');
  assert.match(t.nonce, /^[0-9a-f]{24}$/);
  assert.notEqual(approvalTransaction({ holdId: 'h1', hold, sub: 'finance', now: NOW }).nonce, t.nonce, 'a fresh nonce each time');
  assert.equal(approvalTransaction({ holdId: 'h2', hold: { tool: 'payments.send', args: { payee: 'Acme', amount: 800 }, actor: 'human' }, sub: 'finance' }).agent, null);
});

test('a face match signs the transaction; no match signs nothing', () => {
  const t = approvalTransaction({ holdId: 'h1', hold, sub: 'finance', now: NOW });
  assert.deepEqual(simulatedFaceCheck(t, { match: true }).signed, t);
  for (const match of [false, undefined, 'match', 1]) assert.equal(simulatedFaceCheck(t, { match }).signed, null, String(match));
});

test('the gateway check: every field must match the hold, fresh, and used once', () => {
  const t = approvalTransaction({ holdId: 'h1', hold, sub: 'finance', now: NOW });
  assert.equal(checkApproval(t, t, { now: NOW }).ok, true);
  for (const [field, value] of [['challengeId', 'h2'], ['amount', 100], ['flight_number', 'SH107'], ['sub', 'staff'], ['agent', 'other-agent'], ['tool', 'payments.send'], ['purpose', 'approve_call'], ['v', 2]]) {
    const r = checkApproval({ ...t, [field]: value }, t, { now: NOW });
    assert.deepEqual([r.ok, r.field], [false, field], field);
  }
  assert.equal(checkApproval({ ...t, nonce: 'other' }, t, { now: NOW }).field, 'nonce');
  assert.equal(checkApproval(t, t, { now: NOW + APPROVAL_MAX_AGE_S * 1000 }).ok, true, 'exactly the limit passes');
  assert.equal(checkApproval(t, t, { now: NOW + (APPROVAL_MAX_AGE_S + 1) * 1000 }).field, 'iat', 'older than the limit');
  assert.equal(checkApproval(t, t, { now: NOW - 60_000 }).field, 'iat', 'from the future');
  assert.equal(checkApproval(t, t, { now: NOW, used: new Set([t.nonce]) }).reason, 'the approval was already used');
  for (const bad of [null, undefined, 'jwt', 7]) assert.equal(checkApproval(bad, t).ok, false);
});

// ---- the app: approving a held booking ----------------------------------------------------------------------------------
test('Mock: a face match approves the held booking; the gateway checked it; the trace and the booking say how', async () => {
  const app = await boot();
  try {
    const { v, r } = await heldBooking(app.base);
    let s = (await v.get('/api/session')).json;
    assert.equal(s.booking.status, 'consent_pending');
    assert.deepEqual(s.booking.approval.transaction, r.json.approval.transaction);
    const ok = await v.post(`/api/approve/${r.json.id}`, { method: 'face', face: 'match' });
    assert.equal(ok.status, 200);
    assert.equal(ok.json.outcome, 'approved');
    assert.equal(ok.json.approvedBy, 'face');
    assert.match(ok.json.rules[0], /face check \(simulated PingOne Recognize\); the gateway checked the approval/);
    assert.equal(ok.json.trace.decisions[0].label, 'Face approval (PingOne Recognize, simulated)');
    s = (await v.get('/api/session')).json;
    assert.equal(s.booking.status, 'booked');
    assert.deepEqual(s.bookings.map((b) => b.fare), [480]);
    const recognize = s.booking.hops.find((h) => h.to === 'PingOne Recognize');
    assert.ok(recognize?.simulated, 'a simulated Recognize hop');
    assert.equal(recognize.raw.signed.amount, 480);
    assert.ok(s.booking.hops.find((h) => h.title === 'The gateway checks the approval'));
    assert.equal((await v.post(`/api/approve/${r.json.id}`, { method: 'face', face: 'match' })).status, 404, 'an approval is used once');
  } finally { await app.close(); }
});

test('Mock: no face match leaves the booking held and books nothing; a later match still approves it', async () => {
  const app = await boot();
  try {
    const { v, r } = await heldBooking(app.base);
    for (const face of ['no_match', undefined, 'MATCH']) {
      const no = await v.post(`/api/approve/${r.json.id}`, { method: 'face', face });
      assert.equal(no.status, 403, String(face));
      assert.equal(no.json.error, 'face_no_match');
    }
    const s = (await v.get('/api/session')).json;
    assert.deepEqual(s.bookings, []);
    assert.deepEqual(s.held, [r.json.id]);
    assert.equal((await v.post(`/api/approve/${r.json.id}`, { method: 'face', face: 'match' })).json.outcome, 'approved');
  } finally { await app.close(); }
});

test('Mock: the phone approval (simulated CIBA) still releases a hold, and says so', async () => {
  const app = await boot();
  try {
    const { v, r } = await heldBooking(app.base);
    const ok = await v.post(`/api/approve/${r.json.id}`);
    assert.equal(ok.json.approvedBy, 'ciba');
    assert.deepEqual(ok.json.rules, ['A person approved this call (simulated CIBA)']);
    const s = (await v.get('/api/session')).json;
    assert.equal(s.booking.approvedBy, 'ciba');
    assert.equal(s.booking.hops.at(-1).title, 'Sam approves on the phone');
  } finally { await app.close(); }
});

test('Mock: a held payment can be approved with a face check too; another visitor cannot approve it', async () => {
  const app = await boot();
  try {
    const v = visitor(app.base);
    await v.post('/api/signin');
    await v.post('/api/authorize', { client: 'browser' });
    const r = await v.post('/api/request', { tool: 'payments.send', args: { payee: 'Acme', amount: 800 }, via: 'browser' });
    assert.equal(r.json.outcome, 'held');
    assert.deepEqual([r.json.approval.transaction.payee, r.json.approval.transaction.amount, r.json.approval.transaction.purpose], ['Acme', 800, 'approve_call']);
    const other = visitor(app.base);
    await other.post('/api/signin');
    assert.equal((await other.post(`/api/approve/${r.json.id}`, { method: 'face', face: 'match' })).status, 404);
    assert.equal((await v.post(`/api/approve/${r.json.id}`, { method: 'face', face: 'match' })).json.outcome, 'approved');
  } finally { await app.close(); }
});

test('Mock: a person booking directly is not held, and the face approval makes no outbound call', async () => {
  const app = await boot();
  try {
    const v = visitor(app.base);
    await v.post('/api/signin');
    await v.post('/api/authorize', { client: 'browser' });
    assert.equal((await v.post('/api/request', { tool: 'flights.book', args: { flightId: 'SH103' }, via: 'browser' })).json.outcome, 'allowed');
    const { v: w, r } = await heldBooking(app.base);
    await w.post(`/api/approve/${r.json.id}`, { method: 'face', face: 'match' });
    assert.equal((await w.get('/api/netguard')).json.attempts, 0);
  } finally { await app.close(); }
});

// ---- review fixes (2026-12-04): each of these failed before its fix ---------------------------------------------------
test('Mock: a hold that waited longer than 300 s can still be approved with a face (the approval is issued when it starts)', async (t) => {
  const app = await boot();
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  try {
    const { v, r } = await heldBooking(app.base);
    t.mock.timers.tick(6 * 60 * 1000);
    const ok = await v.post(`/api/approve/${r.json.id}`, { method: 'face', face: 'match' });
    assert.equal(ok.status, 200, JSON.stringify(ok.json));
    assert.equal(ok.json.outcome, 'approved');
  } finally { t.mock.timers.reset(); await app.close(); }
});

test('Mock: an approved booking is booked on the tier and limit it was held under, not on what the page changed them to', async () => {
  const app = await boot();
  try {
    const { v, r } = await heldBooking(app.base);
    assert.equal((await v.post('/api/booking/tier', { member: 'premium', limit: 250 })).status, 200);
    await v.post(`/api/approve/${r.json.id}`, { method: 'face', face: 'match' });
    const s = (await v.get('/api/session')).json;
    assert.equal(s.booking.status, 'booked');
    assert.equal(s.booking.facts.agentSpendLimit, 500, 'the limit the hold was judged with');
    assert.equal(s.booking.facts.memberTier, 'Premier Silver', 'the tier the hold was judged with');
    assert.equal(s.booking.attributes.AgentSpendLimit, 500);
    assert.match(s.booking.hops[1].summary, /agent spend limit \$500/);
  } finally { await app.close(); }
});

test('Mock: nobody signed in cannot approve (either way); signing back in can', async () => {
  const app = await boot();
  try {
    const { v, r } = await heldBooking(app.base);
    await v.post('/api/signout');
    assert.equal((await v.post(`/api/approve/${r.json.id}`, { method: 'face', face: 'match' })).status, 401);
    assert.equal((await v.post(`/api/approve/${r.json.id}`)).status, 401);
    await v.post('/api/signin');
    assert.equal((await v.post(`/api/approve/${r.json.id}`, { method: 'face', face: 'match' })).json.outcome, 'approved');
  } finally { await app.close(); }
});

test('Mock: the gateway checks the approval against who is signed in now: another user is refused on the sub field, by face or by phone', async () => {
  const app = await boot({ IDP: 'mock', ALLOW_MOCK_SIGNIN: '1' });
  try {
    const v = visitor(app.base);
    await v.post('/api/signin', { persona: 'finance' });
    await v.post('/api/authorize', { client: 'browser' });
    const r = await v.post('/api/request', { tool: 'payments.send', args: { payee: 'Acme', amount: 800 }, via: 'browser' });
    assert.equal(r.json.outcome, 'held');
    await v.post('/api/signout');
    await v.post('/api/signin', { persona: 'staff' });
    const face = await v.post(`/api/approve/${r.json.id}`, { method: 'face', face: 'match' });
    assert.deepEqual([face.status, face.json.error, face.json.field], [403, 'approval_rejected', 'sub']);
    const phone = await v.post(`/api/approve/${r.json.id}`);
    assert.deepEqual([phone.status, phone.json.field], [403, 'sub']);
    assert.deepEqual((await v.get('/api/session')).json.held, [r.json.id], 'still held');
  } finally { await app.close(); }
});

test('/api/protect-risk is refused with live Protect, where the picker has no effect', async () => {
  const app = await boot({ PROTECT_MODE: 'live', PROTECT_FLOW_URL: 'https://flow.example/start', PROTECT_API_KEY: 'k', PROTECT_RISK_POLICY_ID: 'policy-1' });
  try {
    const v = visitor(app.base);
    assert.equal((await v.get('/api/session')).json.protectMode, 'live');
    assert.equal((await v.post('/api/protect-risk', { risk: 'HIGH' })).status, 409);
    assert.equal((await v.get('/api/session')).json.mockRisk, 'LOW');
  } finally { await app.close(); }
});

// ---- the sign-in: Protect risk and the face step ------------------------------------------------------------------------
test('Mock Protect: LOW as before, MEDIUM asks for a face check, HIGH blocks; anything else is LOW', () => {
  assert.equal(assessCaller('browser').face, undefined);
  assert.equal(assessCaller('browser', 'MEDIUM').face, true);
  assert.equal(assessCaller('muse', 'MEDIUM').face, true);
  assert.equal(assessCaller('browser', 'HIGH').deny, true);
  assert.equal(assessCaller('muse', 'HIGH').deny, true);
  for (const bad of ['medium', '', null, 'CRITICAL']) assert.deepEqual(assessCaller('browser', bad), assessCaller('browser'), String(bad));
});

test('Mock sign-in: consent for the agent needs a face match; no match issues no token', async () => {
  const app = await boot();
  try {
    const v = visitor(app.base);
    await v.post('/api/signin');
    await v.post('/api/authorize', { client: 'muse' });
    const no = await v.post('/api/consent', { client: 'muse', approve: true, face: 'no_match' });
    assert.equal(no.status, 403);
    assert.match(no.json.steps[0], /did not match/);
    assert.equal((await v.post('/api/request', { tool: 'calendar.read', args: {}, via: 'muse' })).status, 401, 'no token');
    await v.post('/api/authorize', { client: 'muse' });
    const yes = await v.post('/api/consent', { client: 'muse', approve: true, face: 'match' });
    assert.deepEqual(yes.json.steps, ['Sam consented with a face check (simulated PingOne Recognize)', 'PingOne issues the token to Personal Agent']);
  } finally { await app.close(); }
});

test('Mock sign-in: MEDIUM risk asks Sam for a face check instead of blocking; HIGH blocks; the risk is reset with the session', async () => {
  const app = await boot();
  try {
    const v = visitor(app.base);
    await v.post('/api/signin');
    assert.equal((await v.get('/api/session')).json.mockRisk, 'LOW');
    assert.equal((await v.post('/api/protect-risk', { risk: 'MEDIUM' })).json.mockRisk, 'MEDIUM');
    const a = await v.post('/api/authorize', { client: 'browser' });
    assert.equal(a.json.status, 'face_required');
    assert.match(a.json.prompt, /MEDIUM risk/);
    assert.equal((await v.post('/api/consent', { client: 'browser', approve: true, face: 'no_match' })).status, 403);
    await v.post('/api/authorize', { client: 'browser' });
    const ok = await v.post('/api/consent', { client: 'browser', approve: true, face: 'match' });
    assert.deepEqual([ok.json.status, ok.json.actor], ['issued', 'human']);
    assert.equal((await v.post('/api/request', { tool: 'calendar.read', args: {}, via: 'browser' })).json.outcome, 'allowed');
    // HIGH: a new authorization is blocked; setting the risk dropped the earlier token
    await v.post('/api/protect-risk', { risk: 'HIGH' });
    assert.equal((await v.post('/api/request', { tool: 'calendar.read', args: {}, via: 'browser' })).status, 401, 'tokens are dropped when the risk changes');
    const high = await v.post('/api/authorize', { client: 'browser' });
    assert.equal(high.status, 403);
    assert.match(high.json.steps.join(' '), /HIGH \(simulated\)/);
    await v.post('/api/reset');
    assert.equal((await v.get('/api/session')).json.mockRisk, 'LOW');
  } finally { await app.close(); }
});

test('/api/protect-risk: only LOW, MEDIUM or HIGH', async () => {
  const app = await boot();
  try {
    const v = visitor(app.base);
    for (const risk of ['low', 'CRITICAL', '', null, 3]) assert.equal((await v.post('/api/protect-risk', { risk })).status, 400, String(risk));
    assert.equal((await v.get('/api/session')).json.mockRisk, 'LOW');
  } finally { await app.close(); }
});
