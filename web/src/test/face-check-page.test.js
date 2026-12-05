// The face check page's controller (web/public/face-check-page.js) with a fake server and a fake scanner: no SDK, no
// camera, no Recognize. Each test pins one rule from the PR #65 review.
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { createFaceCheck, makeScrub } from '../../public/face-check-page.js';

const html = readFileSync(path.join(process.cwd(), 'public', 'face-check.html'), 'utf8');
const UID = '7f3c2a10-1111-4abc-9def-0123456789ab';
const READY = { enabled: true, customer: 'Example-Co', serviceUrl: 'wss://a.keyless.technology', username: UID };

function page({ configs, sdk = () => Promise.resolve() }) {
  document.body.innerHTML = html.slice(html.indexOf('<body>') + 6, html.indexOf('<script type="module">'));
  const queue = [...configs];
  const fetchConfig = vi.fn(async () => (queue.length > 1 ? queue.shift() : queue[0]));
  const loadSdk = vi.fn(sdk);
  const fc = createFaceCheck({ doc: document, win: window, fetchConfig, loadSdk });
  return { fc, fetchConfig, loadSdk, $: (id) => document.getElementById(id) };
}
const scanner = () => document.querySelector('#fc-stage kl-auth, #fc-stage kl-enroll');
const fire = (el, type, init) => { const e = type === 'error' ? Object.assign(new Event('error'), init) : new CustomEvent(type, { detail: init }); el.dispatchEvent(e); };
const flush = () => new Promise((r) => setTimeout(r, 0));

beforeEach(() => { document.body.innerHTML = ''; });

describe('Start fetches the settings again (review 2)', () => {
  it('a switch to Mock after the page loaded: no scanner, no SDK, the Mock notice', async () => {
    const t = page({ configs: [READY, { enabled: false, reason: 'mock' }] });
    await t.fc.load();
    expect(t.$('fc-start').getAttribute('aria-disabled')).toBe('false');
    await t.fc.start();
    expect(t.loadSdk).not.toHaveBeenCalled();
    expect(scanner()).toBeNull();
    expect(t.$('fc-state').textContent).toContain('The face check runs in Real only');
    expect(t.$('fc-start').getAttribute('aria-disabled')).toBe('true');
  });
  it('a sign-out, or another user, since the page loaded: no scan', async () => {
    const out = page({ configs: [READY, { ...READY, username: null }] });
    await out.fc.load(); await out.fc.start();
    expect(out.loadSdk).not.toHaveBeenCalled();
    expect(out.$('fc-state').textContent).toContain('Sign in first');
    const other = page({ configs: [READY, { ...READY, username: 'another-user-id-0000' }] });
    await other.fc.load(); await other.fc.start();
    expect(other.loadSdk).not.toHaveBeenCalled();
    expect(other.$('fc-result').textContent).toContain('A different user is signed in now');
  });
});

describe('Diagnostics never shows the user id (review 3)', () => {
  it('scrub masks the id inside any text', () => {
    const scrub = makeScrub(() => [UID]);
    const out = scrub(`{"username":"${UID}","customer":"Example-Co"}`);
    expect(out).not.toContain(UID);
    expect(out).toContain('7f3c…89ab');
  });
  it('a WebSocket address with the id in it is masked in the Diagnostics block', async () => {
    const t = page({ configs: [READY] });
    await t.fc.load(); await t.fc.start();
    const ws = new window.WebSocket(`ws://127.0.0.1:9/v1/users/Example-Co/${UID}`);
    await new Promise((r) => { ws.addEventListener('close', r); ws.addEventListener('error', () => setTimeout(r, 50)); });
    fire(scanner(), 'error', { message: 'SERVER_INVALID_REQUEST' });
    expect(t.$('fc-diag-out').textContent).toContain('/v1/users/Example-Co/');
    expect(t.$('fc-diag-out').textContent).not.toContain(UID);
  });
});

describe('one scan at a time, and a replaced scan cannot write (review 4)', () => {
  it('two Starts while the SDK downloads give one scanner and one SDK load', async () => {
    let release; const gate = new Promise((r) => { release = r; });
    const t = page({ configs: [READY], sdk: () => gate });
    await t.fc.load();
    const a = t.fc.start(); const b = t.fc.start();
    release(); await a; await b; await flush();
    expect(document.querySelectorAll('#fc-stage > *').length).toBe(1);
    expect(t.loadSdk).toHaveBeenCalledTimes(1);
  });
  it('after Reset, the old scanner\'s success does not appear', async () => {
    const t = page({ configs: [READY] });
    await t.fc.load(); await t.fc.start();
    const old = scanner();
    t.fc.reset();
    fire(old, 'success', { jwt: 'a.b.c' });
    expect(t.$('fc-result').textContent).toBe('Nothing yet. Start a face check.');
    expect(t.fc.busy).toBe(false);
  });
});

describe('the result keeps the action the scan started with (review 5)', () => {
  it('Check started, Enrol pressed mid-scan: the result says recognised and Diagnostics says kl-auth', async () => {
    const t = page({ configs: [READY] });
    await t.fc.load(); await t.fc.start();
    expect(t.$('fc-enrol').disabled).toBe(true);
    t.$('fc-enrol').click();
    t.fc.setAction('enroll');
    const enc = (o) => btoa(JSON.stringify(o)).replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
    fire(scanner(), 'success', { jwt: `${enc({ alg: 'ES256', kid: 'FACE' })}.${enc({ sub: UID, iat: 1 })}.c2ln` });
    expect(t.$('fc-result').textContent).toContain('Face recognised');
    expect(t.$('fc-result').textContent).not.toContain(UID);
    expect(t.$('fc-diag-out').textContent).toContain('"component": "kl-auth"');
    expect(t.$('fc-check').getAttribute('aria-pressed')).toBe('true');
  });
});

describe('error codes with a reason keep their meaning (review 7)', () => {
  it('"SERVER_INVALID_REQUEST: bad customer, (x)" shows the settings advice and the code', async () => {
    const t = page({ configs: [READY] });
    await t.fc.load(); await t.fc.start();
    fire(scanner(), 'error', { message: 'SERVER_INVALID_REQUEST: bad customer, (x)' });
    expect(t.$('fc-result').textContent).toContain('Recognize refused the request');
    expect(t.$('fc-result').textContent).toContain('(Recognize code: SERVER_INVALID_REQUEST)');
    expect(t.fc.busy).toBe(false);
  });
});
