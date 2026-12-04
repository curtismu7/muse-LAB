import { useEffect, useRef } from 'react';
import FloatingDialog from './floating-dialog/FloatingDialog';

// The simulated PingOne Recognize face check (Mock): no camera, no SDK, nothing leaves the machine. One dialog for the three places a face is
// asked for: Sam's consent to the agent, a MEDIUM-risk sign-in, and approving a held call. The person picks the outcome the simulation plays.
// ask: { title, prompt, note?, transaction?, declineLabel, testId?, resolve('match' | 'no_match' | 'decline') }. No close button and no Escape:
// the answer is one of the three buttons.
const money = (n) => (typeof n === 'number' ? `$${n}` : null);

function TransactionList({ t }) {
  const rows = [
    ['Flight', t.flight_number],
    ['Payee', t.payee],
    ['Amount', money(t.amount)],
    ['For', t.sub],
    ['Agent', t.agent ?? 'none (Sam directly)'],
    ['Hold', typeof t.challengeId === 'string' ? `${t.challengeId.slice(0, 8)}…` : null],
  ].filter(([, v]) => v !== undefined && v !== null && v !== '');
  return (
    <div className="face-tx" data-testid="face-transaction">
      <p className="small"><strong>What your face approves</strong> (signed into the approval, then checked by the gateway):</p>
      <dl className="face-tx__list small">{rows.map(([k, v]) => <div key={k}><dt>{k}</dt><dd>{v}</dd></div>)}</dl>
    </div>
  );
}

// The two ways Sam releases a held call, in the chat and on the Book a flight banner. Both are simulated in Mock.
// where: 'chat' or 'banner', so the two places a hold can show have distinct test ids.
export function ApproveButtons({ hold, onApprove, busy, where = 'chat' }) {
  return (
    <div className="approve-row" role="group" aria-label="Approve this held call">
      <button type="button" onClick={() => onApprove(hold, 'ciba')} disabled={busy} data-testid={`${where}-approve-ciba`}>Approve on your phone (simulated CIBA)</button>
      <button type="button" className="approve" onClick={() => onApprove(hold, 'face')} disabled={busy} data-testid={`${where}-approve-face`}>Approve with your face (simulated)</button>
    </div>
  );
}

export default function FaceCheckModal({ ask }) {
  const match = useRef(null);
  useEffect(() => { match.current?.focus(); }, []);
  return (
    // With a transaction list the dialog is taller than the frame's fitted guess, so it gets a fixed height (centred, body scrolls).
    <FloatingDialog isOpen title={ask.title} footer={null} className="modal" testId={ask.testId ?? 'face-modal'}
      defaultWidth={440} defaultHeight={ask.transaction ? 560 : null} minHeight={200}>
      <p>{ask.prompt}</p>
      {ask.transaction && <TransactionList t={ask.transaction} />}
      <p className="small muted">{ask.note ?? 'Simulated PingOne Recognize: no camera is used and nothing leaves this machine. In Real, a selfie check signs these details and the gateway checks them before the call runs.'}</p>
      <div className="modal-actions">
        <button type="button" onClick={() => ask.resolve('decline')}>{ask.declineLabel}</button>
        <button type="button" onClick={() => ask.resolve('no_match')}>Face does not match (simulated)</button>
        <button type="button" className="approve" ref={match} data-default-button onClick={() => ask.resolve('match')}>Face matches (simulated)</button>
      </div>
    </FloatingDialog>
  );
}
