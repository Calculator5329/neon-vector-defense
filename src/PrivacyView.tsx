import { appUrl } from './appUrl';
import { IS_PORTAL_BUILD } from './game/portal';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { consentState, setSell, gpcActive, onConsentChange, resetConsent } from './game/consent';
import { sfx } from './game/sound';
import { cachedServerUid, forgetServerSession, savedServerUid, serverUidToDelete } from './game/anonAuth';
import { deleteMyServerData } from './game/leaderboard';

/** /privacy route check, mirroring the admin pathname fork. */
export function isPrivacyRoute(): boolean {
  return typeof location !== 'undefined' && (new URLSearchParams(location.search).get('view') === 'privacy' || location.pathname.replace(/\/+$/, '') === appUrl('privacy'));
}

const LOCAL_KEYS = [
  'nvd-progress-v1',
  'nvd-meta-v2',
  'nvd-consent-v1',
  'nvd-server-uid-v1',
  'nvd-replay-tokens-v1',
  'nvd-feedback-ids-v1',
  'nvd-feedback-receipts-v2',
  'nvd-feedback-read-v1',
  'nvd-feedback-dismissed-v1',
];

/** The keys above plus any other `nvd-` key, such as the per-account cosmetic
 *  cache `nvd-entitlements-v1:<player id>`, so export and delete cover them all. */
function localKeys(): string[] {
  try {
    return [...new Set([...LOCAL_KEYS, ...Object.keys(localStorage).filter((k) => k.startsWith('nvd-'))])];
  } catch {
    return LOCAL_KEYS;
  }
}

/** What the hosted export cannot hold, shown on the page and written into the file. */
const EXPORT_LEAVES_OUT = 'Sign-in tokens; the offline copy of the game files; anything on the game servers (posted scores, replays, telemetry, run analytics, feedback); and the request logs Google Firebase keeps.';

const TOKEN_FIELDS = new Set(['accessToken', 'refreshToken', 'idToken']);

/** JSON copy of an IndexedDB value with sign-in tokens replaced, so a shared export
 *  file can never be used to take over the session. */
function withoutTokens(value: unknown): unknown {
  return JSON.parse(JSON.stringify(value ?? null, (key, v: unknown) => (TOKEN_FIELDS.has(key) ? '(left out: session token)' : v)));
}

/** Every record in every IndexedDB database this origin holds (Firebase's sign-in and
 *  heartbeat stores), as { database: { store: [{ key, value }] } }. Only databases the
 *  browser lists are opened, since opening an unknown name would create it. */
async function readIndexedDb(): Promise<Record<string, Record<string, { key: unknown; value: unknown }[]>>> {
  const out: Record<string, Record<string, { key: unknown; value: unknown }[]>> = {};
  if (typeof indexedDB === 'undefined' || !indexedDB.databases) return out;
  for (const info of await indexedDB.databases()) {
    if (!info.name) continue;
    const name = info.name;
    try {
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const open = indexedDB.open(name);
        open.onsuccess = () => resolve(open.result);
        open.onerror = () => reject(open.error);
      });
      out[name] = {};
      for (const store of Array.from(db.objectStoreNames)) {
        out[name][store] = await new Promise((resolve) => {
          const rows: { key: unknown; value: unknown }[] = [];
          const cursor = db.transaction(store).objectStore(store).openCursor();
          cursor.onsuccess = () => {
            const c = cursor.result;
            if (!c) { resolve(rows); return; }
            rows.push({ key: withoutTokens(c.key), value: withoutTokens(c.value) });
            c.continue();
          };
          cursor.onerror = () => resolve(rows);
        });
      }
      db.close();
    } catch { /* an unreadable database is left out */ }
  }
  return out;
}

