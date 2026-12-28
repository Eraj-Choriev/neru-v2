// Real power, live split, switched-off sites, parking regions, recorded voice.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');

const NOON = Date.UTC(2026, 11, 28, 7); // 12:00 in Dushanbe
const hoursLater = (h) => NOON + h * 3600000;

function context(files, extra = {}) {
  const store = new Map(Object.entries(extra.stored || {}));
  const c = vm.createContext({
    console: { log() {}, warn() {}, error() {} }, setTimeout, clearTimeout, AbortController, Intl, Date,
    localStorage: { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)) },
    window: { dispatchEvent() {}, addEventListener() {} }, document: { addEventListener() {} }, CustomEvent: class {},
    i18n: { t: (k) => k, tIn: (_l, k) => k, currentLang: 'ru' }, ...extra,
  });
  for (const f of files) vm.runInContext(fs.readFileSync(f, 'utf8'), c);
  c.store = store;
  c.run = (code) => vm.runInContext(code, c);
  return c;
}
const plug = (id, level, status = level == null ? 'free' : 'charging') => ({
  id, chargeLevel: level ?? 0, isAvailable: status === 'free', isCharging: status === 'charging', isStarting: status === 'starting',
});
const station = (id, plugs, extra = {}) => ({
  id, name: `S${id}`, siteKey: `s${id}`, siteName: `S${id}`, capacityKw: 120, schedule: '08:00-22:00', isClosed: false,
  connectors: plugs, totalConnectors: plugs.length, freeConnectors: plugs.filter((p) => p.isAvailable).length,
  hasAvailable: plugs.some((p) => p.isAvailable), ...extra,
});

/** Polls every 30 s for `minutes`; `level(min)` is the battery of plug 1. */
function watch(c, level, minutes, { from = NOON, id = '1', neighbour = null } = {}) {
  let last;
  for (let i = 0; i <= minutes * 2; i++) {
    last = station(id, [plug(1, Math.floor(level(i / 2))), plug(2, neighbour)]);
    c.s = [last]; c.now = from + i * 30000;
    c.run('powerMeter.observe(s, now)');
  }
  return last;
}

test('power is measured from how fast the battery fills', () => {
  const c = context(['js/power.js']);
  // 60 kW into 60 kWh is 1.67 % a minute.
  c.st = watch(c, (m) => 20.3 + m * 100 / 60, 2);
  assert.equal(c.run('powerMeter.plug(st, st.connectors[0])'), null, 'nothing is claimed after two minutes');
  c.st = watch(c, (m) => 20.3 + m * 100 / 60, 10, { from: hoursLater(1) });
  const now = c.run('powerMeter.plug(st, st.connectors[0])');
  assert.ok(Math.abs(now.kw - 60) <= 4, `got ${now.kw}`);
  assert.ok(Math.abs(now.to80 - 26) <= 2, `got ${now.to80}`);
  assert.equal(c.run('powerMeter.plug(st, st.connectors[1])'), null, 'a free plug has no power');
});

test('power follows a car that slows down, and never exceeds the nameplate', () => {
  const c = context(['js/power.js']);
  c.st = watch(c, (m) => 20 + Math.min(m, 6) * 2, 16); // six fast minutes, then nothing
  assert.ok(c.run('powerMeter.plug(st, st.connectors[0]).kw') < 45);
  c.st = watch(c, (m) => 10 + m * 6, 8, { from: hoursLater(1) }); // a hybrid's tiny battery
  assert.equal(c.run('powerMeter.plug(st, st.connectors[0]).kw'), 120);
});

test('the list of charging cars is led by readings that describe the station', () => {
  const c = context(['js/power.js']);
  const at = (id, from, perMin) => (m) => [id, Math.floor(from + m * perMin)];
  const cars = [at('full', 82, 2), at('slow', 30, 1), at('fast', 30, 1.5)];
  for (let i = 0; i <= 16; i++) {
    c.s = [...cars.map((f) => f(i / 2)).map(([id, l]) => station(id, [plug(1, l)])), station('new', [plug(1, 50)])]; c.now = NOON + i * 30000;
    c.run('powerMeter.observe(s, now)');
  }
  assert.equal(c.run('powerMeter.active(s).map((x) => x.station.id).join()'), 'fast,slow,full,new');
});

