# Technical Specification

Contracts, schemas, and environment configuration for Lantern 7.

## Stack

| Layer | Technology |
| --- | --- |
| Frontend | React 19, TypeScript 6, Vite 8 |
| Rendering | Canvas 2D (1280×720 logical, supersampled offscreen sprites) |
| Backend | Firebase Hosting, Firestore, Auth, Cloud Functions (Node 22) |
| AI proxy | Cloudflare Worker (`worker/`) → OpenRouter |
| Node | ≥ 22 for Functions, ≥ 20 for root tooling |

Firebase project: `neon-vector-defense-7`

## Environment variables

| Variable | Where | Purpose |
| --- | --- | --- |
| `VITE_AI_HELP_URL` | Build-time (Vite) | Cloudflare Worker endpoint for in-game AI assistant. Omit to hide the widget. |
| `VITE_FIREBASE_APPCHECK_SITE_KEY` | Build-time (Vite) | Optional reCAPTCHA Enterprise site key. When present, the browser sends Firebase App Check tokens. |
| `VITE_FIREBASE_APPCHECK_DEBUG_TOKEN` | Local dev only | Optional App Check debug token; honored only by Vite dev builds. |
| `ENFORCE_APP_CHECK` | Cloud Functions runtime | Set to `true` after App Check tokens are confirmed in production to make callable Functions reject missing/invalid tokens. |
| `OPENROUTER_API_KEY` | `.env.local` / Worker secret | Image, audio, voice generation scripts only, never in `VITE_*` |
| `VITE_*` | Build-time | All exposed to the browser; no secrets |

## Firestore collections

### `boards/{board}/scores/{id}`

Public leaderboard entries. **Client writes are denied**: only the `submitScore` Cloud Function writes here.

Board ID pattern: `{map}_{diff}` or `{map}_{diff}_fp` for freeplay.

Valid maps: `orbital`, `carousel`, `reactor`, `splice`, `mobius`, `mirror`, `hyperlane`, `blackout`, `throat`, `foundry`, `umbral`, `cinder`

Valid diffs: `easy`, `normal`, `hard`, `extinction`

### `dailyBoards/{daily}/scores/{id}`

Daily Challenge boards. Pattern: `daily-YYYY-MM-DD`. Server-written via
`submitDailyScore`. Rows require replay `summary.daily` to match the board,
`summary.freeplay == false`, and no freeplay score multiplier fields.

### `weeklyBoards/{weekly}/scores/{id}`

Weekly Mutation boards. Pattern: `weekly-YYYY-Www` using UTC ISO weeks.
Server-written via `submitWeeklyScore`. Rows require replay `summary.weekly`
to match the board, `summary.freeplay == false`, and a replay setup whose
weekly snapshot authenticates against the deterministic weekly challenge for
that ISO week plus any matching `config/weeklyOverride`.

### `gauntletBoards/{weekly}/scores/{id}`

Weekly Champion's Gauntlet boards. Pattern: `weekly-YYYY-Www`. Server-written
via `submitGauntletScore`. Rows require replay `summary.gauntlet` to match the
board, `summary.freeplay == false`, and replay setup `gauntlet` metadata that
matches the current `config/weeklyGauntlet` doc.

### `runs/{runId}`

Public run replay documents consumed by Battle Plan viewer and score validation.

Run ID pattern: `r_[A-Za-z0-9_-]{8,80}`

Key fields (`PublicRunDoc`):

```typescript
{
  schemaVersion: 3;
  runId: string;
  replayTokenHash: string;
  createdAt: number;
  endedAt: number;
  build: string;
  chunkCount: number;
  eventCount: number;
  manifest: { chunkEventCounts: number[], actionHash: string, complete: true };
  setup: {
    map, mapName, mapHash, diff, diffName, seed,
    startingCash, startingLives, availableTowerIds,
    balanceVersion, balance?, daily?, weekly?, gauntlet?, replayEngine?
  };
  summary: { callsign, map, diff, freeplay, daily?, weekly?, gauntlet?, wave, kills, credits, cashEarned, outcome, durationS, ... };
  actions: { codec: 'r3', count: number, towerIds: string[], data: string };
  final: { towers, damageByTower, killsByEnemy, ... };
}
```

