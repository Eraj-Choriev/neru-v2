// Stations that vanish from the feed, sites, opening hours, search, sheets.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');

function context(files, extra = {}) {
  const store = new Map();
  const c = vm.createContext({
    console: { log() {}, warn() {}, error() {} },
    setTimeout, clearTimeout, AbortController, Intl, Date,
    localStorage: { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)) },
    window: { dispatchEvent() {}, addEventListener() {}, matchMedia: () => ({ matches: true }) },
    document: { addEventListener() {} }, CustomEvent: class {}, ...extra,
  });
  for (const f of files) vm.runInContext(fs.readFileSync(f, 'utf8'), c);
  c.store = store;
  c.run = (code) => vm.runInContext(code, c);
  return c;
}
const raw = (id, name, { lat = 38.56, lng = 68.77, status = 'Available', schedule = '' } = {}) => ({
  id, name, address: name, marker1: String(lat), marker2: String(lng), work_schedule: schedule,
  connector_capacity: '120W', connectors_info: [{ connector_id: 1, status, charging_level: 50 }],
});
const feed = (...powers) => ({ ok: true, json: async () => ({ code: '200', powers }) });
// 12:00 or 23:30 in Dushanbe, whatever the machine's own time zone is.
const clock = (hour, minute = 0) => {
  const now = Date.UTC(2026, 11, 27, hour - 5, minute);
  return class extends Date { constructor(...a) { a.length ? super(...a) : super(now); } static now() { return now; } };
};

test('a station dropped from the feed stays known as offline, and returns', async () => {
  const replies = [feed(raw('1', 'Парк №1'), raw('2', 'Парк №2')), feed(raw('1', 'Парк №1')), feed(raw('1', 'Парк №1'), raw('2', 'Парк №2'))];
  const c = context(['js/api.js'], { fetch: async () => replies.shift() });
  await c.run('stationAPI.fetchStations()');
  assert.equal(c.run('stationAPI.offlineStations.length'), 0);
  await c.run('stationAPI.fetchStations()');
  assert.equal(c.run('stationAPI.offlineStations.map((s) => s.id).join()'), '2');
  assert.equal(c.run('stationAPI.getStationById("2").isOffline'), true);
  assert.equal(c.run('stationAPI.getStationById("2").hasAvailable'), false, 'never offered as free');
  assert.equal(c.run('stationAPI.getStations().length'), 1, 'live lists stay live');
  await c.run('stationAPI.fetchStations()');
  assert.equal(c.run('stationAPI.offlineStations.length'), 0);
});

test('the seed fills in stations a new device has never seen', async () => {
  const seed = { v: 1, stations: [['9', 'Старая', '', 38.5, 68.7, 120, 1.56, 2, '', Math.floor(Date.now() / 1000) - 3600]] };
  const c = context(['js/api.js'], { fetch: async (url) => (url.includes('catalog') ? { ok: true, json: async () => seed } : feed(raw('1', 'Парк №1'))) });
  await c.run('stationAPI.fetchStations()');
  assert.equal(await c.run('stationAPI.loadCatalog()'), true);
  assert.equal(c.run('stationAPI.offlineStations[0].id'), '9');
});

test('the shipped catalogue is well-formed', () => {
  const { v, stations } = JSON.parse(fs.readFileSync('data/station-catalog.json', 'utf8'));
  assert.equal(v, 1);
  assert.ok(stations.length > 200);
  for (const [id, name, , lat, lng] of stations) {
    assert.ok(id && name && lat > 36 && lat < 42 && lng > 66 && lng < 76, `bad row ${id}`);
  }
});

test('a healthy API gets one request; the relay steps in on failure or silence', async () => {
  const run = async (fetch, hedgeMs) => {
    const urls = [];
    const c = context(['js/api.js'], { fetch: (url, o) => { urls.push(url); return fetch(url, o); } });
    c.opts = { direct: 'D', relay: 'R', valid: (d) => d.ok, hedgeMs };
    const data = await c.run('fetchFeed(opts)');
    return { urls: urls.join(), from: data.from };
  };
  const ok = (from) => ({ ok: true, json: async () => ({ ok: true, from }) });
  assert.deepEqual(await run(async (u) => ok(u), 20), { urls: 'D', from: 'D' });
  assert.deepEqual(await run(async (u) => { if (u === 'D') throw new Error('down'); return ok(u); }, 10000), { urls: 'D,R', from: 'R' });
  assert.deepEqual(await run((u) => (u === 'D' ? new Promise(() => {}) : Promise.resolve(ok(u))), 20), { urls: 'D,R', from: 'R' });
});

test('an operator that needs 16 seconds is slow, not down', async () => {
  // The page's own timers run a hundred times faster: 16 s is 160 ms.
  const c = context(['js/api.js'], {
    setTimeout: (f, ms) => setTimeout(f, ms / 100),
    fetch: (url, { signal }) => new Promise((ok, no) => {
      signal.addEventListener('abort', () => no(new Error('gave up')));
      setTimeout(() => ok({ ok: true, json: async () => ({ ok: true }) }), 160);
    }),
  });
  c.opts = { direct: 'D', relay: 'R', valid: (d) => d.ok };
  assert.equal((await c.run('fetchFeed(opts)')).ok, true);
});

