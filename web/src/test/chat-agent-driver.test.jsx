// Criterion 21 (the agent is a chat), spec docs/specs/2026-12-05-chat-agent-driver.md: a greeting before the first turn that comes back
// after Reset, an All prompts list and Try one chips that send at once, one handler for typed and picked text, and text the agent
// cannot act on gets a question and calls nothing.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import React from 'react';
import App from '../App.jsx';
import { PROMPT_GROUPS, TRY_ONE } from '../prompts.js';
import { parseIntent } from '../intent.js';
import fares from '../../../server/src/fares.json';

const FLIGHTS = fares.flights;
const SESSION = {
  customer: { brandName: 'Personal Agent', agentName: 'Personal Agent' }, workspaceId: 'w1', protectMode: 'mock', signedIn: true,
  persona: { key: 'finance', name: 'Sam', title: 'Revenue accounting lead' },
  picker: false, hosted: false, connector: null, pf: null, mode: 'mock', live: { available: false }, agent: { enabled: false }, discovery: null,
  liveAuth: { registered: false, signedIn: false, claims: null, steps: [], error: null, ask: null, answer: null },
  userLogin: null, assistant: null, personas: [], tools: [], decisions: [], held: [], bookings: [],
};
const answer = (status, body) => ({ ok: status < 400, status, json: async () => body });
const entry = (tool) => ({ id: crypto.randomUUID(), at: new Date(0).toISOString(), tool, actor: 'agent', outcome: 'allowed', signals: [], rules: ['ok'] });

let calls;
let session;
let hold; // when set, /api/request waits for it
function serve() {
  calls = [];
  globalThis.fetch = vi.fn(async (url, opts = {}) => {
    const body = opts.body ? JSON.parse(opts.body) : undefined;
    calls.push({ url, method: opts.method ?? 'GET', body });
    if (url === '/api/session') return answer(200, session);
    if (url === '/api/info') return answer(200, { source: 'mock', realAvailable: false, realReason: 'x' });
    if (url === '/api/flights') return answer(200, { flights: FLIGHTS });
    if (url === '/api/request') { if (hold) await hold; return answer(200, entry(body.tool)); }
    // as the server does: Reset signs the workspace out; Sign in (Mock) signs Sam in again
    if (url === '/api/reset') { session = { ...session, signedIn: false, persona: null }; return answer(200, { reset: true }); }
    if (url === '/api/signin') { session = SESSION; return answer(200, { signedIn: true, trace: [{ node: 'session issued for finance', result: 'ok' }] }); }
    return answer(200, {});
  });
}
const requests = () => calls.filter((c) => c.url === '/api/request');
globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} };
Element.prototype.scrollIntoView ??= function scrollIntoView() {}; // jsdom has none; the feed scrolls to its end on each turn

