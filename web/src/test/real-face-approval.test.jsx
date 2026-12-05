// The Real face approval in the booking flow (spec "Real face approval in the booking flow"): the dialog frames face-approve.html and takes
// results from that frame only; the banner's Real button is the face one alone; the banner's result lines never claim a booking.
import { describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { ApproveButtons, RealFaceApproval, realFaceSteps } from '../FaceCheck.jsx';
import BookFlight from '../BookFlight.jsx';

const TX = { v: 1, purpose: 'approve_booking', challengeId: 'gw-challenge-1', tool: 'book_airline_flight', flight_number: 'SH103', amount: 480, sub: '00000000-1111-4abc-9def-0123456789ab', agent: 'client1' };
const send = (data, source, origin = window.location.origin) => act(() => { window.dispatchEvent(new MessageEvent('message', { data, origin, source })); });

describe('A6: the Real face dialog', () => {
  it('frames the scanner page with the camera allowed, shows the booking details with the user id masked, and says the booking stays held', () => {
    render(<RealFaceApproval ask={{ holdId: 'h-1', transaction: TX, onResult: vi.fn(), close: vi.fn() }} />);
    const dialog = screen.getByRole('dialog', { name: 'Approve with your face' });
    const frame = within(dialog).getByTestId('real-face-frame');
    expect(frame.getAttribute('src')).toBe('/face-approve.html?hold=h-1', 'the frame names the hold this dialog shows');
    expect(frame.getAttribute('allow')).toBe('camera');
    expect(dialog).toHaveTextContent('SH103');
    expect(dialog).toHaveTextContent('$480');
    expect(dialog).toHaveTextContent('0000…89ab');
    expect(dialog.textContent).not.toContain(TX.sub);
    expect(dialog).toHaveTextContent(/stays held after a match/);
  });
  it('takes a result only from its own frame, on its own origin, with the right type', () => {
    const onResult = vi.fn();
    render(<RealFaceApproval ask={{ transaction: TX, onResult, close: vi.fn() }} />);
    const own = screen.getByTestId('real-face-frame').contentWindow;
    const ok = { type: 'muse-face-approval', ok: true, mode: 'auth', title: 'Face recognised', signedMatches: true };
    send(ok, window);                                   // another window
    send(ok, own, 'https://evil.example');              // another origin
    send({ ...ok, type: 'other' }, own);                // another message
    expect(onResult).not.toHaveBeenCalled();
    send(ok, own);
    expect(onResult).toHaveBeenCalledTimes(1);
    expect(onResult.mock.calls[0][0]).toMatchObject({ ok: true, signedMatches: true });
  });
  it('the frame sets its own height from its content, within bounds, and only from itself', () => {
    render(<RealFaceApproval ask={{ transaction: TX, onResult: vi.fn(), close: vi.fn() }} />);
    const frame = screen.getByTestId('real-face-frame');
    send({ type: 'muse-face-frame-size', height: 812.4 }, frame.contentWindow);
    expect(frame.style.height).toBe('812px');
    send({ type: 'muse-face-frame-size', height: 99999 }, frame.contentWindow);
    expect(frame.style.height).toBe('1600px');
    send({ type: 'muse-face-frame-size', height: 10 }, window);
    expect(frame.style.height).toBe('1600px');
  });
  it('review 6: a short user id is hidden, not shown in full', () => {
    render(<RealFaceApproval ask={{ holdId: 'h-1', transaction: { ...TX, sub: 'sam' }, onResult: vi.fn(), close: vi.fn() }} />);
    expect(screen.getByTestId('face-transaction')).toHaveTextContent('(hidden)');
    expect(screen.getByTestId('face-transaction').textContent).not.toMatch(/\bsam\b/);
  });
  it('Close resolves the dialog', () => {
    const close = vi.fn();
    render(<RealFaceApproval ask={{ transaction: TX, onResult: vi.fn(), close }} />);
    fireEvent.click(screen.getByTestId('real-face-close'));
    expect(close).toHaveBeenCalledTimes(1);
  });
});

describe('A7: the banner buttons', () => {
  it('Real: only the face approval, with the real name; Mock: both simulated buttons as before', () => {
    const onApprove = vi.fn();
    const { unmount } = render(<ApproveButtons hold={{ id: 'h1', real: true }} onApprove={onApprove} where="banner" real />);
    expect(screen.queryByTestId('banner-approve-ciba')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Approve with your face (PingOne Recognize)' }));
    expect(onApprove).toHaveBeenCalledWith({ id: 'h1', real: true }, 'face');
    unmount();
    render(<ApproveButtons hold={{ id: 'h2' }} onApprove={onApprove} where="banner" />);
    expect(screen.getByTestId('banner-approve-ciba')).toHaveTextContent('Approve on your phone (simulated CIBA)');
    expect(screen.getByTestId('banner-approve-face')).toHaveTextContent('Approve with your face (simulated)');
  });
});

describe('the banner lines for a Real result', () => {
  it('a match says signed and still held; never booked', () => {
    const lines = realFaceSteps({ ok: true, mode: 'auth', signedMatches: true });
    expect(lines.join(' ')).toMatch(/signed the booking details/);
    expect(lines).toContain('The signed details match the held booking.');
    expect(lines.join(' ')).toMatch(/Still held: the gateway does not check face approvals yet\. Nothing was booked\./);
    expect(realFaceSteps({ ok: true, mode: 'auth', signedMatches: false })).toContain('The signed result did not carry the booking details as issued.');
  });
  it('enrol and errors say what to do; a hostile code or title is not passed through', () => {
    expect(realFaceSteps({ ok: true, mode: 'enroll' })[0]).toBe('Your face is enrolled with PingOne Recognize.');
    expect(realFaceSteps({ ok: false, title: 'Recognize refused the request', code: 'SERVER_INVALID_REQUEST' })).toEqual(['Recognize refused the request (Recognize code: SERVER_INVALID_REQUEST).', 'The booking is still held. Nothing was booked.']);
    const bad = realFaceSteps({ ok: false, title: 'x'.repeat(500), code: '<img onerror=1>' });
    expect(bad[0]).toMatch(/\(Recognize code: unknown\)\.$/);
    expect(bad[0].length).toBeLessThan(160);
    expect(realFaceSteps(null)[1]).toBe('The booking is still held. Nothing was booked.');
  });
});

describe('A7: the Book a flight banner of a Real hold', () => {
  const api = vi.fn(async (method, path) => {
    if (path === '/api/flights') return { rules: { agentLimit: 500, premiumThreshold: 750 }, ruleCards: [], members: [], flights: [] };
    if (path === '/api/booking/tier') return { mode: 'real', configured: false, needs: [], readOnly: false };
    throw new Error(`unexpected ${method} ${path}`);
  });
  const base = { busy: false, guarded: async (f) => f(), signInWith: vi.fn(), bookMock: vi.fn(), onReset: vi.fn(), onTierChanged: vi.fn(), api };
  const held = (mode) => ({ mode, status: 'consent_pending', holdId: 'h-1', approval: { transaction: TX }, rulesDenied: [], lines: [], headline: 'Held for approval', message: 'Both rules passed.', chip: null, hops: [], trace: null });
  const session = (b) => ({ mode: b.mode, member: 'standard', agentLimit: 500, agentLimitIsDefault: true, booking: b, bookings: [], live: { userLogin: true } });

  it('Real: one face button that sends the hold marked real; the latest result for this hold shows on the banner, another hold\'s does not', async () => {
    const onApprove = vi.fn();
    const lines = realFaceSteps({ ok: true, mode: 'auth', signedMatches: true });
    const { rerender } = render(<BookFlight {...base} onApprove={onApprove} session={session(held('live'))} faceNote={{ holdId: 'other', lines }} />);
    const banner = await screen.findByTestId('booking-banner');
    expect(within(banner).queryByTestId('banner-approve-ciba')).toBeNull();
    expect(within(banner).queryByTestId('booking-face-note')).toBeNull();
    fireEvent.click(within(banner).getByTestId('banner-approve-face'));
    expect(onApprove).toHaveBeenCalledWith({ id: 'h-1', approval: { transaction: TX }, real: true }, 'face');
    rerender(<BookFlight {...base} onApprove={onApprove} session={session(held('live'))} faceNote={{ holdId: 'h-1', lines }} />);
    expect(within(banner).getByTestId('booking-face-note')).toHaveTextContent('Still held: the gateway does not check face approvals yet. Nothing was booked.');
  });
  it('Mock: both simulated buttons, as before, and never the Real note', async () => {
    render(<BookFlight {...base} onApprove={vi.fn()} session={session(held('mock'))} faceNote={{ holdId: 'h-1', lines: ['x'] }} />);
    const banner = await screen.findByTestId('booking-banner');
    expect(within(banner).getByTestId('banner-approve-ciba')).toBeInTheDocument();
    expect(within(banner).getByTestId('banner-approve-face')).toHaveTextContent('Approve with your face (simulated)');
    expect(within(banner).queryByTestId('booking-face-note')).toBeNull();
  });
  it('Real shows the four face-approval steps with row 1\'s place and price; Mock does not', async () => {
    const withFlights = vi.fn(async (method, path) => (path === '/api/flights' ? { rules: { agentLimit: 500, premiumThreshold: 750 }, ruleCards: [], members: [], flights: [{ id: 'SH103', city: 'Boston', fare: 480, route: 'AUS-BOS' }] } : api(method, path)));
    const { unmount } = render(<BookFlight {...base} api={withFlights} session={{ ...session({ mode: 'live' }), booking: null }} />);
    const how = await screen.findByTestId('face-howto');
    const steps = within(how).getAllByRole('listitem');
    expect(steps).toHaveLength(4);
    await waitFor(() => expect(steps[0]).toHaveTextContent('Run row 1 (Boston, $480, AI agent)'));
    expect(steps[1]).toHaveTextContent('Approve with your face (PingOne Recognize)'); expect(steps[1]).toHaveTextContent('default $500 agent limit');
    expect(steps[2]).toHaveTextContent('Enrol'); expect(steps[2]).toHaveTextContent('Check');
    expect(steps[3]).toHaveTextContent('stays held even after a match');
    unmount();
    render(<BookFlight {...base} session={{ ...session({ mode: 'mock' }), booking: null }} />);
    await screen.findByTestId('book-flight');
    expect(screen.queryByTestId('face-howto')).toBeNull();
  });
});
