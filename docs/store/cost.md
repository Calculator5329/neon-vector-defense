# What a score costs · 2026-12-15

In compute, a short run's score costs about **$0.031 per 1,000 accepted submissions** at list prices, plus $0.0088 of Firestore. A won 50-wave Recruit run costs about $0.10 per 1,000, an 80-wave win about $0.34, and a freeplay run to wave 100 about **$2.15 per 1,000 ($0.0022 each)**. These are estimates before allowances, in USD, built on local timings. None is a production bill. Use a $5 monthly project alert while collecting real traffic.

## What was checked

* [Functions source](../../functions/src/index.ts) uses second-generation callables in us-central1. Since 2026-12-15 every callable that re-simulates a replay (the standard, daily, weekly, gauntlet and Gauntlet Protocol score endpoints, and the admin verifyRun) sets **512 MiB, a 300-second timeout and concurrency 1**. The five score callables run at most **3 instances each** (since 2026-12-15; 10 before), verifyRun 5. The re-simulation cap is 240 seconds per run (60 per Gauntlet Protocol leg). Before, the score endpoints set nothing, so the platform defaults applied: 256 MiB, 60 seconds and concurrency 80 ([Cloud Functions v2 service defaults](https://docs.cloud.google.com/functions/docs/reference/rest/v2/projects.locations.functions#serviceconfig), [Firebase manage-functions](https://firebase.google.com/docs/functions/manage-functions): one CPU up to 2 GB, concurrency 80, callables may run up to 3,600 seconds). No production settings or bills were inspected.
* The score endpoints await the re-simulation before they answer, so a submission's billed time includes it.

## Measured re-simulation times

Local, on the Data node: Intel i7-9700T (2.0 GHz base), Node 22.24.0, the Functions runtime major, using the generated Functions `reSimulate` bundle. Each run was recorded by the expert balance bot at 4× on 1/60 s frames, then re-simulated once with no cap and once under the then-current 30-second cap. Memory is the peak RSS of a fresh process that also loads firebase-admin and firebase-functions.

The stock expert bot dies near wave 15 on every map (`public/balance-report.json`), so it cannot post a strong player's run. These runs give it a 90,000,000-credit starting bank, recorded as starting cash, so it fills the map with upgraded towers: the densest defense a winner fields. That is an upper-bound proxy for a strong player's tower density, not an honest economy. Freeplay runs end where the bot is overrun.

| Mode | Waves | Replay (run doc + chunks) | Re-simulation | Verdict (old 30 s cap) | Peak RSS |
| --- | --- | --- | --- | --- | --- |
| Standard, Recruit, Orbital Relay | 50 (won) | 145 KB + 7 KB, 1,470 events | 3.1 s | verified | 145 MB |
| Standard, Apex, Orbital Relay | 70 (won) | 477 KB + 15 KB, 2,401 events | 8.4 s | verified | |
| Standard, Extinction, Orbital Relay | 80 (won) | 477 KB + 20 KB, 2,948 events | 12.6 s | verified | 161 MB |
| Daily Challenge (Hyperlane, Apex) | 70 (won) | 477 KB + 11 KB, 1,839 events | 6.2 s | verified | |
| Weekly Mutation (Foundry, Apex) | 70 (won) | 478 KB + 10 KB, 1,824 events | 6.4 s | verified | |
| Weekly Gauntlet, Extinction champion | 80 (won) | 477 KB + 20 KB, 2,951 events | 11.5 s | verified | 157 MB |
| Gauntlet Protocol legs 1-3 | 20, 25, 30 (won) | up to 74 KB + 2 KB | 0.9-1.3 s each | verified | |
| Freeplay after Apex, Orbital Relay | 90 | 477 KB + 21 KB, 3,049 events | 41.9 s | **unverifiable** | 171 MB |
| Freeplay after Recruit, Orbital Relay | 100 | 477 KB + 22 KB, 3,123 events | 84.3 s | **unverifiable** | 222 MB |
| Freeplay after Recruit, Eventide Crown | 100 | 477 KB + 22 KB, 3,066 events | 94.0 s | **unverifiable** | |
| Freeplay after Recruit, Reactor / Cinder / Hyperlane | 100 | 477 KB + 17 KB, about 2,580 events | 81.5-86.7 s | **unverifiable** | |
| Freeplay after Extinction, Orbital Relay | 92 | 477 KB + 21 KB, 3,043 events | 64.3 s | **unverifiable** | |

The run document is mostly the cosmetic kill timeline (capped at 480,000 characters). Every freeplay run after Recruit, on five maps, was overrun at wave 100: there is no hard wave limit, so a stronger player may go a few waves further. Uncapped, the Cinder and Hyperlane runs came back `divergent`, not `verified`; that is an engine finding (changelog, 2026-12-15), not a time limit. A dense freeplay run's cost grows faster than its length: the last ten waves cost about as much as the first ninety.

These measure local CPU work only. They exclude network, Firestore reads and writes, queueing, cold starts and production hardware, which may be slower or faster than this desktop part.

## Published rates checked 2026-12-14

[Cloud Run request billing](https://cloud.google.com/run/pricing) in us-central1 rounds to 100 ms. At list price, a CPU-second costs $0.000024, a GiB-second $0.0000025, and a million requests $0.40. Monthly allowances across the billing account are 180,000 CPU-seconds, 360,000 GiB-seconds and two million requests.

[Firestore Standard pricing](https://cloud.google.com/firestore/pricing) for the assumed regional us-central1 database is $0.03 per 100,000 reads, $0.09 per 100,000 writes and $0.01 per 100,000 deletes. Confirm the actual database location. The [free database quota](https://firebase.google.com/docs/firestore/pricing#free-quota) resets daily at around midnight Pacific and includes 50,000 reads, 20,000 writes and 20,000 deletes, with 1 GiB stored and 10 GiB monthly outbound. TTL deletes require billing.

## Model to replace with real usage

One accepted score per submission, no retries, one request on its own instance (concurrency 1), billed for the re-simulation plus **1.0 second** of I/O. One CPU and 0.5 GiB cost $0.00002525 per second, plus $0.0000004 per request.

| Run | Billed seconds | Compute per 1,000 |
| --- | --- | --- |
| Short defeat (wave 16, about 0.2 s) | 1.2 | $0.031 |
| Recruit win, 50 waves | 4.1 | $0.104 |
| Extinction or Gauntlet win, 80 waves | 13.6 | $0.344 |
| Freeplay to wave 100 (Orbital Relay) | 85.3 | $2.154 |
| Freeplay to wave 100 (Eventide Crown, slowest measured) | 95 | $2.399 |
| A run that hits the 240 s cap | 241 | $6.086 |

Allow eight reads (two replay reads, four configuration documents, rate limit and aggregate), seven writes (three [client replay documents](../../src/game/leaderboard.ts), limiter, score, aggregate and verdict) and one reason deletion per verified score. That adds **$0.0088** per thousand. Each extra chunk adds one write and two reads. These are scenario counts, not a trace. A freeplay checkpoint ("bank record") is a full submission: it re-simulates the whole run so far.

For 1,000 plays assume 10% submit once (short runs), ten reads per play for menus and boards, and five nonempty replay boundaries per play at two writes each: 0.1 × ($0.031 + $0.0088) + $0.003 + $0.009 ≈ **$0.016** per thousand plays. Deep freeplay players change this most: if 1% of plays bank a wave-100 run three times, add about $0.065 per thousand plays.

**Ceiling.** Spend is bounded by instances, not by the cap. One instance busy all day bills 86,400 seconds at $0.00002525 (one CPU, 0.5 GiB): 86,400 × $0.00002525 ≈ **$2.18 a day**. Each score callable runs at most 3 instances, so one callable saturated by abuse costs 3 × $2.18 ≈ $6.54 a day, and all five 15 × $2.18 ≈ **$32.72 a day** (about $982 over 30 days). At the earlier 10 instances each, the same was 50 × $2.18 ≈ $109 a day. The admin-only verifyRun adds at most 5 × $2.18 ≈ $10.91 a day. The re-simulation cap does not lower the ceiling, because a CPU-bound instance is already the limit. Rate limits key on the anonymous uid, which is cheap to mint; App Check enforcement is the lever for abuse, and the budget alert is the backstop.

**Throughput at 3 instances.** With concurrency 1, a score callable works on at most 3 submissions at once. Short runs (1.2 billed seconds) allow about 3 / 1.2 = 2.5 a second, roughly 216,000 a day per callable, far above the free document limits below. Freeplay to wave 100 (85.3 s) allows about 3 / 85.3 ≈ 0.035 a second, roughly 3,040 a day per callable. When all three are busy the platform refuses a new call (HTTP 429, `resource-exhausted` in the client SDK) after a short queue. The client then says "The leaderboard server is busy. Try again in a minute." and offers RETRY; nothing is stored for that call.

With all allowances unused, compute alone covers about **180,000** one-second submissions/month, or about 2,100 freeplay-to-wave-100 submissions. Score documents alone hit the write limit around **2,857 submissions/day**. At the 10% play mix, 10.7 writes and 10.8 reads per play put the first document limit around **1,869 plays/day** (roughly 56,000 in 30 evenly spread days). A burst can exhaust a day sooner. No guaranteed free play count.
