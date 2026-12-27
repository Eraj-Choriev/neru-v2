#!/usr/bin/env node
// Checks every external service the app depends on, in parallel.
//
//   node scripts/healthcheck.mjs                    report; exit 1 on a failure
//   node scripts/healthcheck.mjs --update-catalog   also fold the live station
//        list into data/station-catalog.json, the memory of stations that the
//        operator's feed drops while they are switched off (see js/api.js)
//
// Behind an HTTP proxy run it with NODE_USE_ENV_PROXY=1. The 2GIS key is read
// from js/config.js and is never printed.

import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const read = (path) => readFileSync(resolve(root, path), 'utf8');
const CATALOG = resolve(root, 'data/station-catalog.json');
const CATALOG_TTL_DAYS = 120; // same as CATALOG_TTL_MS in js/api.js
const KEY_WARN_DAYS = 30;
const NO_ADDRESS = /^адрес+ не указан/i; // same as normalizeStation() in js/api.js

/** One retry when the connection itself fails; an HTTP error is an answer. */
const get = async (url) => {
  const attempt = () => fetch(url, { signal: AbortSignal.timeout(20000) });
  const response = await attempt().catch(attempt);
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response;
};
const json = async (url) => (await get(url)).json();

let powers = null;
const readCatalog = () => (existsSync(CATALOG) ? JSON.parse(readFileSync(CATALOG, 'utf8')).stations : []);

/** Each check returns a summary, or { warn } for "works, but act on this". */
const checks = {
  'Stations feed': async () => {
    const data = await json('https://api.parking.dc.tj/api/v1/getMarkerPower');
    if (Number(data.code) !== 200 || !Array.isArray(data.powers)) throw new Error('unexpected shape');
    powers = data.powers;
    const sockets = powers.flatMap((s) => s.connectors_info || []);
    const known = new Set(['Available', 'Charging', 'Start charging']);
    const odd = [...new Set(sockets.map((c) => c.status).filter((s) => !known.has(s)))];
    const live = new Set(powers.map((s) => String(s.id)));
    const off = readCatalog().filter(([id]) => !live.has(String(id))).length;
    const text = `${powers.length} stations, ${sockets.length} connectors, ` +
      `${sockets.filter((c) => c.status === 'Available').length} free, ${off} known but off`;
    if (!powers.length) return { warn: 'the feed is empty' };
    return odd.length ? { warn: `${text}; unknown statuses: ${odd.join(', ')}` } : text;
  },
  'Parking feed': async () => {
    const data = await json('https://api.parking.dc.tj/api/v1/getMarkerParking');
    if (Number(data.code) !== 200 || !data.parks?.length) throw new Error('unexpected shape');
    return `${data.parks.length} zones`;
  },
  '2GIS map key': async () => {
    const key = read('js/config.js').match(/key:\s*"([^"]+)"/)?.[1];
    if (!key) throw new Error('js/config.js has no key');
    const { result } = await json(`https://keys.api.2gis.com/public/v1/keys/${key}/services/mapgl-js-api`);
    if (!result?.is_active || result.service?.status?.code !== 'ok') throw new Error('the key is not active');
    if (!result.deactivation_time) return 'active, no expiry date';
    const days = Math.floor((new Date(result.deactivation_time) - Date.now()) / 86400000);
    const text = `active until ${result.deactivation_time.slice(0, 10)} (${days} days)`;
    return days < KEY_WARN_DAYS ? { warn: `${text} — replace it before the map goes blank` } : text;
  },
  '2GIS MapGL loader': async () => `${Math.round((await (await get('https://mapgl.2gis.com/api/js/v1')).text()).length / 1024)} KB`,
  'Clusterer + SRI': async () => {
    const [, url, integrity] = read('index.html').match(/src="(https:\/\/unpkg\.com\/@2gis\/mapgl-clusterer[^"]+)" integrity="([^"]+)"/);
    const body = Buffer.from(await (await get(url)).arrayBuffer());
    if (`sha384-${createHash('sha384').update(body).digest('base64')}` !== integrity) throw new Error('hash mismatch: browsers will refuse the script');
    return 'hash matches';
  },
  'OSRM route': async () => {
    const data = await json('https://router.project-osrm.org/route/v1/driving/68.78,38.56;68.80,38.58?overview=false');
    if (data.code !== 'Ok') throw new Error(data.code);
    return `${(data.routes[0].distance / 1000).toFixed(1)} km test route`;
  },
  'OSRM drive-time table': async () => {
    const data = await json('https://router.project-osrm.org/table/v1/driving/68.78,38.56;68.80,38.58?sources=0');
    if (data.code !== 'Ok') throw new Error(data.code);
    return 'ok';
  },
};

const results = await Promise.all(Object.entries(checks).map(async ([name, run]) => {
  const started = Date.now();
  try {
    const out = await run();
    return { name, icon: out?.warn ? '⚠' : '✔', text: out?.warn || out, ms: Date.now() - started };
  } catch (error) {
    return { name, icon: '✖', text: error.cause?.code || error.message, ms: Date.now() - started };
  }
}));
for (const r of results) console.log(`${r.icon} ${r.name.padEnd(22)} ${r.text}  [${r.ms} ms]`);

if (process.argv.includes('--update-catalog')) {
  if (!powers?.length) {
    console.error('✖ Catalogue left as it is: no station list to fold in.');
  } else {
    const now = Math.floor(Date.now() / 1000);
    const rows = new Map(readCatalog().map((row) => [String(row[0]), row]));
    const before = rows.size;
    for (const s of powers) {
      const lat = Number.parseFloat(s.marker1), lng = Number.parseFloat(s.marker2);
      if (!Number.isFinite(lat) || !Number.isFinite(lng) || (lat === 0 && lng === 0)) continue;
      rows.set(String(s.id), [String(s.id), s.name, s.address === s.name || NO_ADDRESS.test(s.address) ? '' : s.address || '',
        +lat.toFixed(6), +lng.toFixed(6), Number.parseInt(s.connector_capacity, 10) || 0,
        Number.parseFloat(s.TariffValue) || 0, s.connectors_info?.length || 0, s.work_schedule || '', now]);
    }
    const kept = [...rows.values()]
      .filter((row) => now - row[9] <= CATALOG_TTL_DAYS * 86400)
      .sort((a, b) => Number(a[0]) - Number(b[0]));
    writeFileSync(CATALOG, `{"v":1,"stations":[\n${kept.map((row) => JSON.stringify(row)).join(',\n')}\n]}\n`);
    console.log(`✔ data/station-catalog.json: ${before} → ${kept.length} stations`);
  }
}

process.exitCode = results.some((r) => r.icon === '✖') ? 1 : 0;
