import { expect, test, type Page, type Route } from '@playwright/test';

// Score posting against a server that re-plays the run before answering, one chained
// desktop journey on the dev server (it drives the run through the dev-only
// window.game). The player is 13+ and opted out of analytics. Firebase is never
// reached: anonymous sign-up is faked, the replay upload is stubbed in the module,
// Firestore is aborted, and each score callable answers from a queue, most of them
// later than the client's old 8 second limit. Asserts that an opted-out run signs no
// one in and opens no write stream, that posting still signs them in and sends the
// score, that a slow answer shows VERIFYING and then the held message with no RETRY
// (debrief and freeplay bank), that a network failure offers RETRY, and that leaving
// while verifying raises no error and sends nothing twice.

const UID = 'scoreverifyuid0001';
const FUNCTIONS_HOST = 'us-central1-neon-vector-defense-7.cloudfunctions.net';
const OPTED_OUT_ADULT = { ageBand: 'adult', birthYear: 1990, birthMonth: 1, sell: 'optout', gpc: false, ts: 1 };
const SLOW_MS = 9_500;

type Answer = { delayMs: number; result: object } | 'network-failure';

function fakeIdToken(uid: string): string {
  const b64 = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const now = Math.floor(Date.now() / 1000);
  return `${b64({ alg: 'none', typ: 'JWT' })}.${b64({ iss: 'local', aud: 'neon-vector-defense-7', sub: uid, user_id: uid, iat: now, exp: now + 3600, firebase: { sign_in_provider: 'anonymous' } })}.`;
}

/** Replace one function's body in a module the dev server serves. */
function replaceBody(source: string, name: string, body: string): string {
  const start = source.indexOf(`export async function ${name}(`);
  if (start < 0) throw new Error(`Cannot patch ${name}`);
  const bodyStart = source.indexOf('{', source.indexOf(')', start));
  let depth = 0;
  for (let i = bodyStart; i < source.length; i++) {
    if (source[i] === '{') depth++;
    else if (source[i] === '}' && --depth === 0) return `${source.slice(0, bodyStart)}${body}${source.slice(i + 1)}`;
  }
  throw new Error(`Cannot patch ${name}: body end not found`);
}

async function installNetwork(page: Page, answers: Answer[]) {
  const seen = { signUps: 0, writeStreams: 0, scoreCalls: [] as string[] };
  const cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': 'POST, OPTIONS' };
  const json = (body: object) => ({ status: 200, contentType: 'application/json', headers: cors, body: JSON.stringify(body) });
  await page.route((url) => url.pathname === '/src/game/leaderboard.ts', async (route) => {
    const response = await route.fetch();
    const body = replaceBody(await response.text(), 'submitRunReplay', `{
  return { ok: true, runId: bundle.run.runId, replayToken: 'scoreverifyreplaytoken01' };
}`);
    await route.fulfill({ response, body });
  });
  await page.route(/^https?:\/\/(?!localhost|127\.0\.0\.1)/, async (route: Route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.pathname.includes('/Write/')) seen.writeStreams++;
    if (url.pathname.endsWith('/accounts:signUp')) {
      seen.signUps++;
      return route.fulfill(json({ idToken: fakeIdToken(UID), refreshToken: 'score-verify-refresh', expiresIn: '3600', localId: UID }));
    }
    if (url.pathname.endsWith('/accounts:lookup')) return route.fulfill(json({ users: [{ localId: UID }] }));
    if (url.host === FUNCTIONS_HOST) {
      if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors });
      seen.scoreCalls.push(url.pathname);
      const answer = answers.shift();
      if (!answer || answer === 'network-failure') return route.abort('failed');
      await new Promise((resolve) => setTimeout(resolve, answer.delayMs));
      return route.fulfill(json({ result: answer.result })).catch(() => undefined);
    }
    return route.abort('blockedbyclient');
  });
  return seen;
}

async function startRun(page: Page) {
  await page.getByTestId('menu.deploy.launch').click();
  const ack = page.getByRole('button', { name: /ACKNOWLEDGE/ });
  if (await ack.isVisible({ timeout: 5_000 }).catch(() => false)) await ack.click();
  await expect(page.getByTestId('game.hud.launch-wave')).toBeVisible();
}

async function finishAsVictory(page: Page) {
  await page.evaluate(() => {
    const game = (window as unknown as { game: any }).game;
    game.paused = false;
    game.phase = 'victory';
    game.wave = game.diff.waves;
    game.lives = Math.max(1, game.lives);
    game.totalKills = Math.max(game.totalKills, 42);
    game.runStats.cashEarned = Math.max(game.runStats.cashEarned, 4200);
    game.finishRun(true, 'victory');
  });
  await expect(page.getByRole('heading', { name: 'SECTOR SECURED' })).toBeVisible();
}

