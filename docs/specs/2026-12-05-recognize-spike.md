# PingOne Recognize, Real: spike results

**Status:** desk research done (2026-12-05); owner run pending   **Owner:** Curtis (runs every tenant step)   **Spec:** [2026-12-04-recognize.md](2026-12-04-recognize.md)

The spec builds nothing on an unconfirmed answer. This file records each spike item, labelled as one of:
- **answered from code or public docs**: no tenant needed;
- **owner run**: needs the tenant, a camera or a browser on the lab-proxy origin.

Agents never call the tenant.

## Summary (2026-12-05, before the owner run)

| Item | State | Answer so far |
|---|---|---|
| S1 `kl-enroll` / `kl-auth` on the lab-proxy origin | owner run | The SDK loads and defines both elements from a plain https page without cross-origin isolation (headless Chromium); camera and Recognize service untested |
| S2 DaVinci-enrolled face authenticates in the Web SDK | owner run | Docs: enrol on one component, authenticate on another. The connector takes `p1UserId`; the Web SDK takes `username`. Not stated that they are the same id |
| S3 JWT verifies against the public JWKS | owner run, script ready | JWKS at `https://<operation service>/customers/<customer>/.well-known/jwks.json`; Ping's example JWKS holds **EC P-256** keys (so ES256, not the RS256 the spec says); transaction data in `td` (Mobile SDK docs); `jti` not documented |
| S4 davinci-client 2.3.1 and the Recognize step | answered (code) + owner run | Arrives as an `UnknownCollector`; workaround exists; but the connector draws its **own capture screen** (custom HTML/CSS/JS), which pi.flow probably cannot carry |
| S5 COEP/COOP app-wide | **answered: not needed** | Single-threaded by default since SDK 2.2; the headers only matter for `enable-wasm-pthreads`. Do not set them (they would also block Protect's `pong.css`) |
| S6 CDN without a Cloudsmith token | **answered: yes** | Public CloudFront, no token; version must be pinned (`latest` is 403); Ping's published SRI hashes match the served files |
| S7 (new) SDK telemetry to Datadog | **found; decision needed** | The SDK posts logs to `browser-intake-datadoghq.eu` with the username, page URL and transaction data. No documented opt-out; a CSP refuses it |

## S4. What `@forgerock/davinci-client` 2.3.1 hands the page for the Recognize step

**Answered from code** (the installed package, `dist/src/lib`).

- **No Recognize collector.** `node.reducer.js` maps field types to collectors: TEXT, PASSWORD, PROTECT, POLLING, FIDO2, METADATA and others. An unknown field type falls through to `returnUnknownCollector` (`collector.utils.js:934`).
- **What the page gets.** A `{ category: 'UnknownCollector', type, id, name, output: { key, label, type } }` object. The field's other properties (a capture configuration, if any) are not copied into it.
- **No value can be set.** `update()` refuses an `UnknownCollector` ("does not fall into a category that can be updated"). `transformSubmitRequest` only sends values from updatable collectors, so a plain `next()` would submit without the JWT.
- **Two ways round it, both in the public API:**
  - `client.cache.getLatestResponse()` returns the raw DaVinci response for the current node, including the field's full configuration.
  - `client.next(body)` sends `body` as given instead of building one (`davinci.api.js:121-138`). The page can therefore build `{ id, eventName, interactionId, parameters: { eventType: 'submit', data: { actionKey, formData: { <key>: <jwt> } } } }` itself.
- **Muse's sign-in today.** `SignInModal.jsx`'s `Collector` switch has no `UnknownCollector` case, so the step would render nothing.

**Still open (owner run):** the field `type` and `key` the tenant's Recognize step emits under pi.flow, what its configuration contains, and which `formData` key and value the connector expects back. If the connector only works in DaVinci's hosted UI (no pi.flow field at all), S4 fails, and the owner chooses between the two fallbacks in the spec.

## S5. COEP `require-corp` + COOP `same-origin` app-wide

**Answered: not needed.**
- Docs (release 2.2 notes and the multi-threaded page): "COEP/COOP Security Headers are no longer required by default". They are only for `enable-wasm-pthreads`. The prerequisites page still reads as if they were always required; the note on the same page and the release notes say otherwise.
- Headless run (2026-12-05): with `crossOriginIsolated: false` the SDK loaded, defined `kl-auth` and `kl-enroll` and ran to its first configuration check.
- Setting them would cost something: Protect's signals SDK adds `<link rel=stylesheet href="https://apps.pingone.com/signals/sdk/pong.css?...">`, which answered without a `Cross-Origin-Resource-Policy` header on 2026-12-05, so `require-corp` would block it. DaVinci's pi.flow calls are CORS `fetch` and would be fine.
- **Design change:** capture runs single-threaded on Muse's own page; no new headers; no separate capture page needed for this reason.

## S6. SDK CDN without a Cloudsmith token

**Answered: yes** (2026-12-05, plain unauthenticated GETs).
- `https://d3hz8ozgrmhn4r.cloudfront.net/sdk-web-components/3.2.0/index.js` (1.36 MB), `wasm.js` and `pthreads/wasm.js`: 200, `access-control-allow-origin: *`, no `Cross-Origin-Resource-Policy`. `.../latest/index.js` is 403, so a version must be pinned.
- SHA-512 of each served file equals the SRI hash in Ping's getting-started guide (3.2.0). The npm packages (`@keyless/sdk-web-components`) need a Cloudsmith token; the CDN does not.
- Load with `crossorigin="anonymous"`, the script's `integrity`, and an import map `integrity` entry for `wasm.js` (the guide's pattern; the spike page uses it).

