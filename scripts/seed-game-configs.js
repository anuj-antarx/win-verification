/**
 * Seed game configs into the win-verification-owned `wv_game_configs` collection.
 *
 * Replaces the old boot-time auto-seed (GamesService.seedIfEmpty was removed):
 * seeding is now explicit and operator-run, and it only ever writes
 * `wv_game_configs` — never the rgs platform's separate `gameconfigs`
 * collection. Idempotent: upserts by gameId.
 *
 * Usage:
 *   MONGO_URI="mongodb://…/rgs?…" node scripts/seed-game-configs.js [configs.json]
 *
 * Default config file: scripts/game-configs.seed.json.
 *
 * In the Docker stack (rgs Mongo only reachable inside the network), run it from
 * the app container, which already has MONGO_URI + node_modules:
 *   docker cp scripts/seed-game-configs.js  win-verification-http-1:/app/seed.js
 *   docker cp scripts/game-configs.seed.json win-verification-http-1:/app/game-configs.seed.json
 *   docker exec win-verification-http-1 node /app/seed.js
 */
const fs = require('fs');
const path = require('path');
const { MongoClient } = require('mongodb');

const COLLECTION = 'wv_game_configs';
const REQUIRED = [
  'gameId',
  'featureModes',
  'creditsPerBet',
  'allowedGambleModes',
  'gambleLevels',
  'maxDistSize',
];

async function main() {
  const uri = process.env.MONGO_URI;
  if (!uri) {
    console.error('MONGO_URI env var is required (same value the app uses).');
    process.exit(1);
  }

  const file = process.argv[2] || path.join(__dirname, 'game-configs.seed.json');
  let configs;
  try {
    configs = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    console.error(`Cannot read configs from ${file}: ${e.message}`);
    process.exit(1);
  }
  if (!Array.isArray(configs)) {
    console.error(`${file} must be a JSON array of game configs.`);
    process.exit(1);
  }

  // Validate every config BEFORE touching the DB — fail loud, never half-seed.
  configs.forEach((c, i) => {
    const missing = REQUIRED.filter((k) => c[k] === undefined);
    if (missing.length) {
      console.error(`config #${i} (${c.gameId ?? '?'}) missing: ${missing.join(', ')}`);
      process.exit(1);
    }
  });

  const client = await MongoClient.connect(uri);
  try {
    const db = client.db();
    const col = db.collection(COLLECTION);
    for (const cfg of configs) {
      const now = new Date();
      const res = await col.updateOne(
        { gameId: cfg.gameId },
        { $set: { ...cfg, updatedAt: now }, $setOnInsert: { createdAt: now } },
        { upsert: true },
      );
      const how = res.upsertedCount ? 'inserted' : 'updated';
      console.log(`${how} ${cfg.gameId} -> ${db.databaseName}.${COLLECTION}`);
    }
    console.log(`Done: seeded ${configs.length} config(s) into ${COLLECTION}.`);
  } finally {
    await client.close();
  }
}

main().catch((e) => {
  console.error('seed failed:', e.message);
  process.exit(1);
});
