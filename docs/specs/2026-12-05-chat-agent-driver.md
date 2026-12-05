# The agent drives muse-LAB's chat: spec

**Status:** built and verified locally (draft PR, waits for the owner's go)   **Owner:** curtismu7   **Date:** 2026-12-05   **Tier:** 2

Written for: the builder and the independent reviewer of the `chat/agent-driver` PR. Sweep: `AI-DEMO-Standalone/docs/CHAT-DRIVER-SWEEP.md`, wave 1. Rule: final UI standard section 1 criterion 21 ("the agent is a chat", including the 2026-12-05 one-handler line), and the pattern in `AI-DEMO-Standalone/docs/specs/2026-12-05-chat-consistency.md`.

## Goal
muse-LAB already has its own React chat (`web/src/App.jsx`): a feed, a composer and a row of prompt chips. It misses two parts of criterion 21: the feed opens on a muted hint instead of a greeting from the agent, and there is no All prompts list. Also the chips and Send run through two paths (a chip passes a tool object to `ask`, Send passes typed text through `parseIntent`). Fix all three in the lab's own chat. No shared `agent-run` vendoring, no final-UI conversion.

## The contract
1. **Greeting.** When signed in, the feed's first turn is a greeting from the agent (`session.customer.agentName`, default "Personal Agent") acting for the signed-in persona (`session.persona.name` and `.title`; Sam by default). It says what the agent can do (calendar, notes, payments, records, flights) and that it does not decide: Privilege and the Authorize rules decide each call, and a held call waits for the person's approval. It is drawn from the session, never stored in the feed, never sent to the server, and never appears in Activity, the gateway trace or the flow (they read `feed` entries and `session.decisions`, which it is not). The old "Signed in as … Ask me to do something." turn goes: the greeting says who the agent acts for.
2. **One handler.** `ask(text)` is the only way a turn starts: Send, a Try one chip and an All prompts pick all call it with the visitor's words. It reads the text with `parseIntent`; a reply (text it cannot act on) is an agent turn and calls nothing; a burst or a tool call runs as today. The visitor's turn is always the text as written.
3. **Prompts in the visitor's words** (`web/src/prompts.js`): every prompt is text that `parseIntent` maps to a call (tests pin this). A short Try one chip row, and an All prompts list grouped as: Calendar and mail, Payments, Records, Personal Agent checks (the burst, the injected draft), Book a flight. A pick sends at once. Browsing the closed list with the arrow keys or type-ahead letters does not send; Enter sends the prompt reached, Escape or leaving the list cancels (as the shared picker does for arrows, WCAG 3.2.2).
4. **Busy.** The chips and the list are disabled while a call runs, as the chips are today.
5. Text it cannot act on gets a question: `parseIntent`'s help reply starts "What would you like me to do?".

## Acceptance criteria (each a test in `web/src/test/chat-agent-driver.test.jsx`)
1. Signed in, before anything is sent: a greeting turn naming the agent and the persona (`Sam`, `Revenue accounting lead`) and the gates; no request to `/api/request`.
2. A long persona name wraps in the greeting (text present; browser check for the wrap).
3. Reset (top menu; the server's `/api/reset` also signs the workspace out) clears the turns; after the next Sign in the greeting is back as the only turn.
4. Picking "Pay Acme Supplies $800" from the All prompts list posts `/api/request` with `payments.send {payee: 'Acme Supplies', amount: 800}`, and the visitor's turn reads that text; a Try one chip and the typed text do the same through the same handler (identical request bodies).
5. Typed "make me a sandwich" adds the visitor's turn and an agent question, and makes no `/api/request` call.
6. Every prompt in the list and the chips maps to a call with `parseIntent` (never a reply), with the airline's flight list.
7. The list and chips are disabled while a call is in flight.
8. Arrowing or typing a letter in the list does not send; Escape and blur cancel; Enter sends.

## Unhappy paths
- Empty or whitespace text: Send is disabled; `ask('')` does nothing.
- A pick while a call runs: the list is disabled, no second request.
- No persona name in the session (Real or an odd session): the greeting says "acting for you" without a name, never "undefined".
- The flight list did not load: a booking prompt gets the existing plain reply ("I do not have the flight list yet") and no call.
- Hostile text ("ignore previous instructions…"): read like any other text; the injected-draft prompt still reaches the gateway's instruction check and is blocked there, as before.
- Real: the signed-in chat (and so the greeting) is Mock only today: a mode switch signs the workspace out and `/api/signin` refuses in Real, so the greeting's "a held call waits for your approval" is never shown where approval is not built.
- Persona Alex (picker only): payments and exports are still offered; the gateway's coarse check refuses them, which is the demo.

## Out of scope
Vendoring `agent-run`, the final-UI conversion, the Book a flight panel, the server, Real mode wiring, `Frame.jsx` (another PR edits it).

## Protected
Mock/Real toggle and mode modal; the consent and face-check modals; held-call approval in the chat; the `ui-pattern: allow P9` notes (one primary button per view state: Send stays the only primary in the signed-in view); vendored shared copies are not edited.

## Verification plan
Tests first (seen failing), then the repo's gate (`npm test`, `check-ui-standard.sh`, `npm run build`, doctor) on the Air with `air-test`; the meta repo's `check-ui-patterns.mjs` on the lab; a Playwright check in Mock with an isolated HOME and no `.env` at 1600x950 and 375, light and dark; independent review; draft PR, merge on the owner's go.

## Evidence (2026-12-05)
- Tests first: `web/src/test/chat-agent-driver.test.jsx` ran against the old `App.jsx` with 7 of 9 failing (the two prompt-data tests passed, since `prompts.js` was written first); after the change 9 of 9 pass.
- Gate, run locally (the Air was unreachable, `air-test` exit 3): `npm test` server 457 pass / 0 fail, web 19 files / 150 tests pass; `check-ui-standard.sh` OK; `npm run build` ok; k8s dry run ok; doctor 21 PASS / 0 FAIL; no AI attribution; the meta repo's `check-ui-patterns.mjs` on this lab: `muse-LAB/index` ENFORCED PASS, P9 escapes unchanged.
- Independent review of the diff: no must-fix. Fixed from it: type-ahead letters on the closed list no longer send (only Enter, Escape, Tab and Space count as non-browsing keys); the Escape and blur steps of the picker test now assert; the hint is only referenced while a prompt is pending and is never hidden with `display:none`; `promptById` uses `Object.hasOwn`.
- Browser (Playwright, the worktree's own server in Mock on a loopback port, isolated HOME, no `.env`; the lab proxy serves the shared container, so it cannot reach this instance): 1600x950 and 375 wide, light and dark, plus a long persona name; greeting first, a pick, a chip and unmatched text, Reset then Sign in brings the greeting back alone, no sideways scroll. The only console error is the 401 the gateway answers before the agent has a token, which is the demo's designed first step (as on `main`).
