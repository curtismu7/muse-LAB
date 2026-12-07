import { useCallback, useEffect, useRef, useState, lazy, Suspense } from 'react';
import PersonalAgentFlow from './PersonalAgentFlow.jsx';
import PatternFlow from './PatternFlow.jsx';
import TalkTrackDialog from "./talk-track/TalkTrackDialog.jsx";
import talkMd from "../../docs/talk-track.md?raw";
import DiscoveryPanel from './DiscoveryPanel.jsx';
import AssistantConnect from './AssistantConnect.jsx';
import UserLoginPanel from './UserLoginPanel.jsx';
import BookFlight from './BookFlight.jsx';
import GatewayTrace from './gateway-trace/GatewayTrace.jsx';
import { exchangesOf } from './gatewayExchanges.js';
import Json from './components/JsonPane.jsx';
import FaceCheckModal, { ApproveButtons, RealFaceApproval, realFaceSteps } from './FaceCheck.jsx';
// Loaded when someone signs in: it carries Ping's DaVinci client SDK.
const SignInModal = lazy(() => import('./SignInModal.jsx'));
import Frame, { PageTitle } from './Frame.jsx';

import fs from 'node:fs';
const LAB_VERSION = (() => { try { return JSON.parse(fs.readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version || null; } catch { return null; } })();
import { parseIntent } from './intent.js';
import ConnectMuseAi from './ConnectMuseAi.jsx';
import { PROMPT_GROUPS, TRY_ONE, promptById, greetingFor } from './prompts.js';

async function api(method, path, body) {
  const res = await fetch(path, {
    method,
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(json.detail ?? json.error ?? `request failed (${res.status})`), { status: res.status, body: json });
  return json;
}

const TABS = [
  { id: 'activity', label: 'Activity', icon: 'list' },
  { id: 'policy', label: 'Policy', icon: 'shield' },
  { id: 'trace', label: 'Sign-in trace', icon: 'clock' },
];

const detectedBy = (claims) => (claims?.protect_agent === 'HIGH' ? 'detected' : claims?.act ? 'undetected' : 'neither');
const AGENT_NOTE = { detected: 'Detected by Protect', undetected: 'Identified from the client id', neither: 'No agent signal' };

const OUTCOME_LABEL = {
  allowed: 'Allowed',
  held: 'Held for approval',
  blocked: 'Blocked',
  approved: 'Approved by a person',
};

const CALLERS = [
  { id: 'muse', label: 'Personal Agent (agent)' },
  { id: 'browser', label: 'Sam (typing directly)' },
];

// Mock only: the risk the simulated PingOne Protect gives the next authorization. MEDIUM asks for a face check instead of blocking.
const RISKS = [
  { id: 'LOW', label: 'Low' },
  { id: 'MEDIUM', label: 'Medium: face check' },
  { id: 'HIGH', label: 'High: blocked' },
];

function callerLine(actor) {
  return actor === 'human' ? 'Caller: Sam, a person in the browser' : 'Caller: Personal Agent, an agent';
}

const ICON_PATHS = {
  chat: 'M4 5h16v11H8l-4 4V5z',
  list: 'M5 6h14M5 12h14M5 18h9',
  shield: 'M12 3l7 3v6c0 4.5-3 7.6-7 9-4-1.4-7-4.5-7-9V6l7-3z',
  clock: 'M12 6v6l4 2M12 3a9 9 0 110 18 9 9 0 010-18z',
};

function Icon({ name, size = 18 }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={ICON_PATHS[name]} />
    </svg>
  );
}

// The keys that matter in a tool's simulated answer: did it happen (booked, queued, saved), the confirmation, and the money.
const RESULT_HOT = ['booked', 'queued', 'saved', 'confirmationNumber', 'fare', 'amount', 'payee', 'simulated'];

function Outcome({ value }) {
  return <span className={`badge badge-${value}`}>{OUTCOME_LABEL[value] ?? value}</span>;
}

function MuseReply({ entry, onApprove, busy }) {
  // A flag, not `entry.outcome === 'held' && <ApproveButtons/>` inline: the meta repo's UI-pattern check reads that shape as a view switch
  // and would take this reply for the app's only view (AI-DEMO-Standalone scripts/check-ui-patterns.mjs).
  const held = entry.outcome === 'held';
  return (
    <div className="bubble muse">
      <Outcome value={entry.outcome} />
      <p className="small muted">{callerLine(entry.actor)}</p>
      <ul className="rules">
        {entry.rules.map((r) => <li key={r}>{r}</li>)}
        {entry.signals?.length > 0 && <li>Personal Agent check: {entry.signals.join(', ')}</li>}
      </ul>
      {entry.result && <Json value={entry.result} label="Tool result" testId={`result-${entry.id}`} hot={RESULT_HOT} />}
      {held && <ApproveButtons hold={entry} onApprove={onApprove} busy={busy} />}
    </div>
  );
}

// The All prompts list (criterion 21): a pick sends at once through the chat's one handler. Browsing the closed list with the arrow keys
// or by typing a letter sends nothing (some browsers fire a change on each of those keys): Enter sends the prompt reached, Escape cancels (WCAG 3.2.2).
const SEND_KEYS = new Set(['Enter', 'Escape', 'Tab', ' ']);
function PromptPicker({ onPick, busy }) {
  const lastKey = useRef({ k: '', at: 0 });
  const [pending, setPending] = useState(null);
  const send = (id) => { setPending(null); const p = promptById(id); if (p) onPick(p.text); };
  const change = (e) => {
    const el = e.target;
    const id = el.value;
    if (busy || !promptById(id)) { el.value = ''; setPending(null); return; }
    const k = lastKey.current;
    if (k.k && !SEND_KEYS.has(k.k) && Date.now() - k.at < 200) { setPending(id); return; } // a change right after a key: browsing
    el.value = ''; // back on the heading, so the same prompt can be picked again
    send(id);
  };
  const keys = (e) => {
    lastKey.current = { k: e.key, at: Date.now() };
    if (pending == null) return;
    if (e.key === 'Enter') { e.preventDefault(); const id = e.target.value; e.target.value = ''; send(id); }
    else if (e.key === 'Escape') { e.preventDefault(); e.target.value = ''; setPending(null); }
  };
  return (
    <div className="all-prompts">
      <label htmlFor="all-prompts" className="small muted">All prompts</label>
      <select id="all-prompts" defaultValue="" onChange={change} onKeyDown={keys} disabled={busy}
        onBlur={(e) => { if (pending != null) { e.target.value = ''; setPending(null); } }}
        aria-describedby={pending ? 'all-prompts-hint' : undefined} title={busy ? 'Personal Agent is working. Wait for its answer.' : undefined}>
        <option value="" disabled>Pick a prompt to send</option>
        {PROMPT_GROUPS.map((g) => (
          <optgroup key={g.label} label={g.label}>
            {g.items.map((p) => <option key={p.id} value={p.id}>{p.text}</option>)}
          </optgroup>
        ))}
      </select>
      <span id="all-prompts-hint" className="small muted" role="status">{pending ? `Press Enter to send "${promptById(pending)?.text}", Escape to cancel.` : ''}</span>
    </div>
  );
}

function StepsReply({ title, steps }) {
  return (
    <div className="bubble muse steps">
      <strong className="small">{title}</strong>
      <ol className="small">{steps.map((t) => <li key={t}>{t}</li>)}</ol>
    </div>
  );
}

// The frame is the shared FloatingDialog (owner 2026-11-09): modal, drag by the title bar, resize, pop out. It has no close button and
// no Escape, as before: the answer is one of the buttons. Consent is given with a face check (simulated PingOne Recognize, owner 2026-12-04).
// ask: { prompt, resolve('match' | 'no_match' | 'decline') }.
export function ConsentModal({ ask }) {
  return (
    <FaceCheckModal ask={{
      title: 'Personal Agent is a bot', prompt: ask.prompt, declineLabel: 'No, do not allow', testId: 'consent-modal', resolve: ask.resolve,
      note: 'Protect detected the agent client Personal Agent. You consent with a face check. Simulated PingOne Recognize: no camera is used and no real PingOne consent is recorded.',
    }} />
  );
}

export default function App() {
  // Drag the divider before the identity panel to resize it; the width persists.
  const onSideHandleDown = useCallback((e) => {
    e.preventDefault();
    const app = e.target.closest('.app');
    if (!app) return;
    const move = (ev) => {
      ev.preventDefault();
      const rect = app.getBoundingClientRect();
      const w = Math.min(Math.max(rect.right - ev.clientX, 220), rect.width * 0.45);
      app.style.setProperty('--side-w', `${w}px`);
    };
    const up = () => {
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
      try {
        const w = parseFloat(getComputedStyle(app).getPropertyValue('--side-w'));
        if (w) localStorage.setItem('muse.sideW', String(w));
      } catch { /* none */ }
    };
    try {
      const saved = parseFloat(localStorage.getItem('muse.sideW'));
      if (saved) app.style.setProperty('--side-w', `${saved}px`);
    } catch { /* none */ }
    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up, { once: true });
  }, []);
  const [session, setSession] = useState(null);
  const [persona, setPersona] = useState('staff');
  const [trace, setTrace] = useState(null);
  const [feed, setFeed] = useState([]);
  const [tab, setTab] = useState('activity');
  const [presenter, setPresenter] = useState(false);
  const [error, setError] = useState(null);
  // The pi.flow Sign in dialog: open while PingOne's flow runs. The promise settles when the user finishes or cancels.
  const [piflow, setPiflow] = useState(null);
  const signInWith = (body) => api('POST', '/api/live/signin', { ...body, piflow: true }).then((r) => new Promise((resolve) => setPiflow({ config: r.piflow, resolve })));
  const closePiflow = (result) => setPiflow((cur) => { cur?.resolve(result); return null; });
  const [busy, setBusy] = useState(false);
  const [draft, setDraft] = useState('');
  const [via, setVia] = useState('muse');
  const [consentAsk, setConsentAsk] = useState(null);
  const [faceAsk, setFaceAsk] = useState(null);
  const [realFace, setRealFace] = useState(null);
  const [realFaceNote, setRealFaceNote] = useState(null);
  const feedEnd = useRef(null);
  const refresh = useCallback(async () => {
    try {
      setSession(await api('GET', '/api/session'));
      setError(null);
    } catch (e) {
      setError(e.message);
    }
  }, []);

  useEffect(() => { refresh(); }, [refresh]);
  // Rule 19: the Mock/Real toggle. Real is disabled with the server's reason while the live settings are incomplete.
  const [modeInfo, setModeInfo] = useState(null);
  useEffect(() => { api('GET', '/api/info').then(setModeInfo).catch(() => setModeInfo(null)); }, []);
  // The airline's flight list, so a typed "book a flight to London" can be matched to a flight (intent.js). Display data, the same in both modes.
  const [flights, setFlights] = useState([]);
  useEffect(() => { api('GET', '/api/flights').then((r) => setFlights(r.flights ?? [])).catch(() => setFlights([])); }, []);
  const realAvailable = modeInfo ? modeInfo.realAvailable !== false : null; // null = not loaded yet
  const switching = useRef(false);
  const setMode = async (next) => {
    if (switching.current || !session) return;
    const current = session.mode === 'live' ? 'real' : 'mock';
    if (next === current) return;
    if (next === 'real' && realAvailable === false) return; // Real is disabled with the reason; the button is too
    switching.current = true;
    try {
      await api('POST', '/api/mode', { source: next });
      setTrace(null);
      setFeed([]);
      await refresh();
      api('GET', '/api/info').then(setModeInfo).catch(() => {});
    } catch (e) {
      setError(e.message);
    } finally {
      switching.current = false;
    }
  };
  // The site's name comes from customer.config (the session carries it): browser tab title and the band.
  useEffect(() => { if (session?.customer?.brandName) document.title = `${session.customer.brandName}: personal agent demo`; }, [session?.customer?.brandName]);
  useEffect(() => { feedEnd.current?.scrollIntoView({ block: 'end' }); }, [feed]);

  async function guarded(action) {
    setBusy(true);
    try {
      await action();
      await refresh();
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  }

  const push = (msg) => setFeed((f) => [...f, { id: crypto.randomUUID(), ...msg }]);

  const signIn = () => guarded(async () => {
    const r = await api('POST', '/api/signin', session?.picker ? { persona } : {});
    setTrace(r.trace); // the greeting (greetingFor) says who Personal Agent now acts for
  });

  const signOut = () => guarded(async () => { await api('POST', '/api/signout'); setTrace(null); setFeed([]); });
  const reset = () => guarded(async () => { await api('POST', '/api/reset'); setTrace(null); setFeed([]); });

  // The gateway answers 401 until the caller has a token. Then the caller asks PingOne, which logs Sam in, asks Protect who is
  // calling, and for Personal Agent puts up the consent modal. After the token is issued the same call is retried.
  async function callTool(body) {
    try {
      return await api('POST', '/api/request', body);
    } catch (e) {
      if (e.status !== 401 || e.body?.error !== 'invalid_token') throw e;
    }
    const who = body.via === 'muse' ? 'Personal Agent' : 'Sam';
    push({ kind: 'steps', title: 'Gateway answered 401: no token', steps: [`${who} asks PingOne for one.`] });
    let auth;
    try {
      auth = await api('POST', '/api/authorize', { client: body.via });
    } catch (e) {
      if (e.body?.steps) push({ kind: 'steps', title: 'PingOne refused', steps: e.body.steps });
      throw e;
    }
    push({ kind: 'steps', title: 'PingOne authorization', steps: auth.steps });
    // Consent for the agent, and a MEDIUM-risk sign-in, are answered with a face check (simulated PingOne Recognize).
    if (auth.status === 'consent_required' || auth.status === 'face_required') {
      const consent = auth.status === 'consent_required';
      const answer = await new Promise((resolve) => (consent
        ? setConsentAsk({ prompt: auth.prompt, resolve })
        : setFaceAsk({ title: 'Confirm it is you', prompt: auth.prompt, declineLabel: 'Cancel', testId: 'stepup-modal', resolve,
          note: 'Simulated PingOne Recognize: no camera is used and nothing leaves this machine. In Real, the DaVinci sign-in flow runs the selfie check before PingOne issues the token.' })));
      setConsentAsk(null); setFaceAsk(null);
      try {
        const done = await api('POST', '/api/consent', { client: body.via, approve: answer !== 'decline', face: answer });
        push({ kind: 'steps', title: consent ? 'Consent' : 'Face check', steps: done.steps });
      } catch (e) {
        push({ kind: 'steps', title: consent ? 'Consent declined' : 'Face check failed', steps: e.body?.steps ?? ['No token was issued.'] });
        return null;
      }
    }
    return api('POST', '/api/request', body);
  }

  // The Book a flight panel in Mock: Sam is signed in for you, the member record is set, then the booking goes through the same
  // path as any other tool call (token, consent for the agent, gateway decision), so the chat feed shows the decision card too.
  async function bookMock({ flightId, caller, member, quoted }) {
    if (!session.signedIn) setTrace((await api('POST', '/api/signin', session.picker ? { persona } : {})).trace);
    await api('POST', '/api/member', { member });
    const via = caller === 'agent' ? 'muse' : 'browser';
    push({ kind: 'user', text: `Book ${flightId}${quoted !== undefined ? ` (claiming ${quoted})` : ''} as ${caller === 'agent' ? 'Personal Agent' : 'Sam directly'}` });
    const entry = await callTool({ tool: 'flights.book', args: { flightId, ...(quoted !== undefined ? { quoted } : {}) }, via });
    if (entry) push({ kind: 'muse', entry });
  }

  // The chat's one handler (criterion 21): Send, a Try one chip and an All prompts pick all call ask(text) with the visitor's words.
  // parseIntent reads the text to a call or to a question; a question is an agent turn and calls nothing.
  const ask = (text) => {
    const t = String(text ?? '').trim();
    if (!t || busy) return;
    const intent = parseIntent(t, flights);
    push({ kind: 'user', text: t });
    if (intent.reply) { push({ kind: 'muse', text: intent.reply }); return; }
    guarded(async () => {
      if (intent.burst) {
        for (let i = 0; i < 7; i++) {
          const entry = await callTool({ tool: 'calendar.read', args: {}, via });
          if (entry) push({ kind: 'muse', entry });
        }
        return;
      }
      const entry = await callTool({ tool: intent.tool, args: intent.args, via });
      if (entry) push({ kind: 'muse', entry });
    });
  };

  function send(e) {
    e.preventDefault();
    const text = draft.trim();
    if (!text) return;
    setDraft('');
    ask(text);
  }

  // A held call: approve on the phone (simulated CIBA) or with a face check (simulated PingOne Recognize). The face check shows what it signs;
  // no match leaves the call held. `hold` is a chat entry or the Book a flight banner: { id, approval? }.
  const approve = (hold, method = 'ciba') => guarded(async () => {
    // Real: the real scanner in the face dialog. The latest result shows on the Book a flight banner (the chat is not shown in Real); the
    // booking stays held (the gateway check is not built).
    if (hold.real && method === 'face') {
      await new Promise((close) => setRealFace({ holdId: hold.id, transaction: hold.approval?.transaction, onResult: (r) => { const lines = realFaceSteps(r); setRealFaceNote({ holdId: hold.id, lines }); }, close }));
      setRealFace(null);
      return;
    }
    let body = {};
    if (method === 'face') {
      const answer = await new Promise((resolve) => setFaceAsk({ title: 'Approve with your face', prompt: 'Personal Agent is waiting for your approval. Approve this call with a face check.', transaction: hold.approval?.transaction, declineLabel: 'Not now', testId: 'approve-face-modal', resolve }));
      setFaceAsk(null);
      if (answer === 'decline') return;
      body = { method: 'face', face: answer };
    }
    let done;
    try {
      done = await api('POST', `/api/approve/${hold.id}`, body);
    } catch (e) {
      if (e.status !== 403) throw e;
      push({ kind: 'steps', title: 'Still held', steps: [e.body?.detail ?? 'The approval failed. The call is still held.'] });
      return;
    }
    // Update the held reply in place, so its Approve buttons go away and the outcome reads Approved; the Book a flight banner follows the session.
    setFeed((f) => f.map((m) => (m.entry?.id === done.id ? { ...m, entry: done } : m)));
    await refresh();
  });

  const setRisk = (risk) => guarded(async () => {
    await api('POST', '/api/protect-risk', { risk });
    await refresh();
  });

  const [talkOpen, setTalkOpen] = useState(false);
  const talkSteps = (() => {
    const steps = []; let n = 0;
    for (const line of talkMd.split("\n")) {
      const m = line.match(/^\d+\.\s+(?:"(.+?)"|\*\*(.+?)\.\*\*\s*(.*))$/);
      if (m) { n += 1; steps.push({ id: `s${n}`, title: (m[1] || m[2]).slice(0, 60), say: m[1] || m[3] }); }
    }
    return steps.length ? steps : [{ id: "s1", title: "Talk track", say: talkMd.slice(0, 600) }];
  })();

  if (!session) {
    return (
      <Frame mode={null} current="agent">
        {error ? <p className="error" role="alert">{error}</p> : <p className="muted pad" role="status">Loading</p>}
      </Frame>
    );
  }

  // Red: PingOne's Protect (the Personal Agent agent predictor) rated the caller HIGH (protect_agent claim on the token). Blue: only the client id says it
  // is Personal Agent (act claim). Neither: no agent signal at all.
  const agentState = session.mode === 'live' && session.liveAuth?.signedIn ? detectedBy(session.liveAuth.claims) : null;
  const decisions = session.decisions ?? [];
  const lastEntry = [...feed].reverse().find((m) => m.entry)?.entry ?? null;
  // The booking has its own panel in Book a flight; this one is for every other tool the chat calls.
  const lastToolTrace = [...feed].reverse().find((m) => m.entry?.trace && m.entry.tool !== 'flights.book')?.entry.trace ?? null;

  const live = session.mode === 'live';
  // The Real-or-mock modal's lines (the old banner's facts: what is simulated, hosted or local, and in Real who signs in and where the calls go).
  const modeLines = {
    mock: `PingOne sign-in, the DaVinci detection flow, Privilege, the Authorize rules and approvals are simulated in this build, and no tenant is contacted.${session.hosted ? ' This is the hosted, mock-only build.' : ' This is the local build.'}`,
    real: `PingOne signs the user in (DaVinci, Protect, MFA on medium risk, consent), then Personal Agent acts for them through the gateway${session.live?.origin ? ` at ${session.live.origin}` : ''}, with live rules. The airline is a demo airline, so no real money moves, and a booking that passes both rules still waits at the consent gate.`,
  };
  const menu = {
    mode: { value: live ? 'real' : 'mock', onChange: setMode, realAvailable, realHint: modeInfo?.realReason },
    present: session.signedIn ? { active: presenter, onToggle: () => setPresenter((v) => !v), label: 'Presenter' } : undefined,
    talkTrack: { active: talkOpen, onToggle: () => setTalkOpen((v) => !v) },
    version: LAB_VERSION,
    onReset: session.signedIn ? () => guarded(async () => { await api('POST', '/api/reset'); setTrace(null); setFeed([]); }) : undefined,
  };

  return (
    <Frame brand={session.customer?.brandName ?? 'Personal Agent'} mode={live ? 'real' : 'mock'} current="agent" menu={menu} modeLines={modeLines} modeKey="muse-mode">
      {consentAsk && <ConsentModal ask={consentAsk} />}
      {faceAsk && <FaceCheckModal ask={faceAsk} />}
      {realFace && <RealFaceApproval ask={realFace} />}
      <div className={live ? 'app app--live' : 'app'}>
      <nav className="rail" aria-label="Sections">
        <span className="rail-logo" aria-hidden="true">M</span>
        <button type="button" className="rail-btn active" aria-label="Chat"><Icon name="chat" /></button>
        <button type="button" className="rail-btn" aria-label="Activity" onClick={() => setTab('activity')}><Icon name="list" /></button>
        <button type="button" className="rail-btn" aria-label="Policy" onClick={() => setTab('policy')}><Icon name="shield" /></button>
        <button type="button" className="rail-btn" aria-label="Sign-in trace" onClick={() => setTab('trace')}><Icon name="clock" /></button>
      </nav>

      <section className="chat">
        <PageTitle>{session.customer?.brandName ?? 'Personal Agent'}</PageTitle>
        <p className="muted">{session.customer?.agentName ?? 'Personal Agent'} is a personal agent that asks first, gets a 401, sends you to PingOne to sign in, then acts on your behalf.{session.customer?.provider ? ` Here it works with ${session.customer.provider}.` : ''}</p>

        <ConnectMuseAi session={session} api={api} />

        {presenter && session.signedIn && (
          <p className="say">Say: each reply names the gate that decided, and why. Try a payment over 500, then the burst.</p>
        )}

        {!session.signedIn ? (
          <div className="signin">
            <span className="avatar big" aria-hidden="true">M</span>
            <h2>Sign in</h2>
            <p className="muted">{session.mode === 'live' ? 'Personal Agent sends you to your sign-in provider. Signing in with PingOne today.' : 'The sign-in runs a DaVinci-shaped flow, simulated in this build.'}</p>
            <ul className="muted small" aria-label="Other sign-in providers">
              <li>PingFederate: not connected</li>
              <li>PingOne Advanced Identity Cloud (AIC): not connected</li>
            </ul>
            <DiscoveryPanel session={session} api={api} onChange={refresh} busy={busy} guarded={guarded} signInWith={signInWith} />
            <UserLoginPanel session={session} api={api} guarded={guarded} signInWith={signInWith} mfaOff={(() => { try { return window.localStorage.getItem('muse.p1mfa') === '0'; } catch { return false; } })()} />
            <AssistantConnect session={session} api={api} guarded={guarded} mfaOff={(() => { try { return window.localStorage.getItem('muse.p1mfa') === '0'; } catch { return false; } })()} />
            {session.picker && (
              <label className="field">
                <span>Persona</span>
                <select value={persona} onChange={(e) => setPersona(e.target.value)}>
                  {session.personas.map((p) => <option key={p.key} value={p.key}>{p.name}, {p.title}</option>)}
                </select>
              </label>
            )}
            {/* ui-pattern: allow P9 this Mock-only Sign in never shows with the Real-only Sign in button in DiscoveryPanel; two components, so the checker cannot see it */}
            {session.mode !== 'live' && <button type="button" className="primary" onClick={signIn} disabled={busy}>
              {session.picker ? 'Sign in' : `Sign in as Sam, Revenue accounting lead${session.customer?.provider ? ` at ${session.customer.provider}` : ''} (simulated)`}
            </button>}
          </div>
        ) : (
          <>
            <div className="feed" role="log" aria-live="polite">
              {/* The agent's first turn: drawn from the session, never stored in the feed or sent, so Reset (which clears the feed) leaves it. */}
              <div className="bubble muse greeting" data-testid="greeting">{greetingFor(session)}</div>
              {feed.map((m) => (
                m.kind === 'user'
                  ? <div key={m.id} className="bubble user">{m.text}</div>
                  : m.kind === 'steps'
                    ? <StepsReply key={m.id} title={m.title} steps={m.steps} />
                  : m.entry
                    ? <MuseReply key={m.id} entry={m.entry} onApprove={approve} busy={busy} />
                    : <div key={m.id} className="bubble muse">{m.text}</div>
              ))}
              <div ref={feedEnd} />
            </div>

            <div className="callers" role="group" aria-label="Who is calling">
              <span className="small muted">Who is calling:</span>
              {CALLERS.map((c) => (
                <button key={c.id} type="button" className={`chip ${via === c.id ? 'on' : ''}`} aria-pressed={via === c.id}
                  onClick={() => setVia(c.id)} disabled={busy}>{c.label}</button>
              ))}
            </div>

            {session.mode !== 'live' && session.protectMode !== 'live' && (
              <div className="callers" role="group" aria-label="Protect risk (simulated)" data-testid="risk-picker">
                <span className="small muted" title="PingOne Protect's risk level for the next authorization. Changing it signs the callers' tokens out, so the next call asks PingOne again.">Protect risk (simulated):</span>
                {RISKS.map((r) => (
                  <button key={r.id} type="button" className={`chip ${(session.mockRisk ?? 'LOW') === r.id ? 'on' : ''}`} aria-pressed={(session.mockRisk ?? 'LOW') === r.id}
                    onClick={() => setRisk(r.id)} disabled={busy} data-testid={`risk-${r.id}`}>{r.label}</button>
                ))}
              </div>
            )}

            <form className="composer" onSubmit={send}>
              <label className="sr-only" htmlFor="ask-muse">Ask Personal Agent</label>
              <input
                id="ask-muse"
                type="text"
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
                placeholder='Ask Personal Agent, e.g. "pay Acme 800" or "read my calendar"'
                autoComplete="off"
                disabled={busy}
              />
              {/* ui-pattern: allow P9 Send is in the signed-in view only; the two Sign in buttons are in the signed-out arm of the ternary above and never show with it */}
              <button type="submit" className="primary" disabled={busy || !draft.trim()}>Send</button>
            </form>

            <div className="prompts" role="group" aria-label="Try one">
              <span className="small muted prompts-label">Try one:</span>
              {TRY_ONE.map((p) => (
                <button type="button" key={p.id} className="chip" onClick={() => ask(p.text)} disabled={busy}>{p.text}</button>
              ))}
            </div>
            <PromptPicker onPick={ask} busy={busy} />
          </>
        )}

        {error && <p className="error" role="alert">{error}</p>}
      </section>

      <div className="col-handle" role="separator" aria-orientation="vertical" aria-label="Resize identity panel" onPointerDown={onSideHandleDown} />

      <aside className="side" aria-label="Personal Agent identity and activity">
        <div className="identity">
          <span className={`avatar ${agentState ?? ''}`} aria-hidden="true">M</span>
          <h2 className={agentState ?? ''} data-testid="muse-name" data-agent={agentState ?? ''}>Personal Agent</h2>
          {agentState && <p className={`small agent-note ${agentState}`}>{AGENT_NOTE[agentState]}</p>}
          <p className={session.signedIn ? 'status ok' : 'status'}>
            <span className="dot" aria-hidden="true" />
            {session.signedIn ? 'Connected' : 'Not connected'}
          </p>
          {session.signedIn && <p className="muted small">Acting for {session.persona.name}, {session.persona.title}</p>}
        </div>

        <div className="tabs" role="tablist">
          {TABS.map((t) => (
            <button key={t.id} type="button" role="tab" aria-selected={tab === t.id} aria-label={t.label}
              className={tab === t.id ? 'tab active' : 'tab'} onClick={() => setTab(t.id)}>
              <Icon name={t.icon} size={16} />
            </button>
          ))}
        </div>

        {tab === 'activity' && (
          <div className="panel">
            <h3>Today</h3>
            {decisions.length === 0 && <p className="muted small">No calls yet.</p>}
            <ul className="activity">
              {decisions.map((d) => (
                <li key={d.id}>
                  <span className={`tick tick-${d.outcome}`} aria-hidden="true" />
                  <div>
                    <strong>{session.tools.find((t) => t.id === d.tool)?.label ?? d.tool}</strong>
                    <span className="small muted">{new Date(d.at).toLocaleTimeString()} · {OUTCOME_LABEL[d.outcome]}</span>
                    <span className="small">{d.actor === 'human' ? 'Sam, in the browser' : 'Personal Agent, an agent'}</span>
                    {d.signals.length > 0 && <span className="small">{d.signals.join(', ')}</span>}
                  </div>
                </li>
              ))}
            </ul>
          </div>
        )}

        {tab === 'policy' && (
          <div className="panel">
            <h3>What Personal Agent may do</h3>
            <ul className="policy">
              {session.tools.map((t) => (
                <li key={t.id}>
                  <strong>{t.label}</strong>
                  <span className="small muted">Open to {t.personas.join(', ')}</span>
                </li>
              ))}
            </ul>
          </div>
        )}

        {tab === 'trace' && (
          <div className="panel">
            <h3>Sign-in trace</h3>
            {trace ? (
              <ol className="trace">
                {trace.map((s) => <li key={s.node}><span>{s.node}</span><code>{s.result}</code></li>)}
              </ol>
            ) : <p className="muted small">Sign in to see the trace.</p>}
          </div>
        )}
      </aside>

      {session.mode !== 'live' && lastToolTrace && (
        <div className="flow-row">
          <GatewayTrace exchanges={exchangesOf(lastToolTrace, 'mock')} source="mock" title="What Privilege did: the last chat request" />
        </div>
      )}

      <div className="flow-row">
        <BookFlight session={session} api={api} busy={busy} guarded={guarded} signInWith={signInWith} bookMock={bookMock} onReset={reset} onTierChanged={refresh} onApprove={approve} faceNote={realFaceNote} />
      </div>

      {session.signedIn && (
        <div className="flow-row">
          <PersonalAgentFlow lastEntry={lastEntry} />
          <PatternFlow />
        </div>
      )}
      </div>
      {piflow && <Suspense fallback={null}><SignInModal config={piflow.config} api={api} onClose={closePiflow} /></Suspense>}
      <TalkTrackDialog isOpen={talkOpen} onClose={() => setTalkOpen(false)} talk={talkSteps} />
    </Frame>
  );
}
