# What a score costs · 2026-12-14

Plan for **$0.034 per 1,000 accepted standard submissions** and **$0.016 per 1,000 plays** at list prices in the example below. These are estimates before allowances, in USD. Neither is a production bill. The second number includes a separate allowance for people who play without posting. Use a $5 monthly project alert while collecting real traffic.

## What was checked

* [Functions source](../../functions/src/index.ts) uses second-generation callables in us-central1. Standard, daily, weekly and gauntlet score endpoints set 10 max instances. They do **not** set memory, CPU or timeout. The admin-only verifyRun sets 300 seconds and five instances. The simulation itself has a 30-second wall-clock guard. No production settings or bills were inspected.
* [Cloud Functions v2 service defaults](https://docs.cloud.google.com/functions/docs/reference/rest/v2/projects.locations.functions#serviceconfig) give 256M and 60 seconds when omitted. [Firebase CPU defaults](https://firebase.google.com/docs/functions/manage-functions#override_cpu_defaults) give one CPU at this allocation. Model memory as 0.25 GiB, rounded up. These are documented defaults, not measurements of deployed resources.
* **Local measurement** on a Core Ultra 7 265KF, Node 24.18.0. Used the generated Functions reSimulate bundle, expert bot on Orbital Relay, Recruit, seed 123. Fixed 1/30 s updates at 4× to record, fresh clone per verification, one warm-up and seven timed verifications. Median **77.6 ms** at the start of wave 5 (78 kills), **217.8 ms** at defeat in wave 16 (516 kills, 5,244 bytes of JSON, zero extra chunks). A second pass on the same defeat gave 220.7 ms. All returned verified. These measure only local CPU work plus runtime overhead inside the verifier. They exclude network, Firestore, queueing, cold starts and production hardware differences.
* **Node 22 cross-check.** Repeating the same experiment on Node 22.24.0, the Functions runtime major, gave 76.6 ms for the early wave, then 229.2 and 222.2 ms for the defeat. All verdicts matched.
* **Important limitation.** processSubmit starts verifyAcceptedRun without awaiting it. A successful submission does not prove the verdict finished. [Firebase warns about background work after return](https://firebase.google.com/docs/functions/tips#background_activity). The emulator test observed an honest result, but production completion is unverified. Budget for full execution. Check pending scores before scaling. Three-leg Gauntlet Protocol awaits separate verifications and is outside this standard-run model.

## Published rates checked 2026-12-14

[Cloud Run request billing](https://cloud.google.com/run/pricing) in us-central1 rounds to 100 ms. At list price, a CPU-second costs $0.000024, a GiB-second $0.0000025, and a million requests $0.40. Monthly allowances across the billing account are 180,000 CPU-seconds, 360,000 GiB-seconds and two million requests.

[Firestore Standard pricing](https://cloud.google.com/firestore/pricing) for the assumed regional us-central1 database is $0.03 per 100,000 reads, $0.09 per 100,000 writes and $0.01 per 100,000 deletes. Confirm the actual database location. The [free database quota](https://firebase.google.com/docs/firestore/pricing#free-quota) resets daily at around midnight Pacific and includes 50,000 reads, 20,000 writes and 20,000 deletes, with 1 GiB stored and 10 GiB monthly outbound. TTL deletes require billing.

## Model to replace with real usage

Assume one accepted score per submission, no extra replay chunks, no retries, one request occupying its own instance for **1.0 billed second** including I/O. 1,000 × (0.0000004 + 0.000024 + 0.25 × 0.0000025) = **$0.025025** for compute. At 0.3 seconds that becomes $0.00779, at 3 seconds $0.074275.

Allow eight reads (two replay reads, four configuration documents, rate limit and aggregate), seven writes (three [client replay documents](../../src/game/leaderboard.ts), limiter, score, aggregate and verdict) and one reason deletion per verified score. That adds **$0.0088** per thousand. Each extra chunk adds one write and two reads. These are scenario counts, not a trace.

For 1,000 plays assume 10% submit once, ten reads per play for menus and boards, and five nonempty replay boundaries per play at two writes each. The game can stream before submission. Estimated cost = 0.1 × $0.033825 + $0.003 + $0.009 = **$0.01538**, rounded up to $0.016 for planning. At 100% submission the same model costs **$0.04583** per thousand plays. Reconnects, listener updates, rules reads, storage growth, transfer, other callables, logging and abuse can dominate this estimate.

With all allowances unused, compute alone covers about **180,000** one-second submissions/month. Score documents alone hit the write limit around **2,857 submissions/day**. At the 10% play mix, 10.7 writes and 10.8 reads per play put the first document limit around **1,869 plays/day** (roughly 56,000 in 30 evenly spread days). A burst can exhaust a day sooner. Storage, TTL, egress and other project traffic can incur charges earlier. No guaranteed free play count.
