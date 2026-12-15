import { expect, test, type Page, type Route } from '@playwright/test';
import { boardIneligibility } from '../../functions/src/scoreRules';
import { canonicalLeaderboardCash } from '../../functions/src/securityHelpers';
import { expectedStartingResources, reSimulateUploadBundle } from '../../src/game/reSimulate';
import type { RunUploadBundle } from '../../src/game/runTelemetry';
import { TOWERS } from '../../src/game/towers';
import { GAUNTLET_PROTOCOL_START_CORES, gauntletProtocolDifficulty } from '../../src/game/gauntletProtocol';

// Score posting against a server that re-plays the run before answering, one chained
// desktop journey on the dev server (it drives the run through the dev-only
// window.game). The player is 13+ and opted out of analytics. Firebase is never
// reached: anonymous sign-up is faked, the replay upload is stubbed in the module,
// Firestore is aborted, and each score callable answers from a queue, most of them
// later than the client's old 8 second limit. Asserts that an opted-out run signs no
// one in and opens no write stream, that posting still signs them in and sends the
// score, that a slow answer shows VERIFYING and then the held message with no RETRY
// (debrief and freeplay bank), that a network failure offers RETRY, and that leaving
// while verifying raises no error and sends nothing twice. It then presses on while
// posts are under way: CONTINUE FREEPLAY during a debrief upload, the next wave during a
// bank, RETRY SECTOR with a bank unsent or still running; checks the dossier's WATCH
// link names the replay just posted, and that a lost Protocol leg offers RESTART
// PROTOCOL, which starts a new run at leg 1. Another wins a Daily Challenge: the win
// posts, a frozen post rolls no new callsign, an ended-challenge refusal that lands after
// CONTINUE FREEPLAY is announced, and the freeplay that follows offers no bank or post and
// shows its score at the 100x the boards count at most. A further journey, on every
// build flavor, plays one honest run with the balance bot and re-simulates in Node
// each replay it posted, as the server would.

const UID = 'scoreverifyuid0001';
const FUNCTIONS_HOST = 'us-central1-neon-vector-defense-7.cloudfunctions.net';
const OPTED_OUT_ADULT = { ageBand: 'adult', birthYear: 1990, birthMonth: 1, sell: 'optout', gpc: false, ts: 1 };
const SLOW_MS = 9_500;
const GENERATED_CALLSIGN = /^[A-Z]+ [A-Z]+ \d{2}$/;

/** One score call's answer: a result, a callable error the server threw (its status and
 *  message, such as FAILED_PRECONDITION / stale-daily), or a failure of the call itself. */
