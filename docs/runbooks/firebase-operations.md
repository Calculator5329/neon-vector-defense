# Firebase Operations Runbook

Operator reference for the Firebase security model, admin console, AI-help
proxy, App Check rollout, and deployment. Moved out of the README (2026-07-05);
see also [deploy.md](deploy.md) and [app-check-rollout.md](app-check-rollout.md).

## Security model (Firebase notes)

The app uses a Firebase web API key in client source. Firebase web keys are
public identifiers, not server secrets, so the protection layer is
`firestore.rules`.

The intended rules model is:

- Every player write requires Firebase **Anonymous Auth**: enable the Anonymous
  sign-in provider (Authentication -> Sign-in method -> Anonymous) before
  deploying, or all score/replay/telemetry writes will fail. Sign-in happens
  lazily right before the first server write; `firebase/auth` stays out of the
  first-paint bundle.
- Leaderboards are public read; writes go through the `submitScore` and
  `submitDailyScore` Cloud Functions (direct client writes are blocked). The
  functions require a matching public replay token, re-simulate the replay, and
  rank a row only when the re-simulation verifies it (other rows keep their
  values in `held`). Accepted entries carry server time.
- Feedback is append-only for anonymously authenticated visitors, and
  readable/repliable only by allowlisted Google admin accounts.
- Telemetry is append-only for anonymously authenticated visitors with
  admin-only reads.
- Updates/deletes are denied for normal clients.
- Privacy deletion goes through `deleteMyData`. The operator names any uid. A
  signed-in player sends no uid and erases their own: the server uses the
  verified auth uid, never a payload uid, because uids appear in public
  leaderboard rows. Each player can call it at most 8 times a minute. It
  removes every uid-keyed doc (replay streams, board rows and global-top
  entries included) and then the anonymous Auth account. A Google-linked
  account is never deleted.
- The unlinked owner console uses Firebase Auth with Google sign-in plus the
  same admin email allowlist in `firestore.rules` and
  `src/game/firebaseClient.ts`. Keep both allowlists synchronized.
- AI help uses the Cloudflare Worker proxy in `worker/` so Firebase can remain
  on Spark.

Before making a new public release, deploy the matching rules:

```bash
firebase deploy --only firestore:rules
```

## Admin Console

The owner console is an unlinked route:

```txt
/admin
```

It uses Firebase Auth with Google sign-in and the Firestore admin allowlist.
Players do not need visible accounts; leaderboard, feedback, and telemetry
writes use anonymous Firebase Auth behind the scenes. Admin replies are saved
onto feedback records for triage and can be shown only to the browser that
submitted the original feedback.

Before using it in production:

- Enable **Authentication -> Sign-in method -> Google** in the Firebase console.
- Confirm the deployed domain is authorized for Firebase Auth.
- Confirm the admin email allowlist in `firestore.rules` and
  `src/game/firebaseClient.ts`.
- Deploy updated rules:

```bash
firebase deploy --only firestore:rules
```

## AI Help Setup

Firebase Spark cannot run server code, so it cannot safely store the OpenRouter
key by itself. Keep Firebase on Spark for Hosting/Auth/Firestore, and run the AI
proxy somewhere that supports secrets. A Cloudflare Worker template is included
in `worker/`.

The frontend reads the AI endpoint from:

```bash
VITE_AI_HELP_URL=https://your-worker-name.your-subdomain.workers.dev
```

Do not put the OpenRouter key in `VITE_*` variables; Vite exposes those to the
browser.

Cloudflare Worker setup:

```bash
cd worker
cp wrangler.toml.example wrangler.toml
npm install
npm run secret:key
npm run secret:cookie
npm run deploy
```

If you prefer not to install dependencies in `worker/`, you can also run the
same commands with `npx wrangler@latest ...`.

Then build the game with the Worker URL:

```bash
export VITE_AI_HELP_URL="https://your-worker-name.your-subdomain.workers.dev"
npm run build
firebase deploy --only hosting,firestore:rules,functions
```

The Worker template enforces:

- 5 turns per conversation
- 5 conversations per signed visitor cookie

