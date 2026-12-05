// The face check page's plain words for Recognize SDK errors, and its display-only JWT summary (web/public/face-check-errors.js).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { explainRecognizeError, describeRecognizeJwt } from '../../web/public/face-check-errors.js';

test('SERVER_INVALID_REQUEST: says Recognize refused it, what to check, and where the diagnostics are', () => {
  const x = explainRecognizeError('SERVER_INVALID_REQUEST');
  assert.equal(x.code, 'SERVER_INVALID_REQUEST');
  assert.equal(x.title, 'Recognize refused the request');
  assert.match(x.body, /MUSE_RECOGNIZE_CUSTOMER/);
  assert.match(x.body, /Diagnostics/);
});

test('every mapped family gets its own title; a reason after the code still maps', () => {
  const titles = new Map([
    ['SERVER_FORBIDDEN', 'Recognize did not allow this request'],
    ['SERVER_CUSTOMER_NOT_FOUND', 'Recognize does not know this customer'],
    ['USERNAME_UNSET', 'The face check is not set up'],
    ['SERVER_USER_LOCKED_OUT', 'Too many failed face checks'],
    ['SERVER_RECOGNITION_FAILED: FaceAbsent', 'Face not recognised'],
    ['SESSION_MEDIA_STREAM_TIMEOUT', 'The camera picture was not clear enough in time'],
    ['MEDIA_STREAM_NOT_ALLOWED', 'The camera is blocked'],
    ['MEDIA_DEVICES_NO_VIDEO_INPUTS', 'No camera found'],
    ['MEDIA_STREAM_NOT_READABLE', 'The camera is in use or stopped'],
    ['SERVER_INTERNAL_ERROR', 'Recognize had a problem'],
    ['WEB_ASSEMBLY_IMPORT_FAILED', 'The scanner stopped in this browser'],
  ]);
  for (const [code, title] of titles) assert.equal(explainRecognizeError(code).title, title, code);
});

test('unknown, empty or hostile codes get the general answer and never echo markup', () => {
  assert.equal(explainRecognizeError('SOMETHING_NEW').title, 'The face check did not finish');
  assert.match(explainRecognizeError('SOMETHING_NEW').body, /SOMETHING_NEW/);
  assert.equal(explainRecognizeError(undefined).code, 'unknown');
  const h = explainRecognizeError('<img src=x onerror=alert(1)>');
  assert.equal(h.code, 'unknown');
  assert.ok(!/[<>]/.test(h.body));
  assert.ok(explainRecognizeError('A'.repeat(500)).code.length <= 80);
});

test('describeRecognizeJwt: header and claims for display, the user id masked, the token never returned', () => {
  const enc = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const tok = `${enc({ alg: 'ES256', kid: 'FACE' })}.${enc({ sub: '0123456789abcdef', iat: 1000, exp: 1300, td: '{"purpose":"face_check_test"}' })}.c2lnbmF0dXJl`;
  const d = describeRecognizeJwt(tok, 1100);
  assert.equal(d.ok, true);
  assert.equal(d.alg, 'ES256'); assert.equal(d.kid, 'FACE');
  assert.deepEqual(d.claimNames, ['sub', 'iat', 'exp', 'td']);
  assert.equal(d.claims.sub, '0123…cdef');
  assert.equal(d.hasJti, false); assert.equal(d.ageSeconds, 100); assert.equal(d.expiresInSeconds, 200);
  assert.ok(!JSON.stringify(d).includes('c2lnbmF0dXJl') && !JSON.stringify(d).includes('0123456789abcdef'));
  assert.deepEqual(describeRecognizeJwt('nope'), { ok: false, reason: 'not a JWT' });
  assert.deepEqual(describeRecognizeJwt('a.b.c'), { ok: false, reason: 'unreadable' });
});