async function exportLocalData(): Promise<void> {
  const local: Record<string, unknown> = {};
  for (const k of localKeys()) {
    try {
      const raw = localStorage.getItem(k);
      if (raw != null) local[k] = JSON.parse(raw);
    } catch { /* skip unreadable/non-JSON keys */ }
  }
  // Portal builds keep their flat export of the nvd- keys (docs/store/data.md).
  const dump = IS_PORTAL_BUILD ? local : {
    exportedAt: new Date().toISOString(),
    localStorage: local,
    indexedDB: await readIndexedDb(),
    notIncluded: EXPORT_LEAVES_OUT,
  };
  const blob = new Blob([JSON.stringify(dump, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = 'lantern-7-my-data.json';
  a.click();
  URL.revokeObjectURL(url);
}

function clearLocalData(): void {
  for (const k of localKeys()) {
    try { localStorage.removeItem(k); } catch { /* ignore */ }
  }
}

/** Hosted builds only: removes this install's offline cache and service worker, and asks
 *  the browser to drop Firebase's IndexedDB databases. Firebase may hold them open on this
 *  page, so those deletes finish when the page is left, before the next load opens them. */
async function clearHostedBrowserData(): Promise<void> {
  try {
    const prefix = `nvd-shell:${appUrl('')}:`;
    for (const key of await caches.keys()) if (key.startsWith(prefix)) await caches.delete(key);
  } catch { /* Cache Storage unavailable */ }
  try {
    await (await navigator.serviceWorker?.getRegistration())?.unregister();
  } catch { /* no service worker support */ }
  try {
    for (const name of ['firebaseLocalStorageDb', 'firebase-heartbeat-database']) indexedDB.deleteDatabase(name);
  } catch { /* IndexedDB unavailable */ }
}

/** Where a player who erased only this browser sends a request to erase the server records
 *  tied to their player ID, in every build. Not decided yet: while it is null, the hosted
 *  page points at the in-game feedback button and portal builds at the portal's support
 *  team. Setting an address here changes both pages. */
const DATA_REQUEST_CONTACT: string | null = null;

/** How the Contact section tells a player to send a data request. */
function dataRequestChannel(): ReactNode {
  if (DATA_REQUEST_CONTACT) return <>email <b>{DATA_REQUEST_CONTACT}</b></>;
  return IS_PORTAL_BUILD
    ? "contact the portal's support team and ask for the Lantern 7 developer"
    : 'send a request with the in-game feedback button (✉)';
}

export default function PrivacyView() {
  const [state, setState] = useState(consentState());
  // A choice made in another tab shows here too.
  useEffect(() => onConsentChange(setState), []);
  const gpc = gpcActive();
  const [cleared, setCleared] = useState(false);
  const [deleting, setDeleting] = useState(false);
  // The server delete failed: nothing was erased, so the sign-in that can retry it stays.
  const [serverFailed, setServerFailed] = useState(false);
  const [notice, setNotice] = useState('');
  const confirmed = useRef(false);
  const [playerId, setPlayerId] = useState(() => cachedServerUid() ?? '');
  const [idUnreadable, setIdUnreadable] = useState(false);
  const shownPlayerId = playerId || (idUnreadable ? 'could not be read' : 'none found in this browser');
  // No cached uid: a session saved on this device can still name the player.
  useEffect(() => {
    if (playerId) return;
    let live = true;
    void savedServerUid().then((uid) => { if (live && uid) setPlayerId(uid); });
    return () => { live = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once, on open
  }, []);
  const sold = state.sell === 'optout' || gpc;

  const toggleSell = () => {
    sfx.click();
    setSell(sold && !gpc ? 'ok' : 'optout');
    setState(consentState());
    setNotice(sold && !gpc ? 'Analytics opt-out removed.' : 'Analytics opt-out saved.');
  };

  const doExport = async () => {
    sfx.click();
    await exportLocalData();
    setNotice('Local data export started.');
  };

  const eraseBrowser = async () => {
    await forgetServerSession();
    clearLocalData();
    if (!IS_PORTAL_BUILD) await clearHostedBrowserData();
    resetConsent();
    setDeleting(false);
    setServerFailed(false);
    setCleared(true);
  };

  // A signed-in player's server records go first: erasing the browser first would drop
  // the only sign-in that can remove them. A retry of a delete the player confirmed
  // skips the confirm; a check that failed before it does not.
  const doDelete = async () => {
    // A session saved on this device counts even when its uid was never cached.
    let signedIn: boolean;
    try {
      const uid = await serverUidToDelete();
      signedIn = uid !== null;
      setIdUnreadable(false);
      if (uid) setPlayerId(uid); // to copy, should the server delete fail
    } catch (error) {
      console.warn('Saved session check failed', error);
      setServerFailed(true);
      setIdUnreadable(true);
      setNotice('This browser could not check whether you have records on our servers, so nothing was erased. Reload this page and try again, or erase this browser only.');
      return;
    }
    if (!confirmed.current && !confirm(signedIn
      ? `Delete your records on ${IS_PORTAL_BUILD ? "the game's" : 'our'} servers (posted scores, their replays${IS_PORTAL_BUILD ? '' : ', telemetry, run analytics and feedback'}) and everything this game stored in this browser (progress, settings, callsign, privacy choices)? This cannot be undone.`
      : 'Delete all the data this game stored on this device (progress, settings, callsign, privacy choices)? This cannot be undone.')) return;
    confirmed.current = true;
    sfx.click();
    setDeleting(true);
    setNotice('');
    if (signedIn && !(await deleteMyServerData())) {
      setDeleting(false);
      setServerFailed(true);
      setNotice('Not everything on our servers could be erased. Some records may already be gone, and trying again is safe. Or erase this browser only.');
      return;
    }
    await eraseBrowser();
    setNotice(signedIn ? 'Your records on our servers and the data in this browser are erased.' : 'Local data erased from this browser.');
  };

  const doDeleteLocalOnly = async () => {
    if (!confirm('Erase this browser only? Your records on our servers stay, and the player ID needed to ask for their removal is erased from this device, so copy it first.')) return;
    sfx.click();
    setDeleting(true);
    await eraseBrowser();
    setNotice('This browser is erased. Your records on our servers stay.');
  };

  return (
    <div className="privacy-root">
      <div className="privacy-box">
        <button className="privacy-back" data-testid="privacy.page.back" onClick={() => { location.href = appUrl('?view='); }}>← BACK TO GAME</button>
        <h1 className="privacy-title">PRIVACY POLICY</h1>
        <p className="privacy-meta">Lantern 7 · last updated 2026 · {IS_PORTAL_BUILD ? 'Portal players' : 'US players'}</p>

        {IS_PORTAL_BUILD ? <section>
          <h2>Playing on a portal</h2>
          <p>The game asks for your birth month and year the first time you post a score, bank a
            freeplay wave or finish a Gauntlet Protocol leg. Until you answer, the game never signs
            you in and saves nothing about you on its servers.</p>
          <p><b>On this device:</b> your progress, settings, callsign and the map themes you bought
            with Salvage, and your birth month and year once you answer. The birth date never leaves
            this device; it only decides whether safe mode is on.</p>
          <p><b>Game servers (Google Firebase):</b> from the start, to load game settings, challenges,
            leaderboards and replays, your browser contacts Firebase, which receives your IP address
            and normal browser request details. Firebase also keeps a small record on this device of
            the date and its own version number.</p>
          <p><b>Players 13 and older</b> who submit a score are signed in anonymously: a random
            player ID, no name or email. Submitting sends your callsign, the score and the recorded
            moves of that run to the game's servers, which keep them to check the score. The game
            generates your callsign from a fixed list of plain words; callsigns, scores and replays
            are public.</p>
          <p><b>Players under 13</b> are never signed in, cannot post scores, and get no game ad
            breaks. The game saves nothing about them on its servers.</p>
          <p>Game analytics, AI help and feedback are off in this version. Your portal receives
            loading and play events through its own tools and handles advertising under its own
            privacy policy.</p>
        </section> : <>
        <section>
          <h2>The short version</h2>
          <p>Lantern 7 is a browser game. You don't make an account and we don't ask for
            your name, email, or any contact info. We keep your progress on your own device and send
            a small amount of <b>anonymous</b> gameplay data to improve the game's balance.
            The game stores and sends nothing before you answer the birth month and year question;
            only a shared replay link loads its replay from our servers without asking.</p>
        </section>

        <section>
          <h2>What's stored on your device</h2>
          <p>In your browser's local storage: your progress and service record, rank and the
            cosmetics you bought with Salvage, saved layouts, audio settings, your generated leaderboard callsign, private score-retry tokens,
            your anonymous player ID once you have one, and your privacy choices. Firebase keeps
            your anonymous sign-in and a small record of the date and its own version number in the
            browser's IndexedDB, and the game keeps an offline copy of its own files. None of
            this leaves your device except as described below. Clearing your browser data, or the
            button below, removes it.</p>
        </section>

        <section>
          <h2>What we collect (anonymous)</h2>
          <p>Players 13 and older are signed in anonymously the first time they post a score, or,
            unless they opted out below or their browser sends Global Privacy Control, the first
            time they play a run: a random player ID, no name or email. What we
            keep is tied to that ID, never to your identity:</p>
          <ul>
            <li><b>Leaderboard scores</b> you choose to submit (callsign, cash, kills, wave)
              plus a public replay bundle used to verify and display that score.</li>
            <li><b>Anonymous gameplay telemetry</b> (map, difficulty, wave reached, outcome) so we
              can tune balance.</li>
            <li>For a small <b>sample of runs</b>, more detailed private analytics, which we keep to
              study and improve game balance.</li>
            <li>A private <b>live copy of your moves</b> during each run, set to expire after 3 days.</li>
            <li>Any <b>feedback</b> you send us. Your browser keeps a private reply receipt so
              only this browser can fetch the admin reply without exposing your message publicly.</li>
            <li>If you use the optional <b>AI help</b> widget, the message you type, recent chat
              history, and a compact gameplay context are sent through our Cloudflare Worker to
              OpenRouter so the assistant can answer.</li>
          </ul>
          <p>Telemetry, run analytics and the live copy of your moves are off if you opt out below or
            your browser sends Global Privacy Control. Posting a score still works.</p>
          <p>We use Google Firebase (Firestore) to store this. Once you answer the age question,
            the game also loads its settings, challenges and leaderboards from Firebase, which
            receives your IP address and normal browser request details, as any website does. There
            are no third-party advertising cookies and no cross-site tracking.</p>
          <p>The AI help path is separate from gameplay telemetry and leaderboard submission. It is
            only used when you open the widget and send a message.</p>
        </section>

        <section>
          <h2>Children</h2>
          <p>If you tell us you're under 13, the game switches to a safe mode: no sign-in, no public
            leaderboard callsign, no feedback, no AI help, no gameplay telemetry, and no scores or
            gameplay saved on our servers. The game still loads its settings and leaderboards from Firebase, which
            sees your IP address.</p>
        </section>

        </>}
        <section>
          <h2>Your choices (California / CCPA and everyone)</h2>
          <div className="privacy-controls">
            {!IS_PORTAL_BUILD && <div className="privacy-control">
              <div>
                <div className="privacy-control-name">Do Not Sell or Share My Info</div>
                <div className="privacy-control-sub">
                  {gpc
                    ? 'Your browser is sending a Global Privacy Control signal — already honored, analytics are off.'
                    : 'Turns off all analytics/telemetry collection. (We never actually sell data; this is the CCPA opt-out.)'}
                </div>
              </div>
              <button className={`privacy-toggle ${sold ? 'on' : ''}`} aria-pressed={sold} disabled={gpc} data-testid="privacy.controls.opt-out" onClick={toggleSell}>
                {sold ? 'OPTED OUT' : 'OPT OUT'}
              </button>
            </div>}

            <div className="privacy-control">
              <div>
                <div className="privacy-control-name">Download my data</div>
                <div className="privacy-control-sub">{IS_PORTAL_BUILD
                  ? "Saves what this game keeps in this browser as a JSON file. It leaves out posted scores, replays and other records on the game's servers."
                  : `Saves what this game keeps in this browser (local storage and IndexedDB) as a JSON file. Not included: ${EXPORT_LEAVES_OUT}`}
                  {' '}To ask for a copy of the server records, {dataRequestChannel()}.</div>
              </div>
              <button className="privacy-toggle" data-testid="privacy.controls.export" onClick={() => void doExport()}>DOWNLOAD</button>
            </div>

            <div className="privacy-control">
              <div>
                <div className="privacy-control-name">Delete my data</div>
                <div className="privacy-control-sub">
                  {cleared
                    ? 'Done. The data in this browser is erased.'
                    : IS_PORTAL_BUILD ? "If you posted a score: first erase your scores and their replays from the game's servers. Then erase progress, settings, callsign, map themes and the anonymous player ID from this browser."
                    : 'If you were signed in: first erase your records on our servers (posted scores, the replays of those runs, telemetry, run analytics and feedback). Then erase everything this game keeps in this browser: progress, rank, cosmetics, callsign, privacy choices, feedback reply receipts, the anonymous sign-in and the offline copy.'}
                </div>
              </div>
              <button className="privacy-toggle danger" data-testid="privacy.controls.delete" disabled={cleared || deleting} onClick={doDelete}>
                {cleared ? 'DELETED' : deleting ? 'DELETING' : serverFailed ? 'TRY AGAIN' : 'DELETE'}
              </button>
            </div>
            {serverFailed && !cleared && (
              <div className="privacy-control">
                <div>
                  <div className="privacy-control-name">Erase this browser only</div>
                  <div className="privacy-control-sub">Leaves your records on the servers. Copy your player ID first if you want to ask for their removal later.</div>
                </div>
                <button className="privacy-toggle danger" data-testid="privacy.controls.delete-local" disabled={deleting} onClick={doDeleteLocalOnly}>ERASE THIS BROWSER ONLY</button>
              </div>
            )}
            {notice && <div className="privacy-action-status" role="status" aria-live="polite" aria-atomic="true">{notice}</div>}
          </div>
        </section>

        <section>
          <h2>Contact</h2>
          {IS_PORTAL_BUILD ? <p>The developer, not the portal, holds posted scores and replays. The
            Delete button erases them. If it cannot, or you already erased only this browser,
            {' '}{dataRequestChannel()}, quoting your player ID: <code>{shownPlayerId}</code>. Copy it before you erase this
            browser's data.</p> : <>
            <p>Your player ID: <code data-testid="privacy.page.player-id">{shownPlayerId}</code></p>
            <p>The Delete button erases the records tied to that ID from our servers. A replay the
              server cannot match to you by a second record is left for the developer to review. If the
              button cannot reach the servers and you erase only this browser, {dataRequestChannel()} quoting
              that player ID, and the developer removes the records tied to it. Copy it first:
              afterwards the ID is gone from this device and a new one is made the next time you are
              signed in.</p>
            <p>For anything else, the feedback button reaches the developer too.</p>
          </>}
        </section>
      </div>
    </div>
  );
}
