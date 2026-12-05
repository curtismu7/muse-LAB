# PingOne Recognize in Muse: spec

**Status:** agreed (2026-12-04); Mock built and verified (criteria 1-4); Real and gateway not started   **Owner:** Curtis (decides; runs every Real step)   **Tier:** 2 (sign-in and approval in a colleague-facing demo)

## Goal
Show that a person, not an agent, stood behind two moments in Muse:
- **A. Face approval of a held action.** When the gateway holds an agent's booking (428), Sam approves it with a selfie. The approval is bound to that exact booking and the **gateway checks it itself**.
- **B. Face check in sign-in.** The DaVinci sign-in flow enrolls Sam's face, asks for it when Protect scores the risk MEDIUM (step-up instead of block), and when Sam consents to the agent acting for them.

Owner decisions (2026-12-04): both headlines; the tenant is the main AI-DEMO2 environment (the one in `MUSE_P1_ENV_ID`; Recognize is licensed there); the gateway checks the approval itself.

## Design
**A, Real.** (1) The agent's `book_airline_flight` gets the existing 428 with a challenge id. (2) The chat offers **Approve with your face**. (3) `POST /api/recognize/approval` builds the transaction data from the held call, on the server and never from the request body: `{v:1, purpose:"approve_booking", challengeId, tool, flight_number, amount, sub, agent, nonce}`. (4) The capture runs the Web SDK `kl-auth` (CDN, pinned version + SRI) with that transaction data, and the JWT comes back to Muse's server. (5) Muse retries the call once with header `X-Recognize-Approval: <jwt>`. (6) The gateway (`AI-DEMO2/ping-gateway/scripts/groovy/p1az-decision.groovy`, beside the HITL receipt check) verifies RS256 against the Recognize JWKS, then matches every transaction field to this call, its token (`sub`, `act.sub`) and the challenge, checks age (≤ 300 s) and single use, then sets `hitlApproved` (Authorize gets `HitlApproved=true`, as for the other two approval paths). Muse never verifies the JWT and holds no Recognize secret.
**A, Mock.** A simulated face check: no camera, no SDK, no network. **Face matches** and **Face does not match** buttons; every hop says "simulated"; the Mock gateway applies the same binding rules (`server/src/recognize.js`). Owner decisions (2026-12-04): Mock mirrors Real's consent gate, so an agent's booking that passes both rules is held (simulated 428) instead of booking at once; the phone approval (simulated CIBA) stays beside the face one; held payments and bursts can be approved with the face too.
**B, Mock.** Owner decision (2026-12-04): a "Protect risk (simulated)" picker (Low / Medium / High); Medium asks for a face check instead of blocking, High blocks; the agent-consent dialog is answered with a face check at every level.
**B.** Tenant flow (owner-built): Check Enrollment Status → Enroll from Live Selfie (offered, skippable) → Authenticate User on MEDIUM risk and on the agent-consent screen; HIGH still blocks. `SignInModal.jsx` renders whatever the Recognize step arrives as (see S4). Mock sign-in shows the same steps as simulated.
**One identity:** the Recognize user id is the PingOne user id in both parts (to confirm, S2).

## Spike first (owner, Real; nothing is built on an unconfirmed answer)
- S1 `kl-enroll` / `kl-auth` run in Chrome on Muse's lab-proxy origin.
- S2 A face enrolled by DaVinci (`p1UserId`) authenticates through the Web SDK with the same id.
- S3 The Web SDK JWT verifies against the public JWKS (no API key); record its claims, where the transaction data sits, and whether it has a `jti`.
- S4 What `@forgerock/davinci-client` 2.3.1 hands the page for the Recognize step under pi.flow (it has no Recognize collector type).
- S5 Whether COEP `require-corp` + COOP `same-origin` can be set app-wide without breaking DaVinci and the Protect SDK; if not, capture runs on its own page that posts the JWT to Muse's server.
- S6 The SDK CDN loads without a Cloudsmith token.
If S3 fails, the gateway uses `POST /v2/verify-jwt` with the API key (a gateway secret). If S4 fails, the owner chooses between sending that one step to DaVinci's hosted page or using Part A's capture for the sign-in step too.

