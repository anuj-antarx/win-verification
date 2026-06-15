# Win Vector File Format

Place one JSON file per game/featureMode/gambleLevel combination here.
Files are loaded on startup when `WIN_VECTOR_DIR` is set in `.env`.

## File naming
Any `.json` filename works. Suggested convention:
```
{gameId}_fm{featureMode}_lvl{gambleLevel}.json
```
Example: `bdg163094_fm0_lvl1.json`

## File schema
```json
{
  "gameId":      "bdg163094",
  "featureMode": 0,
  "gambleLevel": 1,
  "prob":        [76143766, 0, 0, 0, 0, 2635422, ...],
  "resolution":  0.1
}
```

| Field        | Type       | Required | Notes                                     |
|--------------|------------|----------|-------------------------------------------|
| gameId       | string     | yes      | Must match a configured game              |
| featureMode  | integer    | yes      | 0–5                                       |
| gambleLevel  | integer    | yes      | 1–3                                       |
| prob         | number[]   | yes      | Raw integer weights; normalised on ingest |
| resolution   | number     | no       | Bet-multiple step size; default 0.1       |

## Notes
- Files are **upserted** — re-running overwrites existing vectors and invalidates cache.
- Non-JSON files in this directory are silently ignored.
- These files are for local development only. In production, use `POST /win-vectors`.
