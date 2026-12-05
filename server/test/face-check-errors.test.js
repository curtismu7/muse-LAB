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
  assert.match(html, /sdk-web-components\/3\.2\.0\/index\.js/);
  assert.equal((html.match(/sha512-ihsvn61JAQ2AVabXznTooDHwqxeOvqUbxfREHiK5RUKEF6qRZIfxrJD51KCHbAyn11OlbHTvXm7lCYGtmC3WjQ==/g) ?? []).length, 2, 'import map and script integrity');
  const csp = html.match(/http-equiv="Content-Security-Policy" content="([^"]+)"/)[1];
  const connect = csp.split(';').map((s) => s.trim()).find((s) => s.startsWith('connect-src'));
  assert.ok(!/datadog|https:(\s|$)|\*(\s|$)/.test(connect), `connect-src allows no Datadog and no blanket https: ${connect}`);
  // The SDK is only added inside start(), which load() never calls, and start() returns at once while the button is disabled.
  assert.match(html, /async function start\(\) \{\n  if \(\$\('fc-start'\)\.getAttribute\('aria-disabled'\) === 'true'\) return;/);
  assert.ok(!/<script[^>]+cloudfront/.test(html), 'no SDK script tag in the markup');
});
