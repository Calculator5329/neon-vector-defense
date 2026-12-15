# Changelog

Running log of notable changes. Most recent first.

## 2026-12-15: an unfinished deletion stays closed, and other release check fixes

A player deletion that stopped partway only blocked new records for two hours,
so waiting before the retry could let more in. The privacy page could also say
it was done when the browser could not tell whether a player was signed in.

- The block lasts until a deletion has finished, plus two hours. The weekly
  crown passes over a player who is being erased.
- When the browser cannot check for a saved player, the privacy page says so
  and offers the retry. Changing the age answer never removes a player who was
  already there, because their deletion still needs it.
- A delete always asks before it erases, also after a failed check, and shows a
  player ID it recovered so it can be copied. Asking twice at once no longer
  leaves the block in place after one of the two has finished.
- Relics can be taken only between freeplay waves, as the game offers them, and
  freeplay boards rank only the standard contract, the one the game offers.
- Challenge freeplay now says it cannot be posted, not that it stays on this
  device: a player who allows analytics still sends the run's statistics.
- A replay is uploaded only once the server holds it, and an upload that throws
  is tried again like any other failed one.
- The closed FREEPLAY button moves up with the panel, clear of LAUNCH WAVE.

## 2026-12-15: LAUNCH WAVE no longer covers the abilities

Between 981 and about 1600 px wide, which includes common portal frames and
laptops, the LAUNCH WAVE button sat on top of up to five of the seven ability
buttons. On a 390 px phone the seventh ran off the screen edge.

- In that range the button, the guide chip and the freeplay panel sit one row
  higher. Phone ability buttons shrink to fit.
- The layout browser test now measures all three at seven window sizes.

## 2026-12-15: the game only offers posts that can land

A Daily, Weekly or Champion Gauntlet win continued into freeplay offered BANK
and SUBMIT, which the server always refuses; an ended challenge offered a
RETRY that could never work; and changing the age answer while sign-in was
under way could leave an anonymous account on the device that the privacy
page's delete did not find.

- Challenge freeplay says once that it stays on this device. The win still
  posts.
- A refusal that cannot change explains itself with no RETRY, and is announced
  even after CONTINUE FREEPLAY.
- Sign-in checks the age answer after every step and deletes an account made
  meanwhile. The delete also uses a saved session it had no cached ID for.
- A replay counts as uploaded only when the server holds it, not the browser's
  own queued copy.
- The debrief caps the freeplay multiplier at 100x, as the board does.
- RESTART PROTOCOL gives the new run its own leg uploads, and a callsign is
  fixed once its post is sent.
- An undone purchase no longer stops a tab from following other tabs, and an
  erase elsewhere is always followed.
- The admin run inspector lists what a re-verify did to each score row.

## 2026-12-15: one contract per freeplay run, and an erased player's rows stay off the boards

A replay could enter freeplay more than once, which the game never does and
which changed the score multiplier. A score row kept because a deletion could
not finish could be ranked again by a later re-verification, and a call made
during a deletion left a new rate counter naming the player.

- The server refuses a replay that enters freeplay twice. Real runs enter
  once, so stored runs verify as before.
- A row an unfinished deletion keeps is marked for good: no re-verification,
  new post or weekly crown can rank it, and the operator sees why. The global
  top drops the player at the start of the deletion.
- Calls made while a player is being deleted are refused without a counter.
- The launch runbook deploys `deleteMyData` by itself, after the other
  Functions, and says what an old open tab cannot post.

## 2026-12-15: posts stay with the run, wave and board they were pressed for

Starting the next wave while a freeplay bank was saving banked a mid-wave
snapshot; pressing CONTINUE FREEPLAY during a campaign upload posted the win
as freeplay and it was refused; RETRY SECTOR could post the previous game's
unsent bank; a Protocol RETRY after a loss broke the leg chain; and the
dossier's WATCH link named the run, not the replay just posted.

- Banks and debrief posts freeze everything they send at the press, an unsent
  bank belongs to its run, and the dossier is built from the posted replay.
- A lost Protocol leg ends that run and offers RESTART PROTOCOL: a new run at
  leg 1.
- RETRY after a lost acknowledgement finds the stored replay, and reuses the
  same token when storage is full.
- On the posting paths, every write checks the age and analytics answers again
  right before it goes out, and a sign-in that finishes after an under-13
  answer is dropped.
- The Operations wallet reads the save again before every change and follows
  other tabs, including an erase. A purchase the browser cannot store is
  undone with a one-line note.
- The admin re-verify waits as long as a score check does.
- A freeplay debrief shows the score the board will store, cash times the end
  multiplier, beside the credits, and a long callsign wraps instead of losing
  its number.

## 2026-12-15: a run has one mode, freeplay rows store what the game showed, and a deletion holds everything new

Some things the game does were not yet rules on the server: a run has one
mode, a freeplay bank is taken between waves, and a freeplay score is the cash
times the multiplier the freeplay panel shows (rows used the summary's
multiplier, which only a cleared risk or a defeated rival updates).
Re-verification kept a row's earlier modifier line and answered `verified`
when it had just held one of the run's rows. A deletion went on when its
marker could not be written, removed score rows that a replay left for review
still needed, and feedback, telemetry, analytics, checkpoints and replay
pointers could still be stored for the player while it ran.

- A run's setup and summary name at most one of daily, weekly, Champion
  Gauntlet and Gauntlet Protocol: re-simulation refuses any other run, and
  each challenge board refuses a summary that names another mode
  (`functions/src/scoreRules.ts` `runModes`).
- A freeplay bank ranks only when the re-simulation ends between waves after
  a completed freeplay wave, as `Game.canBankFreeplay` allows; any other bank
  is held and the player is told to reload. `reSimulate` now returns
  `freeplayBankable` and `freeplayScoreMultiplier` for a freeplay run.
- A freeplay row's cash (bank or overrun) is the re-simulated cash times the
  multiplier of the re-simulated end, in the row, the global top and the
  accepted values. The recorder, replay schema and engine version are
  unchanged.
- Re-verification rewrites a verified row's modifier line, and a freeplay
  row's cash, from the re-simulation, and removes a line where the run has
  none. `verifyRun`
  answers with every row's verdict and the worst of them as its own; the admin
  run inspector reads each row back after VERIFY.
- `deleteMyData` erases nothing when it cannot write the marker; when the row
  lookup fails or a replay is left for review, it keeps the score rows that
  still name a replay (`runErasure`, `functions/src/deleteHelpers.ts`). Every
  row leaves the rankings first, so a kept row is never still ranked.
  Feedback and entitlement grants check the marker in the transaction that
  writes them, and the rules refuse telemetry, analytics, checkpoints and
  replay pointers for a uid that has one.
- The operator reason doc names the boards of a run's rows (`boardPaths`),
  never a row ID, and carries the worst row's verdict and reason.
- The launch runbook's undo is the previous hosting build only, with a
  5-minute wait after the Functions deploy and a re-verification sweep that
  skips past Champion weeks.

## 2026-12-15: the replay viewer fits a phone

At 390 px wide the player's name sat under the share buttons, and Play and the
fastest speeds ran off the sides of the screen.

- Up to 640 px wide the share buttons take their own row and the controls wrap
  (`src/App.css`). The replay journey in `tests/e2e/qa-regression.spec.ts`
  checks that every button is on screen and the name is not covered.

## 2026-12-15: replays say when they play out differently, and public text shows only the game's own names

A replay that played out to a different result than the one recorded looked
like the real battle; an ad break saved a mute, so a page closed mid-break
stayed silent, and a break that ended after the player left still told the
portal that gameplay started; replay titles, board rows and the replay of the
day showed map, difficulty and callsign text as the uploader wrote it; the
public spotlight pin carried who pinned it; and a failed deletion said nothing
was erased when part of it may have been.

- When playback reaches the end of the recording, the viewer compares the
  engine's wave, kills, credits, cores and outcome with the recorded summary
  and, if any differ, shows "This playback does not match the recorded
  result." The freeplay score multiplier is not compared, since banked runs
  from older builds may differ only there (`src/game/reSimulate.ts`
  `playbackResultDiffers`).
- An ad break mutes and restores without writing the player's saved sound and
  music choice, and never calls `gameplayStart` once the run is left or the
  screen is gone.
