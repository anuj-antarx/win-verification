#!/usr/bin/env node
const fs = require('fs');
const path = require('path');

const SRC_DIR = path.resolve(__dirname, '../data/win-vectors/client-data');
const DEST_DIR = path.resolve(__dirname, '../data/win-vectors');
const GAME_ID = 'bdg163094';
const RESOLUTION = 0.1;
const TARGET_LEN = 50001;

const FM_MAP = {
  Regular1: 0,
  Boost1: 1,
  WildSpin1: 2,
  FB1: 3,
  FB2: 4,
  FB3: 5,
};

function parseFilename(name) {
  const m = name.match(/^RedneckDynamite_([A-Za-z0-9]+)(?:_Gamble(\d+))?_94%_1Dist\.output$/);
  if (!m) return null;
  const [, tag, gambleStr] = m;
  if (!(tag in FM_MAP)) return null;
  const featureMode = FM_MAP[tag];
  // No Gamble suffix → mode does not offer gambling; per client, the single
  // distribution semantically *is* Level1Dist.
  const gambleLevel = gambleStr === undefined ? 1 : parseInt(gambleStr, 10) + 1;
  return { featureMode, gambleLevel };
}

const files = fs
  .readdirSync(SRC_DIR)
  .filter((f) => f.startsWith('RedneckDynamite_') && f.endsWith('.output'));

let written = 0;
const rows = [];
for (const f of files) {
  const meta = parseFilename(f);
  if (!meta) {
    console.warn(`SKIP (unrecognised name): ${f}`);
    continue;
  }
  const { featureMode, gambleLevel } = meta;
  const raw = fs.readFileSync(path.join(SRC_DIR, f), 'utf8').trim();
  const prob = JSON.parse(raw);
  if (!Array.isArray(prob)) throw new Error(`Not an array: ${f}`);
  const origLen = prob.length;
  if (origLen > TARGET_LEN) {
    throw new Error(`${f}: length ${origLen} exceeds target ${TARGET_LEN}`);
  }
  while (prob.length < TARGET_LEN) prob.push(0);
  const sum = prob.reduce((a, b) => a + b, 0);
  const out = {
    gameId: GAME_ID,
    featureMode,
    gambleLevel,
    prob,
    resolution: RESOLUTION,
  };
  const outName = `${GAME_ID}_fm${featureMode}_lvl${gambleLevel}.json`;
  fs.writeFileSync(path.join(DEST_DIR, outName), JSON.stringify(out));
  rows.push({ src: f, out: outName, featureMode, gambleLevel, origLen, len: prob.length, sum: sum.toFixed(6) });
  written++;
}

rows.sort((a, b) => a.featureMode - b.featureMode || a.gambleLevel - b.gambleLevel);
console.table(rows);
console.log(`\nWrote ${written} JSON file(s) to ${DEST_DIR}`);