test('the page pins the SDK version with integrity, refuses the Datadog log by CSP, and loads nothing in Mock', () => {
  const html = readFileSync(new URL('../../web/public/face-check.html', import.meta.url), 'utf8');
  const js = readFileSync(new URL('../../web/public/face-check-page.js', import.meta.url), 'utf8');
  const SRI = 'sha512-ihsvn61JAQ2AVabXznTooDHwqxeOvqUbxfREHiK5RUKEF6qRZIfxrJD51KCHbAyn11OlbHTvXm7lCYGtmC3WjQ==';
  assert.ok(html.includes(`"https://d3hz8ozgrmhn4r.cloudfront.net/sdk-web-components/3.2.0/index.js": "${SRI}"`), 'import map integrity');
  assert.ok(js.includes("sdk-web-components/3.2.0/index.js'") && js.includes(`'${SRI}'`) && js.includes('s.integrity = SDK_SRI'), 'script integrity');
  const csp = html.match(/http-equiv="Content-Security-Policy" content="([^"]+)"/)[1];
  const connect = csp.split(';').map((x) => x.trim()).find((x) => x.startsWith('connect-src'));
  assert.ok(!/datadog|https:(\s|$)|\*(\s|$)/.test(connect), `connect-src allows no Datadog and no blanket https: ${connect}`);
  // The SDK is only loaded inside start(), which returns at once while a scan runs or the button is disabled.
  assert.match(js, /async function start\(\) \{\n    if \(busy \|\| \$\('fc-start'\)\.getAttribute\('aria-disabled'\) === 'true'\) return;/);
  assert.ok(!/<script[^>]+cloudfront/.test(html), 'no SDK script tag in the markup');
});

test('Review 7: a reason after the code (any characters) keeps the mapping and shows only the code', () => {
  for (const [code, title] of [['SERVER_INVALID_REQUEST: bad customer, (x)', 'Recognize refused the request'], ['SERVER_RECOGNITION_FAILED: Face absent, retry', 'Face not recognised'], ['MEDIA_STREAM_NOT_ALLOWED (denied)', 'The camera is blocked']]) {
    const x = explainRecognizeError(code);
    assert.equal(x.title, title, code);
    assert.ok(/^[A-Z_]+$/.test(x.code), x.code);
  }
});

test('Review 8: a payload or header that is valid JSON but not an object is unreadable, not a crash', () => {
  const enc = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  for (const [h, p] of [[{ alg: 'ES256' }, null], [{ alg: 'ES256' }, 42], [{ alg: 'ES256' }, ['a']], [null, { sub: 'x' }], ['str', { sub: 'x' }]]) {
    assert.deepEqual(describeRecognizeJwt(`${enc(h)}.${enc(p)}.sig`), { ok: false, reason: 'unreadable' }, JSON.stringify([h, p]));
  }
});

test('A4: the booking approval frame (face-approve.html) has the same pins: SDK integrity, a CSP without Datadog, no SDK tag, results to its own origin', () => {
  const html = readFileSync(new URL('../../web/public/face-approve.html', import.meta.url), 'utf8');
  const test = readFileSync(new URL('../../web/public/face-check.html', import.meta.url), 'utf8');
  const meta = (h) => h.match(/http-equiv="Content-Security-Policy" content="([^"]+)"/)[1];
  assert.equal(meta(html), meta(test), 'the same policy as the test page');
  const connect = meta(html).split(';').map((x) => x.trim()).find((x) => x.startsWith('connect-src'));
  assert.ok(!/datadog|https:(\s|$)|\*(\s|$)/.test(connect), connect);
  const map = (h) => h.match(/<script type="importmap">([\s\S]*?)<\/script>/)[1];
  assert.equal(map(html), map(test), 'the same integrity map');
  assert.ok(!/<script[^>]+cloudfront/.test(html), 'no SDK script tag in the markup');
  assert.match(html, /createFaceCheck\(\{ doc: document, win: window, approval: \/\^\[0-9a-f-\]\{36\}\$\/\.test\(hold\) \? hold : 'none', onResult: post \}\)/, 'only a UUID from the address is passed on');
  assert.match(html, /postMessage\(\{ type: 'muse-face-approval', \.\.\.r \}, window\.location\.origin\)/, 'never to "*"');
});
