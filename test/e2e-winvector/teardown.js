// Remove ALL test-twin / demo data and prove the production game is untouched.
const rgs = db.getSiblingDB('rgs');

const v = rgs.winvectors.deleteMany({ gameId: { $in: ['bdg163094_test', 'bdg163094_bad'] } }).deletedCount;
const r = rgs.gameroundhistories.deleteMany({ gameId: 'bdg163094_test' }).deletedCount;
const g = rgs.gameconfigs.deleteMany({ gameId: { $in: ['bdg163094_test', 'bdg163094_bad'] } }).deletedCount;

print(`removed: ${v} vector(s), ${r} round(s), ${g} game config(s)`);
print(`bdg163094 vectors still present: ${rgs.winvectors.countDocuments({ gameId: 'bdg163094' })}`);
print(`bdg163094 rounds still present:  ${rgs.gameroundhistories.countDocuments({ gameId: 'bdg163094' })}`);
print(`bdg163094 config still present:  ${rgs.gameconfigs.countDocuments({ gameId: 'bdg163094' })}`);