## Acceptance criteria
Mock (tests + browser run):
1. A held agent booking (one that passes both rules, e.g. Boston $480; corrected 2026-12-04: a $940 agent booking is denied by the $500 limit, not held) shows **Approve with your face**; a match books it; the trace has a "PingOne Recognize (simulated)" hop. **Verified 2026-12-04:** `recognize.test.js` "a face match approves the held booking…"; `booking-rules.test.js` end-to-end rows 1-2; browser run (1600x950 and 375 wide, light and dark): banner held → face dialog → booked, hops 5 held, 6 Recognize, 7 gateway check.
2. No match leaves it held and books nothing. **Verified:** `recognize.test.js` "no face match leaves the booking held and books nothing" (ledger `[]`); browser run: "Still held" reply, banner stays `consent_pending`.
3. Mock loads no SDK and `GET /api/netguard` shows 0 attempts. **Verified:** no SDK code exists in this build; netguard 0 after every browser run and in `recognize.test.js`; doctor PASS "still zero outbound attempts".
4. A MEDIUM-risk Mock sign-in shows a simulated face step instead of a block; HIGH still blocks. **Verified:** `recognize.test.js` "MEDIUM risk asks Sam for a face check…"; browser run: Medium → "Confirm it is you" dialog → "Sam passed a face check".

Real (stub tests; owner runs the tenant):
5. `POST /api/recognize/approval` answers 409 with no held call in this workspace; it never takes a field from the body.
6. Muse sends `X-Recognize-Approval` once per approval, only on that retry; the JWT is never logged, returned or shown (the trace shows its length and the decoded transaction fields).
Gateway (`check-recognize-approval.groovy` + node test, like `check-airline-booking-preapproval.groovy`):
7. Valid JWT bound to the call → `HitlApproved=true` → booked.
8. Changed amount, flight, `sub`, agent or challenge id → 403 `recognize_approval_rejected` naming the field.
9. Replay → 403; older than 300 s → 403; bad signature or unknown `kid` → 403.
10. JWKS unreachable → 503, never an approval. `RECOGNIZE_JWKS_URL` unset → header stripped and ignored (call stays held).
11. The header on any other tool is ignored; it is stripped before the upstream MCP server in every case.
Sign-in (owner run, recorded here): 12. first sign-in enrolls; MEDIUM risk asks for the face; HIGH blocks; agent consent asks for the face.

## Unhappy paths
No camera or permission denied, unsupported browser, not enrolled, liveness fails (3 tries), capture closed (pending approval expires after 300 s), two tabs (one pending approval per challenge), Recognize down (fail closed). Every one leaves the booking held, with a plain message.

## Face check page (owner decision 2026-12-05)
The spike's test page becomes part of the demo: `web/public/face-check.html`, Real only, in the static pages' look (shell bar, shared tokens, `.notice`, `.card`, `.kv`, one primary). Not the booking flow (Part A stays as specified above).
- `GET /api/recognize/config`: Mock `{enabled:false, reason:'mock'}`; Real without settings `{enabled:false, reason:'not_configured'}`; Real with `MUSE_RECOGNIZE=1`, `MUSE_RECOGNIZE_CUSTOMER`, `MUSE_RECOGNIZE_SERVICE_URL` (https/wss origin only) `{enabled:true, customer, serviceUrl, username}`, where `username` is the signed-in user's PingOne id from the server session, never from the request. No secret: the SDK needs neither an API key nor a token.
- SDK 3.2.0 from the CDN with SRI, loaded only when the owner presses Start in Real. A page CSP allows the CDN and `*.keyless.technology` only, which refuses the SDK's Datadog log (spike S7).
- Every SDK error code is shown in Muse's own words (what happened, what to do), with the code and a scrubbed Diagnostics block for Ping support (`face-check-errors.js`). A success shows the JWT's header and claims, the user id masked; the page never verifies or forwards the JWT.

