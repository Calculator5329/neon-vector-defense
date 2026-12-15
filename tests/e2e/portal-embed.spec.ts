import { readFile, stat } from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { extname, join, normalize, resolve } from 'node:path';
import { expect, test, type Frame, type Page } from '@playwright/test';
import { build } from 'vite';

// Portal builds as a portal serves them: the built files on one origin, framed by a
// page on another, with the query string the Poki loader reads, and storage that
// throws the way a browser blocking third-party storage does. Builds both flavors once.

const PORTALS = ['crazygames', 'poki'] as const;
type Portal = (typeof PORTALS)[number];
const OUT = resolve('test-results/portal-embed-builds');
const PORTAL_QUERY = 'game_id=g-1&game_version_id=v-2&site_id=3&tag=t-4&country=NL&experiment=e-5';
// Mock SDKs log each call to window.__sdkCalls. window.__adMode picks what an ad does:
// 'none' (default: no ad to show), 'play' (starts, ends after __adMs and bumps
// __adsDone), 'never' (never starts or settles) or 'reject' (the request rejects).
const AD_MOCK = `window.__sdkCalls = []; const call = (name) => window.__sdkCalls.push(name);
  const adMode = () => window.__adMode || 'none';
  const playAd = (onStart) => new Promise((done) => { onStart && onStart();
    setTimeout(() => { window.__adsDone = (window.__adsDone || 0) + 1; done(); }, window.__adMs || 50); });`;
const SDK_MOCK: Record<Portal, [string, string]> = {
  crazygames: ['https://sdk.crazygames.com/crazygames-sdk-v3.js', `${AD_MOCK}
    window.CrazyGames = { SDK: { init: async () => call('init'),
      game: { loadingStart: () => call('loadingStart'), loadingStop: () => call('loadingStop'),
        gameplayStart: () => call('gameplayStart'), gameplayStop: () => call('gameplayStop'), happytime() {} },
      ad: { requestAd: (type, cb) => { call('requestAd');
        if (adMode() === 'never') return new Promise(() => {});
        if (adMode() === 'reject') return Promise.reject(new Error('mock ad request failed'));
        if (adMode() === 'none') { setTimeout(() => cb && cb.adFinished && cb.adFinished(), 10); return Promise.resolve(); }
        return playAd(cb && cb.adStarted).then(() => cb && cb.adFinished && cb.adFinished()); } } } };`],
  poki: ['https://game-cdn.poki.com/scripts/v2/poki-sdk.js', `${AD_MOCK}
    window.PokiSDK = { init: async () => call('init'), gameLoadingFinished: () => call('gameLoadingFinished'),
      gameplayStart: () => call('gameplayStart'), gameplayStop: () => call('gameplayStop'), rewardedBreak: async () => false,
      commercialBreak: (onStart) => { call('commercialBreak');
        if (adMode() === 'never') return new Promise(() => {});
        if (adMode() === 'reject') return Promise.reject(new Error('mock ad request failed'));
        if (adMode() === 'none') return Promise.resolve();
        return playAd(onStart); } };`],
};
const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json',
  '.webp': 'image/webp', '.png': 'image/png', '.svg': 'image/svg+xml', '.mp3': 'audio/mpeg', '.woff2': 'font/woff2',
};

let server: http.Server;
let gameOrigin = '';
let portalOrigin = '';

test.use({ launchOptions: { args: ['--autoplay-policy=no-user-gesture-required'] } });