Public replay docs must include a completion manifest so server validation can
compare chunk action counts and the compact action hash before accepting score
claims. `eventHash`, `deathHash`, `deathRecords`, `events`, and `snapshots` are
v2 fields and are rejected for new public writes. Optional fields must be
omitted or `null`, not `undefined`, because Firestore rejects undefined field
values. Existing v2 replay links are intentionally unwatchable after the schema
3 cutover; re-pin any Replay of the Day that points at a v2 run.

The `r3` codec stores only player actions consumed by `reSimulate`:

| Action | Args |
| --- | --- |
| `wave_start` | simTick delta, wave, speed |
| `tower_place` | tower table index, tower uid, x/y in tenths |
| `tower_upgrade` | tower uid, track |
| `tower_sell` | tower uid |
| `target_mode` | tower uid, target-mode enum |
| `target_filter` | tower uid, target-filter bitmask (`boss`, `armored`, `cloaked`, `healer`, `spawner`) |
| `ability_cast` | ability enum, optional x/y in tenths |
| `pickup_collect` | pickup enum, x/y in tenths |
| `freeplay_enter` | contract enum |
| `freeplay_relic_select` | relic enum |
| `freeplay_risk_accept` / `freeplay_risk_decline` | risk enum |
| `speed_change` | speed enum |
| `run_end` | outcome enum |

All actions encode monotonic simTick deltas plus small enum/integer args into
the base64url-like `data` string. Tower ids are stored once in `towerIds`; chunk
packs reuse that root table. Replay engine version 6 is current: v4 runs added
Exposed combat math and deterministic `target_filter` actions, v5 adds Mirror
Hull damage-type snapshots and Recalibrate's adaptive-resistance reset, and v6
adds Gauntlet Protocol wave/bank/relic setup. The twelve-sector map expansion is
data-only and does not bump the replay engine. Agent A measured a seeded
freeplay wave-81 run at 1,304,761 bytes for the old verbose public bundle, 5,569
bytes for verbose action JSON, 942 bytes for the r3 action payload object, and
701 bytes for the r3 `data` string.

### `runs/{runId}/chunks/c{n}`

Public overflow replay action chunks. `ReplayViewer` reads these after loading
the main run doc when `chunkCount > 0`. Replay docs and chunks use telemetry
schema version 3 and contain `{ schemaVersion, runId, chunk, actions }`.
Rules accept a chunk only in the batch that creates its run.

A run posts one replay per snapshot (`RunRecorder.nextReplayId`): the first
keeps the run id, and each later freeplay bank of the same run is
`{runId}-2`, `{runId}-3` and so on. Each is its own `runs` doc, owner record
and score row; `aggregates/globalTop` keeps one entry per run
(`logicalRunId`).

### `runOwners/{runId}`

Who uploaded a replay: `{ schemaVersion: 1, uid, runId, createdAt }`, with
`createdAt` the server time. Rules allow it only in the batch that creates
`runs/{runId}`, bound to the signed-in uid, and never allow an update or
delete; admin read only. The score callables refuse a claim on a replay whose
record names another uid, and `deleteMyData` deletes a replay only when its
record names the player.

### `replayOwners/{uid}/runs/{runId}`

The ownership pointer older clients wrote beside each upload (uid, run id,
creation time, build tag). The current client no longer writes it. Any player
can write one for any run id, so `deleteMyData` treats it only as a candidate
to check, never as proof.

### `deletedPlayers/{uid}`

