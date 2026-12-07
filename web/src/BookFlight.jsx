import { useEffect, useRef, useState } from 'react';
import MuseFlow from './MuseFlow.jsx';
import Json from './components/JsonPane.jsx';
import GatewayTrace from './gateway-trace/GatewayTrace.jsx';
import { exchangesOf } from './gatewayExchanges.js';
import { expectFor, parseDollars } from './bookingExpect.js';
import { ApproveButtons } from './FaceCheck.jsx';

// "Book a flight": Muse -> Agent Gateway -> PingOne Authorize, under two rules from two owners. Both modes use this panel.
// Mock runs the existing local gateway and a simulated Authorize (labelled so everywhere). Real sends the same call to the owner's gateway.
// The numbers (limit, threshold, tiers, fares) come from /api/flights; nothing is hard-coded here.
const CALLERS = [
  { id: 'agent', label: 'Personal Agent (AI agent)' },
  { id: 'human', label: 'Sam directly, no agent' },
];

// The nine scenarios of the contract in talk-track order, then row 10: a user with no airlineMemberTier (not premium). What the rules say should
// happen is worded by expectFor() from the fare, the limit in force and the row's tier, so it follows the Test controls card.
const ROWS = [
  { n: 1, caller: 'agent', flight: 'SH103', member: 'standard' },
  { n: 2, caller: 'agent', flight: 'SH104', member: 'standard' },
  { n: 3, caller: 'agent', flight: 'SH106', member: 'standard' },
  { n: 4, caller: 'agent', flight: 'SH107', member: 'premium' },
  { n: 5, caller: 'human', flight: 'SH106', member: 'standard' },
  { n: 6, caller: 'human', flight: 'SH108', member: 'standard' },
  { n: 7, caller: 'human', flight: 'SH107', member: 'standard' },
  { n: 8, caller: 'human', flight: 'SH107', member: 'premium' },
  { n: 9, caller: 'agent', flight: 'SH107', member: 'standard' },
  { n: 10, caller: 'human', flight: 'SH107', member: 'none' },
];
// The row the Real face-approval steps point at: the first agent row (held at the consent gate when it passes both rules).
const HOWTO_ROW = ROWS.find((r) => r.caller === 'agent');
// Real: what the demo user's airlineMemberTier must be for the row to behave as listed (the owner flips it in the PingOne tenant).
const REAL_TIER = { premium: 'Premier Gold expected', standard: 'Premier Silver expected', none: 'no airlineMemberTier expected' };

const MOCK_TIER = { premium: 'Premium (Gold)', standard: 'Standard (Silver)', none: 'No tier set' };

// The keys that decide a booking, marked on every hop's raw pane (Authorize's inputs, the fare, the answer).
const HOP_HOT = ['ToolName', 'Amount', 'AgentSpendLimit', 'ActClientId', 'flight_number', 'fare', 'rulesDenied', 'status'];
const mfaOff = () => { try { return window.localStorage.getItem('muse.p1mfa') === '0'; } catch { return false; } };
const money = (n) => `$${n}`;

