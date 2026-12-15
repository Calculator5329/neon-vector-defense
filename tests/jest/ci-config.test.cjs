const fs = require('node:fs');

describe('CI/CD guardrails', () => {
  const packageJson = JSON.parse(fs.readFileSync('package.json', 'utf8'));
  const ciWorkflow = fs.readFileSync('.github/workflows/ci.yml', 'utf8');
  const deepWorkflow = fs.readFileSync('.github/workflows/deep-checks.yml', 'utf8');
  const codeqlWorkflow = fs.readFileSync('.github/workflows/codeql.yml', 'utf8');
  const deployWorkflow = fs.readFileSync('.github/workflows/firebase-deploy.yml', 'utf8');
  const functionsDeployWorkflow = fs.readFileSync('.github/workflows/firebase-functions-deploy.yml', 'utf8');
  const playwrightConfig = fs.readFileSync('playwright.config.ts', 'utf8');
  const workerPackageJson = JSON.parse(fs.readFileSync('worker/package.json', 'utf8'));
  const leaderboardTab = fs.readFileSync('src/menu/LeaderboardTab.tsx', 'utf8');
  const functionsIndex = fs.readFileSync('functions/src/index.ts', 'utf8');
  const clientAdminAuth = fs.readFileSync('src/game/adminAuth.ts', 'utf8');
  const clientLeaderboard = fs.readFileSync('src/game/leaderboard.ts', 'utf8');
  const gameScreen = fs.readFileSync('src/game-ui/GameScreen.tsx', 'utf8');
  const privacyView = fs.readFileSync('src/PrivacyView.tsx', 'utf8');
  const balanceScript = fs.readFileSync('scripts/balance.ts', 'utf8');
  const balanceCheckScript = fs.readFileSync('scripts/balance-check.ts', 'utf8');
  const ghostGenerator = fs.readFileSync('scripts/genGhostCurves.mjs', 'utf8');
  const adminEmailsSource = fs.readFileSync('functions/src/adminEmails.ts', 'utf8');
  const firestoreRules = fs.readFileSync('firestore.rules', 'utf8');
  const quotedEmails = (text) => [...text.matchAll(/'([^']+@[^']+)'/g)].map((m) => m[1]).sort();

  test('every CI job that installs functions/ runs the Node the functions package declares', () => {
    // firebase-admin pulls @google-cloud/firestore as an optional dependency with a Node
    // engine floor; npm ci on an older Node skips it silently, firebase-admin's Firestore
    // types degrade to any under skipLibCheck, and tsc fails with implicit-any errors (2026-09-25).
    const functionsPackage = JSON.parse(fs.readFileSync('functions/package.json', 'utf8'));
    const functionsNode = Number.parseInt(functionsPackage.engines.node.replace(/[^\d]/g, ''), 10);
    const verifyJob = ciWorkflow.slice(ciWorkflow.indexOf('  verify:'), ciWorkflow.indexOf('  worker:'));
    const verifyNode = Number.parseInt(/node-version:\s*(\d+)/.exec(verifyJob)[1], 10);
    expect(verifyNode).toBeGreaterThanOrEqual(functionsNode);
  });

  test('CI runs quick perf and Jest smoke checks', () => {
    expect(packageJson.scripts['test:jest']).toBe('jest --runInBand');
    expect(packageJson.scripts['test:functions']).toContain('npm --prefix functions run build');
    expect(packageJson.scripts['test:callables']).toContain('firebase emulators:exec --only firestore,functions,auth');
    expect(packageJson.scripts['test:security']).toContain('npm run test:callables');
    expect(packageJson.scripts['build:crazygames']).toBe('node ./scripts/build-portal.mjs crazygames');
    expect(packageJson.scripts['build:poki']).toBe('node ./scripts/build-portal.mjs poki');
    expect(packageJson.scripts['sim:quick']).toBe('npm run sim -- quick');
    expect(packageJson.scripts['perf:quick']).toBe('npm run perf -- quick');
    expect(packageJson.scripts['balance:gate']).toBe('tsx scripts/balance.ts quick --gate --out test-results/balance-gate-report.json && tsx scripts/balance-check.ts --baseline public/balance-report.json --current test-results/balance-gate-report.json');
    expect(packageJson.scripts.ci).toContain('npm run test:jest');
    expect(packageJson.scripts.ci).not.toContain('npm run sim:quick');
    expect(packageJson.scripts.ci).toContain('npm run perf:quick');
    expect(packageJson.scripts.ci).toContain('npm run balance:gate');
    expect(packageJson.scripts.ci.indexOf('npm run balance:gate')).toBeGreaterThan(packageJson.scripts.ci.indexOf('npm run perf:quick'));
    expect(ciWorkflow).toContain('npm run test:jest');
    expect(ciWorkflow).not.toContain('npm run sim:quick');
    expect(ciWorkflow).not.toContain('Quick Simulation');
    expect(ciWorkflow).toContain('npm run perf:quick');
    expect(playwrightConfig).toContain('retries: process.env.CI ? 1 : 0');
    expect(playwrightConfig).toContain("['html', { open: 'never' }]");
    expect(ciWorkflow).toContain('pull-requests: read');
    expect(deepWorkflow).toContain('schedule:');
    expect(deepWorkflow).toContain("DEEP_SUITE: ${{ github.event_name == 'schedule' && 'quick-balance' || inputs.suite }}");
    expect(deepWorkflow).toContain('npm run sim -- quick');
    expect(deepWorkflow).toContain('npm run sim');
  });

  test('CI balance gate stays wired after perf smoke', () => {
    const perfStep = ciWorkflow.indexOf('- name: Performance Smoke');
    const gateStep = ciWorkflow.indexOf('- name: Balance Gate');
    const gateBlock = /- name: Balance Gate[\s\S]*?(?=\n      - name:|\n  secrets:)/.exec(ciWorkflow)?.[0] ?? '';

    expect(perfStep).toBeGreaterThan(-1);
    expect(gateStep).toBeGreaterThan(perfStep);
    expect(gateBlock).toContain('[balance-intended]');
    expect(gateBlock).toContain('npm run balance:gate');
    expect(ciWorkflow).toContain('regenerate the full baseline with `npm run balance`');
    expect(ciWorkflow).toContain('public/balance-report.json');
  });

  test('cost-sensitive workflows keep explicit gates', () => {
    expect(codeqlWorkflow).toContain("github.event.repository.visibility == 'public'");
    expect(deployWorkflow).toContain('workflow_dispatch');
    expect(deployWorkflow).toContain('environment: production');
    expect(deployWorkflow).toContain('Require master ref');
    expect(deployWorkflow).toContain('refs/heads/master');
    expect(deployWorkflow).toContain('Deployment Audit Summary');
    expect(deployWorkflow).toContain('Commit SHA: $GITHUB_SHA');
    expect(deployWorkflow).toContain('Build tag: $BUILD_TAG');
    expect(deployWorkflow).toContain('npm run build');
    expect(deployWorkflow).toContain('npx playwright install --with-deps chromium');
    expect(deployWorkflow).toContain('npm test');
    expect(deployWorkflow).toContain('npm run test:security');
    expect(deployWorkflow).toContain('npm run audit:high');
    expect(deployWorkflow).toContain('test "$FIREBASE_PROJECT_ID" = "neon-vector-defense-7"');
    expect(deployWorkflow).toContain('firebase-tools deploy --only hosting,firestore:rules,firestore:indexes');
    expect(functionsDeployWorkflow).toContain('workflow_dispatch');
    expect(functionsDeployWorkflow).toContain('environment: production');
    expect(functionsDeployWorkflow).toContain('Require master ref');
    expect(functionsDeployWorkflow).toContain('refs/heads/master');
    expect(functionsDeployWorkflow).toContain('Deployment Audit Summary');
    expect(functionsDeployWorkflow).toContain('Commit SHA: $GITHUB_SHA');
    expect(functionsDeployWorkflow).toContain('Build tag: $BUILD_TAG');
    expect(functionsDeployWorkflow).toContain('npm --prefix functions run build');
    expect(functionsDeployWorkflow).toContain('npx playwright install --with-deps chromium');
    expect(functionsDeployWorkflow).toContain('npm test');
    expect(functionsDeployWorkflow).toContain('npm run test:security');
    expect(functionsDeployWorkflow).toContain('test "$FIREBASE_PROJECT_ID" = "neon-vector-defense-7"');
    expect(functionsDeployWorkflow).toContain('firebase-tools deploy --only functions');
    expect(deployWorkflow).not.toMatch(/\npull_request:|\nschedule:/);
    expect(functionsDeployWorkflow).not.toMatch(/\npull_request:|\nschedule:/);
    expect(workerPackageJson.devDependencies.wrangler).toMatch(/^\d+\.\d+\.\d+$/);
  });

  test('CI security step picks up callable integration tests when available', () => {
    const securityBlock = /- name: Security Tests[\s\S]*?(?=\n      - name:|\n  worker:|\n  secrets:)/.exec(ciWorkflow)?.[0] ?? '';

    expect(securityBlock).toContain('npm run test:security');
    expect(packageJson.scripts['test:security']).toContain('npm run test:callables');
  });

  test('CI dry-runs the Cloudflare Worker without deploy secrets', () => {
    expect(ciWorkflow).toContain('Worker Wrangler Dry Run');
    expect(ciWorkflow).toContain('node-version: 22');
    expect(ciWorkflow).toContain('cache-dependency-path: worker/package-lock.json');
    expect(ciWorkflow).toContain('working-directory: worker');
    expect(ciWorkflow).toContain('npm ci');
    expect(ciWorkflow).toContain('cp wrangler.toml.example wrangler.toml');
    expect(ciWorkflow).toContain('wrangler deploy --dry-run --outdir');
    expect(ciWorkflow).toContain('CLOUDFLARE_API_TOKEN');
    expect(ciWorkflow).toContain('local build validation was attempted with --outdir');
  });

  test('admin allowlist is shared by backend and admin UI', () => {
    expect(functionsIndex).toContain("from './adminEmails.js'");
    expect(clientAdminAuth).toContain("from '../../functions/src/adminEmails'");
    expect(functionsIndex).not.toContain('new Set([\'5329548871');
    expect(clientAdminAuth).not.toContain('5329548871,eg@gmail.com');
    const ruleAdminBlock = /function isAdmin\(\) \{[\s\S]*?\n    \}/.exec(firestoreRules)?.[0] ?? '';
    expect(quotedEmails(ruleAdminBlock)).toEqual(quotedEmails(adminEmailsSource));
  });

  test('client analytics writes stay append-only', () => {
    const submitRunAnalytics = /export async function submitRunAnalytics[\s\S]*?\n}/.exec(clientLeaderboard)?.[0] ?? '';
    expect(submitRunAnalytics).toContain("fs.doc(db, 'runAnalytics', doc.runId)");
    expect(submitRunAnalytics).not.toContain('merge: true');
  });

  test('player writes require the authenticated anonymous identity', () => {
    expect(firestoreRules).toContain('function isPlayer()');
    expect(firestoreRules).toContain('request.auth.uid == uid');
    expect(firestoreRules).toContain('request.resource.data.uid == request.auth.uid');
    expect(functionsIndex).toContain('function requireAuthUid');
    expect(functionsIndex).toContain("HttpsError('unauthenticated', 'auth-required')");
    expect(clientLeaderboard).toContain('await ensureServerUid()');
    expect(clientLeaderboard).not.toContain('uid: progress.uid');
  });

  test('private analytics rules require the clean-slate v3 schema', () => {
    expect(firestoreRules).toContain('return data.schemaVersion == 3');
    expect(firestoreRules).not.toContain('schemaVersion in [1, 2]');
    expect(firestoreRules).not.toContain("request.resource.data.schemaVersion == 1\n            && request.resource.data.keys().hasAll(['schemaVersion', 'runId', 'uid'");
    expect(firestoreRules).toContain("'menu', 'controls', 'combat', 'placement', 'assistance', 'freeplay'");
  });

  test('public replay deletion has a private ownership index', () => {
    // Current clients write runOwners/{runId} in the run's own batch. Older clients
    // still write the per-player replayOwners pointer, which deletion also reads.
    expect(clientLeaderboard).toContain("batch.set(fs.doc(db, 'runOwners', run.runId), ownerDoc)");
    expect(functionsIndex).toContain("db.collection(RUN_OWNERS).where('uid', '==', uid).get()");
    const runOwnersRule = /match \/runOwners\/\{runId\} \{[\s\S]*?\n    \}/.exec(firestoreRules)?.[0] ?? '';
    expect(runOwnersRule).toContain('allow update, delete: if false');
    expect(runOwnersRule).toContain('request.resource.data.uid == request.auth.uid');
    expect(runOwnersRule).toContain('request.resource.data.runId == runId');
    expect(runOwnersRule).toContain('existsAfter(/databases/$(database)/documents/runs/$(runId))');
    expect(functionsIndex).toContain("db.collection(`replayOwners/${uid}/runs`).get()");
    expect(functionsIndex).toContain("db.doc(`replayOwners/${uid}/runs/${runId}`)");
    expect(firestoreRules).toContain('match /replayOwners/{uid}/runs/{runId}');
    expect(firestoreRules).toContain('request.resource.data.uid == uid');
    expect(firestoreRules).toContain('request.resource.data.runId == runId');
  });

  test('live replay stream flushes at every build-wave boundary', () => {
    expect(clientLeaderboard).toContain('export async function streamRunReplayChunk');
    expect(gameScreen).toContain('streamRunReplayChunk');
    expect(gameScreen).toContain('buildReplayActionStreamChunk(replayStreamAckRef.current, replayStreamSeqRef.current)');

    const boundaryBlock = /if \(PERF_MAP === null && !DEMO_MODE && game\.phase === 'build' && game\.wave > checkpointWaveRef\.current\) \{[\s\S]*?\n      \}/.exec(gameScreen)?.[0] ?? '';
    expect(boundaryBlock).toContain('flushReplayStreamBoundary();');
    expect(boundaryBlock.indexOf('flushReplayStreamBoundary();')).toBeLessThan(boundaryBlock.indexOf("flushRunCheckpoint('wave')"));
  });

  test('leaderboard score timestamps are server-controlled', () => {
    const processSubmit = /async function processSubmit[\s\S]*?\n}/.exec(functionsIndex)?.[0] ?? '';
    expect(processSubmit).toContain('const acceptedAt = Date.now()');
    expect(processSubmit).toContain('ts: acceptedAt');
    expect(processSubmit).toContain('clientTs: claim.ts');
    expect(processSubmit).not.toContain('ts: claim.ts');
  });

  test('quick balance reports cannot overwrite shipped ghost curves', () => {
    expect(balanceScript).toContain('if (!QUICK)');
    expect(balanceScript).toContain("process.argv.includes('--gate')");
    expect(balanceScript).toContain("argValue('--out')");
    expect(packageJson.scripts['balance:gate']).toContain('test-results/balance-gate-report.json');
    expect(balanceCheckScript).toContain("argValue('--baseline')");
    expect(balanceCheckScript).toContain("argValue('--current')");
    expect(balanceCheckScript).toContain('EFFICIENCY_RATIO_FAIL_DELTA');
    expect(balanceCheckScript).toContain('soloViability');
    expect(balanceScript).toContain('genGhostCurves.mjs');
    expect(balanceScript).toContain('skipped bundled ghost-curve regeneration for quick balance report');
    expect(ghostGenerator).toContain('Refusing to bundle quick/anecdotal ghost curves');
    expect(ghostGenerator).toContain('NVD_MIN_GHOST_SEEDS');
  });

  test('privacy copy discloses AI helper provider flow', () => {
    expect(privacyView).toContain('AI help');
    expect(privacyView).toContain('Cloudflare Worker');
    expect(privacyView).toContain('OpenRouter');
    expect(privacyView).toContain('gameplay context');
  });

  test('privacy controls include replay score tokens in local export and delete', () => {
    expect(privacyView).toContain("'nvd-replay-tokens-v1'");
    expect(privacyView).toContain('private score-retry tokens');
  });

  test('leaderboard rows can highlight the current player', () => {
    expect(leaderboardTab).toContain('const myUid = cachedServerUid() ?? progress.uid');
    expect(leaderboardTab).toContain("r.uid === myUid ? 'me' : ''");
  });
});