test('another car on the same plug starts a new measurement', () => {
  const c = context(['js/power.js']);
  watch(c, (m) => 40 + m * 2, 10);
  c.st = watch(c, () => 15, 0, { from: NOON + 11 * 60000 });
  assert.equal(c.run('powerMeter.plug(st, st.connectors[0])'), null, 'lower level');
  c.st = watch(c, () => 95, 0, { from: NOON + 11.5 * 60000 });
  assert.equal(c.run('powerMeter.plug(st, st.connectors[0])'), null, 'impossible jump');
});

test('the live feed: levels are strings, and null means unknown, not empty', () => {
  const c = context(['js/api.js', 'js/power.js'], { fetch: async () => ({ ok: false }) });
  const raw = (level) => ({ id: '1', name: 'A', marker1: '38.56', marker2: '68.77', connector_capacity: '120W', work_schedule: 'от 08:00 до 22:00', connectors_info: [{ connector_id: 1, status: 'Charging', charging_level: level }] });
  for (let i = 0; i <= 20; i++) {
    c.r = raw(i === 9 || i === 14 ? null : `${20 + i}.0`); c.now = NOON + i * 30000;
    c.run('st = stationAPI.normalizeStation(r); powerMeter.observe([st], now)');
  }
  assert.equal(c.run('powerMeter.plug(st, st.connectors[0]).kw'), 72, '2 % a minute, through two missing readings');
  c.r = raw(null);
  assert.equal(c.run('new PowerMeter().plugHtml(stationAPI.normalizeStation(r), stationAPI.normalizeStation(r).connectors[0])'), '');
});

test('a station is judged by several charges; until then by nameplate ÷ plugs', () => {
  const c = context(['js/power.js']);
  c.st = station('1', [plug(1), plug(2)]);
  const expected = () => c.run('powerMeter.expected(st)');
  assert.deepEqual([expected().kw, expected().basis, expected().minutes], [60, 'rated', 30]);
  [1.0, 1.1, 1.2].forEach((perMin, i) => {
    assert.equal(expected().basis, 'rated');
    watch(c, (m) => 20 + m * perMin, 12, { from: hoursLater(i) });
  });
  assert.equal(expected().basis, 'measured');
  assert.equal(expected().n, 3);
  assert.ok(Math.abs(expected().kw - 40) <= 3, `got ${expected().kw}`);
  // Charging above 80 % is slowed by the car and must not be held against the station.
  watch(c, (m) => 85 + m * 0.4, 20, { from: hoursLater(5) });
  assert.equal(expected().n, 3);
  // It survives a reload, and the shipped file is in the same format.
  const again = context(['js/power.js'], { stored: { 'nur-power-v1': c.store.get('nur-power-v1') }, Date: class extends Date { static now() { return hoursLater(6); } } });
  assert.equal(again.run('powerMeter.typical("1").n'), 3);
  assert.equal(JSON.parse(fs.readFileSync('data/station-power.json', 'utf8')).v, 1);
});

test('a station without its own charges gets the usual power of the network, never more than its share', () => {
  const c = context(['js/geolocation.js', 'js/finder.js', 'js/power.js']);
  const charges = (n, kw) => ({ v: 1, st: Object.fromEntries(Array.from({ length: n }, (_, i) => [`n${i}`, [[kw, 0, NOON / 1000 + i]]])) });
  c.big = station('new', [plug(1), plug(2)]); c.small = station('small', [plug(1), plug(2)], { capacityKw: 58 });
  const of = (name) => c.run(`(({ kw, basis, n }) => [kw, basis, n].join())(powerMeter.expected(${name}))`);
  c.few = charges(29, 41); c.many = charges(31, 41); c.now = NOON;
  c.run('powerMeter.merge(few, now)');
  assert.equal(of('big'), '60,rated,0', 'too few charges to speak for the network');
  c.run('powerMeter.merge(many, now)');
  assert.equal(of('big'), '41,network,31');
  assert.equal(of('small'), '29,rated,0', 'half of 58 is already less');
  assert.equal(c.run('stationFinder.slowMinutes(big)'), 0, 'the usual plug is not a slow one');
  assert.ok(c.run('stationFinder.slowMinutes(small)') > 5);
});

