import { expect, test, type BrowserContext, type Page } from '@playwright/test';

// Portal privacy contract, one journey per portal flavor (run with VITE_PORTAL set,
// see docs/runbooks/portal-submission.md). Firebase is never reached: anonymous
// sign-up is answered with a local fake so the write paths run, and Firestore and
// Functions are blocked and only recorded. Portal builds ask the age question at the
// first post, not at boot. Asserts that before an answer only the portal's SDK, public
// Firestore reads and Firestore's connectivity probe leave the browser and only local
// progress is stored; that the privacy page opens without an answer; that a map theme
// is bought with local Salvage, asking nothing; that an under-13 answer (asked as a
// post asks it) never signs in, writes or is asked again; and
// that an answered 13+ player's run opens no Firestore write stream (telemetry,
// analytics, checkpoints and the live replay mirror are all off; only a post writes).

const portalId = process.env.VITE_PORTAL;
const SDK_HOST = portalId === 'crazygames' ? 'sdk.crazygames.com' : 'game-cdn.poki.com';
const ALLOWED_HOSTS = new Set([
  SDK_HOST,
  'firestore.googleapis.com',
  'identitytoolkit.googleapis.com',
  'securetoken.googleapis.com',
  'us-central1-neon-vector-defense-7.cloudfunctions.net',
]);
// Firestore's WebChannel fetches this image to tell a blocked network from a dead one.
const PROBE = { host: 'www.google.com', path: '/images/cleardot.gif' };
const SDK_STUB = portalId === 'crazygames'
  ? 'window.CrazyGames={SDK:{init:async()=>{},game:{},ad:{requestAd:(t,c)=>c&&c.adFinished&&c.adFinished()}}};'
  : 'window.PokiSDK={init:async()=>{},gameLoadingFinished(){},gameplayStart(){},gameplayStop(){},commercialBreak:async()=>{},rewardedBreak:async()=>false};';
const ADULT = { ageBand: 'adult', birthYear: 1990, birthMonth: 1, sell: 'unset', gpc: false, ts: 1 };

interface Seen { phase: string; method: string; host: string; path: string }

function fakeIdToken(uid: string): string {
  const b64 = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const now = Math.floor(Date.now() / 1000);
  return `${b64({ alg: 'none', typ: 'JWT' })}.${b64({ iss: 'local', aud: 'neon-vector-defense-7', sub: uid, user_id: uid, iat: now, exp: now + 3600, firebase: { sign_in_provider: 'anonymous' } })}.`;
}

async function recordNetwork(context: BrowserContext, phase: { name: string }): Promise<Seen[]> {
  const seen: Seen[] = [];
  const uid = 'portalprivacyuid01';
  const json = (body: object) => ({ status: 200, contentType: 'application/json', headers: { 'access-control-allow-origin': '*' }, body: JSON.stringify(body) });
  await context.route(/^https?:\/\/(?!localhost|127\.0\.0\.1)/, async (route) => {
    const url = new URL(route.request().url());
    seen.push({ phase: phase.name, method: route.request().method(), host: url.host, path: url.pathname });
    if (url.host === SDK_HOST) return route.fulfill({ status: 200, contentType: 'application/javascript', body: SDK_STUB });
    if (url.pathname.endsWith('/accounts:signUp')) {
      return route.fulfill(json({ kind: 'identitytoolkit#SignupNewUserResponse', idToken: fakeIdToken(uid), refreshToken: 'local-refresh', expiresIn: '3600', localId: uid }));
    }
    if (url.pathname.endsWith('/accounts:lookup')) return route.fulfill(json({ users: [{ localId: uid, lastLoginAt: String(Date.now()), createdAt: String(Date.now()) }] }));
    return route.abort('blockedbyclient');
  });
  return seen;
}

async function storageSummary(page: Page) {
  return page.evaluate(async () => ({
    localStorage: Object.keys(localStorage).sort(),
    indexedDB: indexedDB.databases ? (await indexedDB.databases()).map((db) => db.name ?? '').sort() : [],
    caches: typeof caches === 'undefined' ? [] : await caches.keys(),
    serviceWorkers: navigator.serviceWorker ? (await navigator.serviceWorker.getRegistrations()).length : 0,
  }));
}

const isFirestoreWrite = (r: Seen) => r.host === 'firestore.googleapis.com' && /\/Write\/|:commit|:batchWrite/.test(r.path);
const isSignInOrCall = (r: Seen) => /identitytoolkit|securetoken|cloudfunctions/.test(r.host);