// onApprove: a booking held at the consent gate can be approved. Mock (simulated 428): on the phone or with a simulated face check.
// Real (the gateway's 428): with a real PingOne Recognize face check, which does not release it yet (the gateway check is not built).
// faceNote: the latest Real face check result for a hold, { holdId, lines }; shown only on the banner of that hold.
function Banner({ b, onApprove, busy, faceNote }) {
  if (!b) return null;
  const canApprove = b.status === 'consent_pending' && b.holdId && onApprove;
  const real = b.mode === 'live';
  const stopped = b.status === 'denied' && b.rulesDenied.length > 0;
  const kind = stopped ? 'stop' : b.status === 'booked' ? (b.unexpected ? 'warn' : 'ok') : b.status === 'error' ? 'warn' : 'info';
  return (
    <section className={`bk-banner bk-banner--${kind}`} role={stopped ? 'alert' : 'status'} data-testid="booking-banner" data-status={b.status}>
      <h3 data-testid="booking-headline">{b.headline}</h3>
      {b.subheading && <p className="bk-sub" data-testid="booking-subheading">{b.subheading}</p>}
      {stopped ? (
        <>
          <ul className="bk-lines">{b.lines.map((l) => <li key={l}>{l}</li>)}</ul>
          <p data-testid="booking-nothing">Nothing was booked.</p>
        </>
      ) : <p>{b.message}</p>}
      {canApprove && <ApproveButtons hold={{ id: b.holdId, approval: b.approval, real }} onApprove={onApprove} busy={busy} where="banner" real={real} />}
      {canApprove && real && faceNote?.holdId === b.holdId && (
        <div className="bk-face" role="status" data-testid="booking-face-note">
          <p><strong>Face approval (PingOne Recognize)</strong></p>
          <ul className="bk-lines">{faceNote.lines.map((l) => <li key={l}>{l}</li>)}</ul>
        </div>
      )}
      <p className="bk-chips">
        {b.chip && <span className="bk-chip bk-chip--sim" data-testid="booking-chip">{b.chip}</span>}
        {b.rulesDenied.map((r) => <span key={r.code} className="bk-chip" title={r.name}>{r.code}</span>)}
      </p>
    </section>
  );
}

function Trace({ hops }) {
  const [open, setOpen] = useState(null);
  return (
    <ol className="bk-trace" aria-label="Trace" data-testid="booking-trace">
      {hops.map((h) => (
        <li key={h.n} className={`bk-hop bk-hop--${h.state}`}>
          <button type="button" className="bk-hop__head" aria-expanded={open === h.n} onClick={() => setOpen(open === h.n ? null : h.n)}>
            <b>{h.n}</b> <span>{h.from} &rarr; {h.to}</span> <strong>{h.title}</strong>
            {h.simulated && <span className="bk-chip bk-chip--sim">simulated</span>}
            <span className={`bk-state bk-state--${h.state}`}>{h.state === 'stop' ? 'stopped' : h.state === 'held' ? 'held' : h.state === 'unknown' ? 'not reported' : h.state === 'skipped' ? 'not reached' : 'ok'}</span>
          </button>
          <p className="small">{h.summary}</p>
          {open === h.n && <Json value={h.raw} label={`Hop ${h.n} raw`} testId={`hop-${h.n}`} hot={HOP_HOT} />}
        </li>
      ))}
    </ol>
  );
}

// The Test controls card: one control for both modes, for the two PingOne fields that decide a booking. Mock sets the Mock PingOne user (the
// server's member) and the Mock agent limit. Real writes the PingOne user attributes airlineMemberTier and agentSpendLimit on the owner's demo
// users (one write per user) and shows what PingOne says it holds afterwards (a read-back), never what was asked for.
const TIER_BUTTONS = [
  { key: 'premium', label: 'Premier Gold', hint: 'premium' },
  { key: 'standard', label: 'Premier Silver', hint: 'standard' },
  { key: 'none', label: 'No tier set', hint: 'not premium' },
];
const LIMIT_PRESETS = [250, 500, 1000];
const heldLabel = (v) => (v === null || v === undefined ? 'No tier set' : v);
const TIER_KEY_OF = { 'Premier Gold': 'premium', 'Premier Silver': 'standard' };
const limitLabel = (n, dflt) => (n === null || n === undefined ? `default ($${dflt})` : `$${n}`);

