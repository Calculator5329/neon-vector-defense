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
const SDK_MOCK: Record<Portal, [string, string]> = {
  crazygames: ['https://sdk.crazygames.com/crazygames-sdk-v3.js', `window.CrazyGames = { SDK: {
    init: async () => {}, game: { loadingStart() {}, loadingStop() {}, gameplayStart() {}, gameplayStop() {}, happytime() {} },
    ad: { requestAd: (type, cb) => setTimeout(() => cb && cb.adFinished && cb.adFinished(), 10) } } };`],
  poki: ['https://game-cdn.poki.com/scripts/v2/poki-sdk.js', `window.PokiSDK = {
    init: async () => {}, gameLoadingFinished() {}, gameplayStart() {}, gameplayStop() {},
    commercialBreak: async () => {}, rewardedBreak: async () => false };`],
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

/** Frames the portal build cross-origin with storage throwing; returns the game frame. */
async function embed(page: Page, portal: Portal): Promise<Frame> {
  await page.addInitScript(() => {
    const blocked = () => { throw new DOMException('The operation is insecure.', 'SecurityError'); };
    Object.defineProperty(window, 'localStorage', { get: blocked, configurable: true });
    Object.defineProperty(window, 'sessionStorage', { get: blocked, configurable: true });
  });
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
  await expect(frame.getByTestId('app.age-gate.birth-month')).toBeVisible({ timeout: 15_000 });
  return frame;
}

async function passAgeGate(frame: Frame) {
  await frame.getByTestId('app.age-gate.birth-month').selectOption('5');
  await frame.getByTestId('app.age-gate.birth-year').selectOption('1990');
  await frame.getByTestId('app.age-gate.confirm').click();
  await expect(frame.getByTestId('menu.deploy.launch')).toBeVisible();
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
    await passAgeGate(frame);
    await frame.getByTestId('menu.deploy.privacy-link').click();
    await expect(frame.getByTestId('privacy.page.back')).toBeVisible();
    expectPortalQuery(frame.url(), 'privacy');
  });
}

test('poki privacy back button and replay exit return with the portal query', async ({ page }) => {
  const frame = await embed(page, 'poki');
  await frame.getByTestId('app.age-gate.privacy-link').click();
  await frame.getByTestId('privacy.page.back').click();
  await expect(frame.getByTestId('app.age-gate.birth-month')).toBeVisible();
  expectPortalQuery(frame.url(), null);
  // Firestore is unreachable, so the replay viewer lands on its unavailable state.
  await frame.goto(`${frame.url()}&run=r_portalembed01`);
  await frame.getByTestId('replay.viewer.return').click({ timeout: 20_000 });
  await expect(frame.getByTestId('app.age-gate.birth-month')).toBeVisible();
  expectPortalQuery(frame.url(), null);
  expect(new URL(frame.url()).searchParams.has('run')).toBe(false);
});

test('poki music and audio context pause while the tab is hidden, without undoing a mute', async ({ page }) => {
  type Probe = { __media: Set<HTMLMediaElement>; __contexts: Set<AudioContext> };
  const frame = await embed(page, 'poki');
  await frame.evaluate(() => {
    const w = window as unknown as Probe;
    w.__media = new Set();
    w.__contexts = new Set();
    const play = HTMLMediaElement.prototype.play;
    HTMLMediaElement.prototype.play = function () { w.__media.add(this); return play.call(this); };
    const createGain = AudioContext.prototype.createGain;
    AudioContext.prototype.createGain = function () { w.__contexts.add(this); return createGain.call(this); };
  });
  await passAgeGate(frame);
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