- Map and difficulty names in the replay viewer, its share card and the replay
  of the day come from the game's lists by id (a pinned spotlight, which holds
  names only, keeps one only when it is the game's own); every build shows a
  callsign outside the generated vocabulary as the stand-in derived from the
  run ID.
- `config/spotlight` no longer stores who pinned it; the rules refuse a pin
  that carries that field.
- A failed deletion says not everything was erased and that trying again is
  safe. The reply fetch checks the age answer itself.
- A rules test shows the emulator applies the 20-call batch limit and counts
  a document once, so a run with 100 chunks stays within it.

## 2026-12-15: the server alone decides where a run ranks, and a deletion finishes or says it did not

Parts of a score post were still taken from what the client wrote, the posts
of one run shared one replay, and a deletion could report success with a
player's replays still stored.

- Every replay upload writes an ownership record, `runOwners/{runId}`, in the
  upload's own batch; it names the uploader and never changes. The score
  callables refuse a claim on a replay whose record names someone else, and
  `deleteMyData` deletes the replays whose record names the player.
- The board a run may rank on is judged from the server's re-simulation
  (`functions/src/scoreRules.ts`): a campaign board takes a win on its map and
  difficulty, a freeplay board a freeplay overrun or bank, the daily and
  weekly boards that challenge, the Champion board a win of the crowned run.
  Re-verification applies the same rule to every row of a run.
- The server also checks that a run started with the credits and cores live
  play gives it, that a Gauntlet Protocol run is one chain of legs on the
  week's route (banks, relics and links included), that a weekly run matches
  the live override, and that a Champion run is on the crowned map,
  difficulty and seed.
- Each post of a run is its own replay: the campaign result keeps the run ID
  and each freeplay bank adds `-2`, `-3`. A press freezes its replay, claim and
  token, and a retry resends exactly those. Banking no longer changes the run's
  score multiplier; a banked run from an older tab is held with the reload
  notice.
- A board row's modifier line is written by the server from the
  re-simulation; the client sends none.
- Gauntlet Protocol: a finished leg stays queued until its replay uploads and
  is sent again before the final post; a leg 1 or 2 win offers no post.
- Every score callable spends the rate limit before it reads anything, and a
  Protocol post naming more than three legs is refused up front.
- `deleteMyData` first leaves a two-hour `deletedPlayers/{uid}` marker: while
  it lasts, the rules refuse that uid's uploads and every server write that
  publishes a score checks it in the same transaction. A replay it cannot tie
  to the player is reported and the call returns not complete, so it can be
  run again.
- The public Champion doc names no operator. The Firestore sanitizer keeps
  timestamps and other SDK values as they are.
- `firestore.indexes.json` adds the collection-group `runId` index on
  `scores` and the Champion query's composite index.
  `docs/runbooks/firebase-operations.md` gives the release order (indexes
  built, then rules, functions, hosting) and the undo.

## 2026-12-15: short windows can scroll the whole menu

On a window wider than 980 px and under about 1000 px tall, the Operations
page was longer than the screen and could not scroll: the lower quests were
unreachable and the footer links were drawn over the ones above. Leaderboard
(and Deploy at 1024x576) lost its bottom edge the same way. Portal frames are
often that short.

- A menu tab keeps its height and the menu scrolls, so the footer always
  follows the content.
- Map theme buttons use the same chips as the signal palettes, in place of
  unstyled browser buttons.

## 2026-12-15: privacy choices reach every open tab, and cosmetics buy on the device

A second open tab kept the privacy answer it loaded with, so an under-13
answer, an analytics opt-out or a data erase made in one tab did not reach a
tab that was already open. The message inbox asked the server for admin
replies whatever the current answer. A map theme or palette with enough
Salvage showed an enabled Buy button whose purchase always failed, silently,
and opening the Operations tab could sign a returning player in again. The
privacy page's Download did not say that posted scores and replays are not in
the file.

- Every privacy decision re-reads the stored answer, in every tab, including
  one whose storage event has not arrived, and a key removed by an erase
  reads as unanswered. A setter changes only its own field of what is stored,
  and an under-13 answer is never lifted. Listeners hear changes made in
  other tabs, so the privacy page and the inbox update without a reload.
- The inbox asks for and shows admin replies only while the player is 13 or
  older, and clears them when that changes.
- Map themes and palettes are bought with the Salvage earned in this
  browser: one charge per cosmetic (a double click finds it owned), no
  sign-in, no network and no age question, in safe mode and offline. Themes
  the server granted earlier still show as owned, read with the session
  already on the device. The client purchase call and the old purchase stub
  are gone; the server function stays, unused.
- The privacy page says what Download holds and leaves out (posted scores,
  replays and other server records) and how to ask for those, in both
  builds, and no longer says that buying a theme asks the age question or
  signs in. `docs/store/data.md` matches.

## 2026-12-15: portal players start playing before any question, and names are generated

Portal builds asked for a birth month and year before the game could start,
and the portal's SDK saw no init or loading event until that was answered.
The leaderboard took any typed name. Five score callables could each scale
to 10 instances, and a full server read as "could not verify".

- Portal builds open on the menu. The age question comes the first time a
  player posts a score, banks a freeplay wave, finishes a Gauntlet Protocol
  leg or buys a map theme, and a 13+ answer continues the same post. An
  under-13 answer keeps the score on the device and is never asked again.
  Until an answer the game reads public boards and balance but never signs
  in, calls a function or writes to Firestore. Held Gauntlet legs post in
  order once answered. The hosted site's entry gate is unchanged.
- The portal SDK loads and initialises at boot; gameplay start and stop
  follow real play (start once the briefing is closed, stop on pause and when
  the run ends), and a hung SDK delays nothing.
- Callsigns are generated in every build: an adjective, a noun and a number,
  with a roll control, kept between runs. The score callables replace a name
  outside the vocabulary with one derived from the player ID. Portal builds
  show a generated stand-in for older typed names; stored rows are untouched.
- Each score callable is capped at 3 instances (`docs/store/cost.md`), and a
  busy server now shows a retryable "busy" notice.
- `portal-privacy.spec.ts` allows Firestore's `cleardot.gif` connectivity
  probe. The data-request contact is one constant for both builds, and
  `docs/runbooks/firebase-operations.md` records that rules, Functions and
  Hosting ship together.

## 2026-12-15: an honest run's own strike can no longer fail its replay

