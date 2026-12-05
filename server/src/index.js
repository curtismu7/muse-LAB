import express from 'express';
import { existsSync } from 'node:fs';
import { randomUUID, createHash } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createWorkspaces } from './workspaces.js';
import { decide } from './gateway.js';
import { signInTrace } from './signin.js';
import { liveConfig, liveDiscovery, mockDiscovery } from './discovery.js';
import { agentConfig, agentTools, normaliseResult, plan, reply } from './agent.js';
import { assistantsFor, mountConnector } from './connector.js';
import { createNetguard } from './netguard.js';
import { connectorInfo } from './connectorInfo.js';
import { loadStories, renderStory } from './stories.js';
import { loadCustomer } from './customer.js';
import { PLATFORMS, createPlatformEngine } from './platforms.js';
import { chatgptKey, mountPfResource } from './pf-resource.js';
import { callGateway, delegate, exchangeCode, piflowFor, startSignIn } from './liveauth.js';
import { CHANNELS, MOCK_RISKS, createProtect } from './protect.js';
import { approvalFields, approvalTransaction, checkApproval, realApprovalFields, realApprovalTransaction, recognizeWebConfig, simulatedFaceCheck } from './recognize.js';
import { PERSONAS, TOOLS, runTool } from './tools.js';
import { shelfInfo } from './shelfLink.js';
import { AGENT_LIMIT_DEFAULT, MEMBERS, PREMIUM_THRESHOLD, PREMIUM_TIERS, RULES, TIER_ATTRIBUTE, TIER_SOURCE_MOCK, TIER_SOURCE_REAL, fareFor, flightId, listFlights, memberFor } from './fares.js';
import { bookingTool, classifyBooking, mockAuthorize, mockBooking } from './booking.js';
import { approvedTrace, mockCallTrace, realCallTrace } from './museTrace.js';
import { LIMIT_ATTRIBUTE, LIMIT_MAX, LIMIT_MIN, LIMIT_RULE, READ_ONLY_MESSAGE, createTierSwitch, parseLimit } from './tier.js';

const LOOPBACK_NAMES = new Set(['127.0.0.1', 'localhost', '[::1]']);
const LOOPBACK_BINDS = new Set(['127.0.0.1', '::1', 'localhost']);
const WS_COOKIE = 'muse_ws';
const here = path.dirname(fileURLToPath(import.meta.url));
const DIST = path.join(here, '../../web/dist');

function readCookie(req, name) {
  const found = (req.headers.cookie ?? '').split(';').map((c) => c.trim()).find((c) => c.startsWith(`${name}=`));
  return found ? found.slice(name.length + 1) : null;
}

function record(ws, entry) {
  const i = ws.decisions.findIndex((d) => d.id === entry.id);
  if (i >= 0) ws.decisions[i] = entry;
  else ws.decisions.unshift(entry);
  if (ws.decisions.length > 50) ws.decisions.length = 50;
}

// LAB_ALLOWED_HOSTS: comma list of host names (no ports), each accepted in Host only as "<name>:<PORT>" (the family
// lab-proxy's name for this app). Unset = none. A malformed entry stops the start.
export function labProxyHosts(env = process.env) {
  const names = String(env.LAB_ALLOWED_HOSTS ?? '').split(',').map((n) => n.trim().toLowerCase()).filter(Boolean);
  for (const n of names) if (!/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*$/.test(n)) throw new Error(`LAB_ALLOWED_HOSTS: "${n}" is not a host name`);
  const port = Number(env.PORT ?? 5100);
  return new Set(names.map((n) => `${n}:${port}`));
}

// Behind the lab-proxy the browser's Origin is the launcher's while Host is this app's LAB_ALLOWED_HOSTS name.
// X-Forwarded-Host/-Proto are believed only on such a Host, so a request that did not come through the proxy cannot use them.
function isProxiedSameOrigin(headers, proxyHosts) {
  const xfh = String(headers['x-forwarded-host'] ?? '').trim().toLowerCase();
  const xfp = String(headers['x-forwarded-proto'] ?? '').trim().toLowerCase();
  return proxyHosts.has(String(headers.host ?? '').trim().toLowerCase()) && xfh !== '' && (xfp === 'https' || xfp === 'http')
    && headers.origin === `${xfp}://${xfh}`;
}

