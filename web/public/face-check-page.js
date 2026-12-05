// The face check page's controller (face-check.html). An ES module with its browser parts passed in, so
// web/src/test/face-check-page.test.js can drive it with a fake server and a fake scanner.
// Rules it keeps: the settings are fetched again on every Start (a switch to Mock or a sign-out elsewhere stops it);
// one scan at a time; a scan that was replaced or reset can no longer write a result; the result is labelled with the
// action the scan STARTED with; Diagnostics never shows the JWT, a picture or the user id.
// approval: the held booking's id, for the booking approval (face-approve.html, framed in the demo's face dialog): the settings
// come from POST /api/recognize/approval { holdId } with the transaction the server issued for that hold, Check signs it, and each result
// goes to onResult as { ok, mode, title, code?, signedMatches? } (never the JWT).
import { explainRecognizeError, describeRecognizeJwt } from './face-check-errors.js';

export const SDK = 'https://d3hz8ozgrmhn4r.cloudfront.net/sdk-web-components/3.2.0/index.js';
export const SDK_SRI = 'sha512-ihsvn61JAQ2AVabXznTooDHwqxeOvqUbxfREHiK5RUKEF6qRZIfxrJD51KCHbAyn11OlbHTvXm7lCYGtmC3WjQ==';

export const maskId = (s) => (typeof s === 'string' && s.length > 8 ? `${s.slice(0, 4)}…${s.slice(-4)}` : '(hidden)');

// Scrub text for Diagnostics: JWT-like strings, long data runs and every given secret (the user id) are replaced.
export function makeScrub(getSecrets) {
  return (t) => {
    let out = String(t ?? '').replace(/eyJ[\w-]+\.[\w-]+\.[\w-]+/g, '[jwt]').replace(/[A-Za-z0-9+/=_-]{120,}/g, '[long data]');
    for (const s of getSecrets()) if (typeof s === 'string' && s.length >= 4) out = out.split(s).join(maskId(s));
    return out.slice(0, 400);
  };
}

const ICON = {
  error: '<svg class="notice__icon" viewBox="0 0 24 24" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="2" d="M12 3 2 21h20L12 3zm0 7v5m0 3v.5"/></svg>',
  warn: '<svg class="notice__icon" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9" fill="none" stroke="currentColor" stroke-width="2"/><path stroke="currentColor" stroke-width="2" d="M12 7v6m0 3v.5"/></svg>',
  info: '<svg class="notice__icon" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9" fill="none" stroke="currentColor" stroke-width="2"/><path stroke="currentColor" stroke-width="2" d="M12 11v6m0-10v.5"/></svg>',
  ok: '<svg class="notice__icon" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9" fill="none" stroke="currentColor" stroke-width="2"/><path fill="none" stroke="currentColor" stroke-width="2" d="m8 12 3 3 5-6"/></svg>',
};

// Records what the Recognize service says over its WebSocket or fetch, through scrub. Installed once per window.
function installWire(win, noteNow, scrubNow) {
  // The wrappers are installed once per window; they report to the controller created last.
  win.__faceCheckWire = { note: noteNow, scrub: scrubNow };
  if (win.__faceCheckWireInstalled) return;
  win.__faceCheckWireInstalled = true;
  const note = (x) => win.__faceCheckWire.note(x);
  const scrub = (t) => win.__faceCheckWire.scrub(t);
  const Native = win.WebSocket;
  if (Native) {
    const Wrapped = function (url, protocols) {
      const ws = protocols === undefined ? new Native(url) : new Native(url, protocols);
      note({ ws: 'open-requested', host: String(url).replace(/^(wss?:\/\/[^/]+)(\/[^?]*)?.*$/, '$1$2') });
      ws.addEventListener('open', () => note({ ws: 'open' }));
      ws.addEventListener('message', (e) => note(typeof e.data === 'string' ? { ws: 'recv', text: scrub(e.data) } : { ws: 'recv-binary', bytes: e.data.byteLength ?? e.data.size }));
      ws.addEventListener('close', (e) => note({ ws: 'close', code: e.code, reason: scrub(e.reason), clean: e.wasClean }));
      ws.addEventListener('error', () => note({ ws: 'error' }));
      const send = ws.send.bind(ws);
      ws.send = (d) => { note(typeof d === 'string' ? { ws: 'sent', text: scrub(d) } : { ws: 'sent-binary', bytes: d.byteLength ?? d.size }); return send(d); };
      return ws;
    };
    Wrapped.prototype = Native.prototype;
    Object.assign(Wrapped, { CONNECTING: 0, OPEN: 1, CLOSING: 2, CLOSED: 3 });
    win.WebSocket = Wrapped;
  }
  const nativeFetch = win.fetch?.bind(win);
  if (nativeFetch) {
    win.fetch = async (input, init) => {
      const url = String(typeof input === 'object' && input && 'url' in input ? input.url : input);
      if (!/keyless\.technology/.test(url)) return nativeFetch(input, init);
      const where = url.replace(/^(https?:\/\/[^/]+)(\/[^?]*)?.*$/, '$1$2');
      try {
        const res = await nativeFetch(input, init);
        const x = { fetch: `${init?.method ?? 'GET'} ${where}`, status: res.status };
        if (!res.ok) { try { x.body = scrub(await res.clone().text()); } catch { /* unreadable */ } }
        note(x); return res;
      } catch (err) { note({ fetch: `${init?.method ?? 'GET'} ${where}`, failed: scrub(err.message) }); throw err; }
    };
  }
  win.document.addEventListener('securitypolicyviolation', (e) => note({ csp: e.effectiveDirective, blocked: String(e.blockedURI).split('?')[0] }));
}