test('three charges do not make a station weak: its figure leans on the network until it has more', () => {
  const c = context(['js/power.js']);
  const rows = (n, kw, from) => Array.from({ length: n }, (_, i) => [kw, 0, NOON / 1000 + from + i]);
  c.now = NOON;
  c.data = { v: 1, st: { ...Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`n${i}`, rows(6, 42, i * 10)])), few: rows(3, 18, 500), many: rows(12, 18, 600) } };
  c.run('powerMeter.merge(data, now)');
  assert.equal(c.run('powerMeter.network().kw'), 42);
  assert.equal(c.run('powerMeter.typical("few").kw'), 33);
  assert.equal(c.run('powerMeter.typical("many").kw'), 25);
  assert.equal(c.run('powerMeter.typical("n1").kw'), 42);
});

test('the shipped measurements speak for the network', () => {
  const c = context(['js/power.js']);
  c.seed = JSON.parse(fs.readFileSync('data/station-power.json', 'utf8'));
  c.now = Math.max(...Object.values(c.seed.st).flat().map((r) => r[2])) * 1000;
  assert.equal(c.run('powerMeter.merge(seed, now)'), true);
  const { kw, n } = c.run('powerMeter.network()');
  assert.ok(n >= 30 && kw > 20 && kw < 60, `${kw} kW from ${n}`);
});

test('nearest: a weak unit gives way to a normal one a little further, not to one across town', () => {
  const c = context(['js/geolocation.js', 'js/finder.js', 'js/power.js']);
  const at = (id, km, kw) => ({ ...station(id, [plug(1), plug(2)], { capacityKw: kw }), lat: 38.56 + km / 111.32, lng: 68.77 });
  const order = (...list) => { c.list = list; return c.run('stationFinder.findNearestStations(list, 38.56, 68.77).map((s) => s.id).join()'); };
  assert.equal(order(at('weak', 0.5, 40), at('ok', 2, 120)), 'ok,weak');
  assert.equal(order(at('weak', 0.5, 40), at('ok', 6, 120)), 'weak,ok');
  assert.equal(order(at('b', 0.6, 120), at('a', 0.5, 120)), 'a,b', 'equal power: plain distance');
});

test('nearest: a missed GPS fix does not erase a recent one', async () => {
  let now = NOON, answer = null;
  const c = context(['js/geolocation.js'], {
    Date: class extends Date { static now() { return now; } },
    navigator: { geolocation: { getCurrentPosition: (ok, no) => (answer ? no(answer) : ok({ coords: { latitude: 38.5, longitude: 68.7, accuracy: 9 } })) } },
  });
  const ask = () => c.run('geoLocation.getUserLocation({ force: true }).then(() => true, () => false)');
  const located = () => c.run('geoLocation.getPosition().isLocated');
  assert.equal(await ask(), true);
  answer = { code: 3 }; now += 2 * 60000;
  assert.deepEqual([await ask(), located()], [false, true], 'two minutes old: still usable');
  answer = { code: 1 };
  assert.deepEqual([await ask(), located()], [false, false], 'access refused');
  answer = null; await ask(); answer = { code: 3 }; now += 11 * 60000;
  assert.deepEqual([await ask(), located()], [false, false], 'too old');
});

test('closed stations are not free, and are not remembered as free', () => {
  const c = context(['js/ui.js', 'js/analytics.js']);
  c.list = [station('1', [plug(1), plug(2, 50)]), station('2', [plug(1), plug(2)], { isClosed: true }), station('3', [plug(1, 10, 'starting'), plug(2)])];
  c.run(`stationAnalytics.record(list, ${NOON})`);
  const { free, charging, starting, closed, plugs, working } = c.run('stationAnalytics.live');
  assert.deepEqual({ free, charging, starting, closed, plugs, working }, { free: 2, charging: 1, starting: 1, closed: 2, plugs: 6, working: 2 });
  assert.equal(free + charging + starting + closed, plugs, 'the parts make the whole');
  assert.equal(c.run('Object.keys(stationAnalytics.data.st).join()'), '1,3');
  c.list = c.list.map((s) => ({ ...s, isClosed: true }));
  c.run(`stationAnalytics.record(list, ${hoursLater(11)})`);
  assert.equal(c.run('stationAnalytics.data.trend.length'), 1, 'a shut network is not a data point');
});

