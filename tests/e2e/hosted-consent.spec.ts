import { readFile } from 'node:fs/promises';
import { expect, test, type BrowserContext, type Page } from '@playwright/test';

// Hosted build privacy contract, one chained desktop journey. Firebase is never
// reached: anonymous sign-up is answered with a local fake and every other
// off-box request is recorded and aborted. Asserts that nothing is sent or stored
// before the age gate (service worker and its cache included), that browsing
// the menu signs no one in and mints no local device id, that an under-13 player
// is never signed in and never offered AI help, that a daily board the network
// cannot reach says so, and that the privacy screen's export holds the IndexedDB
// data it promises and its delete erases the server records first (keeping the
// sign-in when that fails) and then clears storage and the session. The service
// worker only registers in a production bundle, so its after-gate check runs
// under `npm run test:e2e:prod`.

const PREVIEW = process.env.PLAYWRIGHT_PREVIEW === '1';
const UID = 'hostedconsentuid01';
const REFRESH_TOKEN = 'hosted-consent-refresh-token';
const SIGN_IN = /identitytoolkit|securetoken/;
// A feedback reply receipt kept from an earlier session, and the reply the server holds for it.
const RECEIPT = { id: 'hostedfeedback01', token: 'hostedfeedbacktoken01', ts: Date.now() };
const REPLY = 'Thanks, that is fixed now.';

interface Seen { phase: string; host: string; path: string; body?: string }
const FUNCTIONS_HOST = 'us-central1-neon-vector-defense-7.cloudfunctions.net';
const CORS = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': 'POST, OPTIONS' };

function fakeIdToken(uid: string): string {
  const b64 = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const now = Math.floor(Date.now() / 1000);
  return `${b64({ alg: 'none', typ: 'JWT' })}.${b64({ iss: 'local', aud: 'neon-vector-defense-7', sub: uid, user_id: uid, iat: now, exp: now + 3600, firebase: { sign_in_provider: 'anonymous' } })}.`;
}

/** Records every off-box request. `deleteAnswers` answers the deleteMyData callable in
 *  order: 'fail' is a server error, 'ok' a full erase. */
async function recordNetwork(context: BrowserContext, phase: { name: string }, deleteAnswers: ('ok' | 'fail')[] = []): Promise<Seen[]> {
  const seen: Seen[] = [];
  const json = (body: object) => ({ status: 200, contentType: 'application/json', headers: { 'access-control-allow-origin': '*' }, body: JSON.stringify(body) });
  await context.route(/^https?:\/\/(?!localhost|127\.0\.0\.1)/, async (route) => {
    const url = new URL(route.request().url());
    if (url.host === FUNCTIONS_HOST && route.request().method() === 'OPTIONS') return route.fulfill({ status: 204, headers: CORS });
    seen.push({ phase: phase.name, host: url.host, path: url.pathname, body: route.request().postData() ?? undefined });
    if (url.host === FUNCTIONS_HOST && url.pathname === '/fetchFeedbackReplies') {
      return route.fulfill({ ...json({ result: { replies: [{ id: RECEIPT.id, ctx: 'menu', ts: 1, reply: REPLY, replyTs: Date.now(), status: 'replied' }] } }), headers: CORS });
    }
    if (url.host === FUNCTIONS_HOST && url.pathname === '/deleteMyData' && deleteAnswers.length) {
      return deleteAnswers.shift() === 'ok'
        ? route.fulfill({ ...json({ result: { ok: true, uid: UID, deleted: {} } }), headers: CORS })
        : route.fulfill({ status: 500, contentType: 'application/json', headers: CORS, body: JSON.stringify({ error: { status: 'INTERNAL', message: 'INTERNAL' } }) });
    }
    if (url.pathname.endsWith('/accounts:signUp')) {
      return route.fulfill(json({ idToken: fakeIdToken(UID), refreshToken: REFRESH_TOKEN, expiresIn: '3600', localId: UID }));
    }
    if (url.pathname.endsWith('/accounts:lookup')) return route.fulfill(json({ users: [{ localId: UID }] }));
    return route.abort('blockedbyclient');
  });
  return seen;
}