export function defaultLoadSdk(doc) {
  let p = null;
  return () => {
    p ??= new Promise((resolve, reject) => {
      const s = doc.createElement('script');
      s.type = 'module'; s.crossOrigin = 'anonymous'; s.integrity = SDK_SRI; s.src = SDK;
      s.onload = () => resolve(); s.onerror = () => { p = null; reject(new Error('sdk')); };
      doc.head.append(s);
    });
    return p;
  };
}

export function createFaceCheck({ doc = document, win = window, fetchConfig, loadSdk, approval = null, onResult = null } = {}) {
  const $ = (id) => doc.getElementById(id);
  const getConfig = fetchConfig ?? (approval
    ? async () => { const r = await win.fetch('/api/recognize/approval', { method: 'POST', headers: { accept: 'application/json', 'content-type': 'application/json' }, body: JSON.stringify({ holdId: approval }), cache: 'no-store' }); return r.json(); }
    : async () => { const r = await win.fetch('/api/recognize/config', { headers: { accept: 'application/json' }, cache: 'no-store' }); return r.json(); });
  const report = (r) => { try { onResult?.(r); } catch { /* the page's own handler */ } };
  const sdk = loadSdk ?? defaultLoadSdk(doc);
  let cfg = null; let action = 'auth'; let events = []; let run = 0; let busy = false; let current = null;
  const wire = [];
  const scrub = makeScrub(() => [cfg?.username]);
  const note = (x) => { if (wire.length < 80) wire.push({ t: Math.round(win.performance?.now?.() ?? 0), ...x }); };
  installWire(win, note, scrub);

  function notice(tone, title, body, act) {
    const el = doc.createElement('div');
    el.className = 'notice'; el.dataset.tone = tone;
    el.setAttribute('role', tone === 'error' ? 'alert' : 'status');
    el.innerHTML = ICON[tone] ?? ICON.info;
    const t = doc.createElement('div'); t.className = 'notice__title'; t.textContent = title;
    const b = doc.createElement('div'); b.className = 'notice__body'; b.textContent = body;
    el.append(t, b);
    if (act) { const a = doc.createElement('button'); a.type = 'button'; a.className = 'notice__act'; a.textContent = act.label; a.addEventListener('click', act.run); el.append(a); }
    return el;
  }
  function showDiag(component, extra = {}) {
    const out = { when: new Date().toISOString(), component, customer: cfg?.customer ?? null, service: cfg?.serviceUrl ?? null, user: maskId(cfg?.username), browser: win.navigator?.userAgent ?? '', secureContext: Boolean(win.isSecureContext), events, wire: wire.filter((w) => !/binary/.test(w.ws ?? '')).slice(-30), binaryFrames: wire.filter((w) => /binary/.test(w.ws ?? '')).length, ...extra };
    const text = JSON.stringify(out, null, 2);
    const id = cfg?.username;
    $('fc-diag-out').textContent = typeof id === 'string' && id.length >= 4 ? text.split(id).join(maskId(id)) : text;
  }
  function setAction(a) {
    if (busy) return;
    action = a;
    $('fc-enrol').setAttribute('aria-pressed', String(a === 'enroll'));
    $('fc-check').setAttribute('aria-pressed', String(a === 'auth'));
  }
  function ready(on, why) {
    $('fc-start').setAttribute('aria-disabled', String(!on));
    $('fc-start-why').textContent = on ? '' : why;
  }
  function lock(on) {
    busy = on;
    for (const id of ['fc-enrol', 'fc-check']) $(id).disabled = on;
    if (on) ready(false, 'A face check is running.'); else if (cfg?.enabled && cfg?.username) ready(true, '');
  }

  // Draws the state notice for a config; true when a scan may start.
  function apply(c) {
    cfg = c;
    const state = $('fc-state'); state.replaceChildren();
    const chip = $('fc-mode-chip');
    if (!c) { state.append(notice('error', 'Could not reach Personal Agent', 'Check the lab is running, then reload this page.')); ready(false, 'Personal Agent is not reachable.'); return false; }
    if (!c.enabled && c.reason === 'mock') {
      chip.textContent = 'Mock'; chip.dataset.tone = 'neutral';
      state.append(notice('info', 'The face check runs in Real only', 'Mock never loads the scanner or uses the camera. Its face approvals are simulated in the booking flow. Switch to Real on the Personal Agent page to use this page.'));
      $('fc-who').textContent = ''; ready(false, 'Real only: switch to Real on the Personal Agent page.'); return false;
    }
    chip.textContent = 'Real'; chip.dataset.tone = 'info';
    if (!c.enabled && c.reason === 'no_hold') {
      state.append(notice('info', 'Nothing is waiting for approval', 'The gateway is not holding a booking for you now. Run a booking in Book a flight; when the gateway holds it, approve it here.'));
      $('fc-who').textContent = ''; ready(false, 'Nothing is held.'); return false;
    }
    if (!c.enabled && c.reason === 'other_user') {
      state.append(notice('warn', 'This booking was held for another user', 'Sign in as the user the booking was held for, then try again.'));
      $('fc-who').textContent = ''; ready(false, 'Held for another user.'); return false;
    }
    if (!c.enabled) {
      state.append(notice('warn', 'PingOne Recognize is not set up here', 'Set MUSE_RECOGNIZE=1, MUSE_RECOGNIZE_CUSTOMER and MUSE_RECOGNIZE_SERVICE_URL (from the Recognize dashboard, Access Control tab) in Personal Agent\'s .env, restart it, then reload this page.'));
      $('fc-who').textContent = ''; ready(false, 'Recognize is not set up.'); return false;
    }
    if (!c.username) {
      state.append(approval
        ? notice('warn', 'Sign in first', 'The face is tied to the signed-in PingOne user. Close this dialog, sign in again, then approve the booking again.')
        : notice('warn', 'Sign in first', 'The face is tied to the signed-in PingOne user. Sign in as Sam on the Personal Agent page, then come back and reload this page.', { label: 'Open Personal Agent', run: () => { win.location.href = '/'; } }));
      $('fc-who').textContent = ''; ready(false, 'Sign in on the Personal Agent page first.'); return false;
    }
    const who = $('fc-who'); who.replaceChildren();
    who.append('Signed-in PingOne user ', Object.assign(doc.createElement('code'), { textContent: maskId(c.username) }), ' · Recognize customer ', Object.assign(doc.createElement('code'), { textContent: c.customer }));
    ready(true, ''); return true;
  }

  async function load() {
    let c = null;
    try { c = await getConfig(); } catch { c = null; }
    apply(c);
  }

  async function start() {
    if (busy || $('fc-start').getAttribute('aria-disabled') === 'true') return;
    const mode = action;
    const component = mode === 'enroll' ? 'kl-enroll' : 'kl-auth';
    const myRun = ++run;
    lock(true);
    events = []; wire.length = 0;
    const result = $('fc-result'); result.replaceChildren();
    $('fc-stage').replaceChildren(); current = null;
    // The settings again: a switch to Mock, a sign-out or another user since the page loaded stops the scan here.
    const before = cfg?.username;
    let fresh = null;
    try { fresh = await getConfig(); } catch { fresh = null; }
    if (myRun !== run) return;
    if (!apply(fresh) || fresh.username !== before) {
      if (fresh?.enabled && fresh.username && fresh.username !== before) result.append(notice('warn', 'A different user is signed in now', 'Check the user above, then press Start face check again.'));
      lock(false); return;
    }
    try { await sdk(); } catch {
      if (myRun !== run) return;
      result.append(notice('error', 'The scanner did not load', 'The browser could not download PingOne Recognize\'s scanner, or it failed its integrity check. Check the network, then Try again.', { label: 'Try again', run: start }));
      lock(false); showDiag(component); return;
    }
    if (myRun !== run) return;
    const el = doc.createElement(component);
    const dark = doc.documentElement.getAttribute('data-theme') === 'dark' || (!doc.documentElement.hasAttribute('data-theme') && Boolean(win.matchMedia?.('(prefers-color-scheme: dark)').matches));
    const set = { customer: cfg.customer, username: cfg.username, 'ws-url': cfg.serviceUrl, 'service-url': cfg.serviceUrl, lang: 'en', size: '375', theme: dark ? 'dark' : 'light' };
    if (mode === 'auth') {
      const n = Array.from(win.crypto.getRandomValues(new Uint8Array(12)), (x) => x.toString(16).padStart(2, '0')).join('');
      set['transaction-data'] = approval && typeof cfg.transactionData === 'string' ? cfg.transactionData : JSON.stringify({ v: 1, purpose: 'face_check_test', nonce: n });
    }
    for (const [k, v] of Object.entries(set)) el.setAttribute(k, v);
    el.setAttribute('enable-camera-instructions', '');
    const mine = () => myRun === run && current === el;
    el.addEventListener('success', (e) => {
      if (!mine()) return;
      events.push({ at: 'success' });
      const d = describeRecognizeJwt(e.detail?.jwt);
      // Whether Recognize signed exactly the transaction it was given (the JWT's td claim); only for an approval Check.
      const td = d.ok ? d.claims.td : undefined;
      const signedMatches = approval && mode === 'auth' ? (typeof td === 'string' ? td === cfg.transactionData : false) : undefined;
      const title = mode === 'enroll' ? 'Face enrolled' : 'Face recognised';
      const body = mode === 'enroll' ? `Recognize now has a face on record for this PingOne user. Choose Check to ${approval ? 'approve the booking' : 'test it'}.`
        : approval ? `Recognize matched the face and signed the booking details${signedMatches ? '' : ' (the signed result did not carry them as issued)'}. The booking is still held: the gateway does not check face approvals yet.`
          : 'Recognize matched the face and signed the result. Nothing checks this JWT yet: the gateway check is planned.';
      result.replaceChildren(notice('ok', title, body));
      if (d.ok) {
        const dl = doc.createElement('dl'); dl.className = 'kv';
        // The user id is masked in every value, including inside a claim such as td (the signed booking holds it).
        const hide = (t) => (typeof cfg?.username === 'string' && cfg.username.length >= 4 ? t.split(cfg.username).join(maskId(cfg.username)) : t);
        const row = (k, v) => { const dt = doc.createElement('dt'); dt.textContent = k; const dd = doc.createElement('dd'); const c = doc.createElement('code'); c.textContent = hide(typeof v === 'string' ? v : JSON.stringify(v)); dd.append(c); dl.append(dt, dd); };
        row('Signing algorithm', `${d.alg ?? '?'} (key ${d.kid ?? '?'})`);
        row('Claims', d.claimNames.join(', '));
        for (const [k, v] of Object.entries(d.claims)) row(k, v);
        row('Single-use id (jti)', d.hasJti ? 'present' : 'none');
        if (d.expiresInSeconds != null) row('Expires in', `${d.expiresInSeconds} s`);
        row('JWT length', `${d.length} characters (the token itself is not shown)`);
        result.append(dl);
      }
      lock(false);
      showDiag(component, { jwt: d.ok ? { alg: d.alg, kid: d.kid, claimNames: d.claimNames, hasJti: d.hasJti } : d });
      report({ ok: true, mode, title, ...(signedMatches === undefined ? {} : { signedMatches }) });
    });
    el.addEventListener('error', (e) => {
      if (!mine()) return;
      const code = e.message ?? e.detail?.message ?? e.detail?.code ?? '';
      const x = explainRecognizeError(code);
      events.push({ at: 'error', code: x.code });
      result.replaceChildren(notice('error', x.title, `${x.body} (Recognize code: ${x.code})`, { label: 'Try again', run: start }));
      lock(false);
      showDiag(component); win.setTimeout(() => { if (mine()) showDiag(component); }, 600);
      report({ ok: false, mode, title: x.title, code: x.code });
    });
    current = el;
    $('fc-stage').append(el);
    events.push({ at: 'started', tag: component });
    showDiag(component);
  }

  function reset() {
    run += 1; current = null;
    $('fc-stage').replaceChildren();
    $('fc-result').replaceChildren(Object.assign(doc.createElement('p'), { className: 'fc-who', textContent: 'Nothing yet. Start a face check.' }));
    events = []; wire.length = 0;
    lock(false);
    showDiag(action === 'enroll' ? 'kl-enroll' : 'kl-auth');
  }

  $('fc-enrol').addEventListener('click', () => setAction('enroll'));
  $('fc-check').addEventListener('click', () => setAction('auth'));
  $('fc-start').addEventListener('click', start);
  $('fc-reset').addEventListener('click', reset);
  return { load, start, reset, setAction, scrub, get busy() { return busy; } };
}
