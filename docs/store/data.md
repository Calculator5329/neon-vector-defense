# Lantern 7 portal build · data statement

Applies to the CrazyGames and Poki builds (`npm run build:crazygames`,
`npm run build:poki`) from 2026-12-15. The standard Firebase Hosting build
differs and is described by its own in-game policy. Copy the parts a portal
form asks for. Measured with both built flavors in a local browser, top-level
and inside a cross-origin iframe, with Firebase emulators in place of the live
project. Server-side storage below is read from the Cloud Functions code.

## Short answers

* **Does the game collect personal information?** No name, email, contact
  details, precise location, device identifiers or browser fingerprint. A
  player aged 13 or older who posts a score gets a public callsign the game
  generates from a fixed list of plain words (no free text) and a random
  anonymous player ID.
* **Analytics or tracking?** None in the game. No telemetry, no run analytics,
  no advertising or analytics SDK other than the portal's own SDK.
* **Cookies?** None set by the game.
* **Third parties?** Google Firebase (Firestore, Authentication, Cloud
  Functions), project `neon-vector-defense-7`, as the game's own backend.
  The portal SDK is loaded from the portal's host.
* **Children?** The game starts without asking. It asks for birth month and
  year the first time a player would post: submitting a score, banking a
  freeplay wave or finishing a Gauntlet Protocol leg. Until
  the player answers, and for a player under 13: no sign-in, no score posting,
  nothing saved on the game's servers. Under 13 also gets no game-requested ad
  breaks, and is never asked again.

## When data moves