/** Before an answer and for under-13: the restricted path. */
async function expectRestricted(page: Page, seen: Seen[], label: string, localKeys: string[]) {
  expect(seen.filter(isSignInOrCall), `${label}: no sign-in and no function call`).toEqual([]);
  expect(seen.filter(isFirestoreWrite), `${label}: no Firestore write`).toEqual([]);
  const storage = await storageSummary(page);
  expect(storage.indexedDB, `${label}: no Firebase sign-in store`).not.toContain('firebaseLocalStorageDb');
  expect(storage.indexedDB.filter((name) => name !== 'firebase-heartbeat-database'), `${label}: only Firebase's own date record in IndexedDB`).toEqual([]);
  expect(storage.localStorage.filter((key) => !localKeys.includes(key)), `${label}: only local progress in localStorage`).toEqual([]);
  expect(storage.caches, `${label}: no cache`).toEqual([]);
  expect(storage.serviceWorkers, `${label}: no service worker`).toBe(0);
}

/** Open the leaderboard and Operations tabs, then play wave 1 to its end at 4x. */
async function browseAndPlayWave(page: Page) {
  await page.getByTestId('menu.tabs.leaderboard').click();
  await page.getByTestId('menu.tabs.operations').click();
  await expect(page.getByTestId('menu.ops.root')).toBeVisible();
  await page.getByTestId('menu.tabs.deploy').click();
  await page.getByTestId('menu.deploy.launch').click();
  const ack = page.getByRole('button', { name: /ACKNOWLEDGE/ });
  if (await ack.isVisible({ timeout: 5_000 }).catch(() => false)) await ack.click();
  await page.getByTestId('game.hud.launch-wave').click();
  await page.getByTestId('game.hud.speed-4').click();
  await expect(page.getByTestId('game.hud.launch-wave')).toContainText('WAVE 2', { timeout: 60_000 });
  // the wave-boundary writes are fire-and-forget; give them a moment to start
  await page.waitForTimeout(2_000);
  await page.getByTestId('game.hud.abort').click();
  const confirm = page.getByRole('button', { name: 'Confirm abort run' });
  if (await confirm.isVisible({ timeout: 1_000 }).catch(() => false)) await confirm.click();
  await expect(page.getByTestId('menu.deploy.launch')).toBeVisible({ timeout: 15_000 });
}