## S7 (new). The SDK sends logs to Datadog

**Found 2026-12-05; needs the owner's decision.**
- With nothing configured, `kl-auth` 3.2.0 POSTs to `https://browser-intake-datadoghq.eu/api/v2/logs` (service `web-sdk-components`, a public Datadog client key in the URL).
- On its configuration error the body carried: the transaction data in full, the `username` (in Muse, Sam's PingOne user id), the page URL, a session id and an anonymous id. Whether it also logs on a successful capture is an owner-run check (DevTools, Network).
- No documented opt-out. The bundle has an internal `disableLogger` property on its sub-components; setting `disable-logger` or `.disableLogger` on `kl-auth` did **not** stop the call.
- A page CSP whose `connect-src` allows only the CDN and `wss:` refuses it (`?strict` on the spike page): the SDK still loaded and reached the same configuration check, with zero Datadog requests sent. Whether a full capture works under that CSP is an owner-run check.
- Probe runs blocked the request with Playwright routing; the one unblocked run sent only empty settings and the page's sample transaction.
- **Design consequences, for the owner:**
  1. Ship the capture with that CSP (Muse's server sets it on the page that hosts `kl-auth`), if the owner run shows capture still works.
  2. Keep transaction data free of anything sensitive: it is visible to the SDK's logging and signed into a JWT that travels through the browser. The spec's fields (challenge id, tool, flight, amount, agent, nonce) are fine; `sub` duplicates the username and could be dropped from `td` if the JWT's own user claim is checked instead.
  3. Mention it in the lab's "what leaves your machine" wording for Real.

## Corrections the spec needs (after the owner run confirms)
- Gateway: verify with the algorithm the JWKS key states (EC P-256, ES256 expected), not "RS256". JWKS host is the regional operation service, per customer.
- Single use: the JWT may have no `jti`; the gateway keys single use on the `nonce` inside `td` (the spec already has a nonce).
- COEP/COOP: drop from the design (S5).
- Attribute name: the guides say `ws-url`, other pages `service-url`; the spike sets both and the run will show which one works.
- S7 decisions above.

## Owner runbook

Everything below uses the real tenant and Recognize service. Agents do not run it.

**0. Put the page on the lab-proxy origin** (no rebuild, no restart of `muse-local`; reversible):
```
docker exec -u 0 muse-local mkdir -p /app/web/dist/spike
docker cp "$(git rev-parse --show-toplevel)/web/public/spike/recognize.html" muse-local:/app/web/dist/spike/recognize.html
docker exec -u 0 muse-local chmod -R a+rX /app/web/dist/spike
```
(run in a checkout of branch `spike/recognize-real`, which holds the page and the verify script; the container runs as `node`, which cannot write `web/dist`, hence `-u 0`). Open `https://<lab-proxy host>/muse/` once (sets the lab cookie), then `https://<lab-proxy host>/spike/recognize.html`. Afterwards: `docker exec -u 0 muse-local rm -r /app/web/dist/spike`.

**1. S1, S7.** In Chrome with DevTools, Network open: fill customer name and authentication service URL (Recognize dashboard, Access Control tab), your PingOne user id, choose `kl-enroll`, Start, enrol. Then `kl-auth`, Start, authenticate. Repeat both with `?strict`. Record: camera prompt, success or error code, every host in Network, whether a Datadog request is sent on success, whether `?strict` still succeeds. Copy each Results block (no JWT in it; the id is masked) into this file.

**2. S3.** After a `kl-auth` success, press *Copy JWT for the verify script*, then in a terminal (the JWT goes through stdin only):
```
pbpaste | node scripts/spike/verify-recognize-jwt.mjs 'https://<operation service>/customers/<customer>/.well-known/jwks.json'
```
Record its output (no JWT or signature in it). Exit 0 = signature valid and not expired. Clear the clipboard afterwards.

**3. S2.** In the tenant, a DaVinci flow with the Recognize connector: Check Enrollment Status, then Enroll from Live Selfie for your user (`p1UserId`). Then on the spike page run `kl-auth` (not enroll) with the same PingOne user id. Success = same identity across both. If it says not enrolled, try the username/email instead and record which works.

**4. S4.** Put the Authenticate User node in Muse's sign-in flow (a test copy) and sign in through Muse with DevTools, Network open. In the DaVinci response for that step, record the field's `type`, `key` and configuration (remove any ids), and whether the camera screen appears at all. Expected from the connector docs: it renders its own capture screen, which Muse's pi.flow dialog cannot draw; if so, pick one of the spec's two fallbacks.

## Spike tooling (on branch `spike/recognize-real` only, never merged to main)
- `web/public/spike/recognize.html`: blank settings, SDK 3.2.0 with SRI, plain and `?strict` runs, a Results block with no JWT and the user id masked.
- `scripts/spike/verify-recognize-jwt.mjs`: Node WebCrypto, ES256/ES384/RS256/PS256, JWT from stdin, never prints the JWT or signature. Checked 2026-12-05 against locally generated ES256 and RS256 tokens (valid, changed `td`, unknown `kid`, expired) and by importing the keys of Ping's public example JWKS.
