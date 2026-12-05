// Plain words for PingOne Recognize Web SDK error codes, for the face check page (face-check.html). Pure: no DOM, no
// network; server/test/face-check-errors.test.js imports it. Codes from Ping's Web SDK error-handling reference (3.2.0).
// Each answer says what happened and what to do next (final UI standard 3.3).

const SUPPORT = 'If it keeps happening, open Diagnostics below and send it to Ping support with the time.';
const SETTINGS = 'Check MUSE_RECOGNIZE_CUSTOMER and MUSE_RECOGNIZE_SERVICE_URL against the Recognize dashboard (Access Control tab), restart Personal Agent, then try again.';

const TABLE = [
  [/^SERVER_INVALID_REQUEST$/, 'Recognize refused the request', `The scanner reached Recognize, but Recognize did not accept what it was sent. ${SETTINGS} ${SUPPORT}`],
  [/^SERVER_FORBIDDEN$/, 'Recognize did not allow this request', `Recognize answered "forbidden". The customer may require a sign-in token for the scanner, or the settings point at another customer. ${SETTINGS}`],
  [/^SERVER_CUSTOMER_NOT_FOUND$/, 'Recognize does not know this customer', `The customer name is not one Recognize has. ${SETTINGS}`],
  [/^(CUSTOMER_UNSET|USERNAME_UNSET|SERVICE_URL_UNSET|SERVICE_URL_PARSE_FAILED)$/, 'The face check is not set up', `A setting the scanner needs is missing or not a valid address. ${SETTINGS}`],
  [/^SERVER_USER_LOCKED_OUT$|^USER_LOCKED_OUT$|^SERVER_NO_ATTEMPTS_LEFT$/, 'Too many failed face checks', 'Recognize locks a user for 10 minutes after 5 failures in 10 minutes. Wait, then try again.'],
  [/^SERVER_RECOGNITION_FAILED/, 'Face not recognised', 'Recognize could not match this face. Use Enrol first if this user has no face on record; otherwise face the camera in good light, alone, without a hat or sunglasses, and try again.'],
  [/^SESSION_MEDIA_STREAM_TIMEOUT$/, 'The camera picture was not clear enough in time', 'Move into even light, hold the camera still at eye level, and try again.'],
  [/^(MEDIA_DEVICES_EMPTY_VIDEO_INPUT_LABEL|MEDIA_STREAM_NOT_ALLOWED|MEDIA_STREAM_SECURITY)$/, 'The camera is blocked', 'Allow the camera for this site (the camera icon in the address bar), then try again.'],
  [/^(MEDIA_DEVICES_NO_VIDEO_INPUTS|MEDIA_STREAM_NOT_FOUND|MEDIA_STREAM_OVERCONSTRAINED)$/, 'No camera found', 'Connect a camera, or choose another one, then try again.'],
  [/^(MEDIA_STREAM_NOT_READABLE|MEDIA_STREAM_ABORT|MEDIA_STREAM_INVALID_STATE)$/, 'The camera is in use or stopped', 'Close other apps or tabs that use the camera, then try again.'],
  [/^SERVER_(INTERNAL_ERROR|INVALID_RESPONSE|INVALID_STATE)$|^SESSION_DATABASE_ERROR$/, 'Recognize had a problem', `Recognize could not finish the check. Try again in a minute. ${SUPPORT}`],
  [/^WEB_ASSEMBLY_|^EXCEPTION$|^RUNTIME_VIOLATION$/, 'The scanner stopped in this browser', `The scanner's code failed to start or stopped. Reload the page and try again, in a current Chrome, Edge, Firefox or Safari. ${SUPPORT}`],
];

// code: the SDK's error code (event.message), possibly with a reason after it. Unknown or empty codes get a general answer.
export function explainRecognizeError(code) {
  // Match and show the leading code word only; a reason after it ("CODE: words, (x)") never hides or changes the code.
  const c = typeof code === 'string' ? code.trim() : '';
  const shown = (c.match(/^[A-Z][A-Z0-9_]{1,63}/) ?? [''])[0];
  for (const [re, title, body] of TABLE) if (re.test(shown)) return { code: shown, title, body };
  return { code: shown || 'unknown', title: 'The face check did not finish', body: `Recognize reported ${shown || 'an error with no code'}. Try again. ${SUPPORT}` };
}

// A Recognize JWT, decoded for display only (the gateway verifies the signature; this page never does). The user's id is
// masked; the token itself is never returned.
export function describeRecognizeJwt(token, nowSeconds = Math.floor(Date.now() / 1000)) {
  const parts = typeof token === 'string' ? token.split('.') : [];
  if (parts.length !== 3) return { ok: false, reason: 'not a JWT' };
  const dec = (s) => JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (s.length % 4)) % 4)), (ch) => ch.charCodeAt(0))));
  let header, payload;
  try { header = dec(parts[0]); payload = dec(parts[1]); } catch { return { ok: false, reason: 'unreadable' }; }
  const plain = (o) => o !== null && typeof o === 'object' && !Array.isArray(o);
  if (!plain(header) || !plain(payload)) return { ok: false, reason: 'unreadable' };
  const mask = (v) => (typeof v === 'string' && v.length > 8 ? `${v.slice(0, 4)}…${v.slice(-4)}` : '(hidden)');
  const claims = {};
  for (const [k, v] of Object.entries(payload)) claims[k] = ['sub', 'username', 'userId', 'p1UserId'].includes(k) ? mask(v) : v;
  return {
    ok: true,
    alg: header.alg ?? null, kid: header.kid ?? null, claimNames: Object.keys(payload), claims,
    hasJti: 'jti' in payload, ageSeconds: typeof payload.iat === 'number' ? nowSeconds - payload.iat : null,
    expiresInSeconds: typeof payload.exp === 'number' ? payload.exp - nowSeconds : null, length: token.length,
  };
}
