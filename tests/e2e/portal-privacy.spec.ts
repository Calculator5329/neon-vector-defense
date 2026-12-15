import { expect, test, type BrowserContext, type Page } from '@playwright/test';

// Portal privacy contract, one journey per portal flavor (run with VITE_PORTAL set,
// see docs/runbooks/portal-submission.md). Firebase is never reached: anonymous
// sign-up is answered with a local fake so the write paths run, and Firestore and
// Functions are blocked and only recorded. Asserts that nothing leaves the browser
// or is stored before the age gate, an under-13 player never signs in or writes,
// and a 13+ player's run opens no Firestore write stream (telemetry, analytics,
// checkpoints and the live replay mirror are all off; only a score submit writes).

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

async function answerAgeGate(page: Page, age: number) {
  await expect(page.getByTestId('app.age-gate.dialog')).toBeVisible({ timeout: 15_000 });
  await page.getByTestId('app.age-gate.birth-month').selectOption('1');
  await page.getByTestId('app.age-gate.birth-year').selectOption(String(new Date().getFullYear() - age));
  await page.getByTestId('app.age-gate.confirm').click();
  if (age < 13) await page.getByTestId('app.age-gate.enter').click();
  await expect(page.getByTestId('menu.deploy.launch')).toBeVisible({ timeout: 15_000 });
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
}

test('portal build sends and stores nothing beyond the verified leaderboard @portal', async ({ browser }) => {
  test.skip(portalId !== 'crazygames' && portalId !== 'poki', 'requires VITE_PORTAL=crazygames or VITE_PORTAL=poki');
  test.skip(test.info().project.name.includes('mobile'), 'one desktop journey covers the data contract');
  test.setTimeout(150_000);

  // Under 13: the gate itself, then menus and one wave.
  const phase = { name: 'before-age-gate' };
  const contextOptions = { baseURL: test.info().project.use.baseURL, viewport: { width: 1440, height: 900 } };
  const kidContext = await browser.newContext(contextOptions);
  const kidSeen = await recordNetwork(kidContext, phase);
  const kid = await kidContext.newPage();
  await kid.goto('/');
  await expect(kid.getByTestId('app.age-gate.dialog')).toBeVisible({ timeout: 15_000 });
  await kid.waitForTimeout(2_000);
  expect(kidSeen, 'nothing leaves the browser before the age gate is answered').toEqual([]);
  expect(await storageSummary(kid)).toEqual({ localStorage: [], indexedDB: [], caches: [], serviceWorkers: 0 });

  phase.name = 'under13';
  await answerAgeGate(kid, 10);
  await browseAndPlayWave(kid);
  const kidStorage = await storageSummary(kid);
  expect(kidSeen.filter((r) => /identitytoolkit|securetoken|cloudfunctions/.test(r.host)), 'under-13 never signs in or calls a function').toEqual([]);
  expect(kidSeen.filter((r) => r.path.includes('/Write/')), 'under-13 opens no Firestore write stream').toEqual([]);
  expect(kidStorage.indexedDB).not.toContain('firebaseLocalStorageDb');
  expect(kidStorage.localStorage.filter((key) => !['nvd-consent-v1', 'nvd-meta-v2', 'nvd-progress-v1'].includes(key))).toEqual([]);
  await kidContext.close();

  // 13+: same journey; the run must not write anything until a score is submitted.
  phase.name = 'before-age-gate';
  const adultContext = await browser.newContext(contextOptions);
  const adultSeen = await recordNetwork(adultContext, phase);
  const adult = await adultContext.newPage();
  await adult.goto('/');
  phase.name = '13plus';
  await answerAgeGate(adult, 30);
  await browseAndPlayWave(adult);
  const adultStorage = await storageSummary(adult);
  expect(adultSeen.filter((r) => r.path.includes('/Write/')), 'a 13+ run opens no Firestore write stream before a score submit').toEqual([]);
  expect(adultSeen.filter((r) => r.host === 'identitytoolkit.googleapis.com'), 'browsing and playing need no sign-in').toEqual([]);
  expect(adultStorage.caches).toEqual([]);
  expect(adultStorage.serviceWorkers).toBe(0);
  await adultContext.close();

  for (const request of [...kidSeen, ...adultSeen]) {
    const allowed = ALLOWED_HOSTS.has(request.host) || (request.host === PROBE.host && request.path === PROBE.path);
    expect(allowed, `unexpected host ${request.host}${request.path}`).toBe(true);
  }
});