type Answer = { delayMs: number; result: object } | { status: string; message: string } | 'network-failure' | 'all-instances-busy';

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
    // The stub records each posted replay, in order, with its bundle, and whether posting
    // was allowed. Setting window.__failNextReplay fails the next upload once.
    // window.__holdReplay / __holdCheckpoint (promises) hold an upload or a bank's
    // checkpoint write until the test resolves them; __replayWaiting and
    // __checkpointWaiting count the calls held, __replaysDone the uploads answered.
    const patched = replaceBody(await response.text(), 'submitRunReplay', `{
  const posted = window.__postedReplays ??= [];
  if (!canSubmitScore()) return { ok: false };
  if (window.__holdReplay) { window.__replayWaiting = (window.__replayWaiting ?? 0) + 1; await window.__holdReplay; }
  window.__replaysDone = (window.__replaysDone ?? 0) + 1;
  if (window.__failNextReplay) { window.__failNextReplay = false; return { ok: false }; }
  posted.push(bundle.run.runId);
  (window.__postedBundles ??= []).push(JSON.parse(JSON.stringify(bundle)));
  return { ok: true, runId: bundle.run.runId, replayToken: 'scoreverifyreplaytoken01' };
}`);
    const body = replaceBody(patched, 'submitRunCheckpoint', `{
  if (window.__holdCheckpoint) { window.__checkpointWaiting = (window.__checkpointWaiting ?? 0) + 1; await window.__holdCheckpoint; }
  return false;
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
      if ('status' in answer) return route.fulfill({ ...json({ error: answer }), status: 400 });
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
  test.setTimeout(240_000);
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
    ACCEPTED, 'network-failure', ACCEPTED, ACCEPTED,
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
  await pressOnWhilePosting(page, seen);
  expect(pageErrors, 'no page errors').toEqual([]);
});

type Seen = Awaited<ReturnType<typeof installNetwork>>;
type ScoreBody = { data: { board?: string; entry: { freeplay: boolean; wave: number; runId: string } } };
type ProtocolLeg = { leg: number; gauntletRunId: string; startingCredits: number; startingCores: number; relicIds: string[]; previousRunId?: string };
const lastBody = (seen: Seen) => seen.scoreBodies.at(-1) as ScoreBody;
const lastBundle = (page: Page) => page.evaluate(() => (window as unknown as { __postedBundles?: RunUploadBundle[] }).__postedBundles?.at(-1) ?? null);
/** What the test reads off the page's live game. */
const live = (page: Page) => page.evaluate(() => {
  const game = (window as unknown as { game: any }).game;
  return {
    runId: game.runId as string,
    wave: game.wave as number,
    lastCheckpointWave: game.freeplayState.lastCheckpointWave as number,
    protocol: (game.gauntletProtocol ?? null) as ProtocolLeg | null,
  };
});
type Counter = '__replayWaiting' | '__checkpointWaiting' | '__replaysDone';
const counter = (page: Page, name: Counter) =>
  page.evaluate((key) => (window as unknown as Record<string, number | undefined>)[key] ?? 0, name);
type Hold = '__holdReplay' | '__holdCheckpoint';
const hold = (page: Page, name: Hold) => page.evaluate((key) => {
  const w = window as unknown as Record<string, unknown>;
  w[key] = new Promise<void>((resolve) => { w[`${key}Release`] = resolve; });
}, name);
const release = (page: Page, name: Hold) => page.evaluate((key) => {
  const w = window as unknown as Record<string, unknown>;
  const resolve = w[`${key}Release`] as () => void;
  w[key] = null;
  resolve();
}, name);
const RETRY_SECTOR = 'game.result.action--retry-sector';

async function loseRun(page: Page) {
  await page.evaluate(() => {
    const game = (window as unknown as { game: any }).game;
    game.paused = false;
    game.phase = 'gameover';
    game.lives = 0;
    game.finishRun(false, 'gameover');
  });
  await expect(page.getByRole('heading', { name: 'GRID OFFLINE' })).toBeVisible();
}

/** From the debrief, into freeplay with a bank open at the current wave. */
async function bankReady(page: Page) {
  await page.getByTestId('game.result.action-continue-freeplay').click();
  const relic = page.locator('[data-testid^="game.freeplay-relic.select-"]').first();
  if (await relic.isVisible({ timeout: 2_000 }).catch(() => false)) await relic.click();
  await page.evaluate(() => { (window as unknown as { game: any }).game.freeplayState.lastCheckpointWave = 0; });
  const bank = page.getByTestId('game.freeplay.bank');
  await expect(bank).toBeEnabled();
  return bank;
}

/** The player keeps playing while posts are on their way; each post still sends the
 *  run, wave and board it was pressed for, and a late answer stays with its own game.
 *  Uses four more score answers: accepted, a network failure, accepted, accepted. */
async function pressOnWhilePosting(page: Page, seen: Seen) {
  // The dossier card's WATCH line, as drawn.
  await page.evaluate(() => {
    const w = window as unknown as { __watchText?: string[] };
    const fillText = CanvasRenderingContext2D.prototype.fillText;
    CanvasRenderingContext2D.prototype.fillText = function (text: string, x: number, y: number, maxWidth?: number) {
      if (String(text).includes('WATCH')) (w.__watchText ??= []).push(String(text));
      return maxWidth === undefined ? fillText.call(this, text, x, y) : fillText.call(this, text, x, y, maxWidth);
    };
  });
  const submit = page.getByTestId('game.debrief.submit-score');

  // CONTINUE FREEPLAY while the campaign win uploads: the win still posts as a campaign run.
  await startRun(page);
  await finishAsVictory(page);
  const first = (await live(page)).runId;
  await hold(page, '__holdReplay');
  await submit.click();
  await expect.poll(() => counter(page, '__replayWaiting')).toBe(1);
  const bank = await bankReady(page);
  await release(page, '__holdReplay');
  await expect.poll(() => seen.scoreCalls.length).toBe(5);
  expect.soft(lastBody(seen).data.board, 'posted to the campaign board').not.toMatch(/_fp$/);
  expect.soft(lastBody(seen).data.entry.freeplay, 'the campaign win is not claimed as freeplay').toBe(false);

  // The next wave starts while a bank writes its checkpoint: the bank is the wave pressed.
  const bankedWave = (await live(page)).wave;
  await hold(page, '__holdCheckpoint');
  await bank.click();
  await expect.poll(() => counter(page, '__checkpointWaiting')).toBe(1);
  await page.evaluate(() => {
    const game = (window as unknown as { game: any }).game;
    game.startWave();
    for (let i = 0; i < 20; i++) game.update(0.05);
  });
  await release(page, '__holdCheckpoint');
  await expect.poll(() => seen.scoreCalls.length).toBe(6);
  expect.soft(lastBody(seen).data.entry.wave, 'the claim is the banked wave').toBe(bankedWave);
  expect.soft((await lastBundle(page))?.run.summary.wave, 'the replay ends at the banked wave').toBe(bankedWave);
  // That bank could not reach the server, so it waits unsent for RETRY BANK.

  // The run's third post, from the debrief: the dossier's WATCH link names that replay.
  // Past the 100x the server counts at most.
  await page.evaluate(() => { (window as unknown as { game: any }).game.freeplayState.scoreMult = 150; });
  await loseRun(page);
  const shownScore = Number((await page.getByTestId('game.debrief.freeplay-score').innerText()).split(/\s/).at(-1)?.replace(/\D/g, ''));
  // The longest generated callsign fits its box (it used to lose its number).
  const fits = await page.getByTestId('game.debrief.callsign').evaluate((box) => {
    const text = box.firstChild as Text;
    const name = text.data;
    text.data = 'NORTHERN LANTERN 77';
    const range = document.createRange();
    range.selectNodeContents(box);
    const [inner, outer] = [range.getBoundingClientRect(), box.getBoundingClientRect()];
    text.data = name;
    return inner.right <= outer.right && inner.top >= outer.top && inner.bottom <= outer.bottom;
  });
  expect.soft(fits, 'the whole callsign shows').toBe(true);
  await page.locator('.submit-score').screenshot({ path: test.info().outputPath('freeplay-score.png') });
  await submit.click();
  await expect(page.getByText('Score uploaded. Current board snapshot:')).toBeVisible({ timeout: 15_000 });
  expect.soft((await lastBundle(page))?.run.runId).toBe(`${first}-3`);
  const posted = (await lastBundle(page))?.run.summary;
  const endMult = await page.evaluate(() => (window as unknown as { game: any }).game.freeplayMeta().scoreMult as number);
  expect.soft(endMult, 'the run ends past the cap').toBeGreaterThan(100);
  // The row the server stores for this replay (simulatedFreeplayCash in functions/src/index.ts).
  const storedCash = canonicalLeaderboardCash(Math.max(posted?.cashEarned ?? 0, posted?.credits ?? 0), true, endMult);
  expect.soft(shownScore, 'the debrief shows the score the freeplay board stores').toBe(storedCash);
  await page.getByTestId('ui.dossier-share.copy-card').click();
  await expect.poll(() => page.evaluate(() => (window as unknown as { __watchText?: string[] }).__watchText?.at(-1) ?? ''))
    .toMatch(/WATCH/);
  expect.soft(await page.evaluate(() => (window as unknown as { __watchText?: string[] }).__watchText?.at(-1)), 'the card links the replay posted')
    .toContain(`?run=${first}-3`);

  // RETRY SECTOR: the next game's bank at that wave posts its own run, not the unsent one.
  await page.getByTestId(RETRY_SECTOR).click();
  const second = (await live(page)).runId;
  await finishAsVictory(page);
  const secondBank = await bankReady(page);
  await page.evaluate((wave) => { (window as unknown as { game: any }).game.wave = wave; }, bankedWave);
  await secondBank.click();
  await expect.poll(() => seen.scoreCalls.length).toBe(8);
  expect.soft((await lastBundle(page))?.run.runId, 'the bank posts this game').toBe(second);

  // A bank still uploading when the player retries: its late failure leaves the new game alone.
  await loseRun(page);
  await page.getByTestId(RETRY_SECTOR).click();
  await finishAsVictory(page);
  const thirdBank = await bankReady(page);
  await hold(page, '__holdReplay');
  await thirdBank.click();
  await expect.poll(() => counter(page, '__replayWaiting')).toBe(2);
  await loseRun(page);
  await page.getByTestId(RETRY_SECTOR).click();
  await finishAsVictory(page);
  const fourthBank = await bankReady(page);
  const fourthCheckpoint = (await live(page)).lastCheckpointWave;
  const done = await counter(page, '__replaysDone');
  await page.evaluate(() => { (window as unknown as { __failNextReplay?: boolean }).__failNextReplay = true; });
  await release(page, '__holdReplay');
  await expect.poll(() => counter(page, '__replaysDone')).toBe(done + 1);
  await page.waitForTimeout(500);
  await expect.soft(fourthBank, 'the old bank does not take over this one').toHaveText(/^BANK /);
  await expect.soft(page.getByText('Could not reach the leaderboard server.')).toHaveCount(0);
  expect.soft((await live(page)).lastCheckpointWave).toBe(fourthCheckpoint);
  expect.soft(seen.scoreCalls, 'the failed upload sent no score').toHaveLength(8);

  // A lost Protocol leg ends that run: it can be posted, or the Protocol restarts at leg 1.
  await loseRun(page);
  await page.getByTestId('game.result.action-main-menu').click();
  await page.getByTestId('menu.dock.tab-challenges').click();
  await page.getByTestId('menu.weekly-ops.gauntlet-protocol').click();
  await page.getByTestId('menu.deploy.launch').click();
  const protocol = async () => (await live(page)).protocol;
  await expect.poll(async () => (await protocol())?.leg).toBe(1);
  const ack = page.getByRole('button', { name: /ACKNOWLEDGE/ });
  if (await ack.isVisible({ timeout: 3_000 }).catch(() => false)) await ack.click();
  const firstRun = (await protocol())?.gauntletRunId;
  await winGauntletLeg(page);
  await page.getByRole('button', { name: 'DRAFT RELIC' }).click();
  await page.locator('[data-testid^="game.gauntlet-relic.select-"]').first().click();
  await expect.poll(async () => (await protocol())?.leg).toBe(2);
  if (await ack.isVisible({ timeout: 3_000 }).catch(() => false)) await ack.click();
  await loseRun(page);
  await expect.soft(submit, 'the lost run can be posted as it stands').toBeVisible();
  await expect.soft(page.getByTestId(RETRY_SECTOR)).toHaveCount(0);
  await page.getByTestId('game.result.action-restart-protocol').click();
  await expect.poll(async () => (await protocol())?.leg).toBe(1);
  const restarted = await protocol();
  expect.soft(restarted).toMatchObject({
    startingCredits: gauntletProtocolDifficulty(1).cash,
    startingCores: GAUNTLET_PROTOCOL_START_CORES,
    relicIds: [],
  });
  expect.soft(restarted?.gauntletRunId, 'a new Protocol run').not.toBe(firstRun);
  expect.soft(restarted?.previousRunId).toBeUndefined();
}

test('a challenge win can post, and its freeplay stays on this device', async ({ page }) => {
  test.skip(process.env.PLAYWRIGHT_PREVIEW === '1', 'drives the run through the dev-only window.game');
  test.skip(process.env.VITE_PORTAL === 'crazygames' || process.env.VITE_PORTAL === 'poki', 'hosted build only');
  test.skip(test.info().project.name.includes('mobile'), 'one desktop journey, with phone-width shots');
  test.setTimeout(120_000);
  await page.setViewportSize({ width: 1440, height: 900 });
  const pageErrors: string[] = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));
  await page.addInitScript((consent) => {
    if (!localStorage.getItem('nvd-consent-v1')) localStorage.setItem('nvd-consent-v1', JSON.stringify(consent));
  }, OPTED_OUT_ADULT);
  const seen = await installNetwork(page, ['network-failure', { status: 'FAILED_PRECONDITION', message: 'stale-daily' }]);
  const shots = process.env.LANTERN_SHOTS_DIR;
  const shoot = async (name: string) => {
    for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }, { width: 844, height: 390 }]) {
      await page.setViewportSize(viewport);
      await page.waitForTimeout(300);
      const file = `${name}-${viewport.width}x${viewport.height}.png`;
      await page.screenshot({ path: shots ? `${shots}/${file}` : test.info().outputPath(file) });
    }
    await page.setViewportSize({ width: 1440, height: 900 });
  };

  await page.goto('/');
  await expect(page.getByTestId('menu.deploy.launch')).toBeVisible({ timeout: 15_000 });
  await page.getByTestId('menu.dock.tab-challenges').click();
  await page.getByTestId('menu.dock.daily-challenge').click();
  await startRun(page);
  expect(await page.evaluate(() => (window as unknown as { game: any }).game.isDailyChallenge), 'a Daily Challenge run').toBe(true);
  await finishAsVictory(page);

  // The win posts as before. The call fails; RETRY resends the frozen post, so its name stays.
  const submit = page.getByTestId('game.debrief.submit-score');
  const roll = page.getByTestId('game.debrief.callsign-roll');
  await expect(roll, 'a name can be rolled before the post').toBeEnabled();
  await submit.click();
  await expect(submit, 'a network failure offers RETRY').toHaveText('RETRY', { timeout: 10_000 });
  await expect.soft(roll, 'no new name once the post is frozen').toBeDisabled();
  expect(seen.scoreCalls).toEqual(['/submitDailyScore']);

  // CONTINUE FREEPLAY while the retry uploads: the ended challenge is a refusal no retry
  // can change, and the run's banner still says so.
  await hold(page, '__holdReplay');
  await submit.click();
  await expect.poll(() => counter(page, '__replayWaiting')).toBe(1);
  await page.getByTestId('game.result.action-continue-freeplay').click();
  const relic = page.locator('[data-testid^="game.freeplay-relic.select-"]').first();
  if (await relic.isVisible({ timeout: 3_000 }).catch(() => false)) await relic.click();
  await release(page, '__holdReplay');
  await expect.poll(() => seen.scoreCalls.length).toBe(2);
  await expect.configure({ soft: true }).poll(() => page.evaluate(() => (window as unknown as { game: any }).game.notice as string), { message: 'the late refusal is announced' })
    .toBe('Run score not posted. This challenge has ended, so the score cannot be posted.');

  // The Daily's freeplay: no bank, one plain line instead.
  await page.evaluate(() => { (window as unknown as { game: any }).game.freeplayState.lastCheckpointWave = 0; });
  await expect.soft(page.getByTestId('game.freeplay.bank'), 'no bank for a challenge run\'s freeplay').toHaveCount(0);
  await expect(page.getByTestId('game.freeplay.stays-local')).toHaveText('This freeplay run stays on this device. Only the challenge win can be posted.');
  await shoot('challenge-freeplay-panel');

  // Overrun: the debrief shows the score, held to the 100x the boards count, and offers no post.
  await page.evaluate(() => { (window as unknown as { game: any }).game.freeplayState.scoreMult = 150; });
  await loseRun(page);
  await expect(page.getByTestId('game.debrief.freeplay-local')).toContainText('This freeplay run stays on this device.');
  await expect.soft(submit, 'no SUBMIT for a challenge run\'s freeplay').toHaveCount(0);
  await expect.soft(page.getByTestId('game.debrief.freeplay-score')).toContainText('100.00x');
  const end = await page.evaluate(() => {
    const game = (window as unknown as { game: any }).game;
    return { cashEarned: Math.round(game.runStats.cashEarned) as number, credits: Math.floor(game.credits) as number };
  });
  const shown = Number((await page.getByTestId('game.debrief.freeplay-score').innerText()).split(/\s/).at(-1)?.replace(/\D/g, ''));
  expect.soft(shown, 'the score the freeplay board would store').toBe(canonicalLeaderboardCash(Math.max(end.cashEarned, end.credits), true, 150));
  await shoot('challenge-freeplay-debrief');
  expect.soft(seen.scoreCalls, 'the freeplay part sent nothing').toHaveLength(2);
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
    await expect(runner.getByTestId('game.debrief.submit-score'), 'a leg 1 or 2 win offers no post').toHaveCount(0);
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
  // The first leg upload fails: the post stops there and offers RETRY, keeping every leg.
  await runner.evaluate(() => { (window as unknown as { __failNextReplay?: boolean }).__failNextReplay = true; });
  const finalSubmit = runner.getByTestId('game.debrief.submit-score');
  await finalSubmit.click();
  await answerAge(runner, 30);
  await expect(finalSubmit, 'a failed leg upload is worth a retry').toHaveText('RETRY', { timeout: 10_000 });
  await expect(runner.getByText('Could not reach the leaderboard server.')).toBeVisible();
  expect(await postedReplays(runner)).toEqual([]);
  expect(runSeen.scoreCalls, 'no score is sent before its legs').toEqual([]);
  await finalSubmit.click();
  await expect(runner.getByText('Score uploaded. Current board snapshot:'), 'the retry posts the run').toBeVisible({ timeout: 15_000 });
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

/** A veteran: every tower unlocked and already seen, so no unlock notice pauses the run. */
const VETERAN = { ...PROGRESS, kills: 1_000_000, unlk: TOWERS.map((tower) => tower.id) };

/**
 * Let the balance bot play the page's own run, the way the balance simulator does: it
 * acts on game time and gets a four-second shopping window before each wave. Stops at
 * the campaign win, or in freeplay at the next build phase the player may bank.
 */
function playWithBot(page: Page, until: 'victory' | 'bank') {
  return page.evaluate(async (stopAt) => {
    const game = (window as unknown as { game: any }).game;
    const held = window as unknown as { __bot?: { act(time: number): void } };
    const load = (path: string) => import(/* @vite-ignore */ path);
    // one bot for the whole run, so its plan carries across the calls
    const bot: { act(time: number): void } = held.__bot
      ?? (held.__bot = new (await load('/src/game/bot.ts')).Bot(game, 'standard', () => 0.3));
    game.paused = false;
    let idle = 0;
    for (let i = 0; i < 400_000 && game.phase !== 'gameover'; i++) {
      if (stopAt === 'victory' && game.phase === 'victory') break;
      if (stopAt === 'bank' && game.freeplay && game.phase === 'build') {
        const relic = game.freeplayState.nextRelicOffer?.[0];
        if (relic) game.chooseRelic(relic.id);
        if (game.freeplayState.riskOffer) game.declineRisk();
        if (game.canBankFreeplay()) break;
      }
      bot.act(game.time);
      if (game.phase === 'build') {
        idle += 0.05;
        if (idle > 4) { idle = 0; game.startWave(); }
      }
      game.update(0.05);
    }
    return { phase: game.phase as string, runId: game.runId as string, map: game.map.id as string, diff: game.diff.id as string };
  }, until);
}

/** Press a post control; a portal build asks the age at the first post. */
async function pressToPost(page: Page, testId: string) {
  await page.getByTestId(testId).click();
  const ask = page.getByTestId('app.age-gate.dialog');
  if (await ask.isVisible({ timeout: 1_500 }).catch(() => false)) await answerAge(page, 30);
}

test('one honest run posts its campaign win and two freeplay banks, each replay verifying on its own board', async ({ page }) => {
  test.skip(process.env.PLAYWRIGHT_PREVIEW === '1', 'drives the run through the dev-only window.game');
  test.skip(test.info().project.name.includes('mobile'), 'one desktop journey covers the posts');
  test.setTimeout(240_000);
  await page.setViewportSize({ width: 1440, height: 900 });
  const pageErrors: string[] = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));
  await page.addInitScript(({ consent, progress }) => {
    if (!localStorage.getItem('nvd-consent-v1')) localStorage.setItem('nvd-consent-v1', JSON.stringify(consent));
    if (!localStorage.getItem('nvd-progress-v1')) localStorage.setItem('nvd-progress-v1', JSON.stringify(progress));
  }, { consent: OPTED_OUT_ADULT, progress: VETERAN });
  const seen = await installNetwork(page, [ACCEPTED, ACCEPTED, ACCEPTED]);

  // The campaign on Carousel Recruit, won by the bot through the page's engine and recorder.
  await page.goto('/');
  await expect(page.getByTestId('menu.deploy.launch')).toBeVisible({ timeout: 15_000 });
  await page.getByTestId('menu.atlas.map-node-carousel').click();
  await page.getByTestId('menu.dock.protocol-easy').click();
  await startRun(page);
  const won = await playWithBot(page, 'victory');
  expect(won, 'the bot wins the campaign').toMatchObject({ phase: 'victory', map: 'carousel', diff: 'easy' });
  await expect(page.getByRole('heading', { name: 'SECTOR SECURED' })).toBeVisible({ timeout: 10_000 });
  await pressToPost(page, 'game.debrief.submit-score');
  await expect(page.getByText('Score uploaded. Current board snapshot:')).toBeVisible({ timeout: 15_000 });

  // Freeplay: bank, play on a wave, bank again.
  await page.getByTestId('game.result.action-continue-freeplay').click();
  const bank = page.getByTestId('game.freeplay.bank');
  for (let banked = 1; banked <= 2; banked++) {
    const relic = page.locator('[data-testid^="game.freeplay-relic.select-"]').first();
    if (await relic.isVisible({ timeout: 2_000 }).catch(() => false)) await relic.click();
    expect((await playWithBot(page, 'bank')).phase, 'the bot holds in freeplay').toBe('build');
    await pressToPost(page, 'game.freeplay.bank');
    await expect(bank, `bank ${banked} posts`).toHaveText('BANKED', { timeout: 15_000 });
  }

  // What the server is sent: three replays of one run, each claim on the board it belongs to.
  const bundles = await page.evaluate(() => (window as unknown as { __postedBundles?: RunUploadBundle[] }).__postedBundles ?? []);
  const bodies = seen.scoreBodies as Array<{ data: { board: string; entry: { runId: string } } }>;
  expect(bundles.map((bundle) => bundle.run.runId)).toEqual([won.runId, `${won.runId}-2`, `${won.runId}-3`]);
  expect(seen.scoreCalls).toEqual(['/submitScore', '/submitScore', '/submitScore']);
  expect(bodies.map((body) => body.data.board)).toEqual(['carousel_easy', 'carousel_easy_fp', 'carousel_easy_fp']);
  expect(bodies.map((body) => body.data.entry.runId), 'each claim names its own replay').toEqual(bundles.map((bundle) => bundle.run.runId));
  // The server's check, run here on each replay: it re-simulates as verified, may rank on
  // its board, and started with the credits and cores live play gives.
  for (const [i, bundle] of bundles.entries()) {
    const result = reSimulateUploadBundle(bundle);
    expect(result.verdict, `${bundle.run.runId}: ${result.reason ?? ''}`).toBe('verified');
    expect(boardIneligibility('standard', bodies[i].data.board, result.summary ?? {}), `${bundle.run.runId} may rank on ${bodies[i].data.board}`).toBeNull();
    expect(expectedStartingResources(bundle.run)).toEqual({ cash: bundle.run.setup.startingCash, lives: bundle.run.setup.startingLives });
  }
  expect(pageErrors, 'no page errors').toEqual([]);
});