The AI widget is hidden when `VITE_AI_HELP_URL` is missing. No request is sent
until the player submits a question, and the client sends a compact gameplay
context rather than raw local history.

Because this Spark-friendly path does not use a persistent server database,
anonymous limits can still be reset by deleting cookies. Add Worker KV/D1,
Turnstile, or another persistent edge store later if stronger abuse control is
needed.

## App Check Setup

The browser initializes Firebase App Check only when this build-time value is
present:

```bash
VITE_FIREBASE_APPCHECK_SITE_KEY=your-recaptcha-enterprise-site-key
```

For local Vite dev only, you may also set:

```bash
VITE_FIREBASE_APPCHECK_DEBUG_TOKEN=your-debug-token
```

Rollout is staged: first deploy the client token plumbing, confirm score,
replay, feedback, telemetry, and admin flows, then set the Functions runtime
environment variable `ENFORCE_APP_CHECK=true` and enable Firestore App Check
enforcement in the Firebase console. Full checklist:
[app-check-rollout.md](app-check-rollout.md).

## Deployment

Local Firestore rules tests and Firebase deploy work require:

- Node.js 22+
- Java 21+ on `PATH` for the Firebase emulator
- Firebase project set to `neon-vector-defense-7`

Run the preflight before a release or rules-test session:

```bash
npm run check:deploy-env
```

```bash
npm run build
firebase deploy --only hosting,firestore:rules,functions
```

Configured Firebase project: `neon-vector-defense-7`

### Release order: rules, functions and hosting ship together

The server re-simulates every score with the engine and balance it was built
with, and holds any run recorded by a different engine or balance (held runs
stay hidden from the boards). Portal players run whatever zip the portal serves,
which can lag the hosted site by days of review. So:

1. Rules, Functions and Hosting go out together, from one commit, with one
   `npm run build` (and `npm run build:crazygames`, `npm run build:poki` for
   the portal zips from that same commit).
2. A later engine or balance change (combat math, waves, maps, tower or enemy
   stats, the action codec, or a `config/balance` edit) must not reach the
   server until both portals serve zips built from the same version. Until
   then, upload the new zips, wait for each portal to publish them, and only
   then deploy the Functions and balance change. Deployed earlier, every run
   from an older portal zip is held and never posts.

### Portal server fixes (2026-12-15): what to deploy, in order

1. **Rules** (`firebase deploy --only firestore:rules`). Daily Challenge and
   sector 13-16 replays upload again. A run's balance snapshot must now equal
   the live `config/balance`, so a player who was mid-run when the balance doc
   changed loses that replay upload. Such a run could never verify anyway.
   Safe alone: the current Functions read nothing the new rules stop
   accepting.
2. **Functions** (`firebase deploy --only functions`). The score callables
   accept the four new maps, and they re-simulate every submission before
   answering: only verified scores rank on boards or in
   `aggregates/globalTop`. Deployed without the rules, sector 13-16 and Daily
   runs still fail at upload, and everything else works. Rows already
   published before this deploy keep ranking until they are re-verified: run
   the admin `verifyRun` on suspect rows. A divergent or unverifiable verdict
   pulls them from every board and the global top.
   This deploy also changes the runtime of every callable that re-simulates
   (`submitScore`, `submitDailyScore`, `submitWeeklyScore`,
   `submitGauntletScore`, `submitGauntletProtocolScore`, `verifyRun`): 512 MiB,
   a 300 s timeout and concurrency 1, with a 240 s re-simulation cap (60 s per
   Gauntlet Protocol leg). A freeplay run to wave 100 took 82 to 94 s to
   re-simulate locally (`docs/store/cost.md`); under the old 60 s default and
   30 s cap it was held. Check after deploy: `gcloud run services describe
   submitscore --region us-central1 --format='value(spec.template.spec.containerConcurrency,spec.template.spec.timeoutSeconds,spec.template.spec.containers[0].resources.limits.memory)'`
   prints `1 300 512Mi`.