test('old history loses its nights; hours are Dushanbe hours', () => {
  const old = { v: 1, since: 1, trend: [[NOON, 5, 1, 3], [hoursLater(12), 548, 0, 274]], st: { 1: { n: 'A', c: 200, f: 150, h: { 12: [100, 50], 23: [100, 100] } }, 2: { n: 'B', c: 9, f: 9, h: { 3: [9, 9] } } } };
  const c = context(['js/ui.js', 'js/analytics.js'], { stored: { 'nur-analytics-v1': JSON.stringify(old) } });
  assert.equal(c.run('JSON.stringify(stationAnalytics.data.st)'), JSON.stringify({ 1: { n: 'A', c: 100, f: 50, h: { 12: [100, 50] } } }));
  assert.equal(c.run('stationAnalytics.data.trend.length'), 1);
  assert.equal(c.run(`dushanbeHour(${NOON})`), 12);
});

test('the day trend is a day, and is not drawn across silence', () => {
  const c = context(['js/ui.js', 'js/analytics.js'], { Date: class extends Date { static now() { return hoursLater(5); } } });
  const minute = (m) => NOON + m * 60000;
  c.points = [[NOON - 40 * 3600000, 1, 1, 1], ...[0, 5, 10, 120, 125, 130].map((m) => [minute(m), 100 + m, 1, 1])];
  c.run('stationAnalytics.data.trend = points');
  assert.equal(c.run('stationAnalytics.trend().length'), 6, 'older than 24 h is left out');
  const line = c.run('stationAnalytics._trendChart()').match(/<path d="([^"]+)" class="an-line"/)[1];
  assert.equal(line.split('M').length - 1, 2, 'two runs, a gap between');
});

test('switched-off units are grouped by site', () => {
  const c = context(['js/ui.js', 'js/analytics.js']);
  const off = (id, siteKey, lastSeen) => ({ id, siteKey, siteName: siteKey, capacityKw: 120, lastSeen });
  c.stationAPI = { getStations: () => [{ siteKey: 'park' }, { siteKey: 'park' }], offlineStations: [off('1', 'park', 100), off('2', 'mall', 300), off('3', 'park', 200)] };
  assert.equal(c.run('stationAnalytics.offlineSites().map((s) => [s.name, s.off, s.units, s.kw, s.lastSeen].join()).join("|")'), 'mall,1,1,120,300|park,2,4,240,200');
});

test('parking regions: districts inside cities, paid status, nearest street first', () => {
  const at = (hour) => { const now = Date.UTC(2026, 11, 28, hour - 5); return class extends Date { constructor(...a) { a.length ? super(...a) : super(now); } static now() { return now; } }; };
  const make = (hour) => {
    const c = context(['js/ui.js', 'js/geolocation.js', 'js/parking.js'], { Date: at(hour) });
    const raw = (id, city, zone_name, lat, all_place = '10') => ({ id, city, zone_name, all_place, invalid: '1', tarif: '3', work_schedule: '07:00 - 22:00', polygon1: lat, polygon2: 68.77, polygon3: lat, polygon4: 68.771 });
    c.raw = [raw(1, 'Душанбе', 'н. Сино', 38.56, '30'), raw(2, 'Душанбе', 'н. Сино', 38.57), raw(3, 'Душанбе', 'н. Фирдавсӣ', 38.58), raw(4, 'н. Рӯдакӣ', 'н. Рӯдакӣ', 38.5), raw(5, 'Душанбе', 'н. Сино', 0)];
    c.run('parkingAPI.zones = raw.map((r) => parkingAPI.normalizeZone(r)).filter(Boolean); parkingAPI.regionStats = parkingAPI._aggregateRegionStats(raw)');
    return c;
  };
  const c = make(12);
  assert.equal(c.run('parkingAPI.getRegions().map((r) => `${r.name} ${r.zones}/${r.mappedZones} [${r.districts.map((d) => `${d.name} ${d.zones}/${d.mappedZones}`).join()}]`).join(" ")'),
    'Душанбе 4/3 [н. Сино 3/2,н. Фирдавсӣ 1/1] н. Рӯдакӣ 1/1 []');
  assert.equal(c.run('parkingAPI.getZonesForRegion("Душанбе|н. Сино").map((z) => z.id).join()'), '1,2');
  assert.equal(c.run('parkingAPI.getZonesForRegion("Душанбе").length'), 3);
  assert.equal(c.run('parkingAPI.getStats("Душанбе|н. Сино").places'), 50, 'rows without coordinates still count');
  assert.equal(c.run('parkingAPI.listZones(null, { lat: 38.571, lng: 68.77 }).map((r) => r.zone.id).join()'), '2,3,1,4');
  assert.equal(c.run('parkingAPI.listZones(null)[0].zone.id'), 1, 'no location: largest first');
  assert.equal(c.run('JSON.stringify(parkingAPI.paidStatus(parkingAPI.zones))'), '{"paid":true,"until":"22:00","tariff":3}');
  assert.equal(make(23).run('JSON.stringify(parkingAPI.paidStatus(parkingAPI.zones))'), '{"paid":false,"until":"07:00","tariff":3}');
});