async function storageSummary(page: Page) {
  const summary = await page.evaluate(async () => {
    const authRecords = async () => {
      const dbs = await indexedDB.databases();
      if (!dbs.some((db) => db.name === 'firebaseLocalStorageDb')) return 0;
      return new Promise<number>((resolve) => {
        const open = indexedDB.open('firebaseLocalStorageDb');
        open.onerror = () => resolve(-1);
        open.onsuccess = () => {
          const db = open.result;
          if (!db.objectStoreNames.contains('firebaseLocalStorage')) { db.close(); resolve(0); return; }
          const count = db.transaction('firebaseLocalStorage').objectStore('firebaseLocalStorage').count();
          count.onsuccess = () => { db.close(); resolve(count.result); };
          count.onerror = () => { db.close(); resolve(-1); };
        };
      });
    };
    return {
      localStorage: Object.keys(localStorage).sort(),
      sessionStorage: Object.keys(sessionStorage).sort(),
      indexedDB: (await indexedDB.databases()).map((db) => db.name ?? '').sort(),
      authRecords: await authRecords(),
      caches: await caches.keys(),
      serviceWorkers: navigator.serviceWorker ? (await navigator.serviceWorker.getRegistrations()).length : 0,
      localDeviceId: /"uid":"w_/.test(localStorage.getItem('nvd-progress-v1') ?? ''),
    };
  });
  return { ...summary, cookies: (await page.context().cookies()).map((cookie) => cookie.name) };
}

async function answerAgeGate(page: Page, age: number) {
  await expect(page.getByTestId('app.age-gate.dialog')).toBeVisible({ timeout: 15_000 });
  await page.getByTestId('app.age-gate.birth-month').selectOption('1');
  await page.getByTestId('app.age-gate.birth-year').selectOption(String(new Date().getFullYear() - age));
  await page.getByTestId('app.age-gate.confirm').click();
  if (age < 13) await page.getByTestId('app.age-gate.enter').click();
  await expect(page.getByTestId('menu.deploy.launch')).toBeVisible({ timeout: 15_000 });
}

async function browseTabs(page: Page) {
  await page.getByTestId('menu.tabs.leaderboard').click();
  await page.waitForTimeout(1_500);
  await page.getByTestId('menu.tabs.operations').click();
  await expect(page.getByTestId('menu.ops.root')).toBeVisible();
  await page.waitForTimeout(1_500);
  await page.getByTestId('menu.tabs.deploy').click();
}

async function playWave(page: Page) {
  await page.getByTestId('menu.deploy.launch').click();
  const ack = page.getByRole('button', { name: /ACKNOWLEDGE/ });
  if (await ack.isVisible({ timeout: 5_000 }).catch(() => false)) await ack.click();
  await page.getByTestId('game.hud.launch-wave').click();
  await page.getByTestId('game.hud.speed-4').click();
  await expect(page.getByTestId('game.hud.launch-wave')).toContainText('WAVE 2', { timeout: 60_000 });
  // the wave-boundary writes are fire-and-forget; give them a moment to start
  await page.waitForTimeout(2_000);
}

async function abortRun(page: Page) {
  await page.getByTestId('game.hud.abort').click();
  const confirm = page.getByRole('button', { name: 'Confirm abort run' });
  if (await confirm.isVisible({ timeout: 1_000 }).catch(() => false)) await confirm.click();
  await expect(page.getByTestId('menu.deploy.launch')).toBeVisible({ timeout: 15_000 });
}

async function keepFeedbackReceipt(page: Page) {
  await page.evaluate((receipt) => localStorage.setItem('nvd-feedback-receipts-v2', JSON.stringify([receipt])), RECEIPT);
}

