import { useEffect, useRef, useState } from 'react';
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
// where: 'chat' or 'banner', so the two places a hold can show have distinct test ids. real: a booking the real gateway held; only the face
// approval exists there (real PingOne Recognize; CIBA is not built in Real).
export function ApproveButtons({ hold, onApprove, busy, where = 'chat', real = false }) {
  return (
    <div className="approve-row" role="group" aria-label="Approve this held call">
      {!real && <button type="button" onClick={() => onApprove(hold, 'ciba')} disabled={busy} data-testid={`${where}-approve-ciba`}>Approve on your phone (simulated CIBA)</button>}
      <button type="button" className="approve" onClick={() => onApprove(hold, 'face')} disabled={busy} data-testid={`${where}-approve-face`}>{real ? 'Approve with your face (PingOne Recognize)' : 'Approve with your face (simulated)'}</button>
    </div>
  );
}

const maskId = (v) => (typeof v === 'string' && v.length > 8 ? `${v.slice(0, 4)}…${v.slice(-4)}` : '(hidden)');

// What the Book a flight banner says about one result from the Real scanner (a message from face-approve.html). Plain words; never booked here.
export function realFaceSteps(r) {
  const code = typeof r?.code === 'string' && /^[A-Z0-9_]{1,64}$/.test(r.code) ? r.code : 'unknown';
  const title = typeof r?.title === 'string' ? r.title.slice(0, 120) : 'The face check did not finish';
  if (r?.ok !== true) return [`${title} (Recognize code: ${code}).`, 'The booking is still held. Nothing was booked.'];
  if (r.mode === 'enroll') return ['Your face is enrolled with PingOne Recognize.', 'Choose Check, then Start face check, to approve the booking.'];
  return [
    'PingOne Recognize matched your face and signed the booking details.',
    r.signedMatches === true ? 'The signed details match the held booking.' : 'The signed result did not carry the booking details as issued.',
    'Still held: the gateway does not check face approvals yet. Nothing was booked.',
  ];
}

// Real: the face dialog for a booking the real gateway held. The scanner runs in face-approve.html, framed here, because that page has the
// content security policy that keeps the scanner's own log from leaving (this page has none). Messages are taken from that frame only.
// ask: { holdId, transaction, onResult(r), close() }.
export function RealFaceApproval({ ask }) {
  const frame = useRef(null);
  const close = useRef(null);
  const [height, setHeight] = useState(470);
  useEffect(() => { close.current?.focus(); }, []);
  useEffect(() => {
    const on = (e) => {
      if (e.origin !== window.location.origin || !frame.current || e.source !== frame.current.contentWindow) return;
      if (e.data?.type === 'muse-face-frame-size' && Number.isFinite(e.data.height)) { setHeight(Math.min(1600, Math.max(200, Math.round(e.data.height)))); return; }
      if (e.data?.type !== 'muse-face-approval') return;
      ask.onResult(e.data);
    };
    window.addEventListener('message', on);
    return () => window.removeEventListener('message', on);
  }, [ask]);
  const t = ask.transaction ? { ...ask.transaction, sub: maskId(ask.transaction.sub) } : null;
  return (
    <FloatingDialog isOpen title="Approve with your face" footer={null} className="modal" testId="real-face-modal" defaultWidth={520} defaultHeight={780} minHeight={320}>
      <p>The gateway is holding this booking until you approve it. PingOne Recognize checks your face and signs the details below.</p>
      {t && <TransactionList t={t} />}
      <iframe ref={frame} className="face-frame" title="PingOne Recognize face check" src={`/face-approve.html?hold=${encodeURIComponent(ask.holdId ?? '')}`} allow="camera" style={{ height }} data-testid="real-face-frame" />
      <p className="small muted">Real: your camera and PingOne Recognize. The gateway does not check face approvals yet, so the booking stays held after a match.</p>
      <div className="modal-actions">
        <button type="button" ref={close} data-default-button onClick={ask.close} data-testid="real-face-close">Close</button>
      </div>
    </FloatingDialog>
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