test('portal build sends and stores nothing beyond the verified leaderboard @portal', async ({ browser }) => {
  test.skip(portalId !== 'crazygames' && portalId !== 'poki', 'requires VITE_PORTAL=crazygames or VITE_PORTAL=poki');
  test.skip(test.info().project.name.includes('mobile'), 'one desktop journey covers the data contract');
  test.setTimeout(180_000);
  const contextOptions = { baseURL: test.info().project.use.baseURL, viewport: { width: 1440, height: 900 } };

  // Unanswered: the menu is the first screen; menus, the privacy page and one wave.
  const phase = { name: 'unanswered' };
  const kidContext = await browser.newContext(contextOptions);
  const kidSeen = await recordNetwork(kidContext, phase);
  const kid = await kidContext.newPage();
  // Enough Salvage for a map theme, so the purchase that asks the age question is open.
  await kid.addInitScript(() => {
    if (!localStorage.getItem('nvd-meta-v2')) localStorage.setItem('nvd-meta-v2', JSON.stringify({ salvage: 1000, seeded: true }));
  });
  await kid.goto('/');
  await expect(kid.getByTestId('menu.deploy.launch'), 'the game starts without an age question').toBeVisible({ timeout: 15_000 });
  await expect(kid.getByTestId('app.age-gate.dialog')).toHaveCount(0);
  await kid.waitForTimeout(2_000);
  expect(kidSeen.some((r) => r.host === SDK_HOST), 'the portal SDK loads at boot').toBe(true);
  await expectRestricted(kid, kidSeen, 'unanswered at boot', ['nvd-meta-v2', 'nvd-progress-v1']);

  await kid.getByTestId('menu.deploy.privacy-link').click();
  await expect(kid.getByTestId('privacy.page.back'), 'the privacy page opens without an answer').toBeVisible({ timeout: 15_000 });
  await expect.soft(kid.getByText("contact the portal's support team and ask for the Lantern 7 developer, quoting your player ID"), 'with no contact address set, requests go through the portal').toBeVisible();
  await expect(kid.getByTestId('app.age-gate.dialog')).toHaveCount(0);
  await kid.getByTestId('privacy.page.back').click();
  await expect(kid.getByTestId('menu.deploy.launch')).toBeVisible({ timeout: 15_000 });
  await browseAndPlayWave(kid);
  await expectRestricted(kid, kidSeen, 'unanswered after a wave', ['nvd-meta-v2', 'nvd-progress-v1']);

  // A map theme is bought with this browser's Salvage: no age question, no sign-in.
  await kid.getByTestId('menu.tabs.operations').click();
  await kid.getByTestId('ui.map-theme-picker.theme-ember').click();
  await expect(kid.getByTestId('ui.map-theme-picker.theme-ember'), 'the theme is bought and equipped').toHaveAttribute('aria-pressed', 'true');
  await expect(kid.getByTestId('app.age-gate.dialog'), 'buying a theme asks no age question').toHaveCount(0);
  await expectRestricted(kid, kidSeen, 'unanswered after a theme purchase', ['nvd-meta-v2', 'nvd-progress-v1']);

  // Under 13, asked at a post (the question a score submit opens): the answer persists,
  // and themes still buy and equip on this device.
  phase.name = 'under13';
  await kid.evaluate(() => {
    const modulePath = '/src/game/ageQuestion.ts';
    void import(/* @vite-ignore */ modulePath).then((ageQuestion) => ageQuestion.askAgeToPost());
  });
  await expect(kid.getByTestId('app.age-gate.dialog')).toBeVisible();
  await kid.getByTestId('app.age-gate.birth-month').selectOption('1');
  await kid.getByTestId('app.age-gate.birth-year').selectOption(String(new Date().getFullYear() - 10));
  await kid.getByTestId('app.age-gate.confirm').click();
  await expect(kid.getByTestId('app.age-gate.dialog')).toContainText('Your scores stay on this device.');
  await kid.getByTestId('app.age-gate.enter').click();
  await kid.getByTestId('ui.map-theme-picker.theme-glacier').click();
  await expect(kid.getByTestId('ui.map-theme-picker.theme-glacier'), 'under-13 buys a theme on this device').toHaveAttribute('aria-pressed', 'true');
  await kid.reload();
  await expect(kid.getByTestId('menu.deploy.launch')).toBeVisible({ timeout: 15_000 });
  await kid.getByTestId('menu.tabs.operations').click();
  await expect(kid.getByTestId('ui.map-theme-picker.theme-glacier'), 'the theme stays bought').toHaveAttribute('aria-pressed', 'true');
  await expect(kid.getByTestId('app.age-gate.dialog'), 'under-13 is never asked again').toHaveCount(0);
  await kid.waitForTimeout(1_000);
  await expectRestricted(kid, kidSeen, 'under-13', ['nvd-consent-v1', 'nvd-meta-v2', 'nvd-progress-v1']);
  await kidContext.close();

  // 13+ (answered earlier): the run must not write anything until a score is posted.
  phase.name = '13plus';
  const adultContext = await browser.newContext(contextOptions);
  const adultSeen = await recordNetwork(adultContext, phase);
  const adult = await adultContext.newPage();
  await adult.addInitScript((consent) => {
    if (!localStorage.getItem('nvd-consent-v1')) localStorage.setItem('nvd-consent-v1', JSON.stringify(consent));
  }, ADULT);
  await adult.goto('/');
  await expect(adult.getByTestId('menu.deploy.launch')).toBeVisible({ timeout: 15_000 });
  await browseAndPlayWave(adult);
  const adultStorage = await storageSummary(adult);
  expect(adultSeen.filter(isFirestoreWrite), 'a 13+ run opens no Firestore write stream before a score submit').toEqual([]);
  expect(adultSeen.filter((r) => r.host === 'identitytoolkit.googleapis.com'), 'browsing and playing need no sign-in').toEqual([]);
  expect(adultStorage.caches).toEqual([]);
  expect(adultStorage.serviceWorkers).toBe(0);
  await adultContext.close();

  for (const request of [...kidSeen, ...adultSeen]) {
    const allowed = ALLOWED_HOSTS.has(request.host) || (request.host === PROBE.host && request.path === PROBE.path);
    expect(allowed, `unexpected host ${request.host}${request.path}`).toBe(true);
  }
});
