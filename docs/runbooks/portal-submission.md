# Portal Submission Runbook

This runbook covers portal-specific builds for CrazyGames and Poki. The default
Firebase Hosting build remains `npm run build` with `VITE_PORTAL` unset.
See the [owner packet](../store/owner-packet.md) for the submission order,
media, network requests and billing steps.

## Build Artifacts

- CrazyGames: `npm run build:crazygames`
- Poki: `npm run build:poki`
- Upload artifact: the generated `dist/` directory, preserving `index.html`,
  `assets/`, `audio/`, `art/`, `fonts/`, `site.webmanifest` and
  `build-tag.json`. Portal builds ship no service worker. Archive the contents immediately after each
  build. The next build or mock preview replaces this directory. Portal
  exports exclude admin reports, local simulations and the test ID registry.

## SDK Integration Covered

- CrazyGames SDK v3 runtime script is loaded from
  `https://sdk.crazygames.com/crazygames-sdk-v3.js`.
- Poki SDK runtime script is loaded from
  `https://game-cdn.poki.com/scripts/v2/poki-sdk.js`.
- Lifecycle events are wired through `src/game/portal.ts`: loading,
  gameplay start/stop, midgame ad breaks, and CrazyGames happytime moments.
  The SDK loads and loading starts at boot (`src/main.tsx`), before the first
  render and before any age answer; loading finishes when the menu first shows.
  Gameplay start is sent only while a run really plays (not behind the
  briefing, a pause, an ad or the rotate notice). Nothing waits on the SDK: a
  hung or blocked script leaves portal events and ads off.
- CrazyGames requests breaks at game over or return to menu. Poki requests a
  commercial break when resuming from a manual pause.
  Rewarded ads are stubbed behind a disabled flag until economy design is ready.
- Under-13 players skip ad breaks locally before any SDK ad request is made.
  A player who has not answered the age question yet gets breaks requested
  normally through the portal SDK.
- A break asked for before the SDK is ready is skipped. An ad that has not
  reported its start within 5 seconds, or that plays past 45 seconds, ends
  the break and the game resumes (`AD_START_TIMEOUT_MS`, `AD_PLAY_TIMEOUT_MS`
  in `src/game/portal.ts`).

## Policy Constraints

- Portal builds link to an in-game privacy view, hide external promotions
  and omit replay-link sharing from dossier cards.
- Both keep public leaderboards and score replay writes. AI help, feedback,
  telemetry, run analytics, checkpoints, the live replay mirror, device
  fields, App Check, the service worker and the admin console are compiled
  out (`ANALYTICS_ENABLED`, `IS_PORTAL_BUILD`). The age question is asked
  at the first post (score, freeplay bank, Gauntlet Protocol leg, theme
  purchase), not at boot. Before an answer only the portal SDK, public
  Firestore reads and Firestore's connectivity probe are contacted, and only
  local progress is stored. What
  each request carries: [data statement](../store/data.md).
- Default Firebase Hosting CSP does not include portal origins.
- Portal builds ship no meta CSP; the portal's frame and policy govern external loads.
- Poki blocks outbound calls by default. Request approval for Firebase
  leaderboards, replay data, anonymous auth and game configuration.

## QA Steps

- CrazyGames: run `npm run build:crazygames`, upload `dist/` to the CrazyGames
  local/QA tool, and verify SDK initialization, loading stop, gameplay start/stop,
  happytime, and midgame ad callbacks.
- Poki: run `npm run build:poki`, inspect with the Poki SDK tooling/Inspector,
  and verify `gameLoadingFinished`, `gameplayStart`, `gameplayStop`, and
  `commercialBreak`.
- Local mock SDK checks (`portal-privacy.spec.ts` checks the host allowlist,
  storage before an age answer, the under-13 path and that a run writes nothing;
  `score-verify.spec.ts` on the dev server checks the age question at submit):
  - `VITE_PORTAL=crazygames node ./tests/e2e/run-playwright.mjs --preview tests/e2e/portal-sdk.spec.ts tests/e2e/portal-privacy.spec.ts`
  - `VITE_PORTAL=poki node ./tests/e2e/run-playwright.mjs --preview tests/e2e/portal-sdk.spec.ts tests/e2e/portal-privacy.spec.ts`
  - `VITE_PORTAL=crazygames node ./tests/e2e/run-playwright.mjs tests/e2e/score-verify.spec.ts` (and `poki`)

## Remaining Before Submission

- Create/verify portal publisher accounts and game records.
- Choose [artwork](../store/gallery.html) and confirm media rights, content
  answers and agreement terms. Check SDK events in the host preview.
- Confirm hosted privacy text and host approval for Firebase and Cloud
  Functions. Pause the listing if approval is refused.
