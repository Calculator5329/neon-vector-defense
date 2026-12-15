import { appUrl } from './appUrl';
import { useEffect, useRef, useState } from 'react';
import { ADULT_MIN_AGE, setAgeFromBirthDate } from './game/consent';
import { sfx } from './game/sound';
import Modal from './Modal';

// Neutral entry age gate (a birth-year selection, NOT "are you 18?"). Required for
// US COPPA: under-13 takes a restricted, no-PII / no-behavioral-data path. Blocks
// first paint until answered. perf/demo bypass this (see App()).
const NOW_YEAR = new Date().getFullYear();
const YEARS = Array.from({ length: 100 }, (_, i) => NOW_YEAR - i);
const MONTHS = [
  ['1', 'January'], ['2', 'February'], ['3', 'March'], ['4', 'April'],
  ['5', 'May'], ['6', 'June'], ['7', 'July'], ['8', 'August'],
  ['9', 'September'], ['10', 'October'], ['11', 'November'], ['12', 'December'],
];

export default function AgeGate({ onDone }: { onDone: () => void }) {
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
          <p className="age-gate-copy" id="age-gate-safe-copy">
            You're in <b>safe mode</b>: the game plays exactly the same, but we never sign you
            in, keep a public callsign, or save your scores or gameplay on our servers. Have fun out there.
          </p>
          <button ref={enterRef} className="start-btn" data-testid="app.age-gate.enter" onClick={() => { sfx.click(); onDone(); }}>ENTER THE GRID ▸</button>
        </>
      ) : (
        <>
          <h2 id="age-gate-title">BEFORE YOU DEPLOY</h2>
          <p className="age-gate-copy" id="age-gate-copy">What month and year were you born? This sets your privacy options — we never share it.</p>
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
          <p className="age-gate-fine">
            Once you answer, the game loads its settings and leaderboards from our servers
            (Google Firebase), which see your IP address like any website. Players under {ADULT_MIN_AGE} get
            a safe mode: no sign-in, no public leaderboard, no scores or gameplay saved on our servers.
            See our <a href={appUrl('?view=privacy')} data-testid="app.age-gate.privacy-link">Privacy Policy</a>.
          </p>
        </>
      )}
    </Modal>
  );
}
