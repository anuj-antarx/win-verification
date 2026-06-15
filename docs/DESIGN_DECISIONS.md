# Design Decisions — Caching, Concurrency, Win-Vector Format

> Why the non-obvious choices were made, the alternatives rejected, and the caveats
> that bite if you forget. Read this before changing the FFT power cache, the
> producer/worker concurrency model, or the win-vector ingestion format.
>
> Each section is a standalone decision record: **Context → Decision → Rationale →
> Alternatives rejected → Caveats**. File:line references point at the source of
> truth; if they drift, the code wins — update this doc.

---

## 1. Win-vector ingestion uses "format 3" (sparse `multiplier;weight`)

**Context.** The client emits the same win distribution in three interchangeable
encodings (`data/win-vectors/client-formats/`):
- **Format 1** — dense JSON array `[w0, w1, …]`, one integer weight per bin.
- **Format 2** — parallel arrays: a `[weights…]` block and an `[indices…]` block.
- **Format 3** — sparse lines `"<multiplier>;<weight>,"`, one per non-zero bin.

**Decision.** Production ingests **only format 3** (`parseSparseFormat3`,
`src/common/utils/win-vector.parser.ts`). Formats 1 and 2 have parsers too, but
they exist **for the test suite only**.

**Rationale.**
- Real win vectors are overwhelmingly sparse (a few thousand non-zero bins out of
  ~50k). Sparse `multiplier;weight` is the compact, human-auditable form the client
  actually ships.
- The dense (1) and parallel (2) parsers are kept as a **correctness oracle**: the
  test suite proves all three encodings decode to an *identical* dense integer
  vector. Three independent encodings agreeing is our ground truth when no external
  reference exists (`win-vector.parser.ts` header comment).
