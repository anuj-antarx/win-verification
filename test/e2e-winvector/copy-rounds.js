// Copy bdg163094's REAL rounds into the test twin game id so the E2E test scores
// against real play data. Run with mongosh against the `rgs` DB (see README).
// Idempotent: clears any prior twin rounds first. Batched for large collections.
const SRC = 'bdg163094';
const DST = 'bdg163094_test';
const rgs = db.getSiblingDB('rgs');

rgs.gameroundhistories.deleteMany({ gameId: DST });

const cur = rgs.gameroundhistories.find({ gameId: SRC });
let batch = [];
let copied = 0;
while (cur.hasNext()) {
  const d = cur.next();
  delete d._id; // let Mongo assign a fresh _id for the copy
  d.gameId = DST;
  // gameroundhistories has a UNIQUE index on roundId; the copies must not reuse
  // the originals' ids. Prefixing keeps them unique and clearly test-owned
  // (scoring never reads roundId). Idempotent re-runs delete the DST rounds
  // first, so the prefixed ids are regenerated cleanly.
  if (d.roundId !== undefined) d.roundId = 'tcopy-' + d.roundId;
  batch.push(d);
  if (batch.length === 1000) {
    rgs.gameroundhistories.insertMany(batch, { ordered: false });
    copied += batch.length;
    batch = [];
  }
}
if (batch.length) {
  rgs.gameroundhistories.insertMany(batch, { ordered: false });
  copied += batch.length;
}

print(`copied ${copied} rounds: ${SRC} -> ${DST}`);
print(`twin round count: ${rgs.gameroundhistories.countDocuments({ gameId: DST })}`);

const range = rgs.gameroundhistories
  .aggregate([
    { $match: { gameId: DST } },
    { $group: { _id: null, min: { $min: '$updatedAt' }, max: { $max: '$updatedAt' } } },
  ])
  .toArray()[0];
print(
  range
    ? `updatedAt range (use for the monitor window): ${range.min.toISOString()} .. ${range.max.toISOString()}`
    : 'no rounds found for the source game',
);
