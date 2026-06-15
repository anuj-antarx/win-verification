# Win-vector ingestion — end-to-end test kit

Exercises the **format-3 ingestion → validation → normalize-on-read → scoring**
path against **real `bdg163094` data**, fully isolated under a twin game id so the
production game is never touched.

## Why this is safe

Win vectors and rounds are keyed by `gameId`. Everything here lives under
**`bdg163094_test`** (plus a throwaway `bdg163094_bad` for the failure demo).
Nothing reads or writes `bdg163094`'s own vectors/rounds, and `teardown.js`
deletes only the twin ids and then prints `bdg163094`'s surviving counts as proof.

## What it proves

- Format-3 files (scaled-integer copies of `bdg163094`'s vectors) ingest,
  validate, store as raw ints, and **normalize on read** back to the original
  distribution (the generated files round-trip **bit-exactly** — see below).
- The twin scores **identically** to `bdg163094` on the deterministic path and
  statistically on the gamble path (the labeling RNG differs run-to-run).
- No-silent-failures: a broken vector is surfaced loudly (validity endpoint +
  500 on read), never a silent 0.5.

---

## 0. Prereqs

Stack running (HTTP on `localhost:3000`). This stack uses the **external rgs
MongoDB** (replica-set container `rgs-mongodb-1`, user `rgs`), not a local mongo
service. Define this `Mfile` helper, which runs a script in **file mode** (copy
into the container, then `mongosh --file`):

```bash
Mfile(){ docker cp "$1" rgs-mongodb-1:/tmp/_m.js && docker exec -i rgs-mongodb-1 mongosh "mongodb://rgs:rgsdev@localhost:27017/rgs?authSource=admin&directConnection=true" --quiet --file /tmp/_m.js; }
```

> Use `Mfile copy-rounds.js` — do **not** paste a script into an interactive
> `mongosh` prompt: the REPL evaluates line-by-line and chokes on the multi-line
> aggregates ("Invalid REPL keyword" / "Unexpected token"). File mode parses the
> whole script at once. `Mfile` is a shell function — define it in the same
> terminal first (else `Mfile: command not found`). If a failover makes
> `rgs-mongodb-1` a secondary, swap the URI for the replica-set form:
> `"mongodb://rgs:rgsdev@mongodb:27017,mongodb2:27017/rgs?authSource=admin&replicaSet=rs0"`.

Generate the 13 format-3 vector files from `bdg163094`'s JSONs (host, repo root):

```bash
node test/e2e-winvector/gen-format3.js     # → test/e2e-winvector/vectors/*.format3.txt + manifest.json
cd test/e2e-winvector
```

> The generator multiplies the normalized floats by 1e12 and rounds to integers.
> Round-trip is exact: parse → normalize reproduces the source to double
> precision, so the twin's scores match `bdg163094`'s (not merely approximate).

---

## 1. Create the twin game

```bash
curl -s -X POST localhost:3000/games -H 'Content-Type: application/json' \
  -d @testgame-config.json | jq '{gameId, featureModes, gambleLevels, maxDistSize}'
```

> Note: while `bdg163094_test` exists, scheduled/`trigger` batch runs will also
> enqueue it (it's a real config). Harmless; `teardown.js` removes it.

## 2. Ingest all 13 format-3 vectors (POST /win-vectors/ingest)

```bash
for row in $(jq -c '.[]' vectors/manifest.json); do
  fm=$(echo "$row" | jq .featureMode); lvl=$(echo "$row" | jq .gambleLevel)
  f=$(echo "$row" | jq -r .file)
  jq -n --arg c "$(cat "vectors/$f")" --argjson fm "$fm" --argjson lvl "$lvl" \
     '{gameId:"bdg163094_test",featureMode:$fm,gambleLevel:$lvl,resolution:0.1,content:$c}' \
  | curl -s -X POST localhost:3000/win-vectors/ingest -H 'Content-Type: application/json' -d @- \
  | jq -c "{fm:$fm,lvl:$lvl,stats:.}"
done
```

Each response is the preview stats `{sum, nonZero, maxWin, mean, length, resolution}`.
A malformed upload is rejected with a precise 400 — try it:

```bash
jq -n '{gameId:"bdg163094_test",featureMode:0,gambleLevel:1,resolution:0.1,content:"0.0;5;3"}' \
  | curl -s -X POST localhost:3000/win-vectors/ingest -d @- -H 'Content-Type: application/json' | jq .message
# → "...line 1: expected \"multiplier;weight\"..."
```

You can also do this in the UI: **Win Vectors** page → pick game/fm/level/resolution,
drag a `vectors/*.format3.txt` file, **Ingest**.

## 3. Validate + view (normalize-on-read proof)

```bash
# All twin vectors valid, with stats:
curl -s localhost:3000/win-vectors/validate | jq '[.[] | select(.gameId=="bdg163094_test")]'

# Stored as raw ints but served NORMALIZED (Σ prob ≈ 1):
curl -s localhost:3000/win-vectors/bdg163094_test/0/1 \
  | jq '{resolution, bins:(.prob|length), sum:(.prob|add)}'
# → sum ≈ 1.0
```

## 4. Copy real rounds into the twin

```bash
Mfile copy-rounds.js
# prints the copied count and the updatedAt range — note it for the window below.
```

## 5. Score the twin and compare to bdg163094

Pick a `START`/`END` inside the printed `updatedAt` range (a 1-day window keeps
K small and scoring fast; the full range has 277k rounds → a huge convolution):

```bash
START=2026-03-01T00:00:00Z; END=2026-03-02T00:00:00Z   # adjust to your data range
W="startTime=$START&endTime=$END"
for fm in 0 1 2 3 4 5; do
  echo "fm=$fm"
  echo "  real: $(curl -s "localhost:3000/win-verification?gameId=bdg163094&featureMode=$fm&$W" \
            | jq -c '.levelScores | map({l:.level,status,score,a:.isAnomaly})')"
  echo "  twin: $(curl -s "localhost:3000/win-verification?gameId=bdg163094_test&featureMode=$fm&$W" \
            | jq -c '.levelScores | map({l:.level,status,score,a:.isAnomaly})')"
done
```

Every level shows `status:"scored"`. Real vs twin match exactly where labeling is
deterministic (no gamble rounds → single bucket) and track closely otherwise
(the gamble-labeling `Math.random()` differs per run — true for `bdg163094`
re-runs too).

## 6. No-silent-failures (loud on broken data)

```bash
Mfile insert-invalid-demo.js
curl -s localhost:3000/win-vectors/validate | jq '.[] | select(.gameId=="bdg163094_bad")'
# → { valid:false, problems:["total weight is zero — cannot normalise"], stats:{sum:0,...} }
curl -s -o /dev/null -w "%{http_code}\n" localhost:3000/win-vectors/bdg163094_bad/0/1
# → 500  (loud failure, never a silent 0.5)
```

> The per-level `status:"no-winvector" | "invalid-distribution" | "error"` in a
> real scoring run, plus the race-safe job **Retry**, are covered by the unit
> suite (`win-verification.service.spec`, `run-state.service.spec`,
> `distribution.service.spec`). To see Retry live, open the **Runs** drawer on a
> batch with a failed job and click **Retry**.

## 7. Teardown (and prove isolation)

```bash
Mfile teardown.js
# → removed N vectors/rounds/config; bdg163094 vectors/rounds/config still present.
```