## Real face approval in the booking flow (owner decision 2026-12-05)
The real scanner moves into the demo: in Real, a booking the gateway holds (428) gets **Approve with your face (PingOne Recognize)** on the Book a flight banner. It opens the existing face dialog with the booking details and the scanner inside it; the latest result also shows on that banner (the chat is not shown in Real). `/face-check.html` stays as a test page. Sending the JWT to the gateway (criteria 6-11) is not built, so **the booking stays held after a match, and every screen says so**.
- A 428 in Real stores one hold in the workspace (`ws.realHold`: Muse's id, the gateway's `challengeId` when the 428 body has a plain one, tool, `flight_number`, `amount`, caller, the signed-in user's `sub`); the banner gets `holdId` and the details to show. Any other answer, a new booking, Reset, a mode switch or a sign-out clears it, also when it happens while the booking call is out; a user whose id is unknown gets no hold.
- `POST /api/recognize/approval` (the body's only field is `holdId`, the hold the dialog shows; it must be the workspace's one hold): Mock `{enabled:false, reason:'mock'}`; not configured `not_configured`; not signed in `{enabled:true, …, username:null}`; nothing held, or another hold than `holdId`, 409 `no_hold`; a different user than the hold's 403 `other_user`; else the config plus `transactionData`, a JSON string of `{v, purpose:'approve_booking', challengeId, tool, flight_number, amount, sub, agent, iat, nonce}` built from the hold, a fresh `iat` and nonce on every call (each Start).
- The scanner runs in `face-approve.html`, a same-origin frame with the face check page's CSP (the main page has none, so the SDK's Datadog log would leave from there). It uses the same controller (`createFaceCheck({ approval: true, onResult })`): Check signs `transactionData`, Enrol is offered for a first-time user, and each result goes to the dialog by `postMessage` (own origin, own frame only): `{ok, mode, title, code?, signedMatches?}`, never the JWT. `signedMatches` says whether the JWT's `td` claim equals the issued transaction.
Acceptance (stub tests; owner runs Real): A1 Mock answers `mock` and the netguard counts 0. A2 a Real 428 gives `booking.holdId`; the approval route returns the hold's fields, the session's `sub`, a new nonce per call, and nothing from the body. A3 no hold → 409; a 403 or 200 booking, Reset or a mode switch leaves no hold. A4 the frame page pins SDK integrity and a CSP without Datadog. A5 the controller passes `transactionData` to `kl-auth` and reports `signedMatches` without the JWT. A6 the dialog takes messages only from its own frame. A7 the banner's Real button is the face one only (CIBA is not built in Real); Mock is unchanged.

## Out of scope
Account recovery (Mobile SDK only), a mobile app, Verify auto-enroll (early access), the muse.ai connector path (an outside assistant has no page for a camera), recognition frames or any stored image, a de-enroll button.

## Must not break
Mock stays offline (netguard 0); the HITL receipt, the pre-approval and the consent bridge behave exactly as now; sign-in works for a user who is not enrolled; no tenant ids or SE host names in shipped files; the final UI standard; everything new is off unless configured (`MUSE_RECOGNIZE=1`, `MUSE_RECOGNIZE_CUSTOMER`, `MUSE_RECOGNIZE_SERVICE_URL`; gateway `RECOGNIZE_JWKS_URL`, `RECOGNIZE_MAX_AGE_SEC`).

## Verification and release
Two PRs: muse-LAB (`npm test` on the Air, browser run of Mock through the lab proxy with screenshots) and AI-DEMO2 gateway (`npm run ci:local`). `/code-review` on each diff; then the AI-DEMO-Standalone pin bump. Agents never call the tenant. The Recognize API key is created by the owner and goes in Bitwarden. Nothing is deployed and no image is published without the owner's go.