| When | Sent off the device | Stored on the device |
| --- | --- | --- |
| Page load, before any age answer | Portal SDK script and its events (loading, gameplay start and stop). Firestore reads of game configuration (the balance snapshot scores are verified against), daily and weekly challenges | `nvd-progress-v1` (progress, settings, callsign, session-day counts for streaks), `nvd-meta-v2` (cosmetic rank and quests). Firebase's IndexedDB `firebase-heartbeat-database`: the date and Firebase's own SDK version string, no identifier |
| Age question answered (any age), at the first post | Nothing | `nvd-consent-v1` (age band, birth month and year, opt-out flags) |
| Leaderboard tab, replay viewer | Firestore reads of public leaderboard rows and public replays | Nothing new |
| Playing a run | Nothing (portal SDK gameplay events, and ad break requests to the portal SDK except for a player under 13) | Progress at run end |
| 13+ submits a score | Anonymous sign-up to Firebase Authentication. Public replay to `runs/{runId}`: callsign, map, difficulty, seed, recorded moves, outcome, durations and tower summary. Each post is its own replay: a campaign result keeps the run ID, and each later freeplay bank of the same run adds `-2`, `-3` and so on. Ownership record `runOwners/{runId}`: player ID, run ID, server time. Score claim to the `submitScore` function: callsign, credits, kills, wave, client time, player ID, run ID, a one-time replay token, challenge ID | Firebase's IndexedDB `firebaseLocalStorageDb` (anonymous session), `nvd-server-uid-v1` (player ID), `nvd-replay-tokens-v1` (tokens for score retry, pruned after 60 days) |
| Buying a map theme or palette with earned Salvage (any age, no age question, works offline) | Nothing | `nvd-meta-v2` (Salvage spent, cosmetic owned and equipped) |
| Operations tab, for a 13+ player already signed in for a score | Firestore read of that player's own map theme grants from older builds, using the session already on the device; never signs in | `nvd-entitlements-v1:{playerId}` (grants read) |
| Privacy screen, Download | Nothing | A JSON file of every `nvd-` key, saved by the browser. It holds only what is in this browser; posted scores, replays and other server records are not in it. The privacy page tells the player how to ask the developer for those |
| Privacy screen, Delete | If the player was signed in, first the `deleteMyData` function (no arguments; the server erases the signed-in player's records, listed below), then one Firebase Authentication request while the session is signed out. If the function fails, this browser keeps its data and the page says not everything was erased; the player can try again, which is safe, or erase this browser only. A failure, or a reply that a record is left, counts as failed; what the function already erased stays erased | Removes every `nvd-` key, then writes `nvd-consent-v1` back as unanswered so the age question is asked again at the next post. The anonymous session record is removed from `firebaseLocalStorageDb`; the heartbeat store stays |

Every request goes to one of these hosts. Firebase receives the player's IP
address and ordinary browser request headers with each request.

| Host | Purpose |
| --- | --- |
| `firestore.googleapis.com` | Configuration, challenges, leaderboard and replay reads; replay and ownership writes on a score submit |
| `identitytoolkit.googleapis.com`, `securetoken.googleapis.com` | Anonymous sign-in and token refresh, 13+ only, on a score submit |
| `us-central1-neon-vector-defense-7.cloudfunctions.net` | Score submission and the privacy screen's delete, 13+ only |
| `sdk.crazygames.com` or `game-cdn.poki.com` | The portal's SDK |
| `www.google.com`, path `/images/cleardot.gif` only | Firestore's connectivity probe: a 1x1 image Firestore's connection library loads after a failed request, to tell a blocked network from a dead one. No game data is sent |

## What the servers keep

* **Leaderboard row** (written by the score function): callsign, credits,
  kills, wave, accepted time, client time, server time, player ID, run ID,
  any challenge ID and, for a Daily Challenge or freeplay row, the run's
  modifier line as the server's re-simulation produced it. Public.
* **Replay** `runs/{runId}`: as sent above. Public, readable by run ID.
* **Ownership record** `runOwners/{runId}`: as sent above, admin-only. Written
  with the replay and never changed; replays from older game versions have an
  ownership index `replayOwners/{playerId}/runs/{runId}` instead (player ID,
  run ID, time, build), admin-only.
* **Verification verdict** on the leaderboard row; a failure reason in an
  admin-only collection when a replay does not verify.
* **Deletion marker** `deletedPlayers/{playerId}`, admin-only: the deletion
  time and an expiry two hours after the deletion has finished. While it lasts, no score or replay from
  that player ID is accepted. Removed after it expires if the Firestore TTL
  policy is enabled (see `docs/runbooks/firebase-operations.md`).
* **Champion Gauntlet and pinned replay**: each public record keeps the
  winner's game-generated callsign and run ID, no player ID, until the next
  crown or pin.
* **Rate-limit counter** keyed by player ID, admin-only, set to expire after
  24 hours if the Firestore TTL policy is enabled (see `docs/tech_spec.md`).
* **Map theme grants** `entitlements/{playerId}`, readable only by that player:
  only grants from older builds, which bought themes on the server. Themes are
  now bought on the device and write nothing here.
* **Firebase Authentication** keeps the anonymous account (player ID, creation
  and last sign-in time).

The game's own code logs no IP address or user agent. Google Cloud's platform
request logs for Cloud Functions are outside the game code. Leaderboard rows,
replays and grants do not expire. The privacy screen's Delete button calls
`deleteMyData`, which erases what is tied to the signed-in player ID: the
replays whose ownership record names the player (and, for older replays
without one, the replays of the player's leaderboard rows), their ownership
records and index, leaderboard rows (global top list included), map theme
grants from older builds, rate-limit counters, and then the anonymous account. An older replay
the server cannot tie to the player that way is left for the developer to
review, and the deletion reports as not complete, so the anonymous account
stays for a retry. It leaves the deletion marker above. A player who erased
only the browser can ask the developer, who runs the same function by player
ID.

## Purposes

Configuration and challenge reads run the game. Anonymous sign-in, the replay
and the score claim exist so the server can re-simulate the run and accept
only a score the replay supports. Map theme grants from older builds record
cosmetics bought there with in-game currency; themes are now bought on the
device. Nothing is used for advertising, profiling or sold.