const claimed = { cash: 4200, kills: 42, wave: 30 };

test('a slow or held score verify never offers a pointless RETRY', async ({ page }) => {
  test.skip(process.env.PLAYWRIGHT_PREVIEW === '1', 'drives the run through the dev-only window.game');
  test.skip(process.env.VITE_PORTAL === 'crazygames' || process.env.VITE_PORTAL === 'poki', 'hosted build only');
  test.skip(test.info().project.name.includes('mobile'), 'one desktop journey covers the submit states');
  test.setTimeout(150_000);
  await page.setViewportSize({ width: 1440, height: 900 });
  const pageErrors: string[] = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));
  await page.addInitScript((consent) => {
    if (!localStorage.getItem('nvd-consent-v1')) localStorage.setItem('nvd-consent-v1', JSON.stringify(consent));
  }, OPTED_OUT_ADULT);
  const seen = await installNetwork(page, [
    { delayMs: SLOW_MS, result: { accepted: false, reason: 'replay-unverifiable', claimed, held: true, detail: 'outdated-client' } },
    { delayMs: SLOW_MS, result: { accepted: false, reason: 'replay-divergent', claimed, held: true } },
    'network-failure',
    { delayMs: SLOW_MS, result: { accepted: true, claimed, accepted_values: claimed } },
  ]);

  // An opted-out adult plays a wave: no sign-in, no Firestore write stream.
  await page.goto('/');
  await expect(page.getByTestId('menu.deploy.launch')).toBeVisible({ timeout: 15_000 });
  await startRun(page);
  await page.getByTestId('game.hud.launch-wave').click();
  await page.getByTestId('game.hud.speed-4').click();
  await expect(page.getByTestId('game.hud.launch-wave')).toContainText('WAVE 2', { timeout: 60_000 });
  await page.waitForTimeout(2_000);
  expect.soft(seen.signUps, 'an opted-out run signs no one in').toBe(0);
  expect.soft(seen.writeStreams, 'an opted-out run opens no write stream').toBe(0);

  // Posting signs them in; the answer comes after 8 s and the run is held.
  await finishAsVictory(page);
  const submit = page.getByTestId('game.debrief.submit-score');
  await page.getByTestId('game.debrief.callsign').fill('VERIFY QA');
  await submit.click();
  await page.waitForTimeout(8_500);
  await expect.soft(submit, 'still verifying past the old 8 s limit').toHaveText('VERIFYING…');
  await expect(page.getByText('Recorded on an older version. Reload to post your next run.')).toBeVisible({ timeout: 10_000 });
  await expect.soft(submit, 'a held run offers no RETRY').toHaveCount(0);
  expect.soft(seen.signUps, 'posting a score signs an opted-out adult in').toBe(1);
  expect.soft(seen.scoreCalls).toEqual(['/submitScore']);

  // The freeplay bank: same slow answer, held as divergent, no RETRY BANK.
  await page.getByTestId('game.result.action-continue-freeplay').click();
  const relic = page.locator('[data-testid^="game.freeplay-relic.select-"]').first();
  if (await relic.isVisible({ timeout: 3_000 }).catch(() => false)) await relic.click();
  const bank = page.getByTestId('game.freeplay.bank');
  // a bank unlocks once a freeplay wave is past the last banked one
  await page.evaluate(() => { (window as unknown as { game: any }).game.freeplayState.lastCheckpointWave = 0; });
  await bank.click();
  await page.waitForTimeout(8_500);
  await expect.soft(bank, 'the bank is still verifying past 8 s').toHaveText('VERIFYING…');
  await expect(page.getByText('Could not verify this run.')).toBeVisible({ timeout: 10_000 });
  await expect.soft(bank).not.toHaveText(/RETRY/);

  // A new run: the network fails, RETRY appears; the retry is slow and the player leaves.
  await page.getByTestId('game.hud.abort').click();
  const confirm = page.getByRole('button', { name: 'Confirm abort run' });
  if (await confirm.isVisible({ timeout: 1_000 }).catch(() => false)) await confirm.click();
  await startRun(page);
  await finishAsVictory(page);
  await submit.click();
  await expect(submit, 'a network failure offers RETRY').toHaveText('RETRY', { timeout: 10_000 });
  await submit.click();
  await expect(submit).toHaveText('VERIFYING…');
  await submit.click({ force: true }).catch(() => undefined);
  await page.getByTestId('game.result.action-main-menu').click();
  await expect(page.getByTestId('menu.deploy.launch')).toBeVisible();
  await page.waitForTimeout(SLOW_MS + 1_000);
  expect.soft(seen.scoreCalls, 'leaving while verifying sends nothing twice').toHaveLength(4);
  expect(pageErrors, 'no page errors').toEqual([]);
});