Two of the measured honest freeplay runs to wave 100 (Cinder Reach,
Hyperlane) re-simulated as `divergent`, which the verified-only gate treats
like a forged run. Live play aimed Orbital Strike, built towers, collected
pickups and fired bonus shots at the exact fractional position (a click is
divided by the canvas scale; the bot aims at a cluster's centre), while the
replay stores 0.1 px. A lockstep probe played each bot run on two engines,
one fed exact positions and one fed the stored ones. Cinder first differed
at tick 212,960 (wave 100): a strike centred at y = 386.333 caught 27 enemies
live and 26 at the stored 386.3. Hyperlane first differed at tick 107,104
(wave 84): y = 350.033, 53 enemies against 52. Fed exact positions on both
sides, the probe ran Cinder to its wave-100 death without a difference.

The engine now passes every positional input through one helper,
`quantizeReplayPos` in `replayCodec.ts` (the codec's own 0.1 px arithmetic),
before acting on it: `placeTower`, `placementBlockReason`, `castAbility`,
`collectPickup` and `shootBonusTarget`. A pickup collect now records the
click, not the pickup's own spot, so the replay picks the same pickup when
two lie within reach. Every other recorded action carries only integers or
enums the codec stores losslessly, and actions apply on the same tick live
and in the replay.

Measured (Node 22, the regenerated Functions bundle, uncapped): all 16 honest
runs recorded with the fix verify, including all seven deep freeplay runs
(Orbital Relay after Recruit, Apex and Extinction; Cinder, Eventide, Hyperlane,
Reactor). The 16 recordings made before the fix get exactly their old verdicts
(14 verified, Cinder and Hyperlane divergent), so stored replays re-play as
before; no engine or replay version bump. The balance gate report is
unchanged. A new unit test aims each positional action at a point the exact
hit test reaches but the stored value does not; it failed before the engine
change.
## 2026-12-14: a slow verify no longer reads as a failure, and Delete reaches the server

The score callables re-simulate a run before answering, which can take up to
about 240 seconds, and can answer "held". The client gave up after 8 seconds
(60 for Gauntlet Protocol, 70 inside the SDK) and showed RETRY on runs the
server went on to accept, and RETRY again on held runs, where a re-send gets
the same answer. The five score callables now wait 310 seconds. The submit
functions return the server's outcome (accepted, held with its detail,
rejected, or unreachable) instead of a boolean. The debrief and the freeplay
bank read VERIFYING… while they wait, then name why a run did not post
("Recorded on an older version. Reload to post your next run.", "Too long to
verify, held for review." or "Could not verify this run.") with no RETRY.
RETRY stays for a network failure or a rate limit. The player can leave the
debrief mid-verify without an error or a second submit.

The privacy page's Delete button only cleared the browser while the page said
posted scores stay up. For a signed-in player it now calls `deleteMyData`
first and clears the browser only once that succeeds; if it fails, the
sign-in stays and the player can try again or erase this browser only. It
restores the existing session and never signs a new player in.

Two privacy gaps closed with the recommended defaults, both reversible: the
live replay mirror now needs full consent, so an opted-out or GPC adult is
signed in only to post a score or buy a theme (posting still works with the
score-tier replay); and AI help is hidden in safe mode and before the age
question is answered. Daily, weekly and gauntlet boards that cannot load now
say so instead of showing "no records".

Measured with intercepted Firebase answers in a local browser
(`tests/e2e/score-verify.spec.ts`, `tests/e2e/hosted-consent.spec.ts`), with
the slow answer delayed 9.5 seconds rather than a real four-minute wait. Not
run against the Functions emulator (no Java on the lane machine).
The submit stubs in `tests/e2e/qa-regression.spec.ts` now return an accepted
outcome, and the `?demo=1` layout checks in `tests/e2e/ux-ui.spec.ts` seed an
adult age answer, since AI help stays hidden without one.

A freeplay bank verdict can now arrive after the next wave has started. The
bank button then stays with the current wave and the note names the banked one
("Wave 90 banked."), and the claim is read together with its replay, so
starting a wave during the upload cannot make the two disagree. These bank
edits have no test of their own.

## 2026-12-15: long honest runs verify, and a held run says why

Under the new verified-only gate, every freeplay run past about wave 85 was
hidden from the boards. Re-simulation had a 30-second cap inside the score
callables' 60-second default timeout, and an honest freeplay run to wave 100
took 82 to 94 seconds to re-simulate (measured on Node 22, i7-9700T, expert
bot with a large bank; table in [cost.md](store/cost.md)). Every 50 to 80-wave
win, Daily, Weekly, Gauntlet and Gauntlet Protocol run verified in 1 to 13
seconds. The cap is now 240 seconds (60 per Gauntlet Protocol leg), and the
re-simulating callables run with 512 MiB (the longest run peaked at 222 MB
against the 256 MiB default), a 300-second timeout and one request per
instance, since a re-simulation blocks its instance's only thread.

A held run used to answer only `replay-unverifiable`. The callable now adds
`held: true` and, for unverifiable runs, `detail`: `outdated-client` (recorded
under a balance, engine or map the server no longer has, or without the live
balance snapshot, as when the boot fetch of `config/balance` timed out),
`verify-timeout` or `replay-incomplete`. Divergent runs get no detail. The
emulator test for it uses a real run with no balance snapshot; it was not run
against the old code.

Not fixed here (engine files belong to another lane): 2 of 9 honest
freeplay runs to wave 100 (Cinder Reach, Hyperlane) re-simulated as
`divergent`, which the gate treats like a forged run. Every prefix of the
Cinder run through the start of wave 100 verified. The recorder stores tower
and ability positions at 0.1 px, while live play uses the exact float (the
bot's strike targets an enemy's position; a player's click divides by the
canvas scale), so an enemy at the edge of a strike's radius can die live and
survive the replay. Recording the same two runs with positions rounded to
0.1 px before the engine sees them, both verified, and the Cinder run's live
kills became exactly the re-simulation's 854,361. Roadmap item: live play
uses replay-resolution positions.

The four "accepts" callable tests submitted made-up replays the server cannot
re-play, so they failed under the gate. They now submit real runs recorded by
the expert bot (standard, today's Daily, this week's Weekly, a crowned
Gauntlet seed), and assert the run's own score instead of the literal 1200.

## 2026-12-15: players can erase their own server data

`deleteMyData` was admin-only, so a player could not remove their posted
scores and replays without emailing the operator. It also skipped
`replayStreams/{uid}` and its chunks, kept the player's entries in
`aggregates/globalTop` and the run's `runVerificationReasons` doc (which lists
row paths containing the uid), and never deleted the Firebase anonymous
account.

A signed-in player can now call `deleteMyData` with no uid to erase
everything keyed by their own verified uid. Naming another uid is refused, and
the call is rate-limited per player on a counter the delete does not clear.
Both paths now remove replay streams, global-top entries and verification
reason docs, then delete the anonymous Auth account. That step runs last and
only if every other phase succeeded, so a failed delete can be retried under
the same uid. A Google-linked account is never deleted. `firebase.json` now
starts the Auth emulator, so `npm run test:callables` checks the account
deletion. The new tests failed on the admin-only code with
`permission-denied`. No client button calls this yet.

## 2026-12-15: a forged score no longer reaches any leaderboard

A signed-in anonymous player could write a real replay with an inflated
`summary.cashEarned`, claim a score under that ceiling, and land on the map
board and `aggregates/globalTop`. `checkReplay` took the score from the
client-written summary. The re-simulation then ran unawaited after the
response, where Functions may stop it, and only annotated the row. Nothing
took a divergent run off any board. Reproduced in the emulator: a 5,000,000
claim on an honest Orbital replay with a forged summary came back
`accepted: true`.

The score callables now re-simulate before answering. Only a `verified` run
gets `cash`, `kills` and `wave` on its board row and a place in the global top.
Any other verdict writes the row with those fields moved into `held`, which
takes it out of every board query since they all order by one of them. The
claim comes back `accepted: false` with `replay-divergent` or
`replay-unverifiable`. An admin `verifyRun` applies the same gate to existing
rows: divergent or unverifiable pulls the run from its boards and the global
top, and verified restores a held row. A re-simulation costs about 77 to
229 ms of CPU per submit (`docs/store/cost.md`). Unverifiable runs stay hidden
too, because a forger can choose that verdict (bad action data with a valid
hash, a stale balance version). When a verdict publishes a whole freeplay run,
only each board's strongest checkpoint enters the global top. Before, query
order decided, so wave 80 could replace wave 100 (a unit test failed that
way).

## 2026-12-15: Daily Challenge and sector 13-16 replays pass the rules again

Every Daily Challenge replay upload was denied by `firestore.rules`, so no
Daily Challenge score could be submitted. The `runs` create rule validated
every nested field of the daily snapshot and the balance snapshot, and a
Daily run needed about 1,400 of Firestore's 1,000 evaluated expressions. A
plain campaign run already used about 910. Replay length was not the cause:
in the emulator a real 14-event Daily defeat failed, and a 100-chunk campaign
replay sent in the client's own batch passed. Runs on Crossfeed Gate,
Needleglass Run, Bastion Lattice and Eventide Crown were also rejected by both
server allowlists (the 2026-08-13 drift).

The rule now passes the doc once to `isValidPublicRunDoc` and uses
equivalent cheaper checks (`toSet()` key equality, allowlists without
redundant type checks). The balance snapshot must equal the live
`config/balance` document, which is stricter than before and matches what
the server already required. The daily snapshot is checked to the depth of
the weekly one: exact keys, nested maps, bounded title and rules, and an id
that must equal `summary.daily`. Its nested values were already compared
byte-for-byte by `authenticateSetupSnapshots` before any re-simulation. The
heaviest honest upload (a recorded Daily defeat on Eventide padded to every
size bound, with a fully populated balance snapshot) now evaluates about 930
expressions. The new rules test for it failed on master with the
expression-limit error. Both map allowlists list all 16 maps, and a test
checks them against `ALL_MAPS`.

## 2026-12-14: hosted consent pass

The hosted build installed its service worker and offline cache before a
visitor answered the age gate, and would have loaded Google's reCAPTCHA
Enterprise script there too had an App Check key been set. Opening the
Operations tab signed every 13+ visitor in to Firebase, and opening the
leaderboard wrote a random `w_` device id for every player, under-13
included. The age gate promised "no data collection" while every player's
IP address reaches Firebase once the game loads its settings. "Download my
data" left out the Firebase records in IndexedDB, and the delete path sent
players to the feedback widget without the player ID a removal needs and
left the cache, service worker and Firebase databases behind.

Now the service worker and App Check start only once the gate is answered.
Map theme grants load only for a player already signed in for a score or a
purchase. Analytics sampling hashes the random run ID, so no device id is
made and the 10% rate is unchanged. The age gate and privacy page say that
Firebase sees the IP address and what safe mode leaves out. The export holds
localStorage and every IndexedDB record, with sign-in tokens replaced, and
names what it cannot hold. Delete also removes the offline copy and the
Firebase databases, and the page shows the player ID to quote in a removal
request; the request channel is the `DATA_REQUEST_CONTACT` constant, unset,
so it names the feedback button for now. Measured on a local preview with
Firebase intercepted (no emulators); `hosted-consent.spec.ts` fails 14
assertions on dc183c3 and passes. A 13+ player is still signed in at the
first wave boundary by the live replay mirror, opted out or not; that and
AI help in safe mode wait on a decision (roadmap).

## 2026-12-14: portal bug-hunt fixes, part 2

A portal ad that never started, a hung SDK script, or a CrazyGames ad
request that rejected froze the run for 45 seconds (resume on Poki, the trip
to the menu on CrazyGames). An ad break now skips at once while the SDK is not
ready, gives an ad 5 seconds to report its start, keeps the 45-second limit
only for an ad that is playing, and fails a rejected request. The embed spec
measures the hand-back under 6 seconds for a stuck ad and 2 for a rejected one.

A Poki break that ended while a phone was in portrait left the waves running
behind the "rotate" notice and told Poki gameplay had started. The run now
stays paused until the phone is rotated back, and only then sends
`gameplayStart`.

With Firebase unreachable the leaderboard said "No global records yet" and
cached that: offline, Firestore answers a board query from its empty cache
instead of failing (258 of 258 reads in the embed). An empty cached answer is
now a failure, so both boards show their uplink-failed copy, uncached.

During a break the `m` key and the HUD sound button unmuted the game over the
ad, and a music-button click left the button showing music off while music
played. Audio toggles now wait for the break to end, and the music button
reads the sound module.

The privacy page's back button and the replay viewer's exit now keep the
portal's query. Portal SDK init and loading events still wait for the age
gate: the privacy spec forbids the SDK script request before it, so that
move waits on a decision (roadmap).

## 2026-12-14: portal bug-hunt fixes

On Poki the portal build's own content security policy blocked Poki's ad
stack (eight violations with the real SDK: doubleclick, the IMA loader,
prebid and geo lookups), so no ad could play. Both portal builds now ship
no meta CSP; the portal owns the frame and its policy. The real Poki and
CrazyGames SDKs, run locally, now report zero violations. The hosted build's
header CSP is unchanged.

A browser that blocks storage in a cross-site iframe left a blank frame:
the boot-time cleanup read `localStorage` outside a try and threw. It is now
guarded, and both flavors reach the age gate and menu with storage throwing.

Privacy and replay links pointed at the bare app directory and dropped the
portal's query, which is a 404 on a bucket host and loses the `game_id`,
`site_id` and other values the Poki loader reads. In portal builds those
links now keep `index.html` and the query and change only their own keys.
The privacy page's back button still needs a one-line caller change.

Music kept playing in a hidden tab. Hiding the page now pauses the score and
suspends the audio context, and returning restores only what was paused, so
a player's or an ad break's mute stays. The test overrides the page's
visibility; a real hidden tab was not measured.

## 2026-12-14: portal data pass

Portal builds still contacted Firebase and wrote a Firebase IndexedDB store,
a service worker and its cache before the age gate was answered. Opening the
Operations tab created an anonymous Firebase account for any player,
including one under 13, and a 13+ run streamed replay actions that score
verification never reads. The privacy screen's Delete left that Firebase
session and the cosmetics cache behind, so the same player ID returned.

Portal builds now compile out telemetry, run analytics, checkpoints, the live
replay mirror, device fields, App Check, the service worker and the admin
console. Nothing is sent or stored before the age gate. An under-13 player is
never signed in in any build, and map theme purchases are unavailable in safe
mode. Portal players are signed in only to post a score or buy a theme.
Delete now covers every `nvd-` key and signs the anonymous session out in
both builds. The portal privacy text matches the measured behaviour and shows
the player ID for removal requests. [The data statement](store/data.md)
records what each step sends and stores. `portal-privacy.spec.ts` failed on
c3714b9 and passes on both flavors.

## 2026-12-14: portal preparation

Portal players could reach the paid helper and feedback inbox while the
privacy notice was hidden. Both flavors now keep public scores and replays,
show a local privacy notice, and exclude support widgets, game analytics,
external promotions, developer exports and the owner route. Poki requests
commercial breaks on resume. CrazyGames retains game-over and menu breaks.
The [store kit](store/manifest.md) includes real game captures, covers and
silent previews. [Owner steps](store/owner-packet.md) include host QA,
network approvals and a cost model. Nothing was published.

The browser backlog described ten failures still reproducible on 5483ed3.
The existing September repair handles the alternate unlocked challenge in
demo, the normal weekly card in regular play, all 16 atlas nodes, unobstructed
mobile challenges and server-granted palettes. The current default suite
passed 90 cases with 37 existing exclusions. The portal suites each passed
three cases with the existing desktop-only lifecycle exclusion on mobile.

Runtime dependencies carried six npm audit findings. Firestore's Node gRPC
dependency, re2js and websocket-driver are updated. The Functions audit fell
from 14 to zero and the Worker tooling audit from five to zero. The patched
tar dependency requires Node 22, so tooling and workflows now use 22 or newer.
No combat math, replay schema or action encoding changed.

The full root audit fell from 57 to 27 moderate development findings. The
remaining glob and minimatch chains span Jest and Firebase CLI tooling.
Affected packages reported by npm are @jest/core, @jest/expect, @jest/globals,
@jest/reporters, @jest/transform, archiver, archiver-utils, babel-jest,
babel-plugin-istanbul, exegesis, firebase-tools, gaxios, gcp-metadata, glob,
googleapis-common, jest, jest-circus, jest-cli, jest-config,
jest-resolve-dependencies, jest-runner, jest-runtime, jest-snapshot,
minimatch, rimraf, test-exclude and zip-stream. Revisit with upstream
updates. A forced CLI downgrade or broad cross-major glob replacement needs
separate compatibility testing.

## 2026-11-07: mobile preview under a directory

Runtime art, audio, build checks, privacy and return links used root paths, so a
nested game export lost assets or navigated outside its mount. They now follow
the app directory. Manifest and service-worker caches stay inside that directory
and preserve other apps' caches. Existing touch controls, rules and art remain.

Independent review approved the static mobile preview. Optional AI coach stays off;
live Firebase remains unverified. Mobile gameplay/worker probes and 154 engine tests
passed in the lane; hosted integration checks are retained by the hub coordinator.
Two broad-suite screenshot failures reproduce on the untouched baseline. No public
hosting deploy or backend change is included.

## 2026-10-06: agents can find and drive every control by a stable name

- An agent working on Lantern 7 had 55 flat test ids (`launch-wave`,
  `game-canvas`) and no map of the rest, so it read TSX to find a button and
  wrote fresh Playwright code to check a flow. Every control now carries an
  `area.component.element` id (`game.hud.launch-wave`, `game.board.canvas`):
  256 ids and 43 patterns in `testid-registry.json`, 252 of 252 interactive
  controls named. All 55 old ids were renamed; `agent-handles.json`
  `identityRenames` maps each one, and the e2e specs that used them were moved
  onto the new names. The Vite dev server keeps the registry current and
  serves the agent-handles drive API. The plugin is an optional import: a copy
  of the repo whose `node_modules` has every package except `agent-handles`
  passed `npm run build` and served `/` from the dev server with the plugin
  skipped. A checkout that is present but missing a file now stops the dev
  server with the missing path instead of silently dropping the plugin.
- Four journeys stored as data in `journeys/manifest.json` and compiled to
  `tests/e2e/journeys.generated.spec.ts`: the first-visit age gate, picking
  The Carousel and starting then aborting a run, a tour of Operations,
  the daily leaderboard, How to Play, the Bestiary and Settings, and two deep
  links (a dead `?run=` replay link and `/privacy`). `npm test` runs them on
  both Playwright projects. On `chromium-mobile` (Pixel 5 portrait) the
  start-and-abort journey is excluded in `playwright.config.ts`: portrait
  phones auto-pause a run behind the rotate notice, so its pause click
  resumes the run there, and it had only been passing by reading the pause
  button before the HUD re-rendered. The journey spec passed 7 of 7 (4
  desktop, 3 mobile) on two runs. The Bestiary step now checks the empty
  Discovered view and then the Capital-class cards, and the tour ends by
  opening Operations, which an open Settings overlay blocks. Each check
  failed on a build with that filter or the Done button deliberately broken.
  The dead-link journey reads production Firestore (`runs/r_handlesreview01`
  in neon-vector-defense-7, read only), and the app allows that read 8 s, so
  the step waits up to 15 s.
- `npx agent-handles adopt verify` now runs the journey spec on both projects
  and reported `adoption verified`: the build emitted a registry identical to
  the source scan, both repeat runs passed 7 of 7, 122 controls were observed
  with 0 unidentified, and the page/state reviews of the menu, age gate,
  privacy page and dead replay link were clean. The owner console (104 ids,
  21 patterns) has no journey; it sits behind Google sign-in.
- `.agent-handles/adoption-state.json` is now tracked. It holds the sealed
  ratchet, and while it was gitignored a fresh clone accepted a raised floor:
  raising `src/Bestiary.tsx` from 0 to 5 printed "coverage improved" and
  exit 0. With it tracked, the same edit fails with "sealed ratchet
  integrity failure" (both measured on fresh clones of the branch).

## 2026-09-26: headless Chromium renders on the GPU

- Playwright e2e and `perf:browser` rendered on the CPU through SwiftShader. `playwright.config.ts` and `scripts/browserPerf.mjs` now pass ANGLE on EGL flags, so WebGL reports the RTX 5070 Ti; `SOFT_GL=1`, or no render node (Windows, macOS, CI), keeps Playwright's default. The screenshot-comparison test `menu-recommended-pill` passes 2/2 on both paths.

## 2026-09-25: mismatched replays show hulls dying where they really died

Any run recorded before an engine or balance bump falls back to the cosmetic
reconstruction, and since v3 dropped the public death ledgers that fallback
only had planned spawns: hulls streamed down the lane and nothing ever died.
Runs now record a compact kill/leak timeline in `final.timeline` (`t1` codec,
`src/game/runTimeline.ts`): tick delta, enemy kind, lane distance to 4 px, and
the killing tower uid or cores lost, packed as base-32 varints in the r3
alphabet. The reconstruction binds each record to the oldest unended planned
hull of that kind that could have reached the spot (or synthesizes one) and
ends it at the exact recorded tick and spot, and the viewer draws a short beam
from the recorded tower. Matching by nearest predicted position was tried
first and stranded slowed hulls on the lane (44 of 53 unended hulls on the
test run had finished their traversal); oldest-reachable leaves 7, all
phantoms the real run still had alive at gameover. It lives
under `final`, so the Firestore rules and the deploy need no change. It is
display data only: not hashed, not verified, and frame-accurate replays never
build it. Runs without it load on the old stream. Measured on a forced
60-wave Veteran run (lives raised so it finishes): 51,742 records, 363,427
chars (7.0 per record), run doc 370 KB against 6.8 KB without it; a real
wave-15 gameover adds 3.2 KB. A 480k-char cap marks the timeline truncated
before a freeplay marathon can approach the 1 MB doc limit, and the cosmetic
banner then says which wave the kill record ends at. Enemy ids from the doc
go through `enemyDef` (own keys only), so a crafted id like `constructor`
cannot reach the renderer. The engine now
passes the killing tower through `trueDamage` (rail execute), which only
attributes the kill. New `tests/unit/run-timeline.test.ts` shows recording
does not change the run (summary, action hash, final tick, credits and the
per-tower damage ledgers all match with the recorder silenced).

## 2026-09-25: close the replay determinism and Watchfire test items

The roadmap still listed replay re-sim divergence and the Watchfire test
failure as open, three weeks after 7b0655c fixed both. Re-measured on this
tree: engine suite 144/144. Each cause was confirmed by reverting only its fix
in a scratch copy. Restoring the float-seconds comparison in `advanceToTick`
makes the deep-freeplay run divergent again. `game.time` accumulates `1/60`
per tick and drifts below the exact tick at about 38% of boundaries, and the
old check had zero tolerance, so re-sim stepped one tick past recorded
actions. The Recalibrate failure was never a divergence: without its
1,000,000-life fixture the bot dies before wave 28 and never casts. The
Watchfire test failed on credits (900 starting, 2,125 cost), not because of
headless node. No code change; the seed-337 drift item closes with the same
evidence.

## 2026-09-25: lockfile audit fix for nanoid (CI High Severity Audit)

With the functions build green, CI reached the High Severity Audit step and
stopped on nanoid 3.3.16 (transitive via vite, postcss). `npm audit fix
--package-lock-only` moved it to 3.3.19 and cleared the seven moderate
advisories in the same pass (body-parser, csv-parse, protobufjs, qs,
stream-json, express). Lockfile only; no package.json change.

## 2026-09-25: CI verify job on Node 22 so the functions build sees Firestore types

CI had been red since the 2026-09-19 dependency bumps. The Security Tests step
failed inside `npm --prefix functions run build` with implicit-any errors on
every Firestore callback. The rules suites themselves passed. Cause: the
verify job installed functions/ under Node 20, firebase-admin 14 lists
`@google-cloud/firestore` as an optional dependency with a higher Node floor,
npm ci skipped it without failing, and with `skipLibCheck` the Firestore types
degraded to `any`. Reproduced locally by running the lockfile install under
Node 20 (118 packages, no @google-cloud) against Node 24 (201 packages).

The verify job now uses Node 22, matching `functions/package.json` and the
worker job. A guardrail test in `tests/jest/ci-config.test.cjs` reads the
functions engine and fails if the verify job's Node ever drops below it.

## 2026-09-24: README lead, hero capture, internal notes out of the public tree

The README now opens with a real-speed gameplay capture (`docs/hero.gif`,
`docs/hero.mp4`) and a paragraph on server-side replay verification that
matches the code: the score row is written after the token, manifest and
summary checks, then re-simulated and stamped. Only Gauntlet Protocol legs are
re-simulated before the write. Added an architecture diagram and a "How it was
built" section.

Plans, the archive and AI-session handoff notes moved from `docs/` to a
gitignored top-level `internal/`. The files stay on disk; links to them from
this changelog and the roadmap now resolve only locally.

## 2026-09-19: Signal Skins and the build-phase wave preview removed

Ethan asked for both features out: "remove salvage signal feature from NVD in
its entirety, it is glitchy. as well as the next wave stuff."

Signal Skins are gone at scope option 1: the picker, its Operations Board
section, the cosmetic set catalog, the equipped-skin accessor, the render
paths that repainted towers, projectiles, trails and impact particles, and the
three signal-skin prices in the server cosmetic catalog. The Salvage wallet,
daily challenge, free-play unlocks, signal palettes, map themes, and the
entitlement plumbing for other cosmetics all stay. A save written before today
loads normally: the stored signal-skin slot and any purchased signal-skin ids
are dropped on read.

The build-phase wave preview is gone with its engine `previewWave` accessor,
wave summary helper, view and hover telemetry hooks, admin metric rows, and
panel styles. Its two analytics counters are tombstoned rather than deleted,
kept as deprecated optional fields with schema defaults so analytics documents
written earlier still normalize. Replay determinism is unchanged: the action
stream, score path, and verifier were not touched, and the replay end-to-end
suite still proves verified, divergent, and bounded on all three seeds.

## 2026-09-19: Site sweep majors

Replay links play. A `?run=` link resolved the run and then sat still: every
live run doc is schema v3 and carries no snapshots, so the cosmetic
reconstruction fell back to a single synthetic run-end keyframe and returned
it at every scrub position, opening on the final wave with the final totals.
Keyframes are now derived from the recorded action stream, the totals a v3
document does not record read as unknown instead of the run-end numbers, and
a run whose scrub domain is hours of game seconds opens at a speed that makes
the playhead visibly move.

Leaderboard credits and WATCH are reachable on a portrait phone. The
five-button mode row did not wrap, so it set the menu column's min-content
width at 518px inside a 390px viewport, and `.menu-root` clips overflow-x.
The right-hand cells of every board row were cut off with no way to scroll to
them. Measured scrollWidth is now 390 with nothing past the right edge.

Portrait HUD pills no longer cover the ABORT control. The pills kept their
desktop min-widths inside 58px grid tracks, so the CORES pill covered 1,051
square px of ABORT and 6 of 15 probe points inside ABORT hit something else.
The mobile topbar now uses 14 narrow tracks, which fit a row of seven
controls or a row of readouts without spilling.

## 2026-09-04: Remove cleanup scaffolding

Removed two investigation-only screenshots and review prose duplicated by
regression checks. Assertions remain; originals and rationale are archived.

## 2026-09-04: Anti-slop cleanup and verification repairs

Removed three unused protocol-drill aliases and two duplicated CI assertions;
retained the actual leaderboard implementations, dedicated balance assertions,
and original bytes under `docs/archive/anti-slop-20260904/`.

Fixed replay verification and playback advancing an extra tick when comparing
floating-point seconds. Both now compare the integer ticks already recorded in
the action stream. The original freeplay seed 337 ended at 73,265 live kills
versus 73,255 replay kills; the repaired deep-run test verifies exact kills,
credits, and final tick in client playback as well as server verification.
Combat math, actions, codec, and replay version remain unchanged. Repaired useful
fixtures to fund Watchfire, record enough starting lives for Recalibrate, and
check the actual 16-map roster without weakening their behavioral assertions.

The weekly beacon now selects and focuses the actual dock occupant, including
unlocked YAKKOB. The dwarf unlock sits in normal rail flow without covering dock
controls and remains available in narrow portrait mode. Scrollable menu layouts
retain their content height; narrow protocol cards stack names and descriptions
instead of splitting names mid-word. The recommendation screenshot now captures
the Recruit card and retains geometric assertions at real screen sizes; older
clipped full-dock images are archived. These preserve the review rules recorded
in `docs/intent.md`.

Palette purchases now await the shared server entitlement transaction before
equipping or announcing success. Rejected grants preserve ownership. Demo
entitlement loading and purchase attempts stop before authentication using the
canonical demo predicate; the recruiter journey explicitly checks both paths
and retains its no-write assertion. The shared predicate's optional Vite env
access also supports existing Node verification. Browser module fixtures match
URL pathnames so Vite timestamp parameters cannot bypass mocked callables;
weekly fixtures explicitly exercise the locked state, while demo assertions keep
the intended unlocked YAKKOB state.

Verification: engine 139/139; headless replay three seeds, each proving honest
verification, tamper rejection, and bounded execution; meta isolation checks;
security 82/82 with no skips; focused layout/unlock 4/4; final full browser
81 passed with 27 platform/preview skips; final application build passed.
Durable logs and reviewed
portrait/landscape images are indexed in `docs/archive/anti-slop-20260904/README.md`.

Stream check: earlier replay incidents already concern timestamp drift. The
recorded integer tick is the authority; converting it to a float comparison
introduced a second timing interpretation. Both replay consumers now carry that
integer boundary through directly, without another tolerance or side channel.

## 2026-08-13 - Recorded: the Sectors 13-16 server allowlist never deployed

No code changed. Owner ruling `q-deploy-drift=record_and_stage`
(doc-truth-packet-20260812).

Measured today: `src/game/maps.ts` ships 16 maps; `firestore.rules:106` and
`functions/src/index.ts:63-64` each allowlist 12. Missing on the server: `crossfeed`,
`needleglass`, `bastion`, `eventide`. The roadmap has ticked this map pack as done
since 2026-07-11 with no note that the server half never went out, so a score posted
on any of those four maps is rejected by the live rules.

The roadmap entry now says so, and a new open item tracks the server half. The exact
allowlist edits, the pre-deploy check, the deploy command and its undo are staged in
`~/projects/planning/owner-actions/deploy-drift-20260813.md`. Deploying is Ethan-only.

## 2026-08-06 - Target-practice interstitial retired

- Removed the 15-second target-practice offer and drill from every live
  between-wave build phase. New runs no longer record implicit bonus-round
  skip actions when launching the next wave.
- Kept the deterministic bonus-round engine path behind a replay-only
  compatibility switch so historical Battle Plans containing target-practice
  actions continue to re-simulate.
- Added regression coverage for both halves: live games never offer the drill,
  while historical replay games can still execute it.

## 2026-07-26 - Canonical agent guide repaired

- Replaced the malformed centralization-era `CLAUDE.md` scaffold with a
  repository-specific mission and verification matrix.
- Preserved the superseded scaffold verbatim under
  `docs/archive/2026-07-26/`.
- Consolidated the durable replay-schema, generated-artifact, security,
  deployment, and owner-only boundaries into the canonical guide.
- Kept ignored local handoff notes and agent-worktree metadata untouched.

## 2026-07-20 - Fix THE YAKKOB debrief attempting a global leaderboard submit

Owner report: a YAKKOB run's debrief showed "GLOBAL LEADERBOARD, FOUNDRY FLOOR /
VETERAN" and its replay/score submit failed with `FirebaseError: Missing or
insufficient permissions`.

- **Root cause.** THE YAKKOB is a local-ranked special edition (`yakkob.ts`), but
  `game.isDailyChallenge` is just `dailyChallenge !== null` → true for a YAKKOB run,
  while its `dailyId` resolves to empty (special editions are excluded from the daily
  boards). So `SubmitScore` fell through to the **global** campaign board
  (`boardId(foundry, normal)`) and called `submitRunReplay` + `submitScore`, which
  Firestore rules reject for the modified run.
- **Fix (`GameScreen.tsx`).** `SubmitScore` now short-circuits for `isYakkob(...)` runs
  to a "THE YAKKOB · LOCAL RANKING" panel (best wave / this run / kills) that sends
  nothing off-device, no `submitRunReplay`, no `submitScore`. The wave is already
  banked locally via `meta.creditRun({ yakkob })`, so the panel just surfaces it.

Owner feedback pass on the challenges dock and THE YAKKOB special edition.

- **Removed Protocol Drills from the challenges dock.** They padded the stack and
  forced a scrollbar; the dock now reads DAILY CHALLENGE → THE YAKKOB → CHAMPION
  GAUNTLET → GAUNTLET PROTOCOL. (Drill run-mode plumbing is untouched, this is a
  menu-surface removal.)
- **Unlock flow.** Clicking the digging dwarf now flips the dock to CHALLENGES,
  scrolls THE YAKKOB card (row 2, under DAILY) into view, focuses it, and fires a
  one-shot shimmer sweep as it lands. THE YAKKOB replaces the WEEKLY MUTATION slot
  and the separate dashed "SPECIAL BOX" card is gone, net card count stays flat, so
  no scrollbar at normal window heights. (`MainMenu.tsx`, `App.css`.)
- **Tap-to-deploy.** THE YAKKOB card carries a stronger attention beckon + a pulsing
  "▶ TAP TO DEPLOY" pill, and tapping it now launches the run immediately instead of
  only selecting the mode. (`MainMenu.tsx`, `App.css`.)
- **Squished towers on the battlefield, not just in the shop.** The Prism Array and
  Watchfire Beacon now render at 0.75× height on the field and in the placement-preview
  ghost, matching their squashed shop icons. Threaded a `squishY` param through
  `drawTowerBody`. (`render.ts`.)

## 2026-07-20 - Replays: marathon runs play for real + fix start-at-end / persistent VICTORY

Owner report: replays show towers firing but enemies never die, open at the end,
and stamp VICTORY. Root-caused to three separate issues.

- **Marathon/Extinction runs fell back to the hollow cosmetic path (primary cause
  of "enemies don't die").** The frame-accurate driver is correct: it reproduces
  exact kills, but a run is ~48s/wave, so a wave-80 run is ~3,845s and exceeded the
  `PLAYBACK_MAX_DURATION_S` cap of **3,600s**, which is *below* the game's own longest
  campaign (Extinction = 80 waves). So every Extinction clear and any deep marathon
  dropped to the cosmetic reconstruction (arrows flow, nothing dies, victory stamp).
  Raised the cap to **10,800s** (`durationS` is sim-time, so idle build phases barely
  cost re-sim ticks; the 250k kill cap + wall-clock-budgeted seeking remain the real
  guards). Exported `REPLAY_PLAYBACK_MAX_DURATION_S`; regression test asserts an
  80-wave-length (3,840s) run stays frame-accurate. (`reSimulate.ts`, `replay-fidelity.test.ts`.)
- **"It starts at the end."** In the cosmetic path, `t0` was `snaps[0].t`; when the
  only keyframe is the synthetic run-end (v3 docs carry no snapshots, or a lone-snapshot
  legacy doc), that equals `durationS`, opening the replay already finished. Now a lone
  synthetic keyframe starts at 0, and the freeplay deep-open skip can never land on/past
  the final keyframe. (`ReplayViewer.tsx` t0 memo.)
- **Persistent "VICTORY" stamp over an early wave.** `reconstructAt` reports
  `terminal = idx === snaps.length - 1`, which is always true for the single synthetic
  keyframe, so `showStamp` was true from t=0. Gated the stamp on the playhead actually
  reaching `tEnd`. The driver path (phase-based terminal) was already correct. (`ReplayViewer.tsx`.)
- Seeded `veteranIntroSeen: true` in the e2e progress seeds (ux-ui, qa-regression,
  qa-screens, ui-stability, portal-sdk): a returning player defaults to Veteran, whose
  new one-time intro would otherwise block the briefing those flows deploy into. Also
  un-stale'd the frame-accurate replay e2e (`replayEngine` 6 → current `REPLAY_ENGINE_VERSION`);
  it now passes end-to-end (verifies start-at-0 + full scrub domain).

Known-still-broken (pre-existing, filed separately, NOT from this change): `reSimulate`
returns `divergent` for a deep-freeplay-with-relic run and a Recalibrate ability_cast
case (real determinism defects in the marathon/freeplay family).

## 2026-07-20 - Veteran onboarding: first-deploy intro + mastery nudge

Balance follow-up (Ethan-approved directions). Corrects the earlier "Recruit→
Veteran HP cliff" premise: the engine already ramps difficulty HP in over the
first 25 waves (`engine.ts` `ramp = min(1, wave/25)`), so early Veteran ≈ early
Recruit, the real step-change is informational (phase-cloaks from ~wave 14 +
leaner economy), not enemy HP. So this ships onboarding, **not** an HP nerf, and
touches **no** enemy HP / no Apex/Extinction values (per Ethan's constraint).

- **Veteran intro (one-time).** On a player's first Veteran (normal) campaign
  deploy, a briefing modal ("THE ARMADA ADAPTS") names the three real changes:
  phase-cloaks incoming (~wave 14, bring a detector), adaptive armada, leaner
  economy. Gated by a new persistent `veteranIntroSeen` flag (`storage.ts`),
  suppressed in demo/daily/weekly/gauntlet, shown before the sector briefing.
  Verified: fires once on first Veteran deploy, never again, never on Recruit.
- **Mastery-routing nudge.** A dominant Recruit clear (kept ≥70% cores, not
  freeplay, no Veteran progress yet) shows a debrief callout routing the player
  up to Veteran, rewards mastery by routing, not by nerfing.
- Analysis + the corrected findings (incl. the wave 13–16 "wall" being a sim-bot
  artifact, and late-game-scaling validation still open) in
  `docs/plans/BALANCE-2026-07-20-followup.md`.

## 2026-07-20 - Debrief unlocks grid + Phase Anchor push-forward removal

Feedback pass (Ethan).

- **Debrief "NEW INSTRUMENTS UNLOCKED" no longer overflows off-screen.** A full
  60-wave clear banks 7+ instruments at once; the old vertical list (badge +
  name + type + full description per row) grew past the viewport and hid the
  later unlocks (EMP Spire onward). Rebuilt as a compact horizontal grid of icon
  chips, icon badge + short name, with the type/cost/description on hover
  (`title`) and an `aria-label`. Header now counts the unlocks. 7 instruments now
  render in 2 rows (~170px tall) inside the debrief column instead of a
  420px+ stack. (`GameScreen.tsx` `debrief-unlocks`, `App.css`.)
- **Phase Anchor "push forward" upgrade track removed.** The Repulsor Field track
  (Reverse Polarity / Hard Shove / Dispersion Field / SCATTER ENGINE / THE EXILE
  GATE) shoved hulls *toward* the exit, counterproductive and weak. Replaced
  with the **Warden Array** track (Phase Detector → Resonant Lattice → Deep Sap →
  Graviton Mesh → WARDEN FIELD → THE UNBLINKING EYE): detection + slow + range
  lockdown, no forward push anywhere. Cloak-detection utility that was buried in
  the old track is preserved and elevated. The tower's top-line description was
  updated to drop the forward-hurl copy. Structure stays a 2-track tuple
  (`tracks[0|1]` is load-bearing across engine/UI/AI). (`towers.ts`.)
- Follow-ups filed in `docs/roadmap.md`: Veteran-mode intro on first unlock
  (owner "maybe"), the mass-unlock dump pacing smell, and a pre-existing
  unrelated `watchfire sweep` unit-test failure on clean master.

## 2026-07-20 - Fix RECOMMENDED protocol pill spacing + layout regression guard

Feedback fix: the first-time "RECOMMENDED" pill in the difficulty dock overlapped
the protocol name.

- **Root cause.** `.diff-card.atlas-protocol-row` is a two-column grid
  (`name | desc`), but the static `.start-pill` was emitted as a plain third
  child. Grid auto-placement dropped the pill into col-1/row-1 and shoved the
  name ("Recruit") into col-2 beside it, with the description wrapping to row-2.
- **Fix (`src/App.css`).** `.diff-card.atlas-protocol-row .start-pill` now spans
  `grid-column: 1 / -1` (`justify-self: start`), so the badge sits on its own
  top row and name+desc keep the normal two-column row beneath. The map-node
  "START HERE" pill was unaffected (it stays `position: absolute`, so it never
  became a grid child).
- **Regression guard (`tests/e2e/menu-recommended-pill.spec.ts`).** New Playwright
  spec seeds a first-time player, exposes the pill, and asserts the layout
  invariant (pill sits above the name, name+desc share a row on desktop, no
  overlaps) plus a frozen-animation pixel snapshot of the dock. Verified the
  guard fails on the pre-fix CSS and passes on the fix, desktop + mobile.

## 2026-07-20 - THE YAKKOB special edition (dwarf-unlock challenge)

A hand-authored "special edition" challenge, unlocked by a bit of theatre and ranked
locally on-device (its fixed id never touches the date-keyed online daily boards, so no
Functions/Firestore changes and no deploy).

- **Unlock ritual.** A procedurally-drawn pixelated dwarf digs a hole in the corner of
  the main-menu deploy tab (`src/menu/YakkobDwarf.tsx`), arriving with a synthesized
  medieval lute fanfare (`sfx.yakkobArrival` in `sound.ts`) and a pulsing "!" to pull the
  eye. Clicking him sets `meta.yakkobUnlocked` (persisted in localStorage) and opens the
  vault. Respects `prefers-reduced-motion`.
- **Dock swap.** Once unlocked, THE YAKKOB takes the Weekly Mutation's slot as a glowing
  gold card; the displaced Weekly is re-skinned as a sealed **"❓ SPECIAL BOX"**
  (contents + open window undisclosed), the weekly logic underneath is untouched.
- **The challenge** (`src/game/yakkob.ts`). Arsenal is locked to exactly the **Prism
  Array + Watchfire Beacon** (both premium beams at 40% requisition so the opening is
  playable), Glass Cannon twist, double drops. Runs on the existing daily-challenge engine
  path; `dailyMeta()` withholds the online board id for it and `meta.creditRun` routes its
  score to a local `bestYakkobWave`.
- **The gag.** Inside THE YAKKOB only, the two towers' shop icons render squished to
  **0.75× height, full width**, they look short (`TowerIcon squish` in `GameScreen.tsx`).
- Tests: `tests/unit/yakkob.test.ts` (pool is exactly the two towers, no pulse injection,
  cost/affordability, local-only id). Typecheck clean; no regressions to existing suites.

## 2026-07-18 - Replay pipeline E2E: real script + viewer fidelity label + determinism lock

Closes Gaps A–D from `docs/plans/unblock-replay-pipeline-e2e-verification-ethan-d-20260718/`
(Balance round finding 4, "fix ALL remaining replay issues"). Verification,
viewer-label, and test scaffolding only; no combat/score/bot/unlock math touched.

- **Gap A: the named E2E now actually runs and exercises combat.** Rewrote
  `scripts/replay-e2e.ts` from a combat-free smoke gate into a real proof:
  records seeded bot campaigns through waves with enemy deaths on **3 seeds
  (123/223/987) under jittered variable frame pacing**, and per seed asserts
  `reSimulate` → `verified` with exact summary parity, the client
  `createReplayPlayback` driver reproduces identical kill frames, a tampered
  player action → `divergent`, and a zero wall-clock budget returns a bounded
  `unverifiable` (never hangs). Wired as `npm run test:replay-e2e` and into
  `npm run ci`. Replaced the grep-only `tests/jest/replay-e2e.test.cjs` (which
  read the script as text and matched string literals) with a real subprocess
  run that requires exit 0 + the `replay-e2e: PASS` sentinel.
- **Gap B: the viewer no longer presents a cosmetic reconstruction as the real
  battle.** `createReplayPlaybackDiagnostic` now returns the *reason* a run can't
  be driven frame-accurately (schema/engine/balance drift, duration/kill caps,
  missing tick timing, setup error); `ReplayViewer` logs it and shows a visible
  "COSMETIC PREVIEW, not a frame-accurate replay" label. This is a fidelity
  notice, never a `verifyRun` verdict (no verified/divergent leaked to players).
  `createReplayPlayback` keeps its historical `ReplayPlayback | null` contract.
- **Gap C: server verify path can no longer hang (owner "stuck simulating"
  root cause).** `reSimulate(bundle, { wallClockMs })` adds a wall-clock deadline
  to the re-sim advance loop (every 64 ticks, mirroring the playback stepper); on
  deadline it returns `unverifiable: 're-simulation wall-clock budget exceeded'`,
  never `divergent` (a slow run is not a dishonest one). The tick-count guard
  stays as a belt-and-suspenders bound. `verifyRunCore` caps re-sim at 30s, well
  under the smallest caller (post-accept) Function timeout.
- **Gap D: determinism-under-variable-pacing regression lock.** New
  `tests/unit/replay-determinism.test.ts` records the same autoNext run twice,
  once with uniform `update(SIM_STEP)`, once with a seeded jittered dt stream,
  and requires byte-identical kill frames, action/tick timeline (actionHash), and
  summary, locking the fixed-timestep accumulator invariant (`engine.ts:1662-1681`).
- Added a server-side tampered-**action** → `divergent` case to the callable
  emulator test (all three verdicts already proven server-side; this adds the
  action-rejection path alongside the existing summary/hash cases).
- **Ghost-run artifact explained (r_mr2q0g0p: wave 61 / kills 0 / 381 boss leak
  cores / 113s).** 113s is impossible for a real wave-61 freeplay run, and
  kills 0 with 381 leaks is a summary populated without the sim actually running,
  i.e., a viewer cosmetic reconstruction / desync, not a verified battle. It is
  prevented on two fronts now surfaced+tested: (1) the viewer no longer presents a
  reconstruction as the real run (Gap B label), and (2) the re-sim verify path
  reproduces the recorded actions and flags any such summary as `divergent`/
  `unverifiable` (tampered-summary, impossible-action, and a **named regression
  anchored to the exact ghost shape**, wave 61 / kills 0 / 381 leaks / 113s,
  in `reSimulate.test.ts`, plus the server action-rejection case in
  `callables-emulator.test.ts`); it can no longer hang on a dense run (Gap C). No
  valid late-wave freeplay data existed to re-balance from, re-collect after this
  lands, per `docs/plans/BALANCE-2026-07-18.md`.

## 2026-07-18 - Unblock lane planning updates

- Marked roadmap lane status for all five landed unblock deliveries from
  `docs/plans/`:
  - `g1-assets-incoming-intake`: plan landed at `docs/plans/unblock-g1-assets-incoming-intake-for-signal-ski-20260718/`; implementation dispatch pending.
  - `g1-publish-skin-concept-constraints`: item fully executed and marked done in `docs/roadmap.md`.
  - `victory-defeat-flourishes`: plan landed at `docs/plans/unblock-victory-defeat-flourishes-purchasable-en-20260718/`; implementation dispatch pending.
  - `seasonal-cosmetic-track`: plan landed at `docs/plans/unblock-seasonal-cosmetic-track-recovered-signal-20260718/`; implementation dispatch pending.
  - `custom-map-format-local-editor`: plan landed at `docs/plans/unblock-custom-map-format-local-editor-foundatio-20260718/`; implementation dispatch pending.

## 2026-07-11 - Mount the Signal Skin and Map Theme pickers

- Wired `SignalSkinPicker` and `MapThemePicker` (built 2026-07-10 but never
  mounted) into the Operations Board as SIGNAL SKINS and MAP THEMES shop
  sections alongside the existing Signal Palettes, so players can now buy and
  equip them with Salvage in-game. Viewer-side only; no sim/score/replay
  paths touched.

## 2026-06-28 - Audit backlog implementation pass

- Removed the visible owned-palette equip status while preserving purchase and
  insufficient-salvage feedback.
- Added Operations Board palette regression tests.
- Wired current-player leaderboard row highlighting and included replay score
  tokens in `/privacy` local export/delete.
- Added the active multi-agent audit backlog to `roadmap.md`, `idea_backlog.md`,
  and `decision_log.md`.

## 2026-06-28 - Source-of-truth documentation audit

- Added `docs/decision_log.md` for replay, score, freeplay, privacy, AI, meta,
  and accessibility decisions.
- Updated `README.md`, `architecture.md`, `tech_spec.md`, and `roadmap.md` to
  match current source behavior.
- Reconciled the current branch timeline from recent commits after the prior
  documentation audit.

## 2026-06-28 - Recent branch timeline

| Commit | Theme | Documentation impact |
| --- | --- | --- |
| `8a2a214` | Design tokens, AA contrast, global focus-visible ring | Accessibility baseline is now a shipped platform feature, not only a roadmap item. |
| `932fdfe` | Replay fidelity | Public Battle Plan replays include richer event data/chunks; replay docs must stay compact and Firestore-safe. |
| `8290fbb` | AI-rival modal layout | Bot-rival ghosts are polished user-facing telemetry, including modal comparison views. |
| `4a04390` | Server time for score ordering | Leaderboards order by server-written timestamps; client time is retained only as metadata. |
| `d46caa7` | Deploy verification gates | Release docs should mention Node/Java/Firebase preflight and CI guardrails. |
| `dd890bb` | AI helper privacy flow | AI help docs must describe compact gameplay context, optional Worker endpoint, and privacy posture. |
| `52da266` | Deeper AI-rival comparisons | Rival docs should reference bundled profiles rather than one expert-only curve. |

## 2026-06-27 - Documentation audit

- Added `docs/architecture.md`, `docs/tech_spec.md`, `docs/roadmap.md`, `docs/changelog.md`.
- Renamed `docs/ROADMAP.md` to `docs/idea_backlog.md` (full 80-idea audit; status header updated).
- Consolidated root docs into `docs/`: `performance_audit.md`, `asset_provenance.md`.
- Updated `README.md`: 8 sectors, 19 towers, shipped features (Battle Plan, meta, ghosts, remote balance), docs index.

## 2026-06 - Feature buildout before the audit

- Battle Plan replay viewer and `?run=` deep links.
- Mission Dossier share cards.
- Warden Rank, Salvage, Operations Board, and Watch Streak.
- Remote balance config via Firestore `config/balance`.
- Bot-rival ghost HUD and "out-warded the AI" result badge.
- Phase Anchor tower and broader tower roster additions.
- Server-side score gate through Cloud Functions.
- Admin telemetry/balance views and live balance canary.
- Accessibility settings, smart fast-forward, music packs, and unlock progress surfaces.

## 2026-06-17 - Performance audit

See [performance_audit.md](./performance_audit.md). Engine stress passed under
the update budget on all eight maps; the main bundle remained the primary
deferred performance risk.
