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
const GENERATED_CALLSIGN = /^[A-Z]+ [A-Z]+ \d{2}$/;

type Answer = { delayMs: number; result: object } | 'network-failure' | 'all-instances-busy';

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
  const seen = { signUps: 0, writeStreams: 0, scoreCalls: [] as string[], scoreBodies: [] as unknown[] };
  const cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': 'POST, OPTIONS' };
  const json = (body: object) => ({ status: 200, contentType: 'application/json', headers: cors, body: JSON.stringify(body) });
  await page.route((url) => url.pathname === '/src/game/leaderboard.ts', async (route) => {
    const response = await route.fetch();
    // The stub records each posted replay, in order, and whether posting was allowed.
    const body = replaceBody(await response.text(), 'submitRunReplay', `{
  const posted = window.__postedReplays ??= [];
  if (!canSubmitScore()) return { ok: false };
  posted.push(bundle.run.runId);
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
      seen.scoreBodies.push(request.postDataJSON());
      const answer = answers.shift();
      if (!answer || answer === 'network-failure') return route.abort('failed');
      // What Cloud Run answers when every instance (maxInstances) is busy.
      if (answer === 'all-instances-busy') return route.fulfill({ status: 429, headers: cors, contentType: 'text/html', body: 'Rate exceeded.' });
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
  // The debrief shows a generated callsign and a control to roll another; no free text.
  const callsign = page.getByTestId('game.debrief.callsign');
  await page.getByTestId('game.debrief.callsign-roll').click();
  const chosen = (await callsign.innerText()).trim();
  expect(chosen).toMatch(GENERATED_CALLSIGN);
  await submit.click();
  await page.waitForTimeout(8_500);
  await expect.soft(submit, 'still verifying past the old 8 s limit').toHaveText('VERIFYING…');
  await expect(page.getByText('Recorded on an older version. Reload to post your next run.')).toBeVisible({ timeout: 10_000 });
  await expect.soft(submit, 'a held run offers no RETRY').toHaveCount(0);
  expect.soft(seen.signUps, 'posting a score signs an opted-out adult in').toBe(1);
  expect.soft(seen.scoreCalls).toEqual(['/submitScore']);
  expect((seen.scoreBodies[0] as { data: { entry: { name: string } } }).data.entry.name, 'the score posts the chosen name').toBe(chosen);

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
  await expect(callsign, 'the chosen name is kept between runs').toHaveText(chosen);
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

const ACCEPTED: Answer = { delayMs: 200, result: { accepted: true, claimed, accepted_values: claimed } };
const PROGRESS = { archive: [], best: {}, totalWaves: 0, runs: 2, victories: 1, kills: 0, blueprints: {}, history: [], playerName: '', clearedMaps: [], tut: true, cloakTip: true, veteranIntroSeen: true };

async function answerAge(page: Page, age: number) {
  await expect(page.getByTestId('app.age-gate.dialog')).toBeVisible();
  await page.getByTestId('app.age-gate.birth-month').selectOption('1');
  await page.getByTestId('app.age-gate.birth-year').selectOption(String(new Date().getFullYear() - age));
  await page.getByTestId('app.age-gate.confirm').click();
}

const postedReplays = (page: Page) => page.evaluate(() => (window as unknown as { __postedReplays?: string[] }).__postedReplays ?? []);

/** From the debrief: continue into freeplay, take a relic if offered, and open a bank. */
async function openFreeplayBank(page: Page) {
  await page.getByTestId('game.result.action-continue-freeplay').click();
  const relic = page.locator('[data-testid^="game.freeplay-relic.select-"]').first();
  if (await relic.isVisible({ timeout: 3_000 }).catch(() => false)) await relic.click();
  await page.evaluate(() => { (window as unknown as { game: any }).game.freeplayState.lastCheckpointWave = 0; });
  return page.getByTestId('game.freeplay.bank');
}

async function winGauntletLeg(page: Page) {
  await page.evaluate(() => {
    const game = (window as unknown as { game: any }).game;
    game.paused = false;
    game.phase = 'wave';
    game.wave = game.diff.waves;
    game.enemies = [];
    game.queue = [];
    game.totalKills = Math.max(game.totalKills, 25);
    game.runStats.cashEarned = Math.max(game.runStats.cashEarned, 500);
    game.finishRun(true, 'victory');
  });
}

test('a portal player is asked their age at the first post, and the same press posts @portal', async ({ browser }) => {
  test.skip(process.env.PLAYWRIGHT_PREVIEW === '1', 'drives the run through the dev-only window.game');
  test.skip(process.env.VITE_PORTAL !== 'crazygames' && process.env.VITE_PORTAL !== 'poki', 'portal builds only');
  test.skip(test.info().project.name.includes('mobile'), 'one desktop journey covers the asks');
  test.setTimeout(240_000);
  const newPage = async () => {
    const context = await browser.newContext({ baseURL: test.info().project.use.baseURL, viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    await page.addInitScript((seed) => {
      if (!localStorage.getItem('nvd-progress-v1')) localStorage.setItem('nvd-progress-v1', JSON.stringify(seed));
    }, PROGRESS);
    return page;
  };

  // 1. The freeplay bank is the first post: asked there; 13+ banks on that same press.
  //    Every score instance is busy at first: the bank offers RETRY, and the retry posts.
  const banker = await newPage();
  const bankSeen = await installNetwork(banker, ['all-instances-busy', ACCEPTED]);
  await banker.goto('/');
  await expect(banker.getByTestId('menu.deploy.launch'), 'no age question at boot').toBeVisible({ timeout: 15_000 });
  await expect(banker.getByTestId('app.age-gate.dialog')).toHaveCount(0);
  await startRun(banker);
  await finishAsVictory(banker);
  const bank = await openFreeplayBank(banker);
  await bank.click();
  expect(bankSeen.signUps, 'nothing signs in before the answer').toBe(0);
  await answerAge(banker, 30);
  await expect(banker.getByTestId('app.age-gate.dialog')).toHaveCount(0);
  await expect(bank, 'a busy server is worth a retry').toHaveText('RETRY BANK', { timeout: 10_000 });
  await expect(banker.getByText('The leaderboard server is busy. Try again in a minute.')).toBeVisible();
  expect(bankSeen.scoreCalls, 'the bank went on with the press that asked').toEqual(['/submitScore']);
  await bank.click();
  await expect(bank).toHaveText('BANKED', { timeout: 10_000 });
  await expect(banker.getByTestId('app.age-gate.dialog')).toHaveCount(0);
  expect(bankSeen.scoreCalls).toEqual(['/submitScore', '/submitScore']);
  expect(bankSeen.signUps).toBe(1);
  await banker.context().close();

  // 2. Gauntlet Protocol: asked at the first leg replay, "not now"; asked again at the final
  //    submit, where 13+ posts all three leg replays in order and then the score.
  const runner = await newPage();
  const runSeen = await installNetwork(runner, [ACCEPTED]);
  await runner.goto('/');
  await runner.getByTestId('menu.dock.tab-challenges').click();
  await runner.getByTestId('menu.weekly-ops.gauntlet-protocol').click();
  await runner.getByTestId('menu.deploy.launch').click();
  const legIds: string[] = [];
  for (const leg of [1, 2, 3]) {
    await expect.poll(() => runner.evaluate(() => (window as unknown as { game: any }).game.gauntletProtocol?.leg)).toBe(leg);
    const ack = runner.getByRole('button', { name: /ACKNOWLEDGE/ });
    const launchWave = runner.getByTestId('game.hud.launch-wave');
    await expect(ack.or(launchWave).first()).toBeVisible();
    if (await ack.isVisible()) await ack.click();
    legIds.push(await runner.evaluate(() => (window as unknown as { game: any }).game.runId));
    await winGauntletLeg(runner);
    if (leg === 3) break;
    await expect(runner.getByRole('heading', { name: `LEG ${leg} SECURED` })).toBeVisible({ timeout: 10_000 });
    await runner.getByRole('button', { name: 'DRAFT RELIC' }).click();
    if (leg === 1) {
      await expect(runner.getByTestId('app.age-gate.dialog'), 'asked at the first leg replay').toBeVisible();
      await runner.getByTestId('app.age-gate.later').click();
    }
    await expect(runner.getByTestId('app.age-gate.dialog'), 'asked once per run before the final submit').toHaveCount(0);
    await runner.locator('[data-testid^="game.gauntlet-relic.select-"]').first().click();
  }
  await expect(runner.getByRole('heading', { name: 'SECTOR SECURED' })).toBeVisible();
  expect(await postedReplays(runner), 'nothing posts while unanswered').toEqual([]);
  await runner.getByTestId('game.debrief.submit-score').click();
  await answerAge(runner, 30);
  await expect(runner.getByText('Score uploaded. Current board snapshot:'), 'the same press posts the run').toBeVisible({ timeout: 15_000 });
  expect(await postedReplays(runner), 'every leg replay, in order').toEqual(legIds);
  expect(runSeen.scoreCalls).toEqual(['/submitGauntletProtocolScore']);
  expect((runSeen.scoreBodies[0] as { data: { runIds: string[] } }).data.runIds).toEqual(legIds);
  await runner.context().close();

  // 3. Under 13 at the debrief: told the score stays here; nothing posts; never asked again.
  const kid = await newPage();
  const kidSeen = await installNetwork(kid, [ACCEPTED]);
  await kid.goto('/');
  await startRun(kid);
  await finishAsVictory(kid);
  await kid.getByTestId('game.debrief.submit-score').click();
  await answerAge(kid, 10);
  await expect(kid.getByTestId('app.age-gate.dialog')).toContainText('Your scores stay on this device.');
  await kid.getByTestId('app.age-gate.enter').click();
  await expect(kid.getByTestId('game.debrief.safe-mode')).toContainText('Your score stays on this device.');
  const kidBank = await openFreeplayBank(kid);
  await kidBank.click();
  await expect(kid.getByText('Your score stays on this device.')).toBeVisible();
  await expect(kid.getByTestId('app.age-gate.dialog'), 'under-13 is never asked again').toHaveCount(0);
  expect(await postedReplays(kid)).toEqual([]);
  await kid.reload();
  await expect(kid.getByTestId('menu.deploy.launch')).toBeVisible({ timeout: 15_000 });
  await expect(kid.getByTestId('app.age-gate.dialog')).toHaveCount(0);
  expect(kidSeen.signUps).toBe(0);
  expect(kidSeen.scoreCalls).toEqual([]);
  await kid.context().close();
});
