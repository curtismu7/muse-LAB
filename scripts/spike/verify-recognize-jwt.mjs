#!/usr/bin/env node
// SPIKE ONLY (branch spike/recognize-real), owner-run. S3: does a Recognize Web SDK JWT verify against the
// public JWKS with no API key, and what does it carry?
//
//   pbpaste | node scripts/spike/verify-recognize-jwt.mjs '<JWKS URL>'
//
// The JWT is read from stdin (never an argument, so it stays out of shell history). The output never
// contains the JWT or its signature; the user id claim is masked. No dependencies: Node's WebCrypto.

const ALGS = {
  ES256: { name: 'ECDSA', namedCurve: 'P-256', hash: 'SHA-256' },
  ES384: { name: 'ECDSA', namedCurve: 'P-384', hash: 'SHA-384' },
  RS256: { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
  PS256: { name: 'RSA-PSS', hash: 'SHA-256', saltLength: 32 },
};
const USER_CLAIMS = new Set(['sub', 'username', 'userId', 'p1UserId']);

export const b64url = (s) => Buffer.from(s.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
export const mask = (s) => (typeof s === 'string' && s.length > 8 ? `${s.slice(0, 4)}…${s.slice(-4)} (${s.length} chars)` : s);

export async function verify(token, jwks, { now = Math.floor(Date.now() / 1000) } = {}) {
  const parts = token.trim().split('.');
  if (parts.length !== 3) return { ok: false, reason: `expected 3 parts, got ${parts.length}` };
  const header = JSON.parse(b64url(parts[0]).toString('utf8'));
  const payload = JSON.parse(b64url(parts[1]).toString('utf8'));
  const report = {
    header,
    claimNames: Object.keys(payload),
    claims: Object.fromEntries(Object.entries(payload).map(([k, v]) => [k, USER_CLAIMS.has(k) ? mask(v) : v])),
    hasJti: 'jti' in payload,
    ageSeconds: typeof payload.iat === 'number' ? now - payload.iat : null,
    expiresInSeconds: typeof payload.exp === 'number' ? payload.exp - now : null,
    jwksKids: (jwks.keys ?? []).map((k) => `${k.kid} (${k.kty}${k.crv ? ` ${k.crv}` : ''}${k.alg ? ` ${k.alg}` : ''})`),
  };
  // Transaction data: the Mobile SDK docs put it in `td`; report wherever a string or object that looks like ours sits.
  for (const [k, v] of Object.entries(payload)) {
    if (typeof v === 'string' && v.includes('approve_booking')) { try { report.transactionDataIn = { claim: k, parsed: JSON.parse(v) }; } catch { report.transactionDataIn = { claim: k, raw: v }; } }
    else if (v && typeof v === 'object' && JSON.stringify(v).includes('approve_booking')) report.transactionDataIn = { claim: k, parsed: v };
  }
  const alg = ALGS[header.alg];
  if (!alg) return { ok: false, reason: `alg ${header.alg} not handled by this script`, ...report };
  const jwk = (jwks.keys ?? []).find((k) => k.kid === header.kid);
  if (!jwk) return { ok: false, reason: `kid ${header.kid} not in the JWKS`, ...report };
  const { kid, alg: _a, use, key_ops: _o, x5c, x5t, 'x5t#S256': _t, ...material } = jwk;
  const key = await crypto.subtle.importKey('jwk', material, { name: alg.name, namedCurve: alg.namedCurve, hash: alg.hash }, false, ['verify']);
  const params = alg.name === 'ECDSA' ? { name: 'ECDSA', hash: alg.hash } : alg.name === 'RSA-PSS' ? { name: 'RSA-PSS', saltLength: alg.saltLength } : { name: alg.name };
  const signatureValid = await crypto.subtle.verify(params, key, b64url(parts[2]), Buffer.from(`${parts[0]}.${parts[1]}`));
  const expired = typeof payload.exp === 'number' && payload.exp <= now;
  return { ok: signatureValid && !expired, signatureValid, expired, ...report };
}

async function main() {
  const url = process.argv[2];
  if (!url || !/^https:\/\//.test(url)) { console.error('usage: pbpaste | node verify-recognize-jwt.mjs <https JWKS URL>'); process.exit(2); }
  const chunks = []; for await (const c of process.stdin) chunks.push(c);
  const token = Buffer.concat(chunks).toString('utf8').trim();
  if (!token) { console.error('no JWT on stdin'); process.exit(2); }
  const res = await fetch(url, { headers: { accept: 'application/json' } });
  const jwksHeaders = { status: res.status, 'cache-control': res.headers.get('cache-control'), 'access-control-allow-origin': res.headers.get('access-control-allow-origin') };
  if (!res.ok) { console.log(JSON.stringify({ ok: false, reason: 'JWKS fetch failed', jwksHeaders }, null, 2)); process.exit(1); }
  const out = await verify(token, await res.json());
  console.log(JSON.stringify({ jwksUrlHost: new URL(url).host, jwksHeaders, ...out }, null, 2));
  process.exit(out.ok ? 0 : 1);
}

if (import.meta.url === `file://${process.argv[1]}`) main().catch((e) => { console.error(`error: ${e.message}`); process.exit(1); });