- Format 3 is strict-parsed: it throws with a 1-based line number on any malformed
  line, duplicate index, or non-integer/negative weight, so a bad upload fails
  loudly instead of ingesting corrupt data. See [§8 No silent failures](#8-no-silent-failures).

**Caveats.**
- The trailing comma on each line is optional; blank lines are ignored. Don't
  "clean up" the parser to be stricter about those — real client files rely on it.
- Format 2's client files frequently have **unclosed brackets**, so `parseParallelFormat2`
  splits on `[` rather than matching `[...]`. That's deliberate, not a bug.

---

## 2. Weights are stored as RAW INTEGER counts (normalise on read)

**Context.** A win vector is ultimately used as a probability distribution
(normalised to sum 1). We could store it pre-normalised.

**Decision.** Store **raw integer weights**; normalise lazily on read
(`DistributionService.getDistribution`). Integers up to `2^53−1` (`MAX_SAFE_WEIGHT`)
round-trip losslessly through MongoDB's BSON double.

**Rationale.**
- The raw counts carry the **sample-size signal** that normalising away would
  destroy. The **sum of the integer weights = total sample count N** — the number
  of simulated/observed spins behind the vector. From N you can infer: statistical
  confidence (error ~1/√N), the normalisation denominator (`p_i = w_i / N`), the
  resolution floor (smallest representable probability = 1/N), and whether the
  vector is usable at all (`N > 0`).
- Observed client max weight is ~76M — comfortably under `2^53−1`.

**Caveats.**
- The sum is the **client's** declared sample size, not independently verified. The
  three-format cross-check guards that the *counts were transcribed correctly*, not
  that the simulation behind them was correct.
- Stored vectors may be raw integers (format-3 ingest) **or** pre-normalised floats
  (legacy `WIN_VECTOR_DIR` seed files). `validateDistribution` is therefore
  format-agnostic (finite, non-negative, positive sum) while `validateRawWeights`
  additionally requires integers. Don't merge the two.

---

## 3. FFT power-of-2 cache lives ON DISK (not Redis, not S3)

**Context.** Scoring convolves a single-spin distribution with itself K times via a
powers-of-2 decomposition. Each power-of-2 intermediate is expensive (multi-second
native FFT) and reusable across runs, so we cache it. Each cached power is a
`float64` probability array of ~`maxDistSize` (50,001) entries → **~400 KB per
`.bin`**, up to ~16 powers per distKey, across many distKeys.

**Decision.** Cache to an **on-disk binary store** keyed
`{cacheDir}/{gameId}/{featureMode}/{gambleLevel}/{power}.bin`
(`PowerStoreService` for the sync HTTP path; `FsPowerCache` for the worker-thread
path; shared codec in `power-store.codec.ts`). Disabled entirely when
`FFT_CACHE_DIR` is unset.

**Rationale (why not the alternatives).**

| Dimension | Disk (chosen) | Redis | S3/GCS |
|---|---|---|---|
| **Memory cost** | ✅ cheap, unbounded | ❌ centralises RAM pressure the disk design exists to avoid; 512 MB hard per-value cap | ✅ no RAM |
| **Precision** | ✅ raw float64 bytes | ✅ (only if you store the raw Buffer, never JSON) | ✅ raw bytes |
| **Latency vs payload** | local/page-cache fast | single-threaded; large values cause head-of-line blocking | tens of ms — irrelevant vs multi-second recompute |
| **Eviction** | manual (`evict`) | ✅ native TTL/LRU | ✅ lifecycle policies |
| **Race primitives** | tmp+rename atomic | ✅ atomic SET/DEL + locks | atomic-ish PUT |
| **Ops coupling** | ✅ isolated failure domain | ❌ if it's the BullMQ Redis: eviction-policy footgun + HoL blocking can stall job lock-renewal → the exact double-compute we engineer around | ✅ isolated |

- The cache exists to avoid **CPU-seconds of recompute**, not to shave
  milliseconds — so latency differences between backends don't matter.
- The decisive factor is **payload size + RAM**: these are large, recomputable
  binary blobs. Disk/object-store hold them cheaply; Redis would recentralise the
  RAM pressure the disk design was built to escape.

**If we ever revisit:**
- **Do NOT reuse the BullMQ Redis.** That's the only option with a *correctness*
  downside: `allkeys-lru` would evict queue state (silent job loss), and serving
  400 KB values on single-threaded Redis can stall BullMQ lock-renewal →
  job marked stalled → redelivered → double compute (the very thing
  `convolveKInThread` prevents — see [§5](#5-convolveinthread)).
- **Object storage (S3/GCS) is the strongest alternative** for this payload profile:
  same "fetch-on-demand, GC immediately" model as disk, shared by key, no RWX
  volume, no RAM, built-in lifecycle TTL. Consider it before Redis.
- A **dedicated** (non-queue) Redis with `volatile-lru` + TTL + version-stamped
  keys is acceptable and avoids the RWX headache ([§7](#7-cross-pod-eviction)),
  but only worth it if powers stay small.

**Caveats.**
- Disk cache grows unbounded — only explicit `evict()` frees space. There is no GC.
- The codec stores `prob_length` as uint32, so a power *could* exceed Redis's 512 MB
  cap if downsampling ever stopped bounding length to `maxDistSize`.

---

## 4. Atomic write protocol: tmp file + rename, with PER-WRITER temp names

**Context.** Two writers can target the same `{distKey, power}` concurrently (see
[§5](#5-concurrency)). A torn or interleaved write must never be read as valid.

**Decision.** Every cache write goes to a **private** temp path, then `rename`s onto
the final file. The temp name is unique per writer:
`{file}.{pid}.{threadId}.{random}.tmp` (`atomicTmpPath`, `power-store.codec.ts`).
Reads treat any decode/truncation error as a cache miss.

**Rationale.**
- `rename` is atomic on POSIX: a reader sees either the whole old file or the whole
  new one, never a partial write.
- The temp name **must be per-writer**. The original code used a fixed `${file}.tmp`,
  shared by every writer of that power. Two concurrent writers then interleaved on
  the *same* temp path and raced their renames. It was only correct by accident —
  the bytes are deterministic for a given power, so an interleave happened to be
  harmless. A unique temp name makes it correct **by construction** and removes the
  spurious `ENOENT` rename-race warnings.

**Caveats.**
- Last-writer-wins is fine **only because the content is deterministic**. If a cache
  value ever became non-deterministic, this protocol would need a real lock or
  content-addressed naming.
- `getStats` filters to `*.bin`, so stray temp files (from a crash mid-write) never
  pollute observability — but they are not GC'd either.

---

## 5. Concurrency model & how each race is tackled {#5-concurrency}

**Topology today:** one HTTP pod (sync `/win-verification` + win-vector upserts/eviction)
and one worker pod running `WORKER_CONCURRENCY` BullMQ jobs in parallel, **each job
offloading its FFT to a `worker_thread`** (`convolveKInThread`).

### 5.1 worker_threads are isolated heaps {#5-convolveinthread}
The N concurrent jobs run in **separate V8 isolates** — no shared JS heap, no
shared-memory data races on JS objects. They communicate only by message-passing.
This collapses the entire race surface to the **two genuinely shared media**:
**Mongo/Redis** and the **filesystem cache**. Everything else is private per thread.

`convolveKInThread` spawns a thread specifically because the native FFT is
synchronous and multi-second; running it on the worker's main event loop would block
BullMQ's lock-renewal heartbeat → job marked stalled → redelivered → double compute.

### 5.2 Mongo/Redis state — atomic, already hardened
At-least-once delivery is made replay-safe by:
- a `batchCounted` latch on `wv_job_runs` flipped `false→true` in the *same* atomic
  `findOneAndUpdate` that writes the result; only the winning claim
  (`modifiedCount===1`) does the batch `$inc`;
- `markJobProcessing` never demotes an already-`success` job;
- `jobCount` written at batch creation (before `addBulk`) to avoid a stuck-batch race;
- `createBatchEnqueuing` is an idempotent upsert on the unique `runId`; jobs upsert
  on the unique `jobId`.
See `src/run-state/run-state.service.ts` and its spec.

### 5.3 Disk-cache get→set TOCTOU (compute-if-miss)
Two threads can both miss the same `{distKey, power}`, both recompute, both write.
**Not a correctness bug** (deterministic result, atomic rename) — just wasted CPU,
bounded to ≤ `WORKER_CONCURRENCY` duplicates. No compute-lock is used; the wasted
work is cheaper than the coordination.

### 5.4 Disk-cache shared-temp collision — FIXED
See [§4](#4-atomic-write-protocol). Per-writer temp names make concurrent writes of
the same power robust by construction.

### 5.5 When can 5.3/5.4 even fire?
Job granularity is **one job per `(gameId, featureMode)`** ([§6](#6-job-granularity)),
and `jobId` dedup prevents the same `(game, fm)` twice **within a run**. Since the
distKey includes the level, two concurrent jobs touch **disjoint** cache files — so
within a single run the threads never contend. The only way two threads hit the same
distKey is **two overlapping runs**, which is exactly what [§5.6](#5-6-cross-run)
closes.

### 5.6 Cross-run duplication — FIXED {#5-6-cross-run}
`runId` was `run-{type}-{Date.now()}`, so if both the in-process `@Cron` and the k8s
`CronJob` fired for the same window, the window was scored as two independent runs
(wasted compute + duplicate alerts, and the only trigger for 5.3/5.4). Now scheduled
runs derive `runId` from the **floored window slot**
(`Math.floor(now / windowMs) * windowMs`), so concurrent scheduled fires compute the
same `runId` → same deterministic `jobId`s → BullMQ collapses them into one run.
Manual triggers keep a unique `runId` so an operator can force a re-run.
(`src/producer/producer.service.ts`.)

### 5.7 Eviction-vs-compute TOCTOU
`evict()` is a blind `rm` with no lock. A worker that started computing with the
**old** win vector and finishes **after** an `evict` will re-`mkdir` and write a
stale power into the just-evicted path. Rare and self-healing (the next upsert
re-evicts), but real. The robust fix is **content-versioned keys** (embed a
win-vector hash/version in the distKey) — also removes the need for a shared volume
([§7](#7-cross-pod-eviction)). Not done yet; tracked as future work.

---

## 6. Job granularity = one per (gameId, featureMode) {#6-job-granularity}

**Decision.** The BullMQ job boundary is `(gameId, featureMode)` — **not** per level,
**not** per game.

**Rationale.** The atomic consistency unit is the **round-labeling pass**:
`RoundsService.labelRounds` uses `Math.random()` (via `getWeightedIndex`) to assign
ambiguous rounds across levels. One labeling pass produces *all* levels together and
they reconcile. Splitting jobs per `(game, fm, level)` made each level re-run
labeling independently → different dice rolls → rounds double-counted or dropped
across jobs. Per-game would work but is too coarse for retry/parallelism.

**Caveat.** Anomaly scoring on real money must be reproducible; randomness must never
move per-level totals. If labeling is ever needed at finer granularity, seed the RNG
deterministically per `(runId, gameId, fm)`.

---

## 7. Cross-pod eviction requires a SHARED volume (RWX) {#7-cross-pod-eviction}

**Context.** The cache is shared **through the filesystem** — there is no
invalidation broadcast. When a win vector is replaced, `evict()` physically `rm`s the
distKey directory; other workers "find out" only because the files are gone from the
filesystem they all read.

**Decision.** In k8s, the FFT cache is a single **ReadWriteMany (RWX)** PVC mounted
on **both** the worker and the HTTP deployment (`k8s/fft-cache-pvc.yaml`,
`worker-deployment.yaml`, `http-deployment.yaml`). docker-compose already shares
`./data` across http + worker, so eviction works there.

**Rationale.** `evict()` runs in the HTTP pod (it handles win-vector upserts), but
the cache is consumed by the worker pod. If they don't share one filesystem, HTTP
deletes its own copy and workers serve **stale convolutions forever** after a
win-vector update — a [no-silent-failures](#8-no-silent-failures) violation.

**Caveats — READ BEFORE DEPLOYING.**
- RWX needs a network-FS storage class (EFS / Filestore / NFS / CephFS). Most
  block-storage classes (gp2/gp3, pd-balanced) are **RWO only**.
- **Do NOT fall back to RWO** if RWX is unavailable. RWO silently breaks cross-pod
  eviction. Instead switch to **content-versioned cache keys** (no shared volume
  needed — stale entries are simply never read; old dirs go cold and are TTL'd).
  That also fixes the eviction TOCTOU in [§5.7](#5-concurrency).
- Set `storageClassName` in `fft-cache-pvc.yaml` to your cluster's RWX class.
- ⏳ **Open question for DevOps:** does the cluster have an RWX storage class? If not,
  we implement content-versioned keys instead of the shared PVC.

---

## 8. No silent failures {#8-no-silent-failures}

**Principle.** Every error surfaces on the dashboard with a reason. We **never**
degrade to a neutral default (e.g. score 0.5, or a stale/zeroed distribution).

**How it shows up here.**
- Format-3 parsing throws with a precise line/reason; ingestion rejects the upload.
- `validateDistribution` / `validateRawWeights` return human-readable problem lists;
  a zero-sum vector is rejected ("total weight is zero — cannot normalise") rather
  than silently normalised to garbage.
- Per-level scoring carries an explicit `LevelScoreStatus` (`scored`,
  `no-winvector`, `invalid-distribution`, `error`); anything but `scored` is a
  surfaced failure with an `error` reason, not a fabricated score.
- The stale-cache-after-eviction scenario ([§7](#7-cross-pod-eviction)) is treated as
  a correctness bug *because* it would silently serve wrong scores — hence the hard
  rule against RWO fallback.

---

## 9. Scaling strategy — current, future, and what breaks {#9-scaling}

**Current model: two orthogonal knobs.**
- `WORKER_CONCURRENCY` — jobs processed in parallel *inside one pod*. Each job
  offloads its FFT to a `worker_thread`, and each thread is ~1 vCPU for a
  multi-second burst. **Size it to the pod's vCPUs** (k8s worker sets cpu limit ≈
  concurrency; `NODE_OPTIONS=--max-old-space-size` scales with it).
- `replicas` — more worker pods. **Total parallelism = replicas × concurrency.**
  BullMQ distributes jobs from the one queue across every consumer, so horizontal
  scaling is the *designed* path.

### 9.1 What scales cleanly (safe to turn the knobs)
- **BullMQ fan-out.** N workers consuming one queue is exactly BullMQ's model. No
  code change to add pods.
- **At-least-once idempotency is cross-process.** The `batchCounted` latch + atomic
  `$inc` + `jobId`/`runId` dedup ([§5.2](#5-concurrency)) were built for multiple
  consumers, not just multiple threads — they hold across pods.
- **Disk-cache writes are cross-pod safe.** `atomicTmpPath` includes a random token
  ([§4](#4-atomic-write-protocol)), so even though `pid`/`threadId` can collide
  *across* containers, two pods writing the same power never collide. Within a single
  run, different `(game, fm)` jobs land on different pods with **disjoint** distKeys
  ([§5.5](#5-concurrency)), so there's no cross-pod contention on the same file.

### 9.2 What breaks or hits a ceiling when you scale WORKER pods

1. **Shared cache MUST be RWX, or it fragments.** With `replicas > 1` on different
   nodes, an RWO/local volume gives each pod its *own* cache → hit rate collapses
   (every pod recomputes) **and** HTTP's eviction reaches none of them → stale scores
   ([§7](#7-cross-pod-eviction)). RWX is a hard prerequisite for scaling out, unless
   you move to content-versioned keys ([§9.4](#9-4-future)).
2. **Eviction-vs-compute TOCTOU gets worse.** More concurrent in-flight
   convolutions = more chances one finishes *after* an `evict` and writes a stale
   power back ([§5.7](#5-concurrency)). The window widens linearly with total
   concurrency. Content-versioned keys is the real fix and matters more the more you
   scale.
3. **Shared rgs Mongo read pressure — the resource we don't own.** Every worker opens
   its own connection pool against the **shared production rgs MongoDB** and reads
   `gameroundhistories` for scoring (bdg163094 alone is ~277k rounds). Scaling
   workers multiplies read load + connections on a database the platform also uses.
   This is the **first ceiling you'll hit**, and it degrades a system that isn't
   ours. Mitigation before scaling hard: read replica, or copy/stage rounds into a
   dedicated collection.
4. **Single Redis broker throughput.** One Redis backs the queue, lock renewal, and
   cron pause state. Redis is single-threaded; many workers polling + renewing locks
   eventually saturate it. The compose Redis is a local POC instance — a real deploy
   needs a managed/dedicated Redis sized for the worker count. **Never** also put the
   FFT cache on this Redis ([§3](#3-fft-power-of-2-cache-lives-on-disk-not-redis-not-s3)).
5. **CPU oversubscription → stall cascade.** `replicas × WORKER_CONCURRENCY`
   CPU-bound FFT threads. If nodes are oversubscribed, jobs run longer → BullMQ
   lock-renewal pressure → stalled → redelivered → *more* compute (a feedback loop).
   Keep cpu limits honest and ensure node capacity; `terminationGracePeriodSeconds`
   (180s) must exceed worst-case job duration so draining never SIGKILLs mid-job.
6. **Memory per pod.** Each in-flight job holds 2 distributions + its FFT thread.
   Per-pod memory scales with `WORKER_CONCURRENCY`, not replicas — undersizing OOMs
   the pod. Scale memory with concurrency.

### 9.3 The limit you can't scale away: single large `(game, fm)` skew
Job granularity bottoms out at one job per `(gameId, featureMode)` because the random
labeling pass is atomic ([§6](#6-job-granularity)). One job = one worker = one FFT
thread. So a single high-volume game (e.g. bdg163094) is a **latency floor**:
- more `replicas` don't help — it's one job;
- more `WORKER_CONCURRENCY` doesn't help — one job is one thread;
- only a *faster core* or a smaller window shortens it.

If one game's job ever dominates wall-clock, the only real fix is to make the
labeling pass **splittable** so several workers can share one `(game, fm)`. Today you
can't split it, because labeling uses `Math.random()`: if two shards each labeled
part of the rounds, each would draw its *own* random sequence, and ambiguous rounds
would be assigned inconsistently → double-counted or dropped across shards
([§6](#6-job-granularity)). The fix is to replace `Math.random()` with an RNG
**seeded deterministically from `(runId, gameId, fm)`** (and the round id), so any
shard labeling the same round makes the *same* decision — letting you partition the
rounds across jobs safely.

The phrase to understand is the trade-off this makes:

- **Today — "consistent by construction."** Consistency is guaranteed by the
  *shape* of the work: all of a `(game, fm)`'s rounds are labeled in **one pass, in
  one job**, so there is exactly one random sequence and every level reconciles
  automatically. Nobody has to control or replay the randomness — it simply can't be
  inconsistent. The cost is that the work is **unsplittable** (one job, one thread).

- **After — "consistent by seed."** Consistency is instead guaranteed by the RNG
  being **deterministic**: identical seed → identical labeling decisions, so
  independent shards agree. This *unlocks* parallelism, but correctness now
  **depends on getting the seeding right everywhere** — every shard must seed
  identically and partition rounds disjointly. More moving parts, and more ways to
  introduce a subtle bug (seed drift, an off-by-one in the partition) that silently
  mislabels rounds.

So you'd be giving up a guarantee that's impossible to get wrong (single pass) for
one that's powerful but must be implemented carefully (deterministic seed). Don't do
it speculatively — only if a single huge game actually becomes the bottleneck.

### 9.4 Scaling the HTTP tier, and future direction {#9-4-future}
- **HTTP `@Cron` duplication.** If the HTTP deployment is scaled (`replicas > 1`),
  *each* replica runs the in-process `@Cron`, firing N enqueues per tick. The
  scheduled-`runId` slot dedup ([§5.6](#5-concurrency)) makes this **safe** (they
  collapse to one run), but it's wasteful. Preferred: let the **k8s CronJob own
  scheduling** and disable the in-process cron when running multi-replica HTTP (or
  add leader election). Keep HTTP at 1 replica until there's a reason not to — it's a
  thin API tier (256Mi/100m).
- **Autoscaling.** The natural HPA signal is **queue depth / job backlog**, not CPU —
  scale workers up when the BullMQ waiting count grows, down when it drains. Pair
  with the Mongo/Redis ceilings above so you don't autoscale into the shared DB.
- **Recommended evolution order:** (1) content-versioned cache keys → removes the RWX
  requirement *and* the eviction TOCTOU, letting workers use cheap local SSD and
  scale freely; (2) dedicated rounds read path (replica or staged copy) → lifts the
  Mongo ceiling; (3) managed Redis sized to worker count; (4) HPA on queue depth;
  (5) deterministic-seed labeling *only if* single-game skew becomes the bottleneck.

---

## 10. On-demand runs are a SEPARATE collection from batch runs

**Context.** Two "manual" actions exist: the On-Demand page scores a custom
window **synchronously** (`POST /win-verification/run`), while "Trigger run" enqueues
a BullMQ batch (`POST /win-verification/trigger`). Users wanted on-demand scoring
logged too.

**Decision.** On-demand results go to their own flat collection
`wv_ondemand_runs` (`OnDemandRun` schema), **not** into `wv_batch_runs`. They
are surfaced as a history table on the On-Demand page itself (where they're run),
while the Runs page stays focused on the BullMQ batch pipeline. Read endpoint:
`GET /runs/ondemand`.

**Rationale.** `wv_batch_runs` + `wv_job_runs` model the async queue lifecycle
(status machine, `jobCount`/`completedCount`, `attemptNumber`/retries, per-job
durations). An on-demand run has none of that — it's one synchronous
`(gameId, featureMode)` scoring over an operator window. Folding it in would
force hollow fields and pollute the queue-health view (you couldn't tell
pipeline health from ad-hoc queries). A flat snapshot collection keeps each model
honest; unification happens at the read/UI layer.

**Caveats.**
- `GET /win-verification` stays a pure, side-effect-free read; only the explicit
  `POST /win-verification/run` logs. The window is **required** on the POST — a logged
  run must record exactly what it scored.
- Logging is **best-effort**: a failed audit write is logged (WARN) but does NOT
  fail the scoring response. Scoring is the primary product; the audit row is
  secondary. This is the one allowed deviation from hard-fail — and it's still
  surfaced, never silent ([§8](#8-no-silent-failures)).

---

## Quick index of the source of truth

| Concern | File |
|---|---|
| Win-vector parse/validate/summarise | `src/common/utils/win-vector.parser.ts` |
| Cache codec + `atomicTmpPath` | `src/fft/power-store.codec.ts` |
| Sync-path cache | `src/fft/power-store.service.ts` |
| Worker-thread cache + K-fold convolution | `src/fft/convolve-k.core.ts` |
| Worker thread entry | `src/worker/fft.thread.ts` |
| Producer / runId dedup / job granularity | `src/producer/producer.service.ts` |
| At-least-once idempotency | `src/run-state/run-state.service.ts` |
| k8s cache volume | `k8s/fft-cache-pvc.yaml`, `k8s/{worker,http}-deployment.yaml` |