test('units of one forecourt are one site; the same name 2 km away is another', () => {
  const c = context(['js/api.js']);
  c.list = [{ name: 'Парк №1', lat: 38.56, lng: 68.77 }, { name: 'Парк  №2', lat: 38.5601, lng: 68.7701 }, { name: 'Парк №1', lat: 38.58, lng: 68.77 }];
  assert.equal(c.run('assignSites(list).map((s) => s.siteKey).join("|")'), 'парк|парк|парк#1');
  // Unit numbers without "№" count only on one spot; elsewhere they are house numbers.
  c.list = [{ name: 'Райхон 1', lat: 38.59, lng: 68.74 }, { name: 'Райхон 4', lat: 38.59, lng: 68.74 }, { name: 'ул. Айни 12', lat: 38.56, lng: 68.77 }, { name: 'ул. Айни 14', lat: 38.561, lng: 68.77 }];
  assert.equal(c.run('assignSites(list).map((s) => `${s.siteKey}/${s.unit}`).join("|")'), 'райхон/1|райхон/4|ул. айни 12/null|ул. айни 14/null');
});

test('after hours a site is closed, unless a car is charging there', async () => {
  const hours = 'от 08:00 до 22:00';
  const list = [raw('1', 'Тихая №1', { schedule: hours }), raw('2', 'Ночная №1', { schedule: hours, lat: 38.6 }), raw('3', 'Ночная №2', { schedule: hours, lat: 38.6, status: 'Charging' })];
  const at = async (hour) => {
    const c = context(['js/ui.js', 'js/api.js'], { Date: clock(hour), fetch: async () => feed(...list) });
    await c.run('stationAPI.fetchStations()');
    return [c.run('stationAPI.stations.map((s) => s.isClosed).join()'), c.run('stationAPI.getStats().openFree')];
  };
  assert.deepEqual(await at(12), ['false,false,false', 2]);
  assert.deepEqual(await at(23), ['true,false,false', 1]);
});

test('the schedule knows how long is left', () => {
  const c = context(['js/ui.js'], { Date: clock(21, 30) });
  assert.equal(c.run('parseSchedule("08:00-22:00").closesIn'), 30);
  const night = context(['js/ui.js'], { Date: clock(23, 30) });
  assert.equal(night.run('parseSchedule("08:00-22:00").closesIn'), null);
  assert.equal(night.run('parseSchedule("20:00-02:00").closesIn'), 150);
});

test('nearest: one row per site, best unit first, closed sites last', () => {
  const c = context(['js/geolocation.js', 'js/finder.js']);
  const unit = (id, siteKey, lat, free, extra = {}) => ({
    id, name: id, siteKey, lat, lng: 68.77, capacityKw: 120, totalConnectors: 2, ...extra,
    connectors: [0, 1].map((n) => ({ id: n + 1, isAvailable: n < free, status: n < free ? 'Available' : 'Charging' })),
  });
  c.list = [
    unit('a1', 'a', 38.561, 1), unit('a2', 'a', 38.561, 2), unit('a3', 'a', 38.561, 0),
    unit('b1', 'b', 38.57, 1), unit('shut', 's', 38.5601, 2, { isClosed: true }), unit('full', 'f', 38.5602, 0),
  ];
  const pick = () => c.run('stationFinder.findNearestStations(list, 38.56, 68.77, 5).map((s) => s.id).join()');
  assert.equal(pick(), 'a2,b1,shut');
  assert.equal(c.run('`${stationFinder.results[0].siteFree}/${stationFinder.results[0].siteTotal}`'), '3/6');
  // Mid-route the unit being driven to is not swapped for its neighbour.
  c.run('var stationRouter = { activeRoute: { station: { id: "a1" } } }');
  assert.equal(pick(), 'a1,b1,shut');
});

test('a destination that stops being usable is announced once, with a way out', () => {
  const toasts = [];
  const target = { id: '1', hasAvailable: true };
  const c = context(['js/app.js'], {
    ui: { showToast: (text, type, ms, extra) => toasts.push([text, extra.action.label]) }, i18n: { t: (k) => k },
    stationAPI: { getStationById: () => target }, stationRouter: { activeRoute: { station: { id: '1', name: 'A' }, connectorId: '2' } },
  });
  c.run('app.checkRouteTarget()');
  target.hasAvailable = false; c.run('app.checkRouteTarget(); app.checkRouteTarget()');
  target.isOffline = true; c.run('app.checkRouteTarget()');
  assert.deepEqual(toasts, [['routeTargetBusy', 'findAnother'], ['routeTargetOffline', 'findAnother']]);
});

