import { appUrl } from './appUrl';
import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { ADULT_MIN_AGE, setAgeFromBirthDate } from './game/consent';
import { ageQuestionOpen, closeAgeQuestion, onAgeQuestion } from './game/ageQuestion';
import { sfx } from './game/sound';
import Modal from './Modal';

// Neutral age question (a birth month and year, NOT "are you 18?"). Required for
// US COPPA: under-13 takes a restricted, no-PII / no-behavioral-data path. The hosted
// build shows it at entry and blocks first paint until answered; perf/demo bypass it
// (see App()). Portal builds show it through AgeQuestionHost when a send first needs
// the answer, with a "not now" that leaves it unanswered.
const NOW_YEAR = new Date().getFullYear();
const YEARS = Array.from({ length: 100 }, (_, i) => NOW_YEAR - i);
const MONTHS = [
  ['1', 'January'], ['2', 'February'], ['3', 'March'], ['4', 'April'],
  ['5', 'May'], ['6', 'June'], ['7', 'July'], ['8', 'August'],
  ['9', 'September'], ['10', 'October'], ['11', 'November'], ['12', 'December'],
];

/** Shows the age question while a portal send has one open (see game/ageQuestion.ts). */
export function AgeQuestionHost() {
  const open = useSyncExternalStore(onAgeQuestion, ageQuestionOpen);
  return open ? <AgeGate onDone={closeAgeQuestion} onLater={closeAgeQuestion} /> : null;
}

/** onLater set: the in-game question, which offers "not now" and keeps the player on
 *  the current screen (no privacy link, which would leave the run). */
export default function AgeGate({ onDone, onLater }: { onDone: () => void; onLater?: () => void }) {
  const inGame = onLater !== undefined;
  const [year, setYear] = useState<number | ''>('');
  const [month, setMonth] = useState<number | ''>('');
  const [kid, setKid] = useState(false);
  const monthRef = useRef<HTMLSelectElement>(null);
  const enterRef = useRef<HTMLButtonElement>(null);

  // Modal autofocuses the first focusable on mount (= month select); this re-focuses the
  // Enter button when the under-13 safe-mode notice replaces the form.
  useEffect(() => {
    window.setTimeout(() => {
      if (kid) enterRef.current?.focus();
      else monthRef.current?.focus();
    }, 0);
  }, [kid]);

  const confirm = () => {
    if (year === '' || month === '') return;
    sfx.click();
    const band = setAgeFromBirthDate(year, month);
    if (band === 'under13') setKid(true); // brief notice, then continue restricted
    else onDone();
  };

  return (
    <Modal
      onClose={() => {}}
      closeOnBackdrop={false}
      closeOnEsc={false}
      overlayClass="overlay age-gate"
      testId="app.age-gate.dialog"
      boxClass="overlay-box age-gate-box"
      labelledBy={kid ? 'age-gate-safe-title' : 'age-gate-title'}
      describedBy={kid ? 'age-gate-safe-copy' : 'age-gate-copy'}
    >
      <div className="age-gate-eyebrow">LANTERN SEVEN · ACCESS</div>
      {kid ? (
        <>
          <h2 id="age-gate-safe-title">WELCOME, RECRUIT</h2>
          {inGame ? (
            <p className="age-gate-copy" id="age-gate-safe-copy">
              Your scores stay on this device. You're in <b>safe mode</b>: the game plays exactly the
              same, but we never sign you in, keep a public callsign, or save your scores or gameplay
              on our servers. Have fun out there.
            </p>
          ) : (
            <p className="age-gate-copy" id="age-gate-safe-copy">
              You're in <b>safe mode</b>: the game plays exactly the same, but we never sign you
              in, keep a public callsign, or save your scores or gameplay on our servers. Have fun out there.
            </p>
          )}
          <button ref={enterRef} className="start-btn" data-testid="app.age-gate.enter" onClick={() => { sfx.click(); onDone(); }}>{inGame ? 'BACK TO THE GRID ▸' : 'ENTER THE GRID ▸'}</button>
        </>
      ) : (
        <>
          <h2 id="age-gate-title">{inGame ? 'ONE QUICK QUESTION' : 'BEFORE YOU DEPLOY'}</h2>
          <p className="age-gate-copy" id="age-gate-copy">What month and year were you born? This sets your privacy options{inGame ? '. We' : ' — we'} never share it.</p>
          <div className="age-gate-row">
            <select
              ref={monthRef}
              data-testid="app.age-gate.birth-month"
              className="age-gate-select"
              value={month}
              onChange={(e) => setMonth(e.target.value ? Number(e.target.value) : '')}
              aria-label="Birth month"
            >
              <option value="">Month</option>
              {MONTHS.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
            </select>
            <select
              className="age-gate-select"
              data-testid="app.age-gate.birth-year"
              value={year}
              onChange={(e) => setYear(e.target.value ? Number(e.target.value) : '')}
              aria-label="Birth year"
            >
              <option value="">Select year…</option>
              {YEARS.map((y) => <option key={y} value={y}>{y}</option>)}
            </select>
            <button className="start-btn" data-testid="app.age-gate.confirm" disabled={year === '' || month === ''} onClick={confirm}>CONFIRM ▸</button>
          </div>
          {inGame ? (
            <>
              <p className="age-gate-fine">Your answer stays on this device. The privacy policy is on the main menu.</p>
              <button className="start-btn small age-gate-later" data-testid="app.age-gate.later" onClick={() => { sfx.click(); onLater?.(); }}>NOT NOW</button>
            </>
          ) : <p className="age-gate-fine">
            Once you answer, the game loads its settings and leaderboards from our servers
            (Google Firebase), which see your IP address like any website. Players under {ADULT_MIN_AGE} get
            a safe mode: no sign-in, no public leaderboard, no scores or gameplay saved on our servers.
            See our <a href={appUrl('?view=privacy')} data-testid="app.age-gate.privacy-link">Privacy Policy</a>.
          </p>}
        </>
      )}
    </Modal>
  );
}