test('hosted build waits for the age gate and keeps its privacy promises', async ({ browser }) => {
  test.skip(process.env.VITE_PORTAL === 'crazygames' || process.env.VITE_PORTAL === 'poki', 'hosted build only; portal-privacy.spec.ts covers the portal flavors');
  test.skip(test.info().project.name.includes('mobile'), 'one desktop journey covers the data contract');
  test.setTimeout(240_000);
  const contextOptions = { baseURL: test.info().project.use.baseURL, viewport: { width: 1440, height: 900 }, acceptDownloads: true };

  // Under 13: nothing before the gate, then menus and one wave without a sign-in.
  const phase = { name: 'before-age-gate' };
  const kidContext = await browser.newContext(contextOptions);
  const kidSeen = await recordNetwork(kidContext, phase);
  const kid = await kidContext.newPage();
  await kid.goto('/');
  await expect(kid.getByTestId('app.age-gate.dialog')).toBeVisible({ timeout: 15_000 });
  await kid.waitForTimeout(2_500);
  expect.soft(kidSeen, 'nothing leaves the browser before the age gate is answered').toEqual([]);
  expect.soft(await storageSummary(kid), 'nothing is stored before the age gate, service worker included').toEqual({
    localStorage: [], sessionStorage: [], indexedDB: [], authRecords: 0, caches: [], serviceWorkers: 0, localDeviceId: false, cookies: [],
  });

  // A returning browser: a reply receipt from an earlier session, now answered under 13.
  await keepFeedbackReceipt(kid);
  phase.name = 'under13';
  await answerAgeGate(kid, 10);
  if (PREVIEW) {
    await expect.poll(async () => (await storageSummary(kid)).serviceWorkers, { message: 'the service worker registers once the gate is answered', timeout: 10_000 }).toBe(1);
  }
  await expect.soft(kid.getByTestId('app.ai-help.root'), 'safe mode offers no AI help on the menu').toHaveCount(0);
  await browseTabs(kid);
  await playWave(kid);
  await expect.soft(kid.getByTestId('app.ai-help.root'), 'safe mode offers no AI help in a run').toHaveCount(0);
  if (!PREVIEW) {
    // The reply fetch checks consent itself, not only through the widget that calls it.
    const direct = await kid.evaluate(async (receipt) => {
      const path = '/src/game/leaderboard.ts';
      const { fetchFeedbackReplies } = await import(/* @vite-ignore */ path);
      return fetchFeedbackReplies([receipt]);
    }, RECEIPT);
    expect.soft(direct, 'a direct reply fetch for an under-13 player returns nothing').toEqual([]);
  }
  const kidStorage = await storageSummary(kid);
  expect.soft(kidSeen.filter((r) => r.path === '/fetchFeedbackReplies'), 'under-13 never asks for feedback replies').toEqual([]);
  expect.soft(kidSeen.filter((r) => SIGN_IN.test(r.host) || r.host.includes('cloudfunctions')), 'under-13 never signs in or calls a function').toEqual([]);
  expect.soft(kidStorage.indexedDB, 'under-13 holds no Firebase session').not.toContain('firebaseLocalStorageDb');
  expect.soft(kidStorage.localDeviceId, 'under-13 gets no local device id').toBe(false);
  await kidContext.close();

  // 13+ with full consent: browsing signs no one in and mints no device id.
  phase.name = '13plus-browse';
  const adultContext = await browser.newContext(contextOptions);
  const adultSeen = await recordNetwork(adultContext, phase, ['fail', 'ok']);
  const adult = await adultContext.newPage();
  await adult.goto('/');
  await answerAgeGate(adult, 30);
  await keepFeedbackReceipt(adult);
  await expect.soft(adult.getByTestId('app.ai-help.root'), 'a 13+ player is offered AI help').toBeVisible();
  await browseTabs(adult);
  await adult.getByTestId('menu.tabs.leaderboard').click();
  await adult.getByTestId('menu.leaderboard.mode-daily').click();
  await expect.soft(adult.getByText('DAILY leaderboard uplink failed - try again in a moment.'), 'an unreachable daily board says so').toBeVisible({ timeout: 15_000 });
  await adult.getByTestId('menu.tabs.deploy').click();
  const browsed = await storageSummary(adult);
  expect.soft(adultSeen.filter((r) => SIGN_IN.test(r.host)), 'opening the menu tabs needs no sign-in').toEqual([]);
  expect.soft(browsed.localStorage, 'browsing stores no player ID').not.toContain('nvd-server-uid-v1');
  expect.soft(browsed.localDeviceId, 'opening the leaderboard mints no local device id').toBe(false);

  // A played wave signs a full-consent adult in (telemetry and the replay mirror),
  // which gives the privacy screen a real session to export and delete.
  phase.name = '13plus-run';
  await playWave(adult);
  await expect.poll(async () => (await storageSummary(adult)).authRecords, { timeout: 10_000 }).toBeGreaterThan(0);

  // A second tab, open before the privacy choices below, follows them without a reload.
  const other = await adultContext.newPage();
  await other.goto('/');
  await expect(other.getByTestId('menu.deploy.launch')).toBeVisible({ timeout: 15_000 });
  await expect.soft(other.getByTestId('app.feedback.toggle'), 'a 13+ player is shown a feedback reply').toHaveAttribute('aria-label', '1 admin reply', { timeout: 10_000 });

  phase.name = 'privacy';
  await adult.goto('/?view=privacy');
  await adult.getByTestId('privacy.controls.opt-out').click();
  phase.name = 'other-tab-opted-out';
  await playWave(other);
  expect.soft(adultSeen.filter((r) => r.phase === phase.name && (SIGN_IN.test(r.host) || (r.host === FUNCTIONS_HOST && r.path !== '/fetchFeedbackReplies') || (r.host === 'firestore.googleapis.com' && /\/Write\/|:commit|:batchWrite/.test(r.path)))),
    'a tab that has not reloaded honors an opt-out made in another tab').toEqual([]);
  await abortRun(other);
  phase.name = 'privacy';
  await expect.soft(adult.getByTestId('privacy.page.player-id'), 'the page shows the player ID to quote').toHaveText(UID);
  await expect.soft(adult.getByText('send a request with the in-game feedback button (✉) quoting that player ID'), 'with no contact address set, requests go through the feedback button').toBeVisible();
  const [download] = await Promise.all([adult.waitForEvent('download'), adult.getByTestId('privacy.controls.export').click()]);
  const exportedText = await readFile(await download.path(), 'utf8');
  const exported = JSON.parse(exportedText) as { localStorage?: Record<string, unknown>; indexedDB?: Record<string, Record<string, unknown[]>> };
  expect.soft(Object.keys(exported.localStorage ?? {}), 'export holds the local keys').toEqual(expect.arrayContaining(['nvd-consent-v1', 'nvd-progress-v1', 'nvd-server-uid-v1']));
  expect.soft(Object.keys(exported.indexedDB ?? {}), 'export holds the IndexedDB databases').toEqual(expect.arrayContaining(['firebaseLocalStorageDb', 'firebase-heartbeat-database']));
  expect.soft(JSON.stringify(exported.indexedDB?.firebaseLocalStorageDb ?? {}), 'export holds the anonymous session record').toContain(UID);
  expect.soft(exportedText, 'export leaves the session tokens out').not.toContain(REFRESH_TOKEN);

  // The first server delete fails. The server may have erased part of the records by then,
  // so the page says not everything was erased, never that nothing was, and offers a retry.
  adult.on('dialog', (dialog) => void dialog.accept());
  await adult.getByTestId('privacy.controls.delete').click();
  await expect(adult.getByTestId('privacy.controls.delete')).toHaveText('TRY AGAIN', { timeout: 10_000 });
  await expect.soft(adult.getByRole('status'), 'a failed server delete says not everything was erased').toHaveText('Not everything on our servers could be erased. Some records may already be gone, and trying again is safe. Or erase this browser only.');
  await expect.soft(adult.getByTestId('privacy.controls.delete-local'), 'erasing only this browser is a separate choice').toBeVisible();
  expect.soft(await adult.evaluate(() => localStorage.getItem('nvd-server-uid-v1')), 'a failed server delete keeps the sign-in').toContain(UID);
  await adult.getByTestId('privacy.controls.delete').click();
  await expect(adult.getByTestId('privacy.controls.delete')).toHaveText('DELETED', { timeout: 10_000 });
  const deletes = adultSeen.filter((r) => r.host === FUNCTIONS_HOST && r.path === '/deleteMyData');
  expect.soft(deletes.map((r) => r.body), 'each delete asks the server to erase this player').toEqual(['{"data":{}}', '{"data":{}}']);
  // Firebase holds its databases open on the privacy page, so their deletes finish once the
  // page is left; the session and database checks read the next load.
  expect.soft(await adult.evaluate(() => Object.keys(localStorage)), 'delete leaves only the reset age answer').toEqual(['nvd-consent-v1']);

  // The other tab follows the erase: its old reply is gone and opening the inbox asks for none.
  phase.name = 'other-tab-erased';
  await expect.soft(other.getByTestId('app.feedback.toggle'), 'an erase in another tab hides the reply').toHaveAttribute('aria-label', 'Messages');
  await other.getByTestId('app.feedback.toggle').click();
  await other.getByTestId('app.feedback.tab-inbox').click();
  await other.waitForTimeout(1_500);
  await expect.soft(other.getByText(REPLY), 'no reply shown after the erase').toHaveCount(0);
  expect.soft(adultSeen.filter((r) => r.phase === phase.name && (r.path === '/fetchFeedbackReplies' || SIGN_IN.test(r.host))), 'no reply request or sign-in after the erase').toEqual([]);
  await other.close();
  await adult.goto('/');
  await expect(adult.getByTestId('app.age-gate.dialog')).toBeVisible({ timeout: 15_000 });
  const afterDelete = await storageSummary(adult);
  expect.soft(afterDelete.indexedDB, 'delete removes the Firebase session and heartbeat databases').toEqual([]);
  expect.soft(afterDelete.caches, 'delete clears the offline cache').toEqual([]);
  expect.soft(afterDelete.serviceWorkers, 'delete unregisters the service worker').toBe(0);
  await adultContext.close();
});