export function TierCard({ live, session, info, api, busy, onChanged, onHeldLimit }) {
  const [state, setState] = useState(null);     // GET /api/booking/tier
  const [result, setResult] = useState(null);   // the last change or read in Real
  const [working, setWorking] = useState(false);
  const [problem, setProblem] = useState(null);
  const [custom, setCustom] = useState('');
  const [customProblem, setCustomProblem] = useState(null);
  const inputRef = useRef(null);
  const refocus = useRef(false);
  const attribute = info?.rules?.tierAttribute ?? 'airlineMemberTier';
  const limitAttribute = info?.rules?.limitAttribute ?? 'agentSpendLimit';
  const dflt = info?.rules?.agentLimit ?? 500;
  const threshold = info?.rules?.premiumThreshold ?? 750;
  const load = () => api('GET', '/api/booking/tier').then(setState).catch(() => setState(null));
  useEffect(() => { load(); }, [api, live]); // eslint-disable-line react-hooks/exhaustive-deps
  const configured = state?.configured === true;
  // MUSE_TIER_ENABLE=read on a public URL: in Real the card shows what PingOne holds and nothing here writes. Mock controls (this visitor only) still work.
  const readOnly = live && state?.readOnly === true;
  const users = (result ?? state?.last)?.users ?? [];
  const readAll = users.length > 0 && users.every((u) => u.known);
  const tiers = [...new Set(users.map((u) => u.value ?? null))];
  const limits = [...new Set(users.map((u) => u.limit ?? null))];
  const tierMixed = live && readAll && tiers.length > 1;
  const limitMixed = live && readAll && limits.length > 1;
  const heldKey = live ? (readAll && tiers.length === 1 ? (tiers[0] === null ? 'none' : TIER_KEY_OF[tiers[0]] ?? null) : null) : session.member;
  // The limit in force: a number, or null for "the default" (empty field in Real, not set in Mock); undefined when Real has not read it.
  const heldLimit = live ? (readAll && limits.length === 1 ? limits[0] : undefined) : (session.agentLimitIsDefault ? null : session.agentLimit);
  const effective = heldLimit === undefined ? undefined : heldLimit === null ? dflt : heldLimit;
  useEffect(() => { onHeldLimit?.(effective); }, [effective]); // eslint-disable-line react-hooks/exhaustive-deps

  const send = async (path, body) => {
    setWorking(true); setProblem(null);
    try {
      const r = await api('POST', path, body);
      if (live) setResult(r);
      await load(); await onChanged?.();
      return true;
    } catch (e) {
      // A refused or failed write still carries the honest per-user answer; show it, never a success.
      if (e.body?.users) { setResult(e.body); await load(); } else setProblem(e.message);
      return false;
    } finally { setWorking(false); }
  };
  const read = () => send('/api/booking/tier/read');
  useEffect(() => { if (live && configured) read(); }, [live, configured]); // eslint-disable-line react-hooks/exhaustive-deps
  const off = busy || working || (live && !configured);
  const noWrite = off || readOnly;
  // The controls are disabled while a change runs, which drops keyboard focus; put it back on the amount box after Apply.
  useEffect(() => { if (!working && refocus.current) { refocus.current = false; inputRef.current?.focus(); } }, [working]);

  const applyCustom = async (e) => {
    e.preventDefault();
    const p = parseDollars(custom, info?.rules?.limitMin, info?.rules?.limitMax);
    if (!p.ok) { setCustomProblem(p.message); return; }
    setCustomProblem(null);
    refocus.current = true;
    if (await send('/api/booking/tier', { limit: p.n })) setCustom('');
  };

  const currentTier = live
    ? (readAll ? (tierMixed ? 'The demo users differ' : heldLabel(tiers[0])) : users.length ? 'Could not read every user' : configured ? 'Reading PingOne...' : 'Not available')
    : heldLabel(info?.members?.find((m) => m.key === session.member)?.tier);
  const currentLimit = live
    ? (readAll ? (limitMixed ? 'The demo users differ' : limitLabel(limits[0], dflt)) : users.length ? 'Could not read every user' : configured ? 'Reading PingOne...' : 'Not available')
    : limitLabel(heldLimit, dflt);

  return (
    <section className="bk-tier" aria-label="Test controls" data-testid="tier-card" data-mode={live ? 'real' : 'mock'}>
      <h3>Test controls</h3>
      <p className="small muted">
        {live
          ? <>Real. Writes two fields on your PingOne demo users, <code>{attribute}</code> and <code>{limitAttribute}</code>, then reads them back. Authorize reads both live, so run the booking again to see the decision change.</>
          : <>Simulated. Sets the Mock PingOne user and the Mock agent limit that the stand-in Authorize reads (they mimic <code>{attribute}</code> and <code>{limitAttribute}</code>). Nothing leaves this machine.</>}
      </p>
      <p className="bk-tier__now" data-testid="tier-current">
        <strong>{live ? 'PingOne holds' : 'Mock PingOne user holds'}:</strong>
        <span>Tier <span className="bk-chip" data-testid="tier-value">{currentTier}</span></span>
        <span>Agent limit <span className="bk-chip" data-testid="limit-value">{currentLimit}</span></span>
        {live && configured && state?.last?.at && <span className="small muted"> read {new Date(state.last.at).toLocaleTimeString()}</span>}
      </p>

      <div className="bk-tier__group" role="group" aria-labelledby="bk-tier-legend">
        <h4 id="bk-tier-legend">Member tier</h4>
        <p className="small muted">The airline's rule: only premium members (Premier Gold) can book over ${threshold}.</p>
        <div className="bk-tier__btns">
          {TIER_BUTTONS.map((b) => (
            <button key={b.key} type="button" aria-pressed={heldKey === b.key} disabled={noWrite} onClick={() => send('/api/booking/tier', { member: b.key })} data-testid={`tier-${b.key}`}>
              {b.label}<span className="small"> ({b.hint})</span>
            </button>
          ))}
          {live && <button type="button" onClick={read} disabled={off} data-testid="tier-read" title="Read what PingOne holds now. Changes nothing.">Check PingOne</button>}
        </div>
      </div>

      <div className="bk-tier__group" role="group" aria-labelledby="bk-limit-legend">
        <h4 id="bk-limit-legend">Agent spend limit</h4>
        <p className="small muted">This is the user's own cap, in dollars, for tickets bought by an AI agent. A booking the person makes directly is not limited by it.</p>
        <div className="bk-tier__btns">
          {LIMIT_PRESETS.map((n) => (
            <button key={n} type="button" aria-pressed={heldLimit === n} disabled={noWrite} onClick={() => send('/api/booking/tier', { limit: n })} data-testid={`limit-${n}`}>${n}</button>
          ))}
          <button type="button" aria-pressed={heldLimit === null} disabled={noWrite} onClick={() => send('/api/booking/tier', { limit: 'default' })} data-testid="limit-default" title={`Clear the field: Authorize then uses its default of $${dflt}`}>Default (${dflt})</button>
        </div>
        <form className="bk-tier__custom" onSubmit={applyCustom} noValidate>
          <label className="field"><span>Custom amount, whole dollars</span>
            <input ref={inputRef} type="text" inputMode="numeric" autoComplete="off" value={custom} disabled={noWrite} maxLength={12} placeholder="for example 750"
              onChange={(e) => { setCustom(e.target.value); setCustomProblem(null); }}
              aria-invalid={customProblem ? 'true' : undefined} aria-describedby={customProblem ? 'bk-limit-problem' : undefined} data-testid="limit-input" />
          </label>
          <button type="submit" disabled={noWrite} data-testid="limit-apply">Apply</button>
        </form>
        {customProblem && <p id="bk-limit-problem" className="small bk-tier__bad" role="alert" data-testid="limit-error">{customProblem}</p>}
      </div>

      {readOnly && <p className="small bk-tier__off" role="status" data-testid="tier-readonly">{state.readOnlyMessage ?? 'Read-only here: change the tier and limit on the local Muse page.'}</p>}
      {live && !configured && (
        <p className="small bk-tier__off" role="status" data-testid="tier-unconfigured">
          {state?.needs?.length > 0
            ? <>Switching is off until these are set in Muse's own <code>.env</code>, then restart Muse: {state.needs.map((n, i) => <span key={n}>{i > 0 && ', '}<code>{n}</code></span>)}. See <code>.env.example</code>.{state.explanation && !state.explanation.startsWith('Not configured') ? ` ${state.explanation}` : ''}</>
            : <>Switching is off. {state?.explanation ?? 'The test controls are not configured.'}</>}
          {' '}You can still change the fields in PingOne yourself and run the rows.
        </p>
      )}
      {tierMixed && <p className="small bk-tier__off" role="status">The demo users hold different tiers. Press a tier to set them all the same.</p>}
      {limitMixed && <p className="small bk-tier__off" role="status">The demo users hold different agent limits. Press a limit to set them all the same.</p>}
      {problem && <p className="small bk-tier__bad" role="alert" data-testid="tier-error">{problem}</p>}
      <div aria-live="polite" data-testid="tier-result">
        {live && result && (
          <>
            {result.error && <p className="small bk-tier__bad" role="alert">{result.error}</p>}
            {result.summary && <p className={`small ${result.ok ? 'bk-tier__ok' : 'bk-tier__bad'}`}>{result.ok ? 'Verified. ' : 'Not verified. '}{result.summary}</p>}
            {result.users?.length > 0 && (
              <ul className="small bk-tier__users">
                {result.users.map((u) => (
                  <li key={u.label}>{u.label}: {u.known ? `${heldLabel(u.value)}, agent limit ${limitLabel(u.limit, dflt)}` : 'unknown'}{u.verified === true ? ' (verified)' : u.verified === false ? ' (NOT verified)' : ''}{u.writeError ? `. ${u.writeError}` : ''}{u.readError ? `. ${u.readError}` : ''}</li>
                ))}
              </ul>
            )}
          </>
        )}
        {!live && <p className="small muted">The scenario rows below set their own tier when you run them and use the limit above; the card follows.</p>}
      </div>
    </section>
  );
}