3. **After the Functions deploy**, run the admin `verifyRun` over every board
   row published before it, so rows that never verified stop ranking. A row
   that comes back `verified` keeps ranking; any other verdict holds it.
   The same deploy makes `deleteMyData` self-service for signed-in players and
   has it delete the anonymous Auth account. That needs the Functions runtime
   service account to hold Firebase Authentication Admin (the default compute
   account's Editor role includes it). Without that role, the data phases
   still complete, and the call reports the error under `authAccount`.
   No client calls the self-service path yet.

Undo either step by redeploying the previous commit's file with the same
command.

### Launch release: indexes, then rules, then functions, then hosting

This release adds the `runOwners` record the client writes with every replay,
the `deletedPlayers` marker `deleteMyData` leaves, a collection-group index the
Functions need, and a TTL policy. Each step must finish before the next starts.

1. **Indexes** (`firebase deploy --only firestore:indexes`). Adds the
   collection-group `runId` override on `scores` (re-verification and every
   score submit look up a run's rows by it), keeps the collection-scope
   indexes on the overridden fields, and adds the composite
   `scores (freeplay, verify, ts desc)` that `crownWeeklyGauntlet` queries.
   The deploy lists the TTL policies as field overrides missing from the file
   and asks whether to delete them: answer **no**, and never pass `--force`.
   Then wait until every index is built, before step 3:
   `gcloud firestore indexes composite list --format='table(name,state)'`
   shows `READY`, and
   `gcloud firestore indexes fields describe runId --collection-group=scores`
   shows each index `READY`. A Function deployed before then fails those
   queries.
   Then enable the marker's TTL policy:
   `gcloud firestore fields ttls update expiresAt --collection-group=deletedPlayers --enable-ttl`.
2. **Rules** (`firebase deploy --only firestore:rules`). Accepts the owner
   record (only in the batch that creates its run, bound to the uploader),
   accepts replay chunks only in that batch, refuses uploads from a uid with an
   unexpired deletion marker, and drops the operator field from the Champion
   doc and the Replay of the Day pin (`config/spotlight`); an admin dashboard
   opened before the release cannot pin until it is reloaded. Must be live before step 4: the new client writes the owner record in
   its upload batch, and the old rules refuse it, which fails the whole upload.
   Clients already open keep uploading as before (they write no owner record).
3. **Functions** (`npm --prefix functions run build`, then
   `firebase deploy --only functions`). The score callables rate-limit first,
   check the owner record, judge board eligibility from the re-simulated
   summary, check starting credits and cores, the Champion seed and the weekly
   override, judge a Protocol run as one chain, and write the server's own
   modifier line. `deleteMyData` leaves the marker, deletes by owner record,
   and reports anything left as not complete. `crownWeeklyGauntlet` writes no
   operator field. Must be live before step 4, because the new client's
   freeplay banks keep the bank multiplier out of the run, which the old
   Functions engine re-simulates differently.
4. **Hosting** (`npm run build`, then `firebase deploy --only hosting`), and the
   portal zips `npm run build:crazygames` and `npm run build:poki` from the
   same commit.

After step 3, run the admin `verifyRun` over board rows published before it,
so a row its run may not rank on stops ranking. If `config/weeklyGauntlet`
exists and has the old operator field, it keeps it until the next crown;
crowning again, or deleting that field in the console, removes it. Likewise, if
`config/spotlight` exists and has the old operator field, pinning again or
clearing the pin removes it.

**A tab opened before the release** keeps working: its uploads carry no owner
record, and the token alone ties those to the player. Its freeplay banks
re-simulate to a different end multiplier, so they are held as
`outdated-client` and the player is told to reload; its campaign, daily,
weekly and Protocol posts verify as before.

**Undo**, in reverse order, each from the previous commit: hosting (and the
portal zips), then functions, then rules. Undoing rules while the new hosting
is live fails every upload. Leave the indexes and the TTL policy; they cost
nothing to the old code. The old `deleteMyData` does not know `runOwners`
records, so after an undo they keep the uploader's uid until removed; delete
`runOwners` docs with the uid of any player erased while undone.

GitHub Actions also includes manual production deploy workflows for
`hosting-rules` and `functions`. Configure a protected `production` environment
and a `FIREBASE_SERVICE_ACCOUNT` secret containing the service account JSON
before using them.
