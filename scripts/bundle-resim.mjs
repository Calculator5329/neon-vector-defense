import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, extname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const outfile = resolve(root, 'functions/src/generated/reSimulate.js');
const dtsFile = resolve(root, 'functions/src/generated/reSimulate.d.ts');

async function firstExisting(path) {
  const candidates = extname(path) ? [path] : [path, `${path}.ts`, `${path}.tsx`, `${path}.js`];
  for (const candidate of candidates) {
    try {
      await readFile(candidate);
      return candidate;
    } catch {
      // try the next extension
    }
  }
  return null;
}

const repoFsPlugin = {
  name: 'repo-fs',
  setup(build) {
    build.onResolve({ filter: /^\.\.?\// }, async (args) => {
      if (args.path === './firestoreLazy' || args.path.endsWith('/firestoreLazy')) {
        return { path: 'firestoreLazy', namespace: 'stub' };
      }
      const resolved = await firstExisting(resolve(args.resolveDir, args.path));
      if (!resolved) return null;
      return { path: resolved, namespace: 'repo' };
    });
    build.onLoad({ filter: /^firestoreLazy$/, namespace: 'stub' }, () => ({
      contents: 'export async function firestore() { throw new Error("Firestore is unavailable in the reSim bundle"); }',
      loader: 'js',
    }));
    build.onLoad({ filter: /.*/, namespace: 'repo' }, async (args) => {
      const extension = extname(args.path);
      return {
        contents: await readFile(args.path, 'utf8'),
        loader: extension === '.tsx' ? 'tsx' : extension === '.js' ? 'js' : 'ts',
        resolveDir: dirname(args.path),
      };
    });
  },
};

process.chdir(root);
await mkdir(dirname(outfile), { recursive: true });

await esbuild.build({
  absWorkingDir: root,
  stdin: {
    contents: await readFile(resolve(root, 'src/game/reSimulate.ts'), 'utf8'),
    loader: 'ts',
    resolveDir: resolve(root, 'src/game'),
    sourcefile: 'src/game/reSimulate.ts',
  },
  outfile,
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'node20',
  plugins: [repoFsPlugin],
  sourcemap: false,
  legalComments: 'none',
  logLevel: 'info',
});

// The shared callsign vocabulary (src/game/callsign.ts), so the score callables check and
// replace names with the same words the client generates.
await esbuild.build({
  absWorkingDir: root,
  entryPoints: [resolve(root, 'src/game/callsign.ts')],
  outfile: resolve(root, 'functions/src/generated/callsign.js'),
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'node20',
  legalComments: 'none',
  logLevel: 'info',
});
await writeFile(resolve(root, 'functions/src/generated/callsign.d.ts'), `export const CALLSIGN_MAX_LENGTH: number;
export function isGeneratedCallsign(name: unknown): name is string;
export function callsignForSeed(seed: string): string;
`);

await writeFile(dtsFile, `export type ReSimVerdict = 'verified' | 'divergent' | 'unverifiable';

export interface ReSimDivergence {
  field: string;
  expected: unknown;
  actual: unknown;
  at?: { eventIndex?: number; t?: number; wave?: number; type?: string };
}

export interface ReSimResult {
  verdict: ReSimVerdict;
  reason?: string;
  divergence?: ReSimDivergence;
  /** The re-simulated run summary (PublicRunDoc['summary']). */
  summary?: Record<string, unknown>;
  /** The re-simulated modifier line, set only on a verified run. */
  meta?: string;
  /** A verified freeplay run's score multiplier at the end, as the game shows it. */
  freeplayScoreMultiplier?: number;
  /** Whether a verified freeplay run ended between waves after a completed freeplay wave. */
  freeplayBankable?: boolean;
}

export interface WeeklyGauntletDoc {
  week: string;
  runId: string;
  callsign: string;
  map: string;
  diff: string;
  seed: number;
  wave: number;
  kills: number;
}

export interface GauntletProtocolLegRecord {
  runId: string;
  setup: {
    map: string;
    diff: string;
    seed: number;
    startingCash: number;
    startingLives: number;
    gauntletProtocol?: Record<string, unknown>;
  };
  summary: { outcome: string; credits: number; coresLeft: number };
}

export interface ReSimBundle {
  run: Record<string, unknown>;
  chunks: Array<Record<string, unknown>>;
}

export interface ReSimOptions {
  wallClockMs?: number;
}

export const DEFAULT_RESIM_WALL_CLOCK_MS: number;
export function reSimulate(bundle: ReSimBundle, options?: ReSimOptions): ReSimResult;
export function reSimulateUploadBundle(bundle: ReSimBundle, options?: ReSimOptions): ReSimResult;
export function setBalanceDoc(raw: unknown): void;
export function setDailyOverrideDoc(raw: unknown): void;
export function setWeeklyOverrideDoc(raw: unknown): void;
export function dailyChallengeForId(id: string): unknown;
export function weeklyChallengeForId(id: string, override?: unknown): unknown;
export function getWeeklyOverrideDoc(): unknown;
export function sanitizeWeeklyGauntletDoc(raw: unknown): WeeklyGauntletDoc | null;
export function expectedStartingResources(run: Record<string, unknown>): { cash: number; lives: number } | null;
export function gauntletProtocolChainProblem(week: string, legs: GauntletProtocolLegRecord[]): string | null;
`);
