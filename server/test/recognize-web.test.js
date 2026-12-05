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
async function liveBoot(extraEnv) {
  const routes = {
    [GW]: (init) => {
      if (!init.headers.authorization) return json(401, {}, { 'www-authenticate': 'Bearer resource_metadata="https://gw.example/.well-known/oauth-protected-resource/pft/mcp"' });
      return json(200, { result: { tools: [{ name: 'book_airline_flight' }] } }, { 'mcp-session-id': 's1' });
    },
    'https://gw.example/.well-known/oauth-protected-resource/pft/mcp': () => json(200, { authorization_servers: ['https://gw.example/pft'] }),
    'https://gw.example/.well-known/oauth-authorization-server/pft': () => json(200, { issuer: 'https://gw.example/pft', authorization_endpoint: 'https://gw.example/pft/authorize', token_endpoint: 'https://gw.example/pft/token', scopes_supported: ['openid'], code_challenge_methods_supported: ['S256'] }),
    [`${P1}/token`]: () => json(200, { access_token: AGENT_TOKEN }),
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