test('voice: every recording exists and says what the app now says', () => {
  const c = context(['js/i18n.js', 'js/parking.js', 'js/parking-session.js'], { i18n: undefined });
  const script = JSON.parse(fs.readFileSync('assets/voice/script.json', 'utf8'));
  for (const lang of ['ru', 'en']) {
    const now = JSON.parse(c.run(`JSON.stringify(Object.fromEntries(Object.entries(ParkingVoice.clips()).map(([name, [key, vars]]) => [name, ParkingVoice.text('${lang}', key, vars)])))`));
    assert.deepEqual(script[lang], now, 'phrases changed: run scripts/build-voice.mjs');
    for (const name of Object.keys(now)) assert.ok(fs.statSync(`assets/voice/${lang}/${name}.mp3`).size > 4000, `${lang}/${name}`);
  }
  assert.ok(!JSON.stringify(script).includes('{'.concat('t')), 'no unfilled variables');
});

test('voice: a recording plays; without one, or if it fails, the best device voice speaks', async () => {
  const run = async (key, vars, { ok = true, lang = 'ru' } = {}) => {
    const log = [];
    const voices = [{ name: 'Milena Compact', lang: 'ru-RU' }, { name: 'Google русский', lang: 'ru-RU' }, { name: 'Milena', lang: 'ru-RU' }];
    const c = context(['js/parking.js', 'js/parking-session.js'], {
      i18n: { t: (k) => k, tIn: (_l, k) => `text of ${k}`, currentLang: lang }, document: { hidden: false, addEventListener() {} }, navigator: {},
      Audio: class { constructor(src) { this.src = src; } play() { log.push(`play ${this.src}`); return Promise.resolve(); } pause() {} },
      URL: { createObjectURL: (blob) => blob }, fetch: async (url) => ({ ok, blob: async () => url }),
      SpeechSynthesisUtterance: class { constructor(text) { this.text = text; } },
      speechSynthesis: { getVoices: () => voices, cancel() {}, speak: (u) => log.push(`speak ${u.voice?.name}`) },
    });
    c.vars = vars;
    c.run(`parkingVoice.say('${key}', vars)`);
    await new Promise((r) => setTimeout(r, 5));
    return log.join();
  };
  assert.match(await run('pkSayEnded', { cost: 6 }), /^play assets\/voice\/ru\/ended-6\.mp3/);
  assert.match(await run('pkSayHour', { min: 5, tariff: 3 }, { lang: 'tj' }), /^play assets\/voice\/ru\/hour-5\.mp3/, 'Tajik hears Russian');
  assert.equal(await run('pkSayEnded', { cost: 7 }), 'speak Google русский', 'no such recording');
  assert.equal(await run('pkSayStarted', {}, { ok: false }), 'speak Google русский', 'file unavailable');
});