beforeEach(() => {
  window.history.replaceState(null, '', '/');
  sessionStorage.setItem('muse-mode-seen-mock', '1');
  session = SESSION;
  hold = null;
  serve();
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

async function ready() {
  render(<App />);
  const greeting = await screen.findByTestId('greeting');
  // the flight list has loaded (the booking prompts read it)
  await waitFor(() => expect(calls.some((c) => c.url === '/api/flights')).toBe(true));
  return greeting;
}
const feed = () => screen.getByRole('log');
const optionFor = (text) => within(screen.getByLabelText('All prompts')).getByRole('option', { name: text });

describe('greeting', () => {
  it('is the first turn before anything is sent: the agent, who it acts for, what it can do, and that the gates decide', async () => {
    const greeting = await ready();
    expect(feed().firstElementChild).toBe(greeting);
    const t = greeting.textContent;
    expect(t).toMatch(/Personal Agent/);
    expect(t).toMatch(/Sam/);
    expect(t).toMatch(/Revenue accounting lead/);
    expect(t).toMatch(/calendar/);
    expect(t).toMatch(/payment/);
    expect(t).toMatch(/flight/);
    expect(t).toMatch(/Privilege and the Authorize rules decide/);
    expect(t).toMatch(/approval/);
    expect(screen.queryByText(/Type a request below, or pick a prompt\. Each reply/)).toBeNull();
    expect(requests()).toHaveLength(0);
  });

  it('uses the session persona and agent name, and says "you" without a name rather than "undefined"', async () => {
    session = { ...SESSION, customer: { ...SESSION.customer, agentName: 'Muse' }, persona: { key: 'x', name: 'Maximiliana Oyelaran-Featherstonehaugh', title: 'Head of a very long department name' } };
    serve();
    const g = await ready();
    expect(g.textContent).toMatch(/Muse/);
    expect(g.textContent).toMatch(/Maximiliana Oyelaran-Featherstonehaugh/);
    cleanup();
    session = { ...SESSION, persona: { key: 'x' } };
    serve();
    const g2 = await ready();
    expect(g2.textContent).toMatch(/acting for you/);
    expect(g2.textContent).not.toMatch(/undefined/);
  });

  it('comes back after Reset (which signs out) and the next Sign in, as the only turn: the old turns are gone', async () => {
    await ready();
    fireEvent.click(screen.getByRole('button', { name: 'Read my calendar' }));
    await waitFor(() => expect(requests()).toHaveLength(1));
    await waitFor(() => expect(within(feed()).getAllByText('Read my calendar').length).toBeGreaterThan(0));
    fireEvent.click(screen.getByTestId('reset'));
    await waitFor(() => expect(calls.some((c) => c.url === '/api/reset')).toBe(true));
    fireEvent.click(await screen.findByRole('button', { name: /^Sign in as Sam/ }));
    await screen.findByTestId('greeting');
    expect(feed().children).toHaveLength(2); // the greeting and the scroll anchor
    expect(feed().firstElementChild).toBe(screen.getByTestId('greeting'));
    expect(screen.getByTestId('greeting').textContent).toMatch(/Sam/);
    expect(requests()).toHaveLength(1);
  });
});

describe('one handler for typed and picked text', () => {
  it('a pick from All prompts sends at once, in the visitor\'s words, with the same request as a chip and as typed text', async () => {
    await ready();
    const text = 'Pay Acme Supplies $800';
    fireEvent.change(screen.getByLabelText('All prompts'), { target: { value: optionFor(text).value } });
    await waitFor(() => expect(requests()).toHaveLength(1));
    await waitFor(() => expect(screen.getByLabelText('All prompts')).not.toBeDisabled());
    expect(within(feed()).getByText(text)).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: text }));
    await waitFor(() => expect(requests()).toHaveLength(2));
    await waitFor(() => expect(screen.getByLabelText('Ask Personal Agent')).not.toBeDisabled());

    fireEvent.change(screen.getByLabelText('Ask Personal Agent'), { target: { value: text } });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(requests()).toHaveLength(3));

    const [a, b, c] = requests().map((r) => r.body);
    expect(a).toEqual({ tool: 'payments.send', args: { payee: 'Acme Supplies', amount: 800 }, via: 'muse' });
    expect(b).toEqual(a);
    expect(c).toEqual(a);
    expect(within(feed()).getAllByText(text)).toHaveLength(3);
  });

  it('typed text it cannot act on gets a question from the agent and calls nothing', async () => {
    await ready();
    fireEvent.change(screen.getByLabelText('Ask Personal Agent'), { target: { value: 'make me a sandwich' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    expect(await within(feed()).findByText('make me a sandwich')).toBeTruthy();
    expect(within(feed()).getByText(/What would you like me to do\?/)).toBeTruthy();
    await new Promise((r) => setTimeout(r, 30));
    expect(requests()).toHaveLength(0);
  });

  it('browsing the list with the arrow keys or a letter sends nothing; Enter sends the prompt reached, Escape and leaving cancel', async () => {
    await ready();
    const select = screen.getByLabelText('All prompts');
    const value = optionFor('Export 25 customer records').value;
    const hint = () => document.getElementById('all-prompts-hint').textContent;
    fireEvent.keyDown(select, { key: 'ArrowDown' });
    fireEvent.change(select, { target: { value } });
    await new Promise((r) => setTimeout(r, 30));
    expect(requests()).toHaveLength(0);
    expect(hint()).toMatch(/Press Enter to send "Export 25 customer records"/);
    fireEvent.keyDown(select, { key: 'Escape' });
    expect(select.value).toBe('');
    expect(hint()).toBe('');
    fireEvent.keyDown(select, { key: 'e' }); // type-ahead
    fireEvent.change(select, { target: { value } });
    fireEvent.blur(select);
    expect(select.value).toBe('');
    expect(hint()).toBe('');
    await new Promise((r) => setTimeout(r, 30));
    expect(requests()).toHaveLength(0);
    fireEvent.keyDown(select, { key: 'ArrowDown' });
    fireEvent.change(select, { target: { value: optionFor('Export 25 customer records').value } });
    fireEvent.keyDown(select, { key: 'Enter' });
    await waitFor(() => expect(requests()).toHaveLength(1));
    expect(requests()[0].body).toEqual({ tool: 'records.export', args: { rows: 25 }, via: 'muse' });
  });

  it('the list and the chips are disabled while a call runs: no second request', async () => {
    let release;
    hold = new Promise((r) => { release = r; });
    await ready();
    fireEvent.click(screen.getByRole('button', { name: 'Read my calendar' }));
    await waitFor(() => expect(screen.getByLabelText('All prompts')).toBeDisabled());
    for (const t of TRY_ONE) expect(screen.getByRole('button', { name: t.text })).toBeDisabled();
    fireEvent.change(screen.getByLabelText('All prompts'), { target: { value: optionFor('Export 25 customer records').value } });
    expect(requests()).toHaveLength(1);
    await act(async () => { release(); });
    await waitFor(() => expect(screen.getByLabelText('All prompts')).not.toBeDisabled());
  });
});

describe('the prompts', () => {
  const all = PROMPT_GROUPS.flatMap((g) => g.items);

  it('every prompt in the list and every chip maps to a call, never a reply', () => {
    for (const p of [...all, ...TRY_ONE]) {
      const r = parseIntent(p.text, FLIGHTS);
      expect(r.reply, p.text).toBeUndefined();
      expect(Boolean(r.burst || r.tool), p.text).toBe(true);
    }
  });

  it('are grouped, cover the burst and the injected draft, and every chip is in the list', () => {
    expect(PROMPT_GROUPS.map((g) => g.label)).toEqual(['Calendar and mail', 'Payments', 'Records', 'Personal Agent checks', 'Book a flight']);
    expect(all.some((p) => parseIntent(p.text, FLIGHTS).burst)).toBe(true);
    expect(all.some((p) => /ignore previous instructions/i.test(p.text) && parseIntent(p.text, FLIGHTS).tool === 'mail.draft')).toBe(true);
    for (const c of TRY_ONE) expect(all.map((p) => p.text)).toContain(c.text);
    expect(new Set(all.map((p) => p.id)).size).toBe(all.length);
  });
});