test('station cards: one on a phone, nearest first, and "freed up" only when it is true', async () => {
  const run = async (phone, { open = false } = {}) => {
    const c = context(['js/geolocation.js', 'js/finder.js', 'js/notifications.js'], {
      PHONE_QUERY: 'phone', Notification: { permission: 'default' },
      window: { matchMedia: () => ({ matches: phone }) },
      document: { body: { classList: { contains: (k) => open && k === 'sidebar-open' } } },
    });
    c.cards = [];
    const near = (id, lat, free) => ({ id, name: id, siteKey: id, lat, lng: 68.77, hasAvailable: free, totalConnectors: 1, connectors: [{ id: 1, isAvailable: free, status: free ? 'Available' : 'Charging' }] });
    c.list = [near('far', 38.565, true), near('near', 38.561, true), near('mid', 38.563, true)];
    c.busy = c.list.map((s) => near(s.id, s.lat, false));
    c.run(`geoLocation.getPosition = () => ({ isLocated: true, lat: 38.56, lng: 68.77 });
      var stationAPI = { lastFetch: new Date(), lastError: null, getStations: () => list };
      stationNotifications._showInAppCard = (s, d, key = 'notifTitle') => cards.push(s.id + ':' + key);`);
    await c.run('stationNotifications.showNearbyNow()');
    const nearby = c.cards.splice(0).join();
    c.run('stationNotifications.enabled = true; stationNotifications.seedStates(busy, 38.56, 68.77); stationNotifications.checkStations(list, 38.56, 68.77)');
    return [nearby, c.cards.join()];
  };
  assert.deepEqual(await run(true), ['near:notifNearby', 'near:notifTitle']);
  assert.deepEqual(await run(false), ['near:notifNearby,mid:notifNearby,far:notifNearby', 'near:notifTitle,mid:notifTitle,far:notifTitle']);
  assert.equal((await run(true, { open: true }))[0], '', 'silent once the results are open');
});

test('search: one alphabet for three languages, best match first', () => {
  const c = context(['js/palette.js']);
  for (const word of ['Рӯдакӣ', 'Рудаки', 'Rudaki', 'rūdakī']) assert.equal((c.w = word, c.run('foldText(w)')), 'rudaki');
  const score = (text, query) => { c.a = text; c.b = query; return c.run('commandScore(foldText(a), foldText(b))'); };
  assert.equal(score('Рудаки', 'рудаки'), 1);
  assert.ok(score('проспект Рудаки 12', 'rudaki 12') > 0.8);
  assert.ok(score('проспект Рудаки', 'рудаик') < score('проспект Рудаки', 'рудак'), 'a typo still ranks, lower');
  assert.equal(score('проспект Рудаки', 'xyz'), 0);
});

test('a released sheet goes where the gesture was heading', () => {
  const c = context(['js/drawer.js']);
  const decide = (o) => { c.o = { dy: 0, velocity: 0.1, visible: 500, base: 0, snap: 0, offsets: [0], ...o }; return c.run('Drawer.decide(o)'); };
  assert.equal(decide({ dy: 60 }), 0, 'a nudge returns');
  assert.equal(decide({ dy: 130 }), 'close', 'a quarter closes');
  assert.equal(decide({ dy: 40, velocity: 0.6 }), 'close', 'a flick closes');
  const two = { base: 200, offsets: [200, 0] };
  assert.equal(decide({ ...two, dy: -40, velocity: 0.6 }), 1, 'a flick up opens fully');
  assert.equal(decide({ ...two, dy: -150 }), 1, 'nearest stop');
  assert.equal(decide({ ...two, snap: 1, base: 0, dy: 60, velocity: 0.6 }), 0, 'down one stop, not shut');
  assert.equal(decide({ ...two, snap: 1, base: 0, dy: 300, velocity: 3 }), 'close', 'a throw closes');
});

test('one cache version everywhere; every translation in every language', () => {
  const html = fs.readFileSync('index.html', 'utf8'), sw = fs.readFileSync('sw.js', 'utf8');
  const versions = new Set([...(html + sw).matchAll(/\?v=(\d+)/g)].map((m) => m[1]).concat(sw.match(/nur-shell-v(\d+)/)[1]));
  assert.equal(versions.size, 1, `mixed versions: ${[...versions]}`);

  const c = context([], {});
  c.document = { documentElement: {}, querySelectorAll: () => [], addEventListener() {} };
  c.run(fs.readFileSync('js/i18n.js', 'utf8') + ';var dict = typeof translations !== "undefined" ? translations : i18n.translations;');
  const [tj, ru, en] = ['tj', 'ru', 'en'].map((l) => new Set(Object.keys(c.run('dict')[l])));
  for (const [name, set] of [['ru', ru], ['en', en]]) {
    assert.deepEqual([...tj].filter((k) => !set.has(k)), [], `missing in ${name}`);
    assert.deepEqual([...set].filter((k) => !tj.has(k)), [], `only in ${name}`);
  }
  const used = new Set([...html.matchAll(/data-i18n(?:-\w+)?="(\w+)"/g)].map((m) => m[1]));
  for (const f of fs.readdirSync('js').filter((n) => n.endsWith('.js') && n !== 'i18n.js')) {
    for (const m of fs.readFileSync(`js/${f}`, 'utf8').matchAll(/(?:i18n\.t|\bt)\('(\w+)'\)/g)) used.add(m[1]);
  }
  assert.deepEqual([...used].filter((k) => !tj.has(k)), [], 'used but not translated');
});