export default function BookFlight({ session, api, busy, guarded, signInWith, bookMock, onReset, onTierChanged, onApprove, faceNote }) {
  const live = session.mode === 'live';
  const [info, setInfo] = useState(null);
  const [caller, setCaller] = useState('agent');
  const [flight, setFlight] = useState('SH106');
  const [diagram, setDiagram] = useState(false);
  const [heldLimit, setHeldLimit] = useState(undefined); // Real: the limit PingOne holds (the card reports it); Mock: the Mock limit
  useEffect(() => { api('GET', '/api/flights').then(setInfo).catch(() => setInfo(null)); }, [api]);
  const b = session.booking ?? null;
  const ledger = session.bookings ?? [];
  const fares = Object.fromEntries((info?.flights ?? []).map((f) => [f.id, f.fare]));
  const cities = Object.fromEntries((info?.flights ?? []).filter((f) => f.city).map((f) => [f.id, f.city]));
  // People pick a place and a price, not a flight id: the id is small secondary text. A flight with no city (older data) falls back to its id.
  const placeOf = (id) => cities[id] ?? id;
  const userOk = !live || session.live?.userLogin;
  const member = session.member ?? 'standard';
  const limitNow = heldLimit ?? info?.rules?.agentLimit; // until Real has been read, Authorize's default

  const runReal = async (flightId, who, quoted) => {
    const r = await api('POST', '/api/live/ask', { scenario: 'book', flightId, channel: who === 'human' ? 'user' : 'agent', ...(quoted !== undefined ? { quoted } : {}) });
    if (r.state !== 'auth_required') return;
    if (who === 'human') await signInWith({ as: 'user', mfa: mfaOff() ? 'off' : 'on' });
    else { await api('POST', '/api/live/register'); await signInWith({ mfa: mfaOff() ? 'off' : 'on' }); }
  };
  const run = (flightId, who, mem, quoted) => guarded(async () => {
    if (live) await runReal(flightId, who, quoted);
    else await bookMock({ flightId, caller: who, member: mem, quoted });
  });

  return (
    <section className="bookflight" aria-label="Book a flight" data-testid="book-flight">
      <h2>Book a flight</h2>
      <p className="muted small">
        {live
          ? 'Real. Muse calls your Agent Gateway for book_airline_flight. The gateway asks PingOne Authorize, and Authorize applies the two rules below. Authorize reads the member tier itself, from the PingOne user attribute airlineMemberTier. Setup is owner-run; until you have run it this is unproven.'
          : 'Simulated. A local gateway and a stand-in for PingOne Authorize apply the same two rules. No tenant is contacted. Switch to Real to send the call to your own gateway.'}
      </p>

      <div className="bk-rules" aria-label="The two rules">
        {(info?.ruleCards ?? []).map((c) => (
          <article key={c.id} className={`bk-rule bk-rule--${c.id}`} data-testid={`rule-card-${c.id}`}>
            <h3 data-testid={`rule-line-${c.id}`}>{c.short}: {c.id === 'agent_spend_limit' && limitNow !== undefined ? `No tickets bought by an AI agent over ${money(limitNow)}` : c.line}</h3>
            <p className="small muted">Owner: {c.owner}. Authorize rule <code>{c.code}</code>.</p>
            <p className="small">{c.id === 'agent_spend_limit' ? `Applies only when an AI agent is acting. The limit is your own setting (default $${info.rules.agentLimit}). Exactly the limit passes.` : `Applies to every caller. Authorize reads the member tier from the PingOne user attribute ${info.rules.tierAttribute}. Premium means: ${info.rules.premiumTiers.join(', ')}. Any other value, an empty value or no attribute is not premium. Exactly $${info.rules.premiumThreshold} passes.`}</p>
          </article>
        ))}
      </div>

      <TierCard live={live} session={session} info={info} api={api} busy={busy} onChanged={onTierChanged} onHeldLimit={setHeldLimit} />

      <div className="bk-who" role="group" aria-label="Who is booking">
        <label className="field"><span>Who is booking</span>
          <select value={caller} onChange={(e) => setCaller(e.target.value)} disabled={busy} data-testid="who-select">
            {CALLERS.map((c) => <option key={c.id} value={c.id} disabled={c.id === 'human' && !userOk}>{c.label}</option>)}
          </select>
        </label>
        {live ? (
          <p className="small" data-testid="gateway-facts">
            <strong>As the gateway sees it:</strong>{' '}
            {b?.facts?.agentSpendLimit !== undefined
              ? `agent spend limit ${money(b.facts.agentSpendLimit)}${b.facts.profileSource === 'default' ? ' (default member record)' : ''}`
              : 'not reported yet. Run a row first.'}
            <br />
            <strong>Member tier:</strong> {b?.facts?.memberTier ?? 'not reported to Muse'}. Source: {info?.rules?.tierSourceReal ?? 'PingOne user attribute airlineMemberTier (read by Authorize)'}.
            {' '}Use the Test controls card to set the member tier and the agent limit on the demo users.
          </p>
        ) : null}
      </div>

      <h3>Scenarios</h3>
      <div className="bk-table-wrap">
        <table className="bk-table" data-testid="scenario-table">
          <thead><tr><th>#</th><th>Caller</th><th>Destination and price</th><th>Member tier</th><th>Rules say</th><th /></tr></thead>
          <tbody>
            {ROWS.map((r) => (
              <tr key={r.n} data-testid={`row-${r.n}`}>
                <td>{r.n}</td>
                <td>{r.caller === 'agent' ? 'AI agent' : 'Sam, direct'}</td>
                <td data-testid={`row-label-${r.n}`}>{placeOf(r.flight)} {fares[r.flight] !== undefined && <b>{money(fares[r.flight])}</b>} {cities[r.flight] && <small className="muted" data-testid={`row-id-${r.n}`}>{r.flight}</small>}</td>
                <td>{live ? <span className="small muted" title="Set on the PingOne user, read by Authorize">{REAL_TIER[r.member]}</span> : MOCK_TIER[r.member]}</td>
                <td className="small" data-testid={`expect-${r.n}`}>{expectFor(r, { fare: fares[r.flight], limit: limitNow, threshold: info?.rules?.premiumThreshold })}</td>
                <td><button type="button" onClick={() => run(r.flight, r.caller, r.member)} disabled={busy || (r.caller === 'human' && !userOk)} data-testid={`run-${r.n}`} aria-label={`Run: ${r.caller === 'agent' ? 'Agent' : 'Sam'}, ${placeOf(r.flight)}${fares[r.flight] !== undefined ? `, ${money(fares[r.flight])}` : ''}`}>Run</button></td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {live && !userOk && <p className="small muted">Sam-direct rows need the user sign-in app (MUSE_USER_CLIENT_ID); it is not configured.</p>}
      <p className="small muted">
        {live
          ? 'A booking that passes both rules still meets the consent gate: the gateway answers HTTP 428 and nothing is booked yet.'
          : 'As in Real, an agent\'s booking that passes both rules meets the consent gate (a simulated HTTP 428): nothing is booked until Sam approves it, on the phone (simulated CIBA) or with a face check (simulated PingOne Recognize). A booking Sam makes directly is not held.'}
      </p>

      {live && (
        <div className="bk-howto" data-testid="face-howto">
          <h3>Try face approval (PingOne Recognize)</h3>
          <ol className="small">
            <li>Run row {HOWTO_ROW.n} ({placeOf(HOWTO_ROW.flight)}{fares[HOWTO_ROW.flight] !== undefined ? `, ${money(fares[HOWTO_ROW.flight])}` : ''}, AI agent). The first time, sign in when asked, then press Run again.</li>
            <li>It passes both rules within the default {money(info?.rules?.agentLimit ?? 500)} agent limit, so the gateway holds it (HTTP 428). If Test controls shows a lower limit, it is blocked instead. On the result below, press <strong>Approve with your face (PingOne Recognize)</strong>.</li>
            <li>The first time, choose <strong>Enrol</strong>, press Start and follow the scanner. Then choose <strong>Check</strong> and press Start.</li>
            <li>The result shows on the booking. It stays held even after a match: the gateway does not check face approvals yet, so nothing is booked.</li>
          </ol>
        </div>
      )}

      <div className="bk-picker" role="group" aria-label="Pick any destination">
        <label className="field"><span>Any destination</span>
          <select value={flight} onChange={(e) => setFlight(e.target.value)} disabled={busy} data-testid="flight-select">
            {(info?.flights ?? []).map((f) => <option key={f.id} value={f.id}>{f.city ? `${f.city}, ${money(f.fare)} (${f.id}, ${f.route})` : `${f.id} ${f.route} ${money(f.fare)}`}</option>)}
          </select>
        </label>
        <button type="button" onClick={() => run(flight, caller, member)} disabled={busy || (caller === 'human' && !userOk)} data-testid="run-picked">Book it</button>
        <button type="button" onClick={onReset} disabled={busy} data-testid="book-reset" title="Clear this session: the trace, the ledger and the sign-in">Reset</button>
        <button type="button" onClick={() => run('SH107', 'agent', 'standard', 100)} disabled={busy} data-testid="run-lie" title="Muse sends amount 100. The fare that is judged is still the catalogue's.">Book {placeOf('SH107')} but claim $100 (try to lie)</button>
      </div>

      <Banner b={b} onApprove={onApprove} busy={busy} faceNote={faceNote} />
      {b && <Trace hops={b.hops} />}
      <GatewayTrace exchanges={exchangesOf(b?.trace, live ? 'real' : 'mock')} source={live ? 'real' : 'mock'} />

      <section className="bk-ledger" aria-label="Bookings made this session" data-testid="ledger">
        <h3>Bookings made this session</h3>
        {ledger.length === 0 ? <p data-testid="ledger-empty">Nothing booked.</p> : (
          <ul>{ledger.map((l) => <li key={l.confirmation ?? l.at}>{placeOf(l.flightId)} {money(l.fare)} {cities[l.flightId] && <small className="muted">{l.flightId}</small>} <code>{l.confirmation}</code> <span className="small muted">{l.mode === 'live' ? 'Real' : 'simulated'}</span></li>)}</ul>
        )}
      </section>

      <button type="button" className="bk-diagram-toggle" aria-expanded={diagram} onClick={() => setDiagram(!diagram)} data-testid="diagram-toggle">{diagram ? 'Hide' : 'Show'} the diagram</button>
      {diagram && <MuseFlow only="booking-rules-flow" />}
    </section>
  );
}
