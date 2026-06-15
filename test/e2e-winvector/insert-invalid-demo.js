// Demonstrate the no-silent-failures READ path: insert a structurally-broken
// win vector DIRECTLY into Mongo (bypassing ingest validation, which would
// reject it), under a throwaway game id. Then:
//   GET /win-vectors/validate            → shows it invalid + the reason
//   GET /win-vectors/bdg163094_bad/0/1   → 500 (loud), never a silent score
// Cleaned up by teardown.js.
const rgs = db.getSiblingDB('rgs');
rgs.winvectors.updateOne(
  { gameId: 'bdg163094_bad', featureMode: 0, gambleLevel: 1 },
  { $set: { prob: [0, 0, 0], resolution: 0.1 }, $setOnInsert: { createdAt: new Date() } },
  { upsert: true },
);
print('inserted invalid all-zero vector for bdg163094_bad fm0 lvl1');
