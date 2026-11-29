// The default page names the customer the story is about (AirGuard Airlines in the airline pack); another pack keeps its own brand.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import React from 'react';
import App from '../App.jsx';

const base = (provider) => ({
  customer: { brandName: 'Personal Agent', agentName: 'Personal Agent', provider }, workspaceId: 'w1', protectMode: 'mock', signedIn: false, persona: null,
  picker: false, hosted: false, connector: null, pf: null, mode: 'mock', live: { available: false }, agent: { enabled: false }, discovery: null,
  liveAuth: { registered: false, signedIn: false, claims: null, steps: [], error: null, ask: null, answer: null },
  userLogin: null, assistant: null, personas: [], tools: [], decisions: [], held: [],
});
const answer = (status, body) => ({ ok: status < 400, status, json: async () => body });
const serve = (session) => { globalThis.fetch = vi.fn(async (url) => (url === '/api/session' ? answer(200, session) : url === '/api/info' ? answer(200, { source: 'mock', realAvailable: false, realReason: 'x' }) : answer(200, {}))); };
globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} };
beforeEach(() => { window.history.replaceState(null, '', '/'); });
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe('customer name on the default page', () => {
  it('the airline pack: the intro and the sign-in persona name AirGuard Airlines', async () => {
    serve(base('AirGuard Airlines'));
    render(<App />);
    await screen.findByRole('heading', { level: 1, name: 'Personal Agent' });
    expect(await screen.findByText(/Here it works with AirGuard Airlines\./)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Sign in as Sam, Revenue accounting lead at AirGuard Airlines (simulated)' })).toBeTruthy();
  });
  it('another pack keeps its own brand, and no provider adds no extra words', async () => {
    serve(base('Harbor Bank'));
    const { unmount } = render(<App />);
    expect(await screen.findByText(/Here it works with Harbor Bank\./)).toBeTruthy();
    expect(document.body.textContent).not.toContain('AirGuard');
    unmount(); cleanup();
    serve(base(null));
    render(<App />);
    await screen.findByRole('button', { name: 'Sign in as Sam, Revenue accounting lead (simulated)' });
    expect(document.body.textContent).not.toContain('Here it works with');
  });
});