Server-written by `deleteMyData` before it erases anything:
`{ schemaVersion: 1, deletedAt, expiresAt }`. `expiresAt` is the year 9999 until
a run of `deleteMyData` has nothing left to erase, then two hours on.
While it has not expired, rules refuse every player create that stores that
uid (`runs`, `runOwners`, `replayOwners`, `replayStreams`, `runAnalytics`,
`runCheckpoints`, `telemetry`), and every server write that stores it (a score
row, a global-top entry, feedback, an entitlement grant) checks it in the same
transaction. `deleteMyData` erases nothing when it cannot write the marker.
Admin read only.

### `runCheckpoints/{runId}/chunks/{chunkId}`

Private live/diagnostic checkpoint chunks for long runs. Flushed at wave end,
30 s intervals, score attempts, freeplay bank events, aborts, terminal state,
and visibility hide. These are not the public Battle Plan replay chunks.

### `runAnalytics/{id}`

Private per-run analytics (consent-gated writes, admin-only reads). New writes
must use schema version 3 and include the `menu`, `controls`, `combat`,
`placement`, `assistance`, and `freeplay` sections.

### `runVerificationReasons/{runId}`

Admin-only replay re-simulation triage rows written by the score callables and
`verifyRun` when a run's rows are not all verified (removed once they are). The
document id is the public run id; the verdict and reason are those of the
worst-settled row, so a run that re-plays exactly but may not rank on a board
reads `divergent` with the rule it broke (for example `board-ineligible` or
`bank-not-between-waves`). Linked leaderboard rows receive compact
server-written `verify` and `verifyTs` fields, so admin-only surfaces can badge
known `verified`, `divergent`, or `unverifiable` runs without re-running the
simulation. The doc names boards, never row IDs (which carry the uid).

```typescript
{
  runId: string;
  verdict: 'verified' | 'divergent' | 'unverifiable';
  reason?: string;
  divergence?: { field?: string; expected?: unknown; actual?: unknown; at?: { eventIndex?, t?, wave?, type? } };
  rowCount: number;
  boardPaths: string[]; // e.g. 'boards/orbital_easy_fp', at most 20
  source: 'callable' | 'submit' | 'gauntlet-protocol-submit';
  verifyTs: Timestamp;
}
```

### `feedback/{id}`

Anonymous player feedback. Created only by the `submitFeedback` Cloud Function; admin can read and attach replies. Players fetch replies through a private local receipt token via `fetchFeedbackReplies`, so replied documents are not public by id.

### `telemetry/{id}`

Aggregate client telemetry (build tag, device hints, metric counters).

### `config/balance`

Optional sparse balance override document. Read once on boot by `balanceConfig.ts`. All fields are multipliers; missing doc = identity (no-op).

```typescript
{
  version?: string;
  income?: { killMult?, waveBonusMult? };
  global?: { abilityCooldownMult? };
  diffs?: { [diffId]: { hpMult?, lateScale?, costMult?, cashMult?, livesMult? } };
  enemies?: { [enemyId]: { hpMult?, rewardMult?, speedMult? } };
  towers?: {
    [towerId]: {
      costMult?, damageMult?, rangeMult?, fireRateMult?,
      projectileSpeedMult?, splashMult?, slowMult?, burnMult?
    }
  };
}
```

Values are clamped to `[0.25, 4]`. Firestore rules allow public reads, deny
listing, and allow only admin create/update/delete with an explicit key allowlist
for current protocols, enemies, and towers. The admin dashboard Balance editor
loads this document, prunes identity values, previews tower stats at tier 0/3/6,
publishes after confirmation, and can reset by deleting the doc.

### `config/dailyOverride`

Optional Daily Challenge live-ops override. Public clients may `get` this single
doc; listing is denied. Admins may create/update/delete it when the sparse shape
matches the modifier catalogs in `src/game/dailyChallenge.ts`.

```typescript
{
  date: 'YYYY-MM-DD';
  arsenalId?: 'fixedPool' | 'banDamage' | 'tierCap4' | 'noSupport' | 'budgetBuild';
  twistId?: 'fogProtocol' | 'rushHour' | 'glassCannon' | 'thrifty' | 'veteranHulls';
  boonId?: 'salvageCache' | 'abilityRecharge' | 'doublePickups';
  note?: string; // <= 240 chars, operator-facing
}
```