export function createApp(env = process.env, { fetchImpl: rawFetch = fetch } = {}) {
  const proxyHosts = labProxyHosts(env); // before any timer or server starts
  const hosted = env.MUSE_HOSTED === '1';
  const picker = !hosted && env.IDP === 'mock' && env.ALLOW_MOCK_SIGNIN === '1' && env.NODE_ENV !== 'production';
  const allowedHosts = new Set([
    ...LOOPBACK_NAMES,
    ...(env.MUSE_ALLOWED_HOSTS ?? '').split(',').map((h) => h.trim()).filter(Boolean),
  ]);
  const live = liveConfig(env);
  // Rule 1: no outbound calls in mock mode, every outbound origin counted in live mode (netguard.js). All outbound fetches below go through it.
  const guard = createNetguard({ mode: live ? 'live' : 'mock' });
  const fetchImpl = guard.wrap(rawFetch);
  // Stories and branding are data (rules 10 and 12): stories.json packs and customer.config.json.
  const stories = loadStories();
  const customer = loadCustomer(env, Object.keys(stories.verticals));
  // The customer the default story pack is about (its cast provider: AirGuard Airlines in the airline pack), so the page can name it.
  const sessionCustomer = { ...customer, provider: renderStory(stories, customer.vertical)?.cast?.provider ?? null };
  const agent = agentConfig(env);
  const protect = createProtect(env);
  const workspaces = createWorkspaces({ max: Number(env.MUSE_MAX_WORKSPACES) || 200 });
  // Real flows touch PingOne and the gateway, so starting them is limited per visitor and across everyone.
  const hits = new Map();
  const LIMIT_PER_VISITOR = Number(env.MUSE_LIVE_PER_VISITOR_PER_MIN) || 8;
  const LIMIT_GLOBAL = Number(env.MUSE_LIVE_GLOBAL_PER_MIN) || 60;
  const tooMany = (key) => {
    const now = Date.now();
    for (const [k, v] of hits) { const fresh = v.filter((t) => now - t < 60000); if (fresh.length) hits.set(k, fresh); else hits.delete(k); }
    const mine = hits.get(key) ?? [];
    const all = [...hits.values()].reduce((n, v) => n + v.length, 0);
    if (mine.length >= LIMIT_PER_VISITOR || all >= LIMIT_GLOBAL) return true;
    hits.set(key, [...mine, now]);
    return false;
  };
  const limited = (req, res, next) => (tooMany(req.ws.id) ? res.status(429).json({ error: 'slow down', detail: 'Too many sign-in attempts. Try again in a minute.' }) : next());
  // Sign-in state to workspace: the one-time state value ties the pi.flow complete call to the visitor who started it.
  const pending = new Map();
  const PENDING_MS = 10 * 60 * 1000;
  // Sign-in is pi.flow only: the reply is the SDK's config, never a URL to navigate to.
  const signInReply = (req, res, r, learned, client) => res.json({ piflow: piflowFor(r, learned, client) });
  const app = express();
  app.disable('x-powered-by');
  if (hosted) app.set('trust proxy', 1);

  // Health is public and read-only. Probes call it with a pod-IP Host, so it sits before the Host check.
  app.get('/api/shelf', (_req, res) => { res.set('Cache-Control', 'no-store'); res.json(shelfInfo(env)); }); // the header "Shelf" button
  app.get('/api/health', (req, res) => {
    res.set('Cache-Control', 'no-store').json({
      schema: 'demo-health/1',
      at: new Date().toISOString(),
      state: 'ready',
      runtime: 'offline',
      demo: { id: 'muse', name: 'Personal Agent', version: '0.1.0' },
    });
  });

  app.use((req, res, next) => {
    const host = (req.headers.host ?? '').replace(/:\d+$/, '');
    if (!allowedHosts.has(host) && !proxyHosts.has(String(req.headers.host ?? '').trim().toLowerCase())) return res.status(403).json({ error: 'host not allowed' });
    next();
  });

  // Same-origin writes. The lab-proxy forwards the browser's Origin but rewrites Host to the app's
  // allowed host, so also accept the public address's host (MUSE_PUBLIC_URL).
  const publicHost = (() => { try { return new URL(env.MUSE_PUBLIC_URL ?? '').host; } catch { return null; } })();
  app.use((req, res, next) => {
    if (req.method === 'POST' && req.headers.origin && !(req.path === '/mcp' || req.path.startsWith('/connector/'))) {
      let origin = null;
      try { origin = new URL(req.headers.origin).host; } catch { origin = null; }
      // An Origin that does not parse ("null", "https://") is refused too: it cannot be this app's page.
      if (origin === null || (origin !== req.headers.host && origin !== publicHost && !isProxiedSameOrigin(req.headers, proxyHosts))) return res.status(403).json({ error: 'cross-origin write refused' });
    }
    next();
  });

  // Personal Agent as a connector for other agents (off unless MUSE_CONNECTOR=1 and real mode is configured).
  // The tier switch is created here (not further down) so the connector can read the signed-in user's limit from PingOne for the pre-approval header; see tier.js.
  const tier = createTierSwitch({ env, live, fetchImpl });
  const connector = mountConnector(app, { env, live, fetchImpl, userFacts: tier.readUserFacts }) || null;
  // What ChatGPT, Claude, Codex and Meta AI do on Connect, run by Personal Agent against its own connector (see platforms.js).
  // The CIMD path: an MCP resource behind a real PingFederate (off unless MUSE_PF_ISSUER is set). ChatGPT's signing key is shared with the engine.
  const simKey = live && env.MUSE_PF_ISSUER ? chatgptKey() : null;
  const pf = simKey ? mountPfResource(app, { env, live, fetchImpl, key: simKey }) : null;
  // The engine's publicUrl keeps any base path (lab-proxy sub-path); its self-calls go straight to this
  // process on the loopback bind, not out through the proxy, so they need no cookie.
  const simPublic = connector ? connector.url.replace(/\/mcp$/, '') : pf ? new URL(pf.url).origin : null;
  const simOrigin = simPublic ? new URL(simPublic).origin : null;
  // Self-calls: a non-loopback sim origin (the lab-proxy's public address) is rewritten to this process's
  // loopback bind — no proxy, no cookie, no TLS — and the base path is stripped because express serves
  // everything at its root (the proxy strips it for browsers). A loopback origin is called as-is.
  const loopbackHost = (h) => ['127.0.0.1', 'localhost', '[::1]'].includes(h);
  const basePath = (() => { try { return new URL(simPublic).pathname.replace(/\/+$/, ''); } catch { return ''; } })();
  const selfOrigin = simOrigin && !loopbackHost(new URL(simOrigin).hostname) ? `http://127.0.0.1:${env.PORT ?? 5100}` : simOrigin;
  const selfFetch = (url, init) => {
    let u = String(url);
    if (simOrigin && selfOrigin && u.startsWith(simOrigin)) {
      u = u.slice(simOrigin.length); // path (+ query)
      if (basePath && u.startsWith(basePath)) u = u.slice(basePath.length) || '/';
      u = `${selfOrigin}${u}`;
    }
    return fetch(u, init);
  };
  const platforms = simPublic ? createPlatformEngine({ publicUrl: simPublic, fetchImpl, selfFetch, signer: simKey }) : null;
  // The stand-in platform callback. The sign-in comes back here instead of chatgpt.com or the customer's loopback.
  app.get('/sim/:key/callback', async (req, res) => {
    const out = platforms ? await platforms.finish(req.query.state, { code: req.query.code ? String(req.query.code) : null, error: req.query.error }).catch(() => null) : null;
    const ws = out ? workspaces.find(out.wsId) : null;
    if (!ws) return res.status(400).type('text').send('Unknown or expired connection. Start again from Personal Agent.');
    const { wsId, returnTo, ...view } = out;
    ws.assistant = view;
    res.set('Cache-Control', 'no-store').type('html').send(`<!doctype html><meta charset="utf-8"><title>Personal Agent</title><p>Connected. Returning to Personal Agent.</p><script>location.replace(${JSON.stringify(returnTo)})</script>`);
  });

  app.use(express.json({ limit: '16kb' }));

  app.use('/api', (req, res, next) => {
    let ws = workspaces.find(readCookie(req, WS_COOKIE));
    if (!ws) {
      ws = workspaces.create();
      if (!ws) return res.status(503).json({ error: 'busy', detail: 'Too many visitors right now. Try again shortly.' });
      if (live && liveOn) ws.gatewayMode = 'live';
      const secure = hosted ? '; Secure' : '';
      res.append('Set-Cookie', `${WS_COOKIE}=${ws.id}; Path=/; HttpOnly; SameSite=Lax${secure}`);
    }
    req.ws = ws;
    next();
  });

  // The story pack for a vertical (default: the customer config's), with its cast filled in. Public, static data.
  app.get('/api/story', (req, res) => {
    const v = req.query.vertical === undefined ? customer.vertical : String(req.query.vertical);
    const story = renderStory(stories, v);
    if (!story) return res.status(400).json({ error: 'unknown vertical' });
    res.set('Cache-Control', 'no-store').json(story);
  });

  // The public facts for the "Connect muse.ai" card: what to type or paste into the assistant. A fixed field list (connectorInfo.js): no secret, token or internal setting.
  app.get('/api/connector/info', (req, res) => {
    const info = connectorInfo(connector, env, live);
    if (!info) return res.status(404).json({ error: 'connector_not_enabled' });
    res.set('Cache-Control', 'no-store').json(info);
  });

  // The netguard's counters and its self-test. Counts and a mode only: no addresses.
  app.get('/api/netguard', async (req, res) => {
    const { origins, last, ...s } = guard.stats();
    res.set('Cache-Control', 'no-store').json({ ...s, selfTest: (await guard.selfTest()).ok });
  });

  // The face check page's settings (Real only: realNow, the lab switch and this workspace; MUSE_RECOGNIZE=1). The username is the signed-in user's PingOne id from the
  // server's own session (Sam's direct sign-in, else the agent token's subject), never from the request. Fixed fields only.
  const recognizeWeb = recognizeWebConfig(env);
  const plainSub = (x) => (typeof x === 'string' && x.length > 0 && x.length <= 128 ? x : null);
  const sessionSub = (ws) => plainSub(ws.userLogin?.claims?.sub) ?? plainSub(ws.liveClaims?.sub);
  app.get('/api/recognize/config', (req, res) => {
    const ws = req.ws;
    res.set('Cache-Control', 'no-store');
    if (!realNow(req)) return res.json({ enabled: false, reason: 'mock' });
    if (!recognizeWeb) return res.json({ enabled: false, reason: 'not_configured' });
    res.json({ enabled: true, customer: recognizeWeb.customer, serviceUrl: recognizeWeb.serviceUrl, username: sessionSub(ws) });
  });
  // Real face approval of the booking the gateway holds (spec "Real face approval in the booking flow"). The body's only field is `holdId`, the
  // hold the dialog shows, which must be this workspace's one hold; its fields and the signed-in user decide the rest. Each call issues a new
  // transaction (fresh time and nonce) for the scanner to sign.
  app.post('/api/recognize/approval', (req, res) => {
    const ws = req.ws;
    res.set('Cache-Control', 'no-store');
    if (!realNow(req)) return res.json({ enabled: false, reason: 'mock' });
    if (!recognizeWeb) return res.json({ enabled: false, reason: 'not_configured' });
    const base = { enabled: true, customer: recognizeWeb.customer, serviceUrl: recognizeWeb.serviceUrl };
    const sub = sessionSub(ws);
    if (!sub) return res.json({ ...base, username: null });
    const hold = ws.realHold;
    if (!hold || req.body?.holdId !== hold.id) return res.status(409).json({ enabled: false, reason: 'no_hold' });
    if (hold.sub !== sub) return res.status(403).json({ enabled: false, reason: 'other_user' });
    res.json({ ...base, username: sub, transactionData: JSON.stringify(realApprovalTransaction(hold)) });
  });

  app.get('/api/session', (req, res) => {
    const ws = req.ws;
    res.json({
      customer: sessionCustomer,
      workspaceId: ws.workspaceId,
      protectMode: protect.mode,
      signedIn: Boolean(ws.user),
      persona: ws.user ? { key: ws.user, ...PERSONAS[ws.user] } : null,
      picker,
      hosted,
      connector,
      pf: pf ? { url: pf.url, issuer: pf.issuer } : null,
      mode: ws.gatewayMode === 'live' ? 'live' : 'mock',
      live: live ? { available: true, origin: live.origin, viaPingOne: Boolean(live.idp), lane: live.idp?.lane ?? null, userLogin: Boolean(live.idp?.userClientId) } : { available: false },
      agent: agent ? { enabled: true, model: agent.model } : { enabled: false },
      discovery: ws.discovery ?? null,
      liveAuth: { registered: Boolean(ws.liveClient), signedIn: Boolean(ws.liveToken), claims: ws.liveClaims ?? null, steps: ws.liveSteps ?? [], error: ws.liveError ?? null, ask: ws.liveAsk ?? null, answer: ws.liveAnswer ?? null, trace: ws.liveTrace ?? null },
      userLogin: ws.userLogin ?? null,
      assistant: ws.assistant ?? null,
      personas: picker ? Object.entries(PERSONAS).map(([key, p]) => ({ key, ...p })) : [],
      tools: Object.entries(TOOLS).map(([id, t]) => ({ id, label: t.label, fields: t.fields, personas: t.personas })),
      decisions: ws.decisions,
      member: ws.member,
      agentLimit: ws.agentLimit ?? AGENT_LIMIT_DEFAULT,
      agentLimitIsDefault: ws.agentLimit == null,
      booking: ws.booking ?? null,
      bookings: ws.bookings ?? [],
      held: [...ws.holds.keys()],
      mockRisk: ws.mockRisk ?? 'LOW',
    });
  });

  // Mock only: the Protect risk level the simulated sign-in reads (LOW, MEDIUM or HIGH). It applies at the next authorization, so the callers'
  // tokens are dropped: the next call asks PingOne again. In Real, Protect scores the risk itself.
  app.post('/api/protect-risk', (req, res) => {
    if (req.ws.gatewayMode === 'live' || protect.mode === 'live') return res.status(409).json({ error: 'PingOne Protect scores the risk (live Protect or Real); Muse cannot set it' });
    const risk = req.body?.risk;
    if (!MOCK_RISKS.includes(risk)) return res.status(400).json({ error: 'risk must be "LOW", "MEDIUM" or "HIGH"' });
    req.ws.mockRisk = risk;
    req.ws.tokens = {};
    req.ws.pending = {};
    res.json({ mockRisk: risk });
  });

  // Real or fake gateway. Live is refused unless the owner enabled it for this run, and never on the hosted build.
  app.post('/api/gateway-mode', (req, res) => {
    const mode = req.body?.mode;
    if (mode !== 'mock' && mode !== 'live') return res.status(400).json({ error: 'mode must be mock or live' });
    if (mode === 'live' && !live) return res.status(403).json({ error: 'live mode is not enabled in this build' });
    req.ws.gatewayMode = mode;
    req.ws.discovery = null;
    clearLive(req.ws);
    res.json({ mode });
  });

  // The fare list for the "Book a flight" panel and the limit it shows. Display data, the same in both modes.
  app.get('/api/flights', (req, res) => res.set('Cache-Control', 'no-store').json({
    rules: { agentLimit: AGENT_LIMIT_DEFAULT, premiumThreshold: PREMIUM_THRESHOLD, premiumTiers: PREMIUM_TIERS, tierAttribute: TIER_ATTRIBUTE, limitAttribute: LIMIT_ATTRIBUTE, limitMin: LIMIT_MIN, limitMax: LIMIT_MAX, tierSourceReal: TIER_SOURCE_REAL, tierSourceMock: TIER_SOURCE_MOCK },
    ruleCards: Object.values(RULES).map((r) => ({ id: r.id, name: r.name, code: r.code, owner: r.owner, short: r.short, line: r.line(r.id === RULES.agentSpendLimit.id ? AGENT_LIMIT_DEFAULT : undefined) })),
    members: Object.values(MEMBERS),
    flights: listFlights(),
  }));
  // Mock only: which Mock PingOne user (airlineMemberTier) the simulated Authorize reads. In Real, Authorize reads the real user. Anything but a known key is refused.
  app.post('/api/member', (req, res) => {
    if (req.ws.gatewayMode === 'live') return res.status(409).json({ error: 'in Real, Authorize reads the tier from the PingOne user; Muse cannot set it' });
    const m = memberFor(req.body?.member);
    if (!m) return res.status(400).json({ error: 'member must be "standard", "premium" or "none"' });
    req.ws.member = m.key;
    res.json({ member: m.key });
  });

  // Rule 19: the Mock/Real toggle. Server-side mode, for the whole lab. Switching signs everyone out and
  // clears live state: tokens from one mode mean nothing to the other.
  const modeView = () => ({
    source: live ? (liveOn ? 'real' : 'mock') : 'mock',
    realAvailable: Boolean(live),
    realReason: live ? null : 'Real (live) is not available in this build: the live settings are incomplete. Set ALLOW_LIVE=1 and MUSE_LIVE_GATEWAY_URL (see .env.example), or run the mock demo.',
  });
  let liveOn = Boolean(live);
  app.get('/api/info', (req, res) => res.json(modeView()));
  app.post('/api/mode', (req, res) => {
    const source = req.body?.source;
    if (source !== 'mock' && source !== 'real') return res.status(400).json({ error: 'source must be exactly "mock" or "real"' });
    if (source === 'real' && !live) return res.status(409).json({ error: 'real_not_available', message: modeView().realReason });
    liveOn = source === 'real';
    for (const ws of workspaces.all()) {
      ws.gatewayMode = liveOn ? 'live' : 'mock';
      ws.discovery = null;
      clearLive(ws);
      ws.user = null;
    }
    res.json(modeView());
  });

  // The test controls (owner-approved 2026-11-09, opt-in MUSE_TIER_ENABLE=1, see tier.js): the member tier AND the user's agent spend limit.
  // One control for both modes: Mock sets the Mock PingOne user and the Mock agent limit; Real writes airlineMemberTier and agentSpendLimit on
  // the owner's allow-listed demo users through PingOne (one PATCH per user) and reads them back. The user ids and the attribute names never
  // come from a request: the body names a member key and/or a limit and nothing else (other fields are ignored).
  const realNow = (req) => Boolean(live) && liveOn && req.ws.gatewayMode === 'live';
  const mockFacts = (ws) => ({ member: ws.member, tier: MEMBERS[ws.member]?.tier ?? null, limit: ws.agentLimit ?? AGENT_LIMIT_DEFAULT, limitIsDefault: ws.agentLimit == null });
  // MUSE_TIER_ENABLE=read (a public hosted URL): in Real the mode reads 'read-only' and `source` keeps saying 'real'. Reads work; writes are refused below.
  app.get('/api/booking/tier', (req, res) => res.set('Cache-Control', 'no-store').json({ mode: realNow(req) ? (tier.readOnly ? 'read-only' : 'real') : 'mock', source: realNow(req) ? 'real' : 'mock', member: req.ws.member, ...(realNow(req) ? {} : mockFacts(req.ws)), ...tier.view() }));
  const tierGate = (req, res) => {
    if (!realNow(req)) { res.status(409).json({ error: 'not_real', message: 'Switch to Real first: the PingOne values are only read or written in Real.' }); return false; }
    if (!tier.configured) { res.status(409).json({ error: 'tier_not_configured', ...tier.view() }); return false; }
    if (tier.limited()) { res.status(429).json({ error: 'slow down', detail: 'Too many changes. Try again in a minute.' }); return false; }
    return true;
  };
  app.post('/api/booking/tier', async (req, res) => {
    const b = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
    const hasMember = Object.hasOwn(b, 'member');
    const hasLimit = Object.hasOwn(b, 'limit');
    const m = hasMember ? memberFor(b.member) : null;
    const l = hasLimit ? parseLimit(b.limit) : null;
    if (!hasMember && !hasLimit) return res.status(400).json({ error: 'send member ("standard", "premium" or "none"), limit, or both' });
    if (hasMember && !m) return res.status(400).json({ error: 'member must be "standard", "premium" or "none"' });
    if (hasLimit && !l.ok) return res.status(400).json({ error: `limit must be ${LIMIT_RULE}` });
    if (!realNow(req)) {
      if (m) req.ws.member = m.key;
      if (l) req.ws.agentLimit = l.value === null ? null : Number(l.value);
      return res.json({ mode: 'mock', ...mockFacts(req.ws), ...tier.view() });
    }
    // Read-only mode: refused before the gate, the limiter and any PingOne call. (tier.apply refuses too; this is the plain answer.)
    if (tier.readOnly) return res.status(403).json({ error: 'read_only', message: READ_ONLY_MESSAGE, mode: 'read-only', ...tier.view() });
    if (!tierGate(req, res)) return;
    const out = await tier.apply({ ...(m ? { tier: m.tier ?? null } : {}), ...(l ? { limit: l.value } : {}) });
    res.status(out.ok ? 200 : out.busy ? 409 : 502).json({ mode: 'real', ...out });
  });
  app.post('/api/booking/tier/read', async (req, res) => {
    if (!tierGate(req, res)) return;
    const out = await tier.read();
    res.status(out.ok ? 200 : out.busy ? 409 : 502).json({ mode: 'real', ...out });
  });

  // Step 1 to 3: the unauthenticated call, then the two metadata reads.
  app.post('/api/discover', async (req, res) => {
    const ws = req.ws;
    if (ws.gatewayMode === 'live') {
      try { ws.discovery = await liveDiscovery(live, fetchImpl); } catch (e) {
        return res.status(502).json({ error: 'Agent Privilege could not be reached', detail: String(e?.name ?? 'error').slice(0, 40) });
      }
    } else ws.discovery = mockDiscovery();
    res.json(ws.discovery);
  });

  const clearLive = (ws) => { ws.liveClient = null; ws.liveToken = null; ws.liveClaims = null; ws.liveSteps = []; ws.liveError = null; ws.liveAsk = null; ws.liveAnswer = null; ws.userLogin = null; ws.assistant = null; ws.booking = null; ws.bookings = []; ws.member = 'standard'; ws.agentLimit = null; ws.userToken = null; ws.liveTrace = null; ws.mockRisk = 'LOW'; ws.realHold = null; ws.liveGen = (ws.liveGen ?? 0) + 1; };
  // The tool result comes back as MCP text content holding JSON; Personal Agent reads the points out of it.
  const answerFrom = (steps) => {
    const r = steps.find((x) => x.n === 9)?.response;
    try { return normaliseResult(r.body.result.content[0].text); } catch { return null; }
  };
  // Both airline tools read the one passenger record through the gateway (the connector does the same), so a balance never differs between Personal Agent and an assistant.
  const AIRLINE_RECORD = 'get_loyalty_status';
  // The booking scenario in Real: Muse sends { flight_number, amount } to the gateway's book tool. Whatever the gateway answers is read, never assumed.
  const runBooking = async (ws) => {
    const { tool, args, channel } = ws.liveAsk;
    // 'user' = Sam's own token (no act claim), held on the server only; 'agent' = the delegated token.
    const token = channel === 'user' ? ws.userToken : ws.liveToken;
    const gen = ws.liveGen; // clearLive (Reset, sign-out, mode switch) changes it
    const steps = await callGateway(live, token, fetchImpl, { tool, args });
    for (const st of steps) addStep(ws, st);
    const bk = classifyBooking(steps.find((x) => x.n === 9), { flightId: args.flight_number, quoted: args.amount, tool, channel });
    // A 428 is a hold a person can approve with their face (Real face approval). The gateway's own challenge id is kept when it sent a plain one.
    // Only while the session that sent the call is still the one signed in (a Reset, sign-out or mode switch during the call leaves no hold),
    // and only for a user whose id is known (an approval is that user's).
    const b9 = steps.find((x) => x.n === 9)?.response?.body;
    const challenge = typeof b9?.challengeId === 'string' && /^[A-Za-z0-9._:-]{1,128}$/.test(b9.challengeId) ? b9.challengeId : null;
    const sameSession = ws.liveGen === gen && (channel === 'user' ? ws.userToken : ws.liveToken) === token;
    const heldFor = sameSession ? plainSub(channel === 'user' ? ws.userLogin?.claims?.sub : ws.liveClaims?.sub) : null;
    const id = randomUUID();
    ws.realHold = bk.status === 'consent_pending' && heldFor ? {
      id, challengeId: challenge ?? id, tool, args: { flight_number: args.flight_number, amount: args.amount },
      sub: heldFor, agent: channel === 'agent' ? (live.idp?.clientId ?? 'personal-agent') : null,
    } : null;
    // "What Privilege did": the call as sent and answered, for the page. The token is shown by its length only; every secret is scrubbed from it.
    ws.booking = { ...bk, ...(ws.realHold ? { holdId: id, approval: { transaction: realApprovalFields(ws.realHold) } } : {}), trace: traceOf(ws, steps, token) };
    if (bk.status === 'booked') ws.bookings.push({ flightId: bk.flightId, fare: bk.fare, confirmation: bk.confirmation, mode: 'live', at: bk.at });
    ws.liveAnswer = null;
  };
  const traceOf = (ws, steps, token) => realCallTrace(steps, { token, secrets: [live?.idp?.clientSecret, ws.liveToken, ws.userToken] });
  const runAsk = async (ws) => {
    if (ws.liveAsk?.scenario === 'book') return runBooking(ws);
    const asked = ws.liveAsk?.tool ?? (live.idp?.clientSecret ? 'loyalty_balance' : null);
    const steps = await callGateway(live, ws.liveToken, fetchImpl, { tool: asked ? AIRLINE_RECORD : null });
    for (const st of steps) addStep(ws, st);
    ws.liveTrace = traceOf(ws, steps, ws.liveToken);
    const result = answerFrom(steps);
    if (!result) { ws.liveAnswer = null; return; }
    const said = await reply(agent, ws.liveAsk?.prompt, result, fetchImpl);
    if (agent) addStep(ws, { n: 10, title: 'Personal Agent writes the reply', request: { method: 'POST', url: agent.endpoint, body: { model: agent.model, facts: 'the tool result' } }, response: { status: 200, body: { via: said.via, model: said.model ?? agent.model } }, note: said.note ?? 'The model words the answer from the tool result. Personal Agent checks that every number in it comes from the result.' });
    ws.liveAnswer = { ...result, reply: said.text };
  };
  const liveReady = (req, res) => {
    if (req.ws.gatewayMode !== 'live' || !live) { res.status(409).json({ error: 'switch to Real (live) first' }); return false; }
    // Sign-in is the pi.flow dialog against PingOne. With no PingOne app there is no sign-in to offer, and no redirect fallback.
    if (!live.idp) { res.status(409).json({ error: 'Real sign-in needs the PingOne app configured (MUSE_P1_ENV_ID and MUSE_P1_CLIENT_ID)' }); return false; }
    if (!req.ws.discovery?.learned) { res.status(409).json({ error: 'run the discovery steps first' }); return false; }
    return true;
  };
  const addStep = (ws, step) => { if (step) ws.liveSteps = [...(ws.liveSteps ?? []).filter((x) => x.n !== step.n), step].sort((a, b) => a.n - b.n); };
  const failed = (e) => ({ error: 'Agent Privilege could not be reached', detail: String(e?.name ?? 'error').slice(0, 40) });

  // The user asks first. With no token Personal Agent calls the gateway, gets the 401 and shows it; PingOne comes after.
  app.post('/api/live/ask', limited, async (req, res) => {
    const ws = req.ws;
    if (!live || ws.gatewayMode !== 'live') return res.status(409).json({ error: 'switch to Real (live) first' });
    if (req.body?.scenario === 'book') {
      // Booking is button-driven: the page names the flight, Muse sends only flight_number and the fare it showed. The model never writes arguments.
      const id = flightId(req.body.flightId);
      const known = fareFor(id) !== null;
      if (!known && !(req.body.unknown === true && /^[A-Z]{2}\d{3,4}$/.test(id))) return res.status(400).json({ error: 'unknown flight', detail: 'Pick a flight from the fare list.' });
      const quoted = req.body.quoted === undefined ? (fareFor(id) ?? 100) : Number(req.body.quoted);
      if (!Number.isFinite(quoted) || quoted <= 0 || quoted > 100000) return res.status(400).json({ error: 'bad fare', detail: 'The quoted fare must be a number above 0 and at most 100000.' });
      const channel = req.body.channel === 'user' ? 'user' : 'agent';
      ws.liveAsk = { prompt: `Book ${id}`, tool: bookingTool(env), args: { flight_number: id, amount: quoted }, scenario: 'book', channel };
      ws.liveAnswer = null; ws.liveError = null; ws.booking = null; ws.realHold = null;
      try {
        if (channel === 'user' ? ws.userToken : ws.liveToken) { await runAsk(ws); return res.json({ state: 'done' }); }
        ws.discovery = await liveDiscovery(live, fetchImpl);
        return res.json({ state: 'auth_required', channel });
      } catch (e) { return res.status(502).json(failed(e)); }
    }
    const prompt = String(req.body?.prompt ?? '').slice(0, 200);
    // Step 0: Personal Agent's model picks the tool (or declines). Without a model, keywords decide.
    const chosen = await plan(agent, prompt, fetchImpl);
    if (agent) addStep(ws, { n: 0, title: 'Personal Agent asks its model which tool to use', request: { method: 'POST', url: agent.endpoint, body: { model: agent.model, tools: agentTools().map((t) => t.name) } }, response: { status: 200, body: { tool: chosen.tool ?? 'none', via: chosen.via, ...(chosen.model ? { model: chosen.model } : {}) } }, note: chosen.note ?? 'The model chooses one tool from Personal Agent\'s own list, or none. It never writes arguments and never sees a token.' });
    if (!chosen.tool) {
      if (!agent) return res.status(400).json({ error: 'In Real mode Personal Agent can answer one thing so far: your airline points.' });
      ws.liveAsk = { prompt }; ws.liveAnswer = { reply: chosen.reply }; ws.liveError = null;
      return res.json({ state: 'declined', reply: chosen.reply });
    }
    ws.liveAsk = { prompt, tool: chosen.tool }; ws.liveAnswer = null; ws.liveError = null;
    try {
      if (ws.liveToken) { await runAsk(ws); return res.json({ state: 'done' }); }
      ws.discovery = await liveDiscovery(live, fetchImpl);
      res.json({ state: 'auth_required' });
    } catch (e) { res.status(502).json(failed(e)); }
  });

  // Step 4. No registration: PingOne already has Personal Agent's app, so this only picks it up.
  app.post('/api/live/register', (req, res) => {
    if (!liveReady(req, res)) return;
    const ws = req.ws;
    // PingOne already has Personal Agent's app, so there is nothing to register: Personal Agent only picks it up.
    ws.liveClient = { clientId: live.idp.clientId, redirectUri: (live.publicUrl ? `${live.publicUrl}/api/callback` : `http://${req.headers.host}/api/callback`) };
    ws.liveError = null;
    addStep(ws, { n: 4, title: "Use Personal Agent's PingOne app", request: { method: 'GET', url: live.idp.authorizeEndpoint }, note: 'No registration. Personal Agent is a PingOne app; PingOne handles login, Protect and consent in the sign-in dialog.' });
    res.json({ registered: true, error: null });
  });

  // Connect from an assistant, the way that platform does it: discovery, registration, then the authorize URL the page navigates to.
  app.post('/api/sim/start', limited, async (req, res) => {
    const key = String(req.body?.platform ?? '');
    // Which airline server the assistant connects to: Personal Agent's connector (PingOne behind it, no CIMD) or the PingFederate one (CIMD).
    const mcpUrl = req.body?.server === 'pf' ? pf?.url : connector?.url;
    if (!platforms || !PLATFORMS[key] || !mcpUrl) return res.status(409).json({ error: 'that assistant is not available here' });
    const returnTo = /^\/clients\.html\?client=[a-z]{1,12}$/.test(String(req.body?.returnTo ?? '')) ? String(req.body.returnTo) : '/';
    req.ws.assistant = null;
    try {
      const r = await platforms.start(key, { mcpUrl, wsId: req.ws.id, returnTo });
      if (!r.authorizeUrl) { req.ws.assistant = { key, name: PLATFORMS[key].name, method: null, realRedirect: PLATFORMS[key].realRedirect, steps: r.steps, points: null, error: r.error }; return res.status(502).json({ error: r.error }); }
      res.json({ url: r.authorizeUrl, method: r.method });
    } catch (e) { res.status(502).json(failed(e)); }
  });

  // Step 5. Returns the pi.flow config for the page's sign-in dialog. Nothing is sent to the gateway yet.
  app.post('/api/live/signin', limited, (req, res) => {
    const ws = req.ws;
    if (req.body?.as === 'assistant') {
      // The customer clicked Connect in their assistant's directory. The sign-in uses that assistant's own PingOne app, so Protect and the screens name it.
      // It needs no discovery and no Real switch: the connector being on already means real PingOne is configured.
      const a = live?.idp ? assistantsFor(env, live).find((x) => x.key === String(req.body?.assistant ?? '')) : null;
      if (!a) return res.status(409).json({ error: 'that assistant is not configured' });
      const learned = { authorizeEndpoint: a.idp.authorizeEndpoint, tokenEndpoint: a.idp.tokenEndpoint, scopes: ['openid'] };
      const client = { clientId: a.idp.clientId, redirectUri: live.publicUrl ? `${live.publicUrl}/api/callback` : `http://${req.headers.host}/api/callback` };
      const r = startSignIn(learned, client, null, { forceLogin: true, loginHint: a.idp.loginHint ? `${a.idp.loginHint}.conn${req.body?.mfa === 'off' ? '.nomfa' : ''}` : null });
      for (const [k, v] of pending) if (Date.now() - v.at > PENDING_MS) pending.delete(k);
      pending.set(r.state, { wsId: ws.id, verifier: r.verifier, learned, client, as: 'assistant', assistant: { key: a.key, name: a.name }, idp: a.idp, at: Date.now() });
      ws.assistant = null;
      return signInReply(req, res, r, learned, client);
    }
    if (!liveReady(req, res)) return;
    if (req.body?.as === 'user') {
      // Sam signs in as himself: a different PingOne app, so the flow shows no agent screen and no consent, and nothing is exchanged.
      if (!live.idp?.userClientId) return res.status(409).json({ error: 'the user sign-in is not configured' });
      const learned = { authorizeEndpoint: live.idp.authorizeEndpoint, tokenEndpoint: live.idp.tokenEndpoint, scopes: ['openid'] };
      const client = { clientId: live.idp.userClientId, redirectUri: live.publicUrl ? `${live.publicUrl}/api/callback` : `http://${req.headers.host}/api/callback` };
      const r = startSignIn(learned, client, null, { forceLogin: true, loginHint: live.idp.loginHint ? (req.body?.mfa === 'off' ? `${live.idp.loginHint}.nomfa` : live.idp.loginHint) : null });
      for (const [k, v] of pending) if (Date.now() - v.at > PENDING_MS) pending.delete(k);
      pending.set(r.state, { wsId: ws.id, verifier: r.verifier, resource: null, learned, client, as: 'user', at: Date.now() });
      ws.userLogin = null;
      return signInReply(req, res, r, learned, client);
    }
    if (!ws.liveClient) return res.status(409).json({ error: 'register Personal Agent first' });
    // With a client secret Personal Agent acts on the user's behalf, so the token is minted for the gateway from the start.
    const resource = !live.idp.clientSecret || live.idp.lane === 'privilege' ? null : live.url;
    const learned = { authorizeEndpoint: live.idp.authorizeEndpoint, tokenEndpoint: live.idp.tokenEndpoint, scopes: ['openid'] };
    const r = startSignIn(learned, ws.liveClient, resource, { forceLogin: true, loginHint: live.idp.loginHint ? (req.body?.mfa === 'off' ? `${live.idp.loginHint}.nomfa` : live.idp.loginHint) : null, scope: live.idp.clientSecret && live.idp.lane !== 'privilege' ? `openid ${live.idp.gatewayScope}` : null });
    for (const [k, v] of pending) if (Date.now() - v.at > PENDING_MS) pending.delete(k);
    pending.set(r.state, { wsId: ws.id, verifier: r.verifier, resource, learned, at: Date.now() });
    addStep(ws, { n: 5, title: 'Send the user to sign in', request: { method: 'GET', url: r.url.replace(/code_challenge=[^&]+/, 'code_challenge=(sent)') }, note: 'The sign-in dialog runs PingOne\'s flow here on the page. PKCE S256, prompt=login so PingOne always asks the user to sign in.' });
    signInReply(req, res, r, learned, ws.liveClient);
  });

  // Step 6. Swap the code for a token and finish whatever the sign-in was for. `done` just hands the message back to the pi.flow complete route.
  const finishSignIn = async (p, ws, q) => {
    const done = (msg) => msg;
    if (q.error) { ws.liveError = `Sign-in was refused: ${String(q.error).slice(0, 60)}.`; return done('Sign-in was refused. Returning to Personal Agent.'); }
    if (p.as === 'user') {
      try {
        const r = await exchangeCode(live, p.learned, { code: String(q.code ?? ''), verifier: p.verifier, client: p.client, resource: null }, fetchImpl);
        ws.userLogin = { claims: r.claims ?? null, steps: [r.step].filter(Boolean), error: r.error ?? null, denied: null };
        if (r.token && ws.liveAsk?.scenario === 'book' && ws.liveAsk.channel === 'user') {
          // The booking scenario as Sam himself: his own token is kept on the server (never sent to the page) and the booking call runs now.
          ws.userToken = r.token;
          await runBooking(ws);
        } else if (r.token) {
          // The user's own token, straight to the gateway. No act claim, no exchange: this is what a non-agent caller gets.
          const steps = await callGateway(live, r.token, fetchImpl, { tool: AIRLINE_RECORD });
          const first = steps[0]?.response?.status;
          ws.userLogin.steps.push(...steps);
          ws.userLogin.trace = traceOf(ws, steps, r.token);
          ws.userLogin.denied = first == null ? null : first >= 400 || steps.some((x) => x.response?.status >= 400);
        }
      } catch (e) { ws.userLogin = { claims: null, steps: [], error: failed(e).error, denied: null }; }
      return done('Signed in. Returning to Personal Agent.');
    }
    if (p.as === 'assistant') {
      // Same as the connector: swap the code, act for the user with that assistant's app, then ask the gateway for the points.
      ws.assistant = { ...p.assistant, claims: null, points: null, error: null };
      try {
        const r = await exchangeCode(live, p.learned, { code: String(q.code ?? ''), verifier: p.verifier, client: p.client, resource: null, clientSecret: p.idp.clientSecret }, fetchImpl);
        if (!r.token) { ws.assistant.error = r.error ?? 'PingOne did not issue a token.'; return done('Sign-in failed. Returning to Personal Agent.'); }
        const d = await delegate(live, p.idp, r.token, fetchImpl);
        if (!d.token) { ws.assistant.error = d.error ?? 'The token exchange was refused.'; return done('Sign-in failed. Returning to Personal Agent.'); }
        ws.assistant.claims = d.claims ?? null;
        const ask = () => callGateway(live, d.token, fetchImpl, { tool: AIRLINE_RECORD });
        const steps = await ask().catch(() => ask());
        const resp = steps.find((x) => x.n === 9)?.response;
        let rec = null;
        try { rec = JSON.parse(String(resp?.body?.result?.content?.[0]?.text ?? '')); } catch { /* not the airline record */ }
        if (rec && rec.loyaltyPoints !== undefined) ws.assistant.points = { points: rec.loyaltyPoints, tier: rec.loyaltyTier, passenger: rec.name };
        else ws.assistant.error = `The gateway did not answer (${resp?.status ?? 'no answer'}).`;
      } catch (e) { ws.assistant.error = failed(e).error; }
      return done('Connected. Returning to Personal Agent.');
    }
    try {
      const r = await exchangeCode(live, p.learned, { code: String(q.code ?? ''), verifier: p.verifier, client: ws.liveClient, resource: p.resource, clientSecret: live.idp?.clientSecret }, fetchImpl);
      addStep(ws, r.step);
      ws.liveError = r.error ?? null;
      if (r.token && live.idp?.clientSecret) {
        const d = await delegate(live, live.idp, r.token, fetchImpl);
        for (const s of d.steps) addStep(ws, s);
        ws.liveError = d.error ?? null;
        if (d.token) { ws.liveToken = d.token; ws.liveClaims = d.claims ?? { opaque: true }; }
      } else if (r.token) { ws.liveToken = r.token; ws.liveClaims = r.claims ?? { opaque: true }; }
      // The retry: now that Personal Agent has a token, it finishes the request the user made before signing in.
      if (ws.liveToken && ws.liveAsk) await runAsk(ws);
    } catch (e) { ws.liveError = failed(e).error; }
    return done('Signed in. Returning to Personal Agent.');
  };

  // The page finished PingOne's flow itself and hands back the code and the state. Only the workspace that
  // started the sign-in can finish it, and each state works once.
  app.post('/api/live/signin/complete', limited, async (req, res) => {
    const state = String(req.body?.state ?? '');
    const p = pending.get(state);
    if (!p || Date.now() - p.at > PENDING_MS || p.wsId !== req.ws.id) return res.status(400).json({ error: 'Unknown or expired sign-in. Start again.' });
    pending.delete(state);
    const ws = workspaces.find(p.wsId);
    if (!ws) return res.status(400).json({ error: 'Unknown or expired sign-in. Start again.' });
    const q = req.body?.error ? { error: String(req.body.error).slice(0, 60) } : { code: String(req.body?.code ?? '') };
    try { res.json({ ok: true, message: await finishSignIn(p, ws, q) }); } catch (e) { res.status(502).json(failed(e)); }
  });

  // Steps 7 and 8. The call that was refused in step 1, now with the token.
  app.post('/api/live/call', async (req, res) => {
    if (!liveReady(req, res)) return;
    const ws = req.ws;
    if (!ws.liveToken) return res.status(409).json({ error: 'sign in first' });
    try {
      await runAsk(ws);
      res.json({ ok: true });
    } catch (e) { res.status(502).json(failed(e)); }
  });

  app.post('/api/signin', (req, res) => {
    if (req.ws.gatewayMode === 'live') return res.status(409).json({ error: 'use the live steps below, not the persona sign-in', detail: 'In Real mode Personal Agent registers, then you sign in at the gateway authorization server.' });
    const key = picker ? req.body?.persona : 'finance';
    if (!PERSONAS[key]) return res.status(400).json({ error: 'unknown persona' });
    req.ws.user = key;
    res.json({ signedIn: true, trace: signInTrace(key) });
  });

  app.post('/api/signout', (req, res) => {
    req.ws.user = null;
    clearLive(req.ws);
    req.ws.tokens = {};
    req.ws.pending = {};
    res.json({ signedIn: false });
  });

  app.post('/api/request', async (req, res) => {
    const ws = req.ws;
    if (!ws.user) return res.status(401).json({ error: 'sign in first' });
    const tool = req.body?.tool;
    const args = req.body?.args ?? {};
    if (!TOOLS[tool]) return res.status(400).json({ error: 'unknown tool' });
    if (typeof args !== 'object' || Array.isArray(args)) return res.status(400).json({ error: 'args must be an object' });

    const via = req.body?.via ?? 'muse';
    if (!CHANNELS.includes(via)) return res.status(400).json({ error: 'unknown channel' });

    const now = Date.now();
    const token = ws.tokens[via];
    if (!token) {
      res.set('WWW-Authenticate', 'Bearer error="invalid_token", resource_metadata="https://muse.example/.well-known/oauth-protected-resource"');
      return res.status(401).json({ error: 'invalid_token', detail: 'The gateway needs an access token for this caller.', client: via });
    }
    const d = decide(ws, { tool, args, now, via, protect: token.protect });
    const entry = {
      id: randomUUID(),
      at: new Date(now).toISOString(),
      tool,
      persona: ws.user,
      actor: d.protect.actor,
      outcome: d.outcome,
      signals: [...d.protect.signals, ...d.detect.signals],
      rules: [d.protect.rule, d.coarse.rule, d.fine?.rule].filter(Boolean),
    };
    if (d.outcome === 'held') {
      // The hold keeps who it was held for and the member record and limit it was judged with, so an approval later books it on those facts
      // (the page may change the tier or limit meanwhile). `approval.transaction` is what a face approval will sign, shown in the dialog; the
      // signed copy (with its own time and nonce) is issued when the approval starts (recognize.js).
      const hold = { tool, args, actor: entry.actor, sub: ws.user, member: ws.member, limit: ws.agentLimit };
      ws.holds.set(entry.id, hold);
      entry.approval = { transaction: approvalFields({ holdId: entry.id, hold, sub: ws.user }) };
    }
    if (d.outcome === 'allowed') entry.result = runTool(tool, args);
    // "What Privilege did", Mock: what the simulated gateway computed for this call. It rides on the reply and the booking, not on the activity log entry.
    const authorizeFor = tool === 'flights.book' ? mockAuthorize({ flightId: flightId(args.flightId), fine: d.fine, actor: d.protect.actor, member: ws.member, limit: ws.agentLimit }) : null;
    const trace = mockCallTrace({ tool, args, d, authorize: authorizeFor, result: entry.result, rules: entry.rules });
    if (tool === 'flights.book') {
      // The Authorize rule's stand-in: it saw the catalogue fare, not the quote. A stopped booking never reaches runTool, so the ledger stays empty.
      entry.authorize = authorizeFor;
      ws.booking = { ...mockBooking({ flightId: flightId(args.flightId), quoted: args.quoted, fine: d.fine, outcome: d.outcome, rules: entry.rules, result: entry.result, actor: d.protect.actor, member: ws.member, limit: ws.agentLimit, holdId: d.outcome === 'held' ? entry.id : null }), trace, ...(entry.approval ? { approval: entry.approval } : {}) };
      if (d.outcome === 'allowed') ws.bookings.push({ flightId: entry.result.flightId, fare: entry.result.fare, confirmation: entry.result.confirmationNumber, mode: 'mock', at: entry.at });
    }
    record(ws, entry);
    res.json({ ...entry, detect: d.detect.steps, protect: d.protect, coarse: d.coarse, fine: d.fine, trace });
  });

  // The caller got a 401 from the gateway, so it asks PingOne for a token. PingOne has Sam signed in, then asks Protect
  // (through DaVinci) who is calling. A person gets a token. An agent needs Sam's consent first.
  app.post('/api/authorize', async (req, res) => {
    const ws = req.ws;
    if (!ws.user) return res.status(401).json({ error: 'sign in first' });
    const client = req.body?.client;
    if (!CHANNELS.includes(client)) return res.status(400).json({ error: 'unknown channel' });
    const name = client === 'muse' ? 'Personal Agent' : 'Sam in the browser';
    const steps = [
      `${name} sends an authorization request to PingOne`,
      'PingOne has Sam signed in (simulated)',
      'PingOne runs the DaVinci flow, which calls Protect',
    ];
    const verdict = await protect.assess(client, { userName: ws.user, sessionId: createHash('sha256').update(ws.id).digest('hex').slice(0, 16), risk: ws.mockRisk });
    steps.push(verdict.rule);
    if (verdict.deny) return res.status(403).json({ status: 'denied', steps, signals: verdict.signals });
    if (verdict.actor === 'human' && verdict.face) {
      // Mock MEDIUM risk: a step-up with a face check (simulated PingOne Recognize) instead of a block. /api/consent takes the answer.
      ws.pending[client] = verdict;
      steps.push('PingOne asks Sam for a face check before it issues the token');
      return res.json({ status: 'face_required', actor: 'human', steps, signals: verdict.signals, prompt: 'Protect rated this sign-in MEDIUM risk. Confirm it is you with a face check.' });
    }
    if (verdict.actor === 'human') {
      ws.tokens[client] = { protect: verdict };
      steps.push('Not Personal Agent, so PingOne assumes a person and issues the token');
      return res.json({ status: 'issued', actor: 'human', steps, signals: verdict.signals });
    }
    ws.pending[client] = verdict;
    steps.push('Personal Agent is a bot, so PingOne asks Sam for consent');
    res.json({
      status: 'consent_required',
      actor: 'agent',
      steps,
      signals: verdict.signals,
      prompt: 'This is a bot. Do you consent to let it act on your behalf?',
    });
  });

  app.post('/api/consent', (req, res) => {
    const ws = req.ws;
    const client = req.body?.client;
    const verdict = ws.pending[client];
    if (!verdict) return res.status(404).json({ error: 'no consent is pending for that caller' });
    delete ws.pending[client];
    if (req.body?.approve !== true) return res.status(403).json({ status: 'denied', steps: ['Sam declined. No token was issued'] });
    // Consent for the agent, and a MEDIUM-risk step-up, are given with a face check (simulated PingOne Recognize). No match, no token.
    if (req.body?.face !== 'match') return res.status(403).json({ status: 'denied', steps: ['The face check did not match (simulated PingOne Recognize). No token was issued'] });
    ws.tokens[client] = { protect: verdict };
    if (verdict.actor === 'human') return res.json({ status: 'issued', actor: 'human', steps: ['Sam passed a face check (simulated PingOne Recognize)', 'PingOne issues the token to Sam in the browser'] });
    res.json({ status: 'issued', actor: 'agent', steps: ['Sam consented with a face check (simulated PingOne Recognize)', 'PingOne issues the token to Personal Agent'] });
  });

  app.post('/api/approve/:id', (req, res) => {
    const ws = req.ws;
    // Holds are Mock only, and an approval is a signed-in person's: Real, or nobody signed in (a sign-out or mode switch keeps the holds), is refused.
    if (ws.gatewayMode === 'live') return res.status(409).json({ error: 'in Real, Muse does not approve a held call' });
    if (!ws.user) return res.status(401).json({ error: 'sign in first' });
    const hold = ws.holds.get(req.params.id);
    if (!hold) return res.status(404).json({ error: 'nothing held with that id' });
    // method 'face': the approval starts here. The face check is asked to sign a transaction issued now (fresh time and nonce) for the user the
    // call was held for; the simulated gateway then checks the signed copy against THIS request: the hold id in the path, the user signed in
    // now, the hold's tool and arguments (recognize.js checkApproval). No match, or a failed check, leaves the call held.
    // Anything else is the simulated CIBA push, which also refuses a different user than the one the call was held for.
    const method = req.body?.method === 'face' ? 'face' : 'ciba';
    let approval = null;
    if (method === 'ciba' && hold.sub !== ws.user) return res.status(403).json({ error: 'approval_rejected', detail: 'This call was held for another user. The call is still held.', field: 'sub', id: req.params.id });
    if (method === 'face') {
      const now = Date.now();
      const issued = approvalTransaction({ holdId: req.params.id, hold, sub: hold.sub, now });
      const face = simulatedFaceCheck(issued, { match: req.body?.face === 'match' });
      if (!face.match) return res.status(403).json({ error: 'face_no_match', detail: 'The face check did not match (simulated PingOne Recognize). The call is still held.', id: req.params.id });
      ws.usedApprovals ??= new Set();
      const expected = { ...approvalFields({ holdId: req.params.id, hold, sub: ws.user }), nonce: issued.nonce };
      const check = checkApproval(face.signed, expected, { now, used: ws.usedApprovals });
      if (!check.ok) return res.status(403).json({ error: 'approval_rejected', detail: `The gateway refused the approval: ${check.reason}. The call is still held.`, field: check.field, id: req.params.id });
      ws.usedApprovals.add(face.signed.nonce);
      approval = { transaction: face.signed, check };
    }
    ws.holds.delete(req.params.id);
    const entry = {
      id: req.params.id,
      at: new Date().toISOString(),
      tool: hold.tool,
      persona: ws.user,
      actor: hold.actor,
      outcome: 'approved',
      signals: [],
      rules: [method === 'face' ? `Sam approved this call with a face check (simulated PingOne Recognize); the gateway checked the approval: ${approval.check.reason}` : 'A person approved this call (simulated CIBA)'],
      result: runTool(hold.tool, hold.args),
      approvedBy: method,
    };
    const trace = approvedTrace({ tool: hold.tool, args: hold.args, result: entry.result, method, check: approval?.check });
    record(ws, entry);
    if (hold.tool === 'flights.book') {
      ws.booking = { ...mockBooking({ flightId: entry.result.flightId, quoted: hold.args.quoted, fine: { result: 'allow' }, outcome: 'allowed', result: entry.result, actor: hold.actor, member: hold.member, limit: hold.limit, approvedBy: method, approval }), trace };
      ws.bookings.push({ flightId: entry.result.flightId, fare: entry.result.fare, confirmation: entry.result.confirmationNumber, mode: 'mock', at: entry.at });
    }
    res.json({ ...entry, trace });
  });

  // The connect card's own reset: clears only the last assistant result, so the card can start over.
  app.post('/api/assistant/reset', (req, res) => {
    req.ws.assistant = null;
    res.json({ reset: true });
  });
  app.post('/api/reset', (req, res) => {
    const ws = req.ws;
    ws.user = null;
    ws.gatewayMode = live ? 'live' : 'mock';
    ws.discovery = null;
    clearLive(ws);
    ws.calls = [];
    ws.decisions = [];
    ws.holds.clear();
    ws.tokens = {};
    ws.pending = {};
    res.json({ reset: true });
  });

  if (existsSync(DIST)) {
    app.use(express.static(DIST));
    app.use((req, res, next) => {
      if (req.method !== 'GET' || req.path.startsWith('/api/')) return next();
      res.sendFile(path.join(DIST, 'index.html'));
    });
  }

  app.use((err, req, res, next) => {
    if (res.headersSent) return next(err);
    if (err.type === 'entity.parse.failed' || err.status === 400) return res.status(400).json({ error: 'bad request' });
    res.status(500).json({ error: 'server error' });
  });

  return app;
}

export function start(env = process.env) {
  // MODE=mock: mock-only. MODE=live: the owner's real build, so it needs ALLOW_LIVE=1. Anything else is refused.
  if (env.MODE && env.MODE !== 'mock' && !(env.MODE === 'live' && env.ALLOW_LIVE === '1')) {
    throw new Error('MODE must be "mock", or "live" with ALLOW_LIVE=1');
  }
  const bind = env.MUSE_BIND ?? '127.0.0.1';
  if (!LOOPBACK_BINDS.has(bind) && env.MUSE_HOSTED !== '1') {
    throw new Error('refusing to bind a non-loopback address without MUSE_HOSTED=1');
  }
  return createApp(env).listen(Number(env.PORT ?? 5100), bind);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  // Your own settings (see .env.example). Values already in the environment win; no .env means the mock demo.
  if (typeof process.loadEnvFile === 'function' && existsSync('.env')) process.loadEnvFile('.env');
  const server = start();
  server.on('listening', () => console.log(`Personal Agent listening on port ${server.address().port} (MODE=${process.env.MODE ?? 'mock'}, ${process.env.MUSE_HOSTED === '1' ? 'hosted' : 'local'})`));
}
