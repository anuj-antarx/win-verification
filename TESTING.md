# Local testing — BullMQ Win verification stack

End-to-end test playbook for the local Docker Compose stack
(`docker compose -f docker/docker-compose.yml up --build`: mongo + redis + http + worker).

Every command below was verified against a running stack; expected results are
noted inline.

> Mongo starts **empty by design** — the monitor will find 0 rounds until you
> seed some (step 4). Win vectors auto-load from `./data/win-vectors` on startup.

---

## 0. Setup helper

Define this shell function once per terminal session. It runs `mongosh` inside
the compose `mongo` container against the `rgs` database, passing its argument as
the script to evaluate:

```bash
M(){ docker compose -f docker/docker-compose.yml exec -T mongo mongosh -u root -p example --authenticationDatabase admin rgs --quiet --eval "$1"; }
```

Host ports (remapped to avoid the rgs stack): HTTP `3000`, Mongo `27019`,
Redis `6380`. Override with `HTTP_HOST_PORT` / `MONGO_HOST_PORT` / `REDIS_HOST_PORT`.

---

## 1. Health & wiring (no data needed)

```bash
docker compose -f docker/docker-compose.yml ps                              # all healthy; worker Up
curl -s localhost:3000/health                  # {"status":"ok","uptime":...}
curl -s localhost:3000/win-verification/cron/status # {"paused":false,"queueDepth":{...}}
docker compose -f docker/docker-compose.yml logs --tail=20 worker           # "Worker ready — consuming 'win-verification-convolution'"
docker compose -f docker/docker-compose.yml logs --tail=20 http             # win vectors loaded + cron registered
```

---

## 2. Trigger a run and watch it flow

```bash
curl -s -X POST localhost:3000/win-verification/trigger
# → {"runId":"run-m-...","jobCount":5,"enqueuedAt":"..."}
```

Expected: 5 jobs (bdg163094 × gamble-eligible feature modes 0,1,3,4,5). The
batch transitions `enqueued → completed` (5/5).

The k8s-style one-shot producer (the CronJob's job) also works:

```bash
docker compose -f docker/docker-compose.yml --profile manual run --rm producer
```

---

## 3. Inspect the audit trail

```bash
# latest batch
M 'printjson(db.wv_batch_runs.findOne({},{_id:0},{sort:{enqueuedAt:-1}}))'

# its job docs (one per game,featureMode), showing the level breakdown
M 'const b=db.wv_batch_runs.findOne({},{},{sort:{enqueuedAt:-1}}); db.wv_job_runs.find({runId:b.runId}).forEach(j=>printjson(j.levelScores))'
```

---

## 4. Seed rounds → real scores + an anomaly

With empty Mongo, jobs succeed with `levelScores: []`. Seed rounds (fm0 normal
wins, fm1 huge wins), then trigger:

```bash
M 'const now=new Date(); const mk=(fm,win)=>({gameId:"bdg163094",featureMode:fm,gambleOffered:true,updatedAt:now,data:[{action:"finish",game:{featureMode:fm,refBetBase:10,refWinAmount:win,fsStatus:[{level:1,status:"COLLECTED"}]}}]}); db.gameroundhistories.insertMany([mk(0,8),mk(0,12),mk(0,9),mk(0,11),mk(0,10),mk(1,50000),mk(1,48000),mk(1,52000),mk(1,49000)]);'

curl -s -X POST localhost:3000/win-verification/trigger
```

Inspect fm0 (normal) and fm1 (anomalous):

```bash
M 'const b=db.wv_batch_runs.findOne({},{},{sort:{enqueuedAt:-1}}); [0,1].forEach(fm=>{const j=db.wv_job_runs.findOne({runId:b.runId,featureMode:fm}); print("fm"+fm+" anomalyCount="+j.anomalyCount); printjson(j.levelScores);});'
```

Expected:

| fm | rounds | observedTotal | theoreticalMean | score   | anomaly |
|----|--------|---------------|-----------------|---------|---------|
| 0  | 5      | 5.0           | ~4.70           | ~0.144  | false   |
| 1  | 4      | 19900         | ~5.64           | ~1e-18  | **true** |

Batch `anomalyCount: 1`. Each level entry also carries `convolutionPowersUsed`,
`cacheHits`/`cacheMisses`, `distributionSize`, and the job carries
`firstRoundId`/`lastRoundId` reproducibility anchors.

> The analysis window is the last `MONITOR_WINDOW_MINUTES` (15 min), so seed with
> `updatedAt:new Date()` and trigger right after.

---

## 5. FFT disk-cache reuse

Trigger the same window again and re-check fm1:

```bash
M 'const b=db.wv_batch_runs.findOne({},{},{sort:{enqueuedAt:-1}}); const j=db.wv_job_runs.findOne({runId:b.runId,featureMode:1}); print("cacheHits="+j.levelScores[0].cacheHits+" cacheMisses="+j.levelScores[0].cacheMisses)'
```

Expected: cold run `0 hits / 2 misses`, warm run `2 hits / 0 misses`. Files
persist at `data/fft-cache/<game>/<fm>/<level>/<power>.bin`.

---

## 6. BullMQ queue in Redis

```bash
docker compose -f docker/docker-compose.yml exec -T redis redis-cli --scan --pattern 'bull:win-verification-convolution:*' | head
```

Expected: per-job keys like `bull:win-verification-convolution:run-m-...:bdg163094:1` plus
`:events` / `:id`.

---

## 7. Cron pause / resume

```bash
curl -s -X POST localhost:3000/win-verification/cron/pause     # {"paused":true,"at":...}
curl -s        localhost:3000/win-verification/cron/status     # paused:true + pausedAt + queueDepth
curl -s -X POST localhost:3000/win-verification/cron/resume    # {"paused":false,...}
```

The flag lives in Redis, so the scheduled `@Cron` skips ticks while paused, and
the state survives a restart.

---

## 8. Watch a job execute in real time

```bash
docker compose -f docker/docker-compose.yml logs -f worker
# JOB START run=… game=bdg163094 fm=1 … → ANOMALY … → JOB DONE … durationMs=…
```

---

## 9. Idempotency / retry safety (unit-proven)

A live BullMQ redelivery is hard to force by hand, so it's covered by tests
(run on the host, not in the container):

```bash
npm test -- run-state            # 7 tests: a replayed job is counted exactly once
npm test -- win-verification.controller
```

---

## 10. Reset between experiments

```bash
M 'db.gameroundhistories.deleteMany({}); db.wv_batch_runs.deleteMany({}); db.wv_job_runs.deleteMany({})'
docker compose -f docker/docker-compose.yml exec -T redis redis-cli flushall      # clears the queue
rm -rf data/fft-cache/*                               # clears FFT cache (optional)
```

---

## What this exercises

producer → queue → worker (round fetch → single labeling pass → worker-thread
convolution → scoring) → idempotent batch/job audit records, plus cron control,
on-disk FFT caching, and anomaly detection.