The doc pins only the modifier combo for the matching UTC date. Map/protocol,
daily id, and leaderboard identity remain the deterministic `daily-YYYY-MM-DD`
challenge, so `submitDailyScore` needs no contract change.

### `config/weeklyOverride`

Optional Weekly Mutation live-ops override. Public clients may `get` this
single doc; listing is denied. Admins may create/update/delete it when the
sparse shape matches the daily modifier catalogs.

```typescript
{
  week: 'weekly-YYYY-Www';
  arsenalId?: 'fixedPool' | 'banDamage' | 'tierCap4' | 'noSupport' | 'budgetBuild';
  twistIds?: ('fogProtocol' | 'rushHour' | 'glassCannon' | 'thrifty' | 'veteranHulls')[]; // exactly 3 when present
  boonId?: 'salvageCache' | 'abilityRecharge' | 'doublePickups';
  note?: string; // <= 240 chars, operator-facing
}
```

The doc pins only the modifier combo for the matching UTC ISO week. The weekly
id and board remain `weekly-YYYY-Www`.

### `config/weeklyGauntlet`

Public Champion's Gauntlet seed doc. Admins publish it manually or through the
`crownWeeklyGauntlet` callable after reviewing verified replay candidates.

```typescript
{
  week: 'weekly-YYYY-Www';
  runId: string;
  callsign: string;
  map: 'orbital' | 'carousel' | 'reactor' | 'splice' | 'mobius' | 'mirror' | 'hyperlane' | 'blackout' | 'throat' | 'foundry' | 'umbral' | 'cinder';
  diff: 'easy' | 'normal' | 'hard' | 'extinction';
  seed: number;
  wave: number;
  kills: number;
  crownedAt?: number;
  source?: 'callable' | 'manual';
}
```

The doc is public, so it names no operator.

### `entitlements/{uid}`

Cosmetic-only account entitlements. Written only by Cloud Functions (functions/src/index.ts:690, the single grant path, with `grants/{requestId}` receipts), read by the authenticated player, cached client-side by src/game/entitlements.ts, and covered by the deleteMyData cascade.

### `replayStreams/{uid}/runs/{runId}` and its `chunks/cN` subcollection

Private per-player replay stream mirror written during a run by src/game/leaderboard.ts. Rules at firestore.rules:540 bind writes to the authenticated uid. Deleted by the production wipe (docs/runbooks/data-reset.md).

## Cloud Functions

Region: `us-central1`

| Callable | Purpose |
| --- | --- |
| `submitScore` | Rate-limit per uid, validate the replay exists and is the caller's, sanity-bound claimed stats, re-simulate, write board entry |
| `submitDailyScore` | Validate same-day/yesterday Daily Challenge replay and write the daily board row |
| `submitWeeklyScore` | Validate current/previous Weekly Mutation replay and write the weekly board row |
| `submitGauntletScore` | Validate current Champion's Gauntlet replay and write the gauntlet board row |
| `submitGauntletProtocolScore` | Validate one to three consecutive Gauntlet Protocol leg replays, check bank continuity between legs, and write the aggregate `gauntletProtocolBoards/{weekly}` row |
| `crownWeeklyGauntlet` | Admin-only select a verified prior-week campaign run and publish `config/weeklyGauntlet` |
| `verifyRun` | Admin-only re-simulate a public replay and persist a verification verdict |
| `submitFeedback` | Rate-limit feedback, write server-only feedback doc, return private reply receipt token |
| `fetchFeedbackReplies` | Return admin replies only when the browser presents the matching private receipt token |
| `deleteMyData` | Cascade delete for docs keyed by an anonymous uid: the operator names any uid, a signed-in player erases their own |

Score submit contract:

1. Client uploads a public replay and its `runOwners` record with `submitRunReplay`.
   Each press of POST freezes one replay, claim and token; a retry resends
   exactly those.
