/**
 * Generate format-3 (`multiplier;weight` per line) win-vector files for the E2E
 * test twin game from bdg163094's normalized win-vector JSONs.
 *
 * Why scale: the only win-vector data that exists (the seeded JSONs and the
 * client-data/*.output files) is NORMALIZED FLOATS (Σ=1). Format-3 stores RAW
 * INTEGER weights and the app normalizes on read, so we multiply by a large
 * SCALE and round to integers. Because absolute scale is irrelevant after
 * normalize-on-read, the test twin's distributions — and therefore its scores —
 * reproduce bdg163094's to within rounding (~1/SCALE relative).
 *
 * Usage (from repo root):  node test/e2e-winvector/gen-format3.js
 * Output:  test/e2e-winvector/vectors/<...>.format3.txt  +  manifest.json
 */
const fs = require('fs');
const path = require('path');

const SRC_DIR = path.resolve(__dirname, '../../data/win-vectors');
const OUT_DIR = path.resolve(__dirname, 'vectors');
const SCALE = 1e12; // max weight ~0.87e12 < 2^53; preserves mass down to ~1e-12

fs.mkdirSync(OUT_DIR, { recursive: true });

const files = fs
  .readdirSync(SRC_DIR)
  .filter((f) => /^bdg163094_fm\d+_lvl\d+\.json$/.test(f))
  .sort();

if (files.length === 0) {
  console.error(`No bdg163094_fm*_lvl*.json files found in ${SRC_DIR}`);
  process.exit(1);
}

const manifest = [];
for (const f of files) {
  const d = JSON.parse(fs.readFileSync(path.join(SRC_DIR, f), 'utf8'));
  const prob = d.prob;
  const res = d.resolution ?? 0.1;

  const lines = [];
  let sum = 0;
  let nonZero = 0;
  let maxMult = 0;
  for (let i = 0; i < prob.length; i++) {
    const w = Math.round(prob[i] * SCALE);
    if (w <= 0) continue;
    const mult = Math.round(i * res * 10) / 10; // clean multiple of resolution
    lines.push(`${mult};${w},`);
    sum += w;
    nonZero++;
    if (mult > maxMult) maxMult = mult;
  }

  const out = `${f.replace(/\.json$/, '')}.format3.txt`;
  fs.writeFileSync(path.join(OUT_DIR, out), lines.join('\n') + '\n');
  manifest.push({
    file: out,
    gameId: 'bdg163094_test',
    featureMode: d.featureMode,
    gambleLevel: d.gambleLevel,
    resolution: res,
    nonZero,
    sum,
    maxWin: maxMult,
  });
}

fs.writeFileSync(path.join(OUT_DIR, 'manifest.json'), JSON.stringify(manifest, null, 2));
console.log(`Wrote ${manifest.length} format-3 file(s) to ${OUT_DIR}`);
console.table(
  manifest.map((m) => ({ file: m.file, fm: m.featureMode, lvl: m.gambleLevel, nonZero: m.nonZero, maxWin: m.maxWin })),
);
