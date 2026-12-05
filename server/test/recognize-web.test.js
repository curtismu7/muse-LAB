// The Real face check page's settings: GET /api/recognize/config (web/public/face-check.html). Stub PingOne and gateway only;
// no Recognize call is made by the server at all (the browser SDK talks to Recognize).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createApp } from '../src/index.js';
import { recognizeWebConfig } from '../src/recognize.js';

const GW = 'https://gw.example/pft/mcp';
const P1 = 'https://auth.pingone.com/env1/as';
const json = (status, body, headers = {}) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
const jwt = (c) => `h.${Buffer.from(JSON.stringify(c)).toString('base64url')}.s`;
const AGENT_TOKEN = jwt({ iss: 'https://auth.pingone.com/env1', aud: 'client1', sub: 'p1-user-sam', exp: 9999999999 });
const RECOGNIZE = { MUSE_RECOGNIZE: '1', MUSE_RECOGNIZE_CUSTOMER: 'Example-Co', MUSE_RECOGNIZE_SERVICE_URL: 'https://authentication-service.eu.keyless.technology' };

async function boot(env = {}, opts) {
  const server = createApp(env, opts).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  return { base, close: () => new Promise((r) => server.close(r)) };
}
function visitor(base) {
  let cookie = null;
  const call = async (method, path, body) => {
    const res = await fetch(base + path, { method, headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
    const set = res.headers.get('set-cookie'); if (set) cookie = set.split(';')[0];
    const text = await res.text(); let j = null; try { j = JSON.parse(text); } catch { /* not JSON */ }
    return { status: res.status, json: j, headers: res.headers };
  };
  return { get: (p) => call('GET', p), post: (p, b) => call('POST', p, b ?? {}) };
}
async function liveBoot(extraEnv, callReply = null, { token = AGENT_TOKEN } = {}) {
  const routes = {
    [GW]: (init) => {
      if (!init.headers.authorization) return json(401, {}, { 'www-authenticate': 'Bearer resource_metadata="https://gw.example/.well-known/oauth-protected-resource/pft/mcp"' });
      if (callReply && JSON.parse(init.body).method === 'tools/call') return callReply(init);
      return json(200, { result: { tools: [{ name: 'book_airline_flight' }] } }, { 'mcp-session-id': 's1' });
    },
    'https://gw.example/.well-known/oauth-protected-resource/pft/mcp': () => json(200, { authorization_servers: ['https://gw.example/pft'] }),
    'https://gw.example/.well-known/oauth-authorization-server/pft': () => json(200, { issuer: 'https://gw.example/pft', authorization_endpoint: 'https://gw.example/pft/authorize', token_endpoint: 'https://gw.example/pft/token', scopes_supported: ['openid'], code_challenge_methods_supported: ['S256'] }),
    [`${P1}/token`]: () => json(200, { access_token: token }),
  };
  const seen = [];
  const fetchImpl = async (url, init) => { seen.push(String(url)); const r = routes[String(url)]; if (!r) throw new Error(`unexpected ${url}`); return r(init); };
  const app = await boot({ ALLOW_LIVE: '1', MUSE_LIVE_GATEWAY_URL: GW, MUSE_P1_ENV_ID: 'env1', MUSE_P1_CLIENT_ID: 'client1', MUSE_LIVE_PER_VISITOR_PER_MIN: '500', MUSE_LIVE_GLOBAL_PER_MIN: '500', ...extraEnv }, { fetchImpl });
  const v = visitor(app.base);
  await v.post('/api/gateway-mode', { mode: 'live' });
  await v.post('/api/discover');
  await v.post('/api/live/register');
  const signIn = async () => { const pf = (await v.post('/api/live/signin', { piflow: true })).json.piflow; return v.post('/api/live/signin/complete', { state: pf.state, code: 'c' }); };
  return { app, v, signIn, seen };
}

test('recognizeWebConfig: off unless MUSE_RECOGNIZE=1 with a plain customer name and an https/wss origin', () => {
  assert.deepEqual(recognizeWebConfig(RECOGNIZE), { customer: 'Example-Co', serviceUrl: 'https://authentication-service.eu.keyless.technology' });
  assert.deepEqual(recognizeWebConfig({ ...RECOGNIZE, MUSE_RECOGNIZE_SERVICE_URL: 'wss://a.keyless.technology/' }), { customer: 'Example-Co', serviceUrl: 'wss://a.keyless.technology' });
  for (const bad of [
    {}, { ...RECOGNIZE, MUSE_RECOGNIZE: 'true' }, { ...RECOGNIZE, MUSE_RECOGNIZE_CUSTOMER: '' }, { ...RECOGNIZE, MUSE_RECOGNIZE_CUSTOMER: 'a b' },
    { ...RECOGNIZE, MUSE_RECOGNIZE_CUSTOMER: '<x>' }, { ...RECOGNIZE, MUSE_RECOGNIZE_SERVICE_URL: 'http://a.keyless.technology' },
    { ...RECOGNIZE, MUSE_RECOGNIZE_SERVICE_URL: 'https://u:p@a.keyless.technology' }, { ...RECOGNIZE, MUSE_RECOGNIZE_SERVICE_URL: 'https://a.keyless.technology/x' },
    { ...RECOGNIZE, MUSE_RECOGNIZE_SERVICE_URL: 'https://a.keyless.technology/?k=v' }, { ...RECOGNIZE, MUSE_RECOGNIZE_SERVICE_URL: 'not a url' },
    // Review 6: only a Recognize host, which is all the page CSP lets the SDK reach.
    { ...RECOGNIZE, MUSE_RECOGNIZE_SERVICE_URL: 'https://authentication-service.example.test' }, { ...RECOGNIZE, MUSE_RECOGNIZE_SERVICE_URL: 'https://keyless.technology.evil.example' },
    { ...RECOGNIZE, MUSE_RECOGNIZE_SERVICE_URL: 'https://evilkeyless.technology' },
  ]) assert.equal(recognizeWebConfig(bad), null, JSON.stringify(bad));
});

test('Mock: the face check page is off, even when Recognize is configured', async () => {
  const app = await boot(RECOGNIZE);
  try {
    const r = await visitor(app.base).get('/api/recognize/config');
    assert.equal(r.status, 200);
    assert.deepEqual(r.json, { enabled: false, reason: 'mock' });
    assert.equal(r.headers.get('cache-control'), 'no-store');
    const ng = await visitor(app.base).get('/api/netguard');
    assert.equal(ng.json.attempts ?? ng.json.blocked ?? 0, 0, 'Mock makes no outbound call');
  } finally { await app.close(); }
});

test('Real without Recognize settings: not configured', async () => {
  const t = await liveBoot({});
  try { assert.deepEqual((await t.v.get('/api/recognize/config')).json, { enabled: false, reason: 'not_configured' }); } finally { await t.app.close(); }
});

test('Real with settings: the customer, the service origin and the signed-in user id from the session; nothing else', async () => {
  const t = await liveBoot(RECOGNIZE);
  try {
    assert.deepEqual((await t.v.get('/api/recognize/config')).json, { enabled: true, customer: 'Example-Co', serviceUrl: 'https://authentication-service.eu.keyless.technology', username: null }, 'not signed in: no username');
    assert.equal((await t.signIn()).status, 200);
    const r = await t.v.get('/api/recognize/config?username=someone-else');
    assert.deepEqual(r.json, { enabled: true, customer: 'Example-Co', serviceUrl: 'https://authentication-service.eu.keyless.technology', username: 'p1-user-sam' }, 'the id comes from the session, never the request');
    assert.ok(!JSON.stringify(r.json).includes(AGENT_TOKEN), 'no token');
    assert.ok(!t.seen.some((u) => /keyless|recognize/.test(u)), 'the server never calls Recognize');
  } finally { await t.app.close(); }
});

test('Review 1: the lab switched to Mock, then Reset: the page stays off (realNow, not the workspace mode alone)', async () => {
  const t = await liveBoot(RECOGNIZE);
  try {
    assert.equal((await t.signIn()).status, 200);
    assert.equal((await t.v.get('/api/recognize/config')).json.enabled, true);
    assert.equal((await t.v.post('/api/mode', { source: 'mock' })).status, 200);
    await t.v.post('/api/reset');
    assert.deepEqual((await t.v.get('/api/recognize/config')).json, { enabled: false, reason: 'mock' });
    await t.v.post('/api/gateway-mode', { mode: 'live' });
    assert.deepEqual((await t.v.get('/api/recognize/config')).json, { enabled: false, reason: 'mock' }, 'the workspace alone cannot turn it on while the lab is in Mock');
  } finally { await t.app.close(); }
});

// ---- Real face approval of a booking the gateway held (spec "Real face approval in the booking flow") ----------------------------
const HELD = () => json(428, { error: 'hitl_required', hitl: true, decision: 'PERMIT', challengeId: 'gw-challenge-1' });
async function heldBooking(callReply = HELD, opts) {
  let reply = callReply;
  const t = await liveBoot(RECOGNIZE, (init) => reply(init), opts);
  await t.v.post('/api/live/ask', { scenario: 'book', flightId: 'SH103', channel: 'agent' });
  assert.equal((await t.signIn()).status, 200);
  return { ...t, setReply: (r) => { reply = r; } };
}

test('A1: Mock answers mock to the approval route and makes no outbound call', async () => {
  const app = await boot(RECOGNIZE);
  try {
    const v = visitor(app.base);
    assert.deepEqual((await v.post('/api/recognize/approval')).json, { enabled: false, reason: 'mock' });
    const ng = await v.get('/api/netguard');
    assert.equal(ng.json.attempts ?? ng.json.blocked ?? 0, 0);
  } finally { await app.close(); }
});

test('A2: a Real 428 is a hold; the approval route signs its fields for the session user, a new nonce each call, nothing from the body', async () => {
  const t = await heldBooking();
  try {
    const s = (await t.v.get('/api/session')).json;
    assert.equal(s.booking.status, 'consent_pending');
    assert.match(s.booking.holdId, /^[0-9a-f-]{36}$/);
    assert.deepEqual(s.booking.approval.transaction, { v: 1, purpose: 'approve_booking', challengeId: 'gw-challenge-1', tool: 'book_airline_flight', flight_number: 'SH103', amount: 480, sub: 'p1-user-sam', agent: 'client1' });
    const a = await t.v.post('/api/recognize/approval', { holdId: s.booking.holdId, sub: 'someone-else', flight_number: 'SH999', amount: 1, challengeId: 'x' });
    assert.equal(a.status, 200);
    assert.equal(a.headers.get('cache-control'), 'no-store');
    assert.deepEqual(Object.keys(a.json).sort(), ['customer', 'enabled', 'serviceUrl', 'transactionData', 'username']);
    assert.equal(a.json.username, 'p1-user-sam');
    const tx = JSON.parse(a.json.transactionData);
    const { iat, nonce, ...fields } = tx;
    assert.deepEqual(fields, s.booking.approval.transaction, 'the hold\'s fields, not the body\'s');
    assert.ok(Math.abs(iat - Date.now() / 1000) < 5);
    assert.match(nonce, /^[0-9a-f]{24}$/);
    const b = JSON.parse((await t.v.post('/api/recognize/approval', { holdId: s.booking.holdId })).json.transactionData);
    assert.notEqual(b.nonce, nonce, 'each Start gets a fresh nonce');
    assert.ok(!JSON.stringify(a.json).includes(AGENT_TOKEN), 'no token');
  } finally { await t.app.close(); }
});

test('A2: a 428 without a plain gateway challenge id uses Muse\'s hold id', async () => {
  const t = await heldBooking(() => json(428, { error: 'hitl_required', challengeId: 'has spaces <x>' }));
  try {
    const s = (await t.v.get('/api/session')).json;
    assert.equal(s.booking.approval.transaction.challengeId, s.booking.holdId);
  } finally { await t.app.close(); }
});

test('A3: no hold is 409 no_hold: before any booking, after a 403 or a 200 booking, after Reset, after a switch to Mock', async () => {
  const t = await liveBoot(RECOGNIZE, () => json(428, { error: 'hitl_required' }));
  try {
    assert.equal((await t.signIn()).status, 200);
    let r = await t.v.post('/api/recognize/approval');
    assert.equal(r.status, 409); assert.deepEqual(r.json, { enabled: false, reason: 'no_hold' });
  } finally { await t.app.close(); }
  for (const reply of [
    () => json(403, { error: 'access_denied', decision: 'DENY' }),
    () => json(200, { jsonrpc: '2.0', id: 3, result: { content: [{ type: 'text', text: '{"booked":true,"confirmationNumber":"CNF1","fare":480}' }] } }),
  ]) {
    const h = await heldBooking();
    try {
      const was = (await h.v.get('/api/session')).json.booking.holdId;
      assert.equal((await h.v.post('/api/recognize/approval', { holdId: was })).status, 200, 'held first');
      h.setReply(reply);
      await h.v.post('/api/live/ask', { scenario: 'book', flightId: 'SH103', channel: 'agent' });
      const s = (await h.v.get('/api/session')).json;
      assert.equal(s.booking.holdId, undefined);
      assert.equal((await h.v.post('/api/recognize/approval', { holdId: was })).status, 409);
    } finally { await h.app.close(); }
  }
  const h = await heldBooking();
  try {
    await h.v.post('/api/mode', { source: 'mock' });
    assert.deepEqual((await h.v.post('/api/recognize/approval')).json, { enabled: false, reason: 'mock' });
    await h.v.post('/api/reset');
    await h.v.post('/api/gateway-mode', { mode: 'live' });
    assert.equal((await h.v.post('/api/recognize/approval')).json.reason, 'mock', 'still Mock: realNow, not the workspace alone');
  } finally { await h.app.close(); }
  const g = await heldBooking();
  try {
    await g.v.post('/api/gateway-mode', { mode: 'live' });
    assert.equal((await g.v.post('/api/recognize/approval')).json.username, null, 'the switch signs out');
    await g.v.post('/api/discover'); await g.v.post('/api/live/register');
    assert.equal((await g.signIn()).status, 200);
    const r = await g.v.post('/api/recognize/approval');
    assert.equal(r.status, 409, 'signed in again: the old hold is gone');
    assert.equal(r.json.transactionData, undefined);
  } finally { await g.app.close(); }
});

test('Real without Recognize settings: the approval route says not_configured even with a hold', async () => {
  const t = await liveBoot({}, HELD);
  try {
    await t.v.post('/api/live/ask', { scenario: 'book', flightId: 'SH103', channel: 'agent' });
    await t.signIn();
    assert.deepEqual((await t.v.post('/api/recognize/approval')).json, { enabled: false, reason: 'not_configured' });
  } finally { await t.app.close(); }
});

test('Review 2: the frame must name the hold the dialog shows; another or no hold id is 409, and a new hold replaces the old one', async () => {
  const t = await heldBooking(() => json(428, { error: 'hitl_required', challengeId: 'gw-a' }));
  try {
    const a = (await t.v.get('/api/session')).json.booking.holdId;
    for (const body of [{}, { holdId: 'other' }, { holdId: null }, { holdId: [a] }]) {
      assert.deepEqual((await t.v.post('/api/recognize/approval', body)).json, { enabled: false, reason: 'no_hold' }, JSON.stringify(body));
    }
    t.setReply(() => json(428, { error: 'hitl_required', challengeId: 'gw-b' }));
    await t.v.post('/api/live/ask', { scenario: 'book', flightId: 'SH107', channel: 'agent' });
    const b = (await t.v.get('/api/session')).json.booking.holdId;
    assert.notEqual(a, b);
    assert.equal((await t.v.post('/api/recognize/approval', { holdId: a })).status, 409, 'the dialog for the old hold cannot sign the new one');
    const tx = JSON.parse((await t.v.post('/api/recognize/approval', { holdId: b })).json.transactionData);
    assert.deepEqual([tx.challengeId, tx.flight_number], ['gw-b', 'SH107']);
  } finally { await t.app.close(); }
});

test('Review 3: a Reset (and a new sign-in) while the booking call is out leaves no hold when the 428 arrives', async () => {
  let midCall = async () => {};
  const t = await heldBooking(async () => { await midCall(); return json(428, { error: 'hitl_required', challengeId: 'gw-r' }); });
  try {
    // Book again; while the gateway call is out, the user resets and signs in again (same user, new session). The late 428 is not a hold.
    midCall = async () => {
      midCall = async () => {};
      await t.v.post('/api/reset'); await t.v.post('/api/gateway-mode', { mode: 'live' });
      await t.v.post('/api/discover'); await t.v.post('/api/live/register');
      assert.equal((await t.signIn()).status, 200);
    };
    await t.v.post('/api/live/ask', { scenario: 'book', flightId: 'SH103', channel: 'agent' });
    const s = (await t.v.get('/api/session')).json;
    assert.equal(s.booking?.holdId, undefined);
    assert.deepEqual((await t.v.post('/api/recognize/approval', { holdId: 'any' })).json, { enabled: false, reason: 'no_hold' });
  } finally { await t.app.close(); }
});

test('Review 4: a token with no usable subject gets no hold (no approval anyone could give)', async () => {
  const noSub = jwt({ iss: 'https://auth.pingone.com/env1', aud: 'client1', exp: 9999999999 });
  const t = await heldBooking(HELD, { token: noSub });
  try {
    const s = (await t.v.get('/api/session')).json;
    assert.equal(s.booking.status, 'consent_pending');
    assert.equal(s.booking.holdId, undefined);
  } finally { await t.app.close(); }
});