2. Client keeps a private replay token in localStorage and sends it with the score claim.
3. Every score callable spends the caller's rate limit (8 calls a minute) before
   any read. The callable then hashes the token, checks
   `runs/{runId}.replayTokenHash` and the owner record, checks the run may rank
   on the board (`functions/src/scoreRules.ts`: a campaign board takes a
   campaign win on its map and difficulty, a freeplay board a freeplay overrun
   or bank, daily and weekly boards that challenge won or overrun, the Champion
   board a win of the crowned run; a run has one mode, so a challenge board
   refuses a summary that also names another), sanity-bounds duration and
   claimed stats, then re-simulates. The setup snapshots must be authentic, the
   setup and summary may name only one of daily, weekly, Champion Gauntlet or
   Protocol, and the recorded starting credits and cores must be the ones live
   play gives that setup.
4. Only a verified run that may rank on the board, judged again from the
   re-simulated summary and end state, ranks: a freeplay bank must have been
   taken between waves after a completed freeplay wave, as the game offers it.
   Kills and wave come from the replay summary the re-simulation reproduced; a
   freeplay board's cash is the re-simulated cash times the score multiplier
   of the re-simulated end, the one the game's freeplay panel showed.
   Re-verification (`verifyRun`) applies the same rule to every row of the run
   and rewrites each verified row's `meta`, and a freeplay row's cash, from the
   re-simulation.
5. Accepted leaderboard rows include `serverTs` for ordering and retain client
   time as `clientTs`. A Daily Challenge or freeplay row carries `meta`, the
   modifier line the re-simulation produced, and no other row does; the client
   sends none.

Daily Challenge submit contract:

1. Client starts `src/game/dailyChallenge.ts` from the current UTC date and records
   `summary.daily = daily-YYYY-MM-DD` with `summary.freeplay = false`.
   If `config/dailyOverride.date` matches that UTC date, only the modifier ids
   are replaced before the run starts.
2. `submitDailyScore` accepts only today or yesterday's daily id to allow near-
   rollover submissions.
3. Accepted daily rows force `freeplay: false` and rank by wave, then kills, then
   server time.

Weekly Arena submit contract:

1. Weekly Mutation runs record `summary.weekly = weekly-YYYY-Www` and
   `setup.weekly`. `submitWeeklyScore` accepts only the current or previous UTC
   ISO week, authenticates the setup snapshot against the deterministic weekly
   challenge plus `config/weeklyOverride`, and writes `weeklyBoards/{weekly}`.
2. Champion's Gauntlet runs record `summary.gauntlet = weekly-YYYY-Www` and
   `setup.gauntlet`. `submitGauntletScore` requires the board to match the
   current `config/weeklyGauntlet.week`, requires `setup.gauntlet` to equal the
   crowned doc as the client reads it (`sanitizeWeeklyGauntletDoc`) and the
   run's map, difficulty and seed to be the crowned ones, and writes
   `gauntletBoards/{weekly}`.
3. `crownWeeklyGauntlet` is admin-only. By default it looks at verified,
   non-freeplay campaign rows from the prior ISO week, loads the source replay
   setup, and publishes the week/map/protocol/seed/callsign target doc.

**Trust model:** Player callables (`submitScore`, `submitDailyScore`,
`submitWeeklyScore`, `submitGauntletScore`, `submitFeedback`) require Firebase
Anonymous Auth; the uid comes from the verified callable auth context and
payload uids are ignored. Rate limits key on that verified identity. A score
ranks only when its replay re-simulates as verified; any other verdict holds
the row (rank fields moved into `held`).

Replay re-simulation contract:

1. Admin calls `verifyRun({ runId })` from the Operations Console.
2. The callable loads `runs/{runId}` plus public chunks, validates the replay
   action manifest, and replays exact recorded player actions through the deterministic
   engine build compiled into Functions.