test.beforeAll(async ({}, testInfo) => {
  if (testInfo.project.name !== 'chromium-desktop') return;
  test.setTimeout(120_000);
  const previous = process.env.VITE_PORTAL;
  try {
    for (const portal of PORTALS) {
      process.env.VITE_PORTAL = portal;
      await build({ logLevel: 'warn', build: { outDir: join(OUT, portal), emptyOutDir: true } });
    }
  } finally {
    if (previous === undefined) delete process.env.VITE_PORTAL;
    else process.env.VITE_PORTAL = previous;
  }
  // A bucket-style host on 127.0.0.1 (files only, a directory URL is a 404), and the
  // portal page on localhost. Both stay loopback so Chromium's local-network checks pass.
  server = http.createServer(async (req, res) => {
    const host = /^\/portal\/(crazygames|poki)$/.exec(req.url ?? '');
    if (host) {
      const src = `${gameOrigin}/${host[1]}/v1/index.html?${PORTAL_QUERY}`;
      res.writeHead(200, { 'content-type': MIME['.html'] });
      res.end(`<!doctype html><body style="margin:0"><iframe id="game" src="${src}" allow="autoplay; fullscreen" style="border:0;width:100vw;height:100vh"></iframe></body>`);
      return;
    }
    const match = /^\/(crazygames|poki)\/v1(\/[^?]*)/.exec(req.url ?? '');
    const root = match && join(OUT, match[1]);
    const file = root && normalize(join(root, decodeURIComponent(match[2])));
    try {
      if (!root || !file || !file.startsWith(root) || !(await stat(file)).isFile()) throw new Error('not a file');
      res.writeHead(200, { 'content-type': MIME[extname(file)] ?? 'application/octet-stream' });
      res.end(await readFile(file));
    } catch {
      res.writeHead(404);
      res.end('not found');
    }
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const { port } = server.address() as AddressInfo;
  gameOrigin = `http://127.0.0.1:${port}`;
  portalOrigin = `http://localhost:${port}`;
});

test.afterAll(async () => {
  await new Promise((done) => server ? server.close(done) : done(undefined));
});

test.beforeEach(({}, testInfo) => {
  test.skip(testInfo.project.name !== 'chromium-desktop', 'builds and serves the portal bundles once, desktop only');
});

/** Frames the portal build cross-origin and returns the game frame. Storage throws by
 *  default; 'kept' gives the page an in-memory localStorage the test can read back. */
async function embed(page: Page, portal: Portal, storage: 'blocked' | 'kept' = 'blocked'): Promise<Frame> {
  await page.addInitScript((mode) => {
    const blocked = () => { throw new DOMException('The operation is insecure.', 'SecurityError'); };
    Object.defineProperty(window, 'sessionStorage', { get: blocked, configurable: true });
    if (mode === 'blocked') {
      Object.defineProperty(window, 'localStorage', { get: blocked, configurable: true });
      return;
    }
    const items = new Map<string, string>();
    const kept = {
      get length() { return items.size; },
      key: (i: number) => [...items.keys()][i] ?? null,
      getItem: (key: string) => items.get(key) ?? null,
      setItem: (key: string, value: string) => { items.set(key, String(value)); },
      removeItem: (key: string) => { items.delete(key); },
      clear: () => items.clear(),
    };
    Object.defineProperty(window, 'localStorage', { get: () => kept, configurable: true });
  }, storage);
  const [sdkUrl, sdkBody] = SDK_MOCK[portal];
  await page.route('**/*', (route) => {
    const url = route.request().url();
    if (url.startsWith(gameOrigin) || url.startsWith(portalOrigin)) return route.continue();
    if (url.startsWith(sdkUrl)) return route.fulfill({ contentType: 'application/javascript', body: sdkBody });
    return route.abort('internetdisconnected');
  });
  await page.goto(`${portalOrigin}/portal/${portal}`);
  const frame = await (await page.waitForSelector('iframe#game')).contentFrame();
  if (!frame) throw new Error('game iframe has no frame');
  await expect(frame.getByTestId('menu.deploy.launch')).toBeVisible({ timeout: 15_000 });
  return frame;
}

/** Portal builds ask the age question at the first post, so a framed boot lands on the menu. */
async function expectMenuFirst(frame: Frame) {
  await expect(frame.getByTestId('menu.deploy.launch')).toBeVisible();
  await expect(frame.getByTestId('app.age-gate.dialog')).toHaveCount(0);
}

function expectPortalQuery(url: string, view: string | null) {
  const parsed = new URL(url);
  expect(parsed.pathname).toMatch(/\/v1\/index\.html$/);
  for (const [key, value] of new URLSearchParams(PORTAL_QUERY)) expect(parsed.searchParams.get(key), key).toBe(value);
  expect(parsed.searchParams.get('view')).toBe(view);
}

for (const portal of PORTALS) {
  test(`${portal} build index.html carries no meta CSP`, async () => {
    // The portal frame owns policy, and its SDK loads ad code we cannot list.
    expect(await readFile(join(OUT, portal, 'index.html'), 'utf8')).not.toMatch(/Content-Security-Policy/i);
  });

  test(`${portal} build boots framed with storage blocked and keeps the portal query on the privacy link`, async ({ page }) => {
    const frame = await embed(page, portal);
    await expectMenuFirst(frame);
    await frame.getByTestId('menu.deploy.privacy-link').click();
    await expect(frame.getByTestId('privacy.page.back')).toBeVisible();
    expectPortalQuery(frame.url(), 'privacy');
  });
}

test('poki privacy back button and replay exit return with the portal query', async ({ page }) => {
  const frame = await embed(page, 'poki');
  await frame.getByTestId('menu.deploy.privacy-link').click();
  await frame.getByTestId('privacy.page.back').click();
  await expect(frame.getByTestId('menu.deploy.launch')).toBeVisible();
  expectPortalQuery(frame.url(), null);
  // Firestore is unreachable, so the replay viewer lands on its unavailable state.
  await frame.goto(`${frame.url()}&run=r_portalembed01`);
  await frame.getByTestId('replay.viewer.return').click({ timeout: 20_000 });
  await expect(frame.getByTestId('menu.deploy.launch')).toBeVisible();
  expectPortalQuery(frame.url(), null);
  expect(new URL(frame.url()).searchParams.has('run')).toBe(false);
});

test('poki music and audio context pause while the tab is hidden, without undoing a mute', async ({ page }) => {
  type Probe = { __media: Set<HTMLMediaElement>; __contexts: Set<AudioContext> };
  // The menu, and its music, come up at boot, so the probe goes in before the frame loads.
  await page.addInitScript(() => {
    const w = window as unknown as Probe;
    w.__media = new Set();
    w.__contexts = new Set();
    const play = HTMLMediaElement.prototype.play;
    HTMLMediaElement.prototype.play = function () { w.__media.add(this); return play.call(this); };
    const createGain = AudioContext.prototype.createGain;
    AudioContext.prototype.createGain = function () { w.__contexts.add(this); return createGain.call(this); };
  });
  const frame = await embed(page, 'poki');
  await expectMenuFirst(frame);
  const audio = () => frame.evaluate(() => {
    const w = window as unknown as Probe;
    return { playing: [...w.__media].filter((el) => !el.paused).length, contexts: [...w.__contexts].map((c) => c.state).join() };
  });
  // Headless Chromium never hides a framed page, so the test overrides the state and fires the event.
  const setVisibility = (state: 'hidden' | 'visible') => frame.evaluate((value) => {
    Object.defineProperty(document, 'visibilityState', { value, configurable: true });
    Object.defineProperty(document, 'hidden', { value: value === 'hidden', configurable: true });
    document.dispatchEvent(new Event('visibilitychange'));
  }, state);

  await expect.poll(audio, { message: 'menu music plays' }).toEqual({ playing: 1, contexts: 'running' });
  await setVisibility('hidden');
  await expect.poll(audio, { message: 'hidden: music paused, context suspended' }).toEqual({ playing: 0, contexts: 'suspended' });
  await setVisibility('visible');
  await expect.poll(audio, { message: 'visible: both restored' }).toEqual({ playing: 1, contexts: 'running' });

  await frame.getByTestId('menu.utility.settings').click();
  await frame.getByTestId('menu.settings.music').click();
  await setVisibility('hidden');
  await setVisibility('visible');
  await expect.poll(audio, { message: 'a muted score stays muted after return' }).toEqual({ playing: 0, contexts: 'running' });
});

type AdMode = 'none' | 'play' | 'never' | 'reject';
type MockWindow = { __adMode?: AdMode; __adMs?: number; __adsDone?: number; __sdkCalls?: string[] };

function setAd(frame: Frame, mode: AdMode, ms = 50) {
  return frame.evaluate(([adMode, adMs]) => { Object.assign(window, { __adMode: adMode, __adMs: adMs }); }, [mode, ms] as const);
}

function sdkCalls(frame: Frame): Promise<string[]> {
  return frame.evaluate(() => (window as unknown as MockWindow).__sdkCalls ?? []);
}

/** From the menu: deploys a run, skips the briefing if one shows, and launches wave 1. */
async function launchRun(frame: Frame) {
  await frame.getByTestId('menu.deploy.launch').click();
  const ack = frame.getByTestId('game.briefing.acknowledge');
  const launchWave = frame.getByTestId('game.hud.launch-wave');
  await expect(ack.or(launchWave).first()).toBeVisible();
  if (await ack.isVisible()) await ack.click();
  await launchWave.click();
}

/** Firebase is unreachable in the embed, so both boards must show their error state, not "no records". */
async function expectLeaderboardOffline(frame: Frame) {
  await frame.getByTestId('menu.tabs.leaderboard').click();
  await expect(frame.getByText('Leaderboard uplink failed - check your connection and try again.')).toBeVisible({ timeout: 20_000 });
  await expect(frame.getByText('Could not load this sector board. Try again in a moment.')).toBeVisible();
  await frame.getByTestId('menu.tabs.deploy').click();
}

async function abortRun(frame: Frame) {
  const abort = frame.getByTestId('game.hud.abort');
  await abort.click();
  if ((await abort.getAttribute('aria-label')) === 'Confirm abort run') await abort.click();
}

/** The audio choice the game has saved, read from the page's localStorage. */
function savedAudio(frame: Frame) {
  return frame.evaluate(() => {
    const raw = localStorage.getItem('nvd-progress-v1');
    const saved = (raw ? JSON.parse(raw) : {}) as { mutedPref?: boolean; musicOff?: boolean };
    return { muted: !!saved.mutedPref, musicOff: !!saved.musicOff };
  });
}

test('poki journey: offline leaderboard errors, a stuck ad hands control back fast, audio waits out a break without saving a mute, portrait stays paused, leaving mid-break starts no gameplay', async ({ page }) => {
  test.setTimeout(90_000);
  const frame = await embed(page, 'poki', 'kept');
  await expectMenuFirst(frame);
  await expectLeaderboardOffline(frame);
  await launchRun(frame);
  const pause = frame.getByTestId('game.hud.pause');
  // Poki shows its break on the way back into play.
  const resumeWithAd = async () => {
    await pause.click();
    await expect(pause).toHaveAttribute('aria-label', 'Resume game');
    await pause.click();
  };

  await setAd(frame, 'never');
  const stuckAt = Date.now();
  await resumeWithAd();
  await expect(pause, 'an ad that never starts gives the game back').toHaveAttribute('aria-label', 'Pause game', { timeout: 6_000 });
  expect(Date.now() - stuckAt).toBeLessThan(6_000);

  // Audio toggles wait out a break, and the music button shows the real music state after it.
  const sound = frame.getByTestId('game.hud.sound');
  const music = frame.getByTestId('game.hud.music');
  await expect(music).toHaveClass(/\bon\b/);
  await setAd(frame, 'play', 2_500);
  await resumeWithAd();
  await expect(sound, 'the break mutes').toHaveText('🔇');
  expect(await savedAudio(frame), 'the break never saves a mute, so a page closed mid-break keeps the player\'s sound').toEqual({ muted: false, musicOff: false });
  await frame.locator('body').press('m');
  await expect(sound, 'the m key does nothing during a break').toHaveText('🔇');
  await music.click();
  await expect(pause).toHaveAttribute('aria-label', 'Pause game', { timeout: 6_000 });
  await expect(sound).toHaveText('🔊');
  await expect(music, 'the music button matches the music after the break').toHaveClass(/\bon\b/);

  // A break that ends while the phone is in portrait keeps the run paused behind the
  // rotate notice, and tells the portal gameplay started only once it really runs.
  await setAd(frame, 'play', 1_500);
  const adsDone = await frame.evaluate(() => (window as unknown as MockWindow).__adsDone ?? 0);
  await resumeWithAd();
  await page.setViewportSize({ width: 412, height: 839 });
  await frame.waitForFunction((done) => ((window as unknown as MockWindow).__adsDone ?? 0) > done, adsDone);
  await expect(frame.getByTestId('game.screen.rotate-notice')).toBeVisible();
  await page.waitForTimeout(500);
  await expect(pause, 'still paused behind the rotate notice').toHaveAttribute('aria-label', 'Resume game');
  const afterBreak = await sdkCalls(frame);
  expect(afterBreak.slice(afterBreak.lastIndexOf('commercialBreak')), 'no gameplay start behind the rotate notice').not.toContain('gameplayStart');
  await page.setViewportSize({ width: 1440, height: 900 });
  await expect(pause, 'rotating back resumes the run').toHaveAttribute('aria-label', 'Pause game');
  await expect.poll(async () => (await sdkCalls(frame)).at(-1)).toBe('gameplayStart');

  // Leaving the run while a break is up: the break still ends, but gameplay never restarts.
  await setAd(frame, 'play', 1_500);
  const leftDone = await frame.evaluate(() => (window as unknown as MockWindow).__adsDone ?? 0);
  await resumeWithAd();
  await expect(sound, 'the break is up').toHaveText('🔇');
  await abortRun(frame);
  await expect(frame.getByTestId('menu.deploy.launch')).toBeVisible();
  await frame.waitForFunction((done) => ((window as unknown as MockWindow).__adsDone ?? 0) > done, leftDone);
  await page.waitForTimeout(300);
  const afterLeave = await sdkCalls(frame);
  expect(afterLeave.slice(afterLeave.lastIndexOf('commercialBreak')), 'no gameplay start after leaving the run').not.toContain('gameplayStart');
  expect(await savedAudio(frame), 'the saved audio choice is untouched after the breaks').toEqual({ muted: false, musicOff: false });
});

test('crazygames journey: back keeps the portal query, offline leaderboard errors, a stuck or failing ad returns to the menu fast', async ({ page }) => {
  test.setTimeout(90_000);
  const frame = await embed(page, 'crazygames');
  await frame.getByTestId('menu.deploy.privacy-link').click();
  await frame.getByTestId('privacy.page.back').click();
  await expect(frame.getByTestId('menu.deploy.launch')).toBeVisible();
  expectPortalQuery(frame.url(), null);
  await expectMenuFirst(frame);
  await expectLeaderboardOffline(frame);

  // CrazyGames shows its break on the way back to the menu.
  for (const [mode, budget] of [['never', 6_000], ['reject', 2_000]] as const) {
    await launchRun(frame);
    await setAd(frame, mode);
    const abortAt = Date.now();
    await abortRun(frame);
    await expect(frame.getByTestId('menu.deploy.launch'), `a ${mode} ad gives the menu back`).toBeVisible({ timeout: budget });
    expect(Date.now() - abortAt).toBeLessThan(budget);
  }
  expect((await sdkCalls(frame)).filter((call) => call === 'requestAd')).toHaveLength(2);
});
