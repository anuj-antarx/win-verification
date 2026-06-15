# Win Verification Service

Statistical win-verification service for slot games. It scores observed round
outcomes for a `(game, featureMode, gambleLevel)` against the game's theoretical
win-distribution and flags anomalies — i.e. it checks that realised play matches
the certified Return-To-Player model.

## How it works

- **Win vectors** — the per-level payout distribution is ingested from the
  client's sparse `multiplier;weight` format, normalised on read, and stored in
  Mongo (`winvectors`).
- **Convolution engine** — to score `N` rounds the single-round distribution is
  self-convolved `N` times via FFT. Power-of-two convolutions are cached on disk
  (and reused across runs) so repeated scoring is cheap. A small native addon
  (`native/fft.cpp`) backs the hot path.
- **Scoring** — the observed total for a level is located on the convolved
  distribution to produce `P[X ≥ observed]`; values outside the configured
  bounds are flagged as anomalies.
- **Execution paths** — scoring runs either synchronously over an explicit
  window (on-demand) or as parallel BullMQ jobs (one per `game × featureMode`)
  driven by a scheduled cron sweep, with per-job and per-batch run state logged
  to Mongo.

## Layout

| Path | Purpose |
|------|---------|
| `src/win-verification` | HTTP API, cron sweep, on-demand scoring |
| `src/distribution` | win-vector ingest, storage, validation |
| `src/fft` | FFT convolution + on-disk power cache |
| `src/games` | game registry (`wv_game_configs`) |
| `src/producer`, `src/worker` | BullMQ enqueue + job processing |
| `src/run-state` | batch / job / on-demand run logs |
| `native` | native FFT addon |
| `scripts` | game-config seeding, cache/precompute utilities |
| `k8s` | http + worker deployments, cron, cache PVC |

## Running locally

```bash
npm ci
docker compose -f docker/docker-compose.yml up --build   # redis + http (:80, internal) + worker
node scripts/seed-game-configs.js                        # seed the games registry
```

The HTTP API is reachable on the compose network as `win-verification` (it is
not published to the host). See `TESTING.md` for the end-to-end flow and
`docs/DESIGN_DECISIONS.md` for the rationale behind the cache, queueing, and
win-vector format choices.