3. Result shape is `{ runId, verdict, reason?, divergence?, rowsUpdated, rows }`,
   with `rows` one `{ board, verdict, reason? }` per score row (`board` is the
   board path, such as `boards/orbital_easy`). `verdict` and `reason` are the
   worst row's, or the replay's own when the run has no rows, so a run that
   re-plays exactly but is held on a board never answers `verified`.
4. `verified` means the action stream and summary matched. `divergent` means the run
   was readable but the simulated result disagreed; `divergence` is the first
   meaningful mismatch. `unverifiable` means the run cannot be compared
   confidently, for example due to missing chunks, unsupported schema, balance
   mismatch, invalid timing, or simulation guard limits.
5. Runs use exact summary comparison after applying the recorded action stream at
   exact simTicks. `setup.balance`, `setup.daily`, `setup.weekly`, and
   `setup.gauntlet` snapshots are preferred over live config fallback so future
   live-ops publishes do not invalidate honest replays.
6. The score callables run the same re-simulation before answering, so the
   verdict gates publication (see the score submit contract).

Functions packaging runs `scripts/bundle-resim.mjs` from the `functions`
`prebuild` script. It bundles `src/game/reSimulate.ts` and its headless engine
dependencies into `functions/src/generated/reSimulate.js`; Functions imports
only that generated entrypoint.

Deploy:

```bash
npm run build
npm --prefix functions run build
firebase deploy --only functions
```

## Security rules summary

- All player creates require Firebase Anonymous Auth (`isPlayer()`); uid-carrying
  docs bind `uid == request.auth.uid`. Enable the **Anonymous** sign-in provider
  in the Firebase console before deploying these rules.
- Leaderboards: public read, **no client writes**
- Runs: append-only public replay upload (signed-in only); public get, admin list
- Replay chunks: only in the batch that creates their run
- Owner records (`runOwners`): only in the batch that creates their run, bound
  to the authenticated uid, never changed; admin read
- Deletion markers (`deletedPlayers`): server-written, admin read; an unexpired
  marker refuses every create that stores that uid (replays, owner records and
  pointers, streams, analytics, checkpoints, telemetry)
- Feedback: server-only create/read helpers; admin read/update
- Telemetry / analytics: bounded client append or merge; admin read
- Balance config: public get, no list, admin-only validated sparse writes
- Admin gate: verified Google email in allowlist (sync `firestore.rules` ↔ `src/game/firebaseClient.ts`)
- Updates and deletes denied except admin feedback replies and admin-only deletion tooling

Gauntlet Protocol adds `gauntletProtocolBoards/{weekly}/scores/{id}` as a
server-written, public-read board. A protocol replay stores
`summary.gauntlet`, `summary.gauntletRunId`, `summary.gauntletLeg`, optional
`summary.gauntletNextRunId`, and `setup.gauntletProtocol` with week, route,
leg, bank, relic, and linked-run metadata. The callable
`submitGauntletProtocolScore` accepts one to three consecutive run ids (more is
refused before any read). The legs must form one chain
(`gauntletProtocolChainProblem` in `src/game/gauntletProtocol.ts`): the week's
route maps and difficulties in order, leg 1 starting from the leg 1 bank, each
later leg from the bank its previous leg left, relics carried forward and each
new one taken from that leg's draft offer, links in both directions, earlier
legs victories, and a run shorter than three legs ending in an overrun. The
chain is checked on the recorded summaries, every leg is re-simulated, and it
is checked again on the re-simulated ones. The client keeps each finished leg
until its replay uploads and sends any that failed again before the final
post; a leg 1 or 2 victory posts nothing.

Deploy rules before release:

```bash
firebase deploy --only firestore:rules
```

## Retention / TTL policies

Raw streams carry an `expiresAt` **Timestamp** field (Firestore TTL ignores
plain-number fields like `ts`):