test('a delete that could not check for a saved player still asks before it erases', async ({ page }) => {
  test.skip(PREVIEW || !!process.env.VITE_PORTAL, 'stands in for the dev server module of the auth SDK');
  test.skip(test.info().project.name.includes('mobile'), 'one desktop check covers it');
  await recordNetwork(page.context(), { name: 'privacy' });
  // No cached player ID, a browser that cannot list its databases, and an SDK that fails to
  // read the session once, then restores it.
  await page.addInitScript(() => { Object.defineProperty(indexedDB, 'databases', { value: undefined }); });
  await page.route(/firebase_auth\.js/, (route) => route.fulfill({ contentType: 'text/javascript', body: `
    let reads = 0;
    export const getAuth = () => ({});
    export const onAuthStateChanged = (auth, next, fail) => {
      setTimeout(() => (++reads === 1 ? fail(new Error('session read failed')) : next({ uid: '${UID}' })));
      return () => {};
    };` }));
  await page.goto('/?view=privacy');
  await page.evaluate(() => localStorage.setItem('nvd-progress-v1', '{"kept":true}'));
  const asked: string[] = [];
  page.on('dialog', (dialog) => { asked.push(dialog.message()); void dialog.dismiss(); });

  await page.getByTestId('privacy.controls.delete').click();
  await expect(page.getByRole('status')).toContainText('nothing was erased');
  await expect(page.getByTestId('privacy.page.player-id')).toHaveText('could not be read');

  await page.getByTestId('privacy.controls.delete').click();
  await expect.poll(() => asked.length, { message: 'the retry asks first' }).toBe(1);
  expect(asked[0]).toContain('Delete your records on our servers');
  await expect(page.getByTestId('privacy.page.player-id'), 'the recovered ID is there to copy').toHaveText(UID);
  await expect(page.getByTestId('privacy.controls.delete')).not.toHaveText('DELETED');
  expect(await page.evaluate(() => localStorage.getItem('nvd-progress-v1')), 'a declined delete erases nothing').toBe('{"kept":true}');
});
