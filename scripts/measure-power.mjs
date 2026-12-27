#!/usr/bin/env node
// Watches the live feed and records what each station really delivers.
//
//   node scripts/measure-power.mjs --minutes 90            watch, then report
//   node scripts/measure-power.mjs --minutes 90 --save     … and fold the result
//                                       into data/station-power.json
//
// The arithmetic is js/power.js itself, run here on the same 30 s polls the app
// makes, so a phone that has never watched a charge starts from this file.
// Run it between 08:00 and 22:00 in Dushanbe: outside those hours nobody is
// charging and there is nothing to measure. Behind a proxy prefix it with
// NODE_USE_ENV_PROXY=1.

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const FILE = resolve(root, 'data/station-power.json');
const POLL_MS = 30000;
const flag = process.argv.indexOf('--minutes');
const minutes = flag > 0 ? Number(process.argv[flag + 1]) : 30;
if (!(minutes > 0)) { console.error('--minutes needs a positive number'); process.exit(2); }

const page = vm.createContext({
  console, Date, Intl, URL,
  localStorage: { getItem: () => null, setItem() {} },
  window: { dispatchEvent() {} },
});
for (const file of ['js/api.js', 'js/power.js']) vm.runInContext(readFileSync(resolve(root, file), 'utf8'), page);
const { api, meter } = vm.runInContext('({ api: stationAPI, meter: powerMeter })', page);
if (existsSync(FILE)) meter.merge(JSON.parse(readFileSync(FILE, 'utf8')));

const seen = new Map(); // "station:plug:started" → { kw, shared, rated }
const until = Date.now() + minutes * 60000;
let polls = 0, failed = 0;
while (Date.now() < until) {
  const started = Date.now();
  try {
    const response = await fetch('https://api.parking.dc.tj/api/v1/getMarkerPower', { signal: AbortSignal.timeout(20000) });
    const { powers } = await response.json();
    const stations = powers.map((raw) => api.normalizeStation(raw)).filter(Boolean);
    meter.observe(stations, Date.now());
    polls++;
    for (const s of stations) {
      for (const c of s.connectors) {
        const row = meter.sessions.get(`${s.id}:${c.id}`)?.row;
        if (row) seen.set(`${s.id}:${c.id}:${row[2]}`, { kw: row[0], shared: row[1], rated: s.capacityKw });
      }
    }
    if (polls % 10 === 1) {
      const plugs = stations.flatMap((s) => s.connectors);
      console.log(`${new Date().toISOString().slice(11, 16)}Z  ${stations.length} stations, ${plugs.filter((c) => c.isCharging).length}/${plugs.length} plugs charging, ${seen.size} charges measured`);
    }
  } catch (error) {
    failed++;
    console.error(`poll failed: ${error.cause?.code || error.message}`);
  }
  await new Promise((done) => setTimeout(done, Math.max(0, POLL_MS - (Date.now() - started))));
}

const all = [...seen.values()];
const describe = (name, rows) => {
  if (!rows.length) return console.log(`${name.padEnd(28)} no charges`);
  const v = rows.map((r) => r.kw).sort((a, b) => a - b);
  const at = (q) => v[Math.min(v.length - 1, Math.floor(v.length * q))];
  console.log(`${name.padEnd(28)} n=${String(v.length).padEnd(4)} median ${at(0.5)} kW, middle half ${at(0.25)}–${at(0.75)}, max ${v.at(-1)}`);
};
console.log(`\n${polls} polls, ${failed} failed`);
describe('all', all);
describe('neighbour plug idle', all.filter((r) => !r.shared));
describe('neighbour plug charging', all.filter((r) => r.shared));

if (process.argv.includes('--save')) {
  const rows = [...meter.history].sort((a, b) => Number(a[0]) - Number(b[0]));
  if (!rows.length) console.log('nothing measured: data/station-power.json left as it is');
  else {
    writeFileSync(FILE, `{"v":1,"st":{\n${rows.map(([id, r]) => `${JSON.stringify(id)}:${JSON.stringify(r)}`).join(',\n')}\n}}\n`);
    console.log(`data/station-power.json: ${rows.length} stations`);
  }
}