| Data | Field | Retention |
| --- | --- | --- |
| `runCheckpoints/{runId}/chunks` | `expiresAt` | 30 days (live diagnostics) |
| `telemetry/{id}` | `expiresAt` | 180 days (compact outcome rows) |
| `rateLimits/{key}` | `expiresAt` | 24 hours (server-written) |
| `deletedPlayers/{uid}` | `expiresAt` | 2 hours after the deletion finishes (server-written deletion marker) |

Public replays (`runs` + chunks) are NOT expired, because they back leaderboard
verification and WATCH links. TTL policies are configured once per
collection group (the `chunks` policy only affects docs that carry the
field, so public replay chunks are untouched):

```bash
gcloud firestore fields ttls update expiresAt --collection-group=chunks --enable-ttl
gcloud firestore fields ttls update expiresAt --collection-group=telemetry --enable-ttl
gcloud firestore fields ttls update expiresAt --collection-group=rateLimits --enable-ttl
gcloud firestore fields ttls update expiresAt --collection-group=deletedPlayers --enable-ttl
```

These policies are field overrides the indexes file does not list, so
`firebase deploy --only firestore:indexes` offers to delete them: answer no,
and never pass `--force` to that deploy.

## Client localStorage keys

Keys that store player state, consent, score retry state, or private reply
receipts must be included in `/privacy` local export/delete controls.

| Key | Module | Contents |
| --- | --- | --- |
| `nvd-progress-v1` | `storage.ts` | Progression, settings, blueprints, QoL preferences, session days |
| `nvd-meta-v2` | `meta.ts` | Rank XP, Salvage, quests, streak, cosmetics |
| `nvd-consent-v1` | `consent.ts` | Age band, analytics consent, GPC |
| `nvd-replay-tokens-v1` | `leaderboard.ts` | Private replay tokens for score submit/retry |
| `nvd-feedback-receipts-v2` | `FeedbackWidget.tsx` | Private feedback reply receipts and local submitted-message quotes |
| `nvd-server-uid-v1` | `anonAuth.ts` | Anonymous player identity |
| `nvd-feedback-ids-v1` | `PrivacyView.tsx` | Submitted feedback ids |
| `nvd-feedback-read-v1` | `PrivacyView.tsx` | Read-state for replies |
| `nvd-feedback-dismissed-v1` | `PrivacyView.tsx` | Dismissed replies |

This table must stay equal to `LOCAL_KEYS` in src/PrivacyView.tsx.

Demo mode (`?demo=1`) skips meta and progression writes.

## Game content inventory

| Category | Count | Notes |
| --- | ---: | --- |
| Sectors (maps) | 16 | Orbital Relay, The Carousel, Twin Reactor, Splice Junction, Mobius Drift, Mirror Array, Hyperlane Junction, Blackout Reach, The Throat, Foundry Floor, Umbral Reach, Cinder Causeway, Crossfeed Gate, Needleglass Run, Bastion Lattice, Eventide Crown. Only the first twelve are on the server map allowlist, so the last four cannot upload a replay or post a score. |
| Protocols (difficulties) | 4 | Recruit through Extinction |
| Towers | 21 | 2 upgrade tracks each; kill-gated unlock ladder |
| Commander abilities | 7 | Q/W/E/R/T/Y/U; Recalibrate clears current adaptation and weakens live Mirror Hulls |
| Enemy archetypes | 19 | Armored, cloaked, boss, heal, nested hull, adaptive Mirror Hull, etc. |

## AI Help proxy (Cloudflare Worker)

The Worker holds the OpenRouter API key and enforces:

- 5 turns per conversation
- 5 conversations per signed visitor cookie

Frontend sends compact gameplay context (`aiContext.ts`), not raw local history.

Setup documented in [docs/runbooks/firebase-operations.md](./runbooks/firebase-operations.md), section 'Cloudflare Worker setup'.

## Generated assets

See [asset_provenance.md](./asset_provenance.md). Source code is MIT; `public/art/` and `public/audio/` are reserved project assets.

## Balance report artifact

`public/balance-report.json` is committed demo/admin data from `npm run balance`, not live telemetry.
