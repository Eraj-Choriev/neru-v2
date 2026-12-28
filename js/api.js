// ============================================
// NerU v2 — API Module
// ============================================

const API_URL = 'https://api.parking.dc.tj/api/v1/getMarkerPower';
// Same-origin relay of the same feed (a rewrite in vercel.json), so it needs no
// CORS and no third party. It replaced allorigins.win, which died (HTTP 522).
const API_RELAY = '/api/feed/power';

// The operator's server is often slow rather than down: 5-16 s an answer on the
// afternoon of 2026-12-28. Giving up at 12 s left the map empty on a first visit.
const FEED_TIMEOUT_MS = 25000;

/**
 * Fetch one operator feed, direct first. The relay is a hedge, not a race: it
 * starts when the direct request fails, or has been silent for `hedgeMs`, so a
 * healthy API gets one request per refresh instead of two.
 */
async function fetchFeed({ direct, relay, valid, timeoutMs = FEED_TIMEOUT_MS, hedgeMs = 4000 }) {
  const controllers = [new AbortController(), new AbortController()];
  const attempt = async (url, controller) => {
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetch(url, {
        signal: controller.signal,
        headers: { 'Accept': 'application/json' },
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const data = await response.json();
      if (!valid(data)) throw new Error('Malformed feed');
      return data;
    } finally {
      clearTimeout(timeout);
    }
  };

  const primary = attempt(direct, controllers[0]);
  const backup = new Promise((resolve, reject) => {
    let started = false;
    const start = () => {
      if (started) return;
      started = true;
      clearTimeout(hedge);
      attempt(relay, controllers[1]).then(resolve, reject);
    };
    const hedge = setTimeout(start, hedgeMs);
    primary.then(() => { started = true; clearTimeout(hedge); }, start);
  });

  try {
    return await Promise.any([primary, backup]);
  } finally {
    controllers.forEach((controller) => controller.abort());
  }
}

// ── Station catalogue ───────────────────────────────────────────────────────
//
// The operator does not mark a switched-off station: it drops the record from
// the feed. During power cuts whole sites vanish that way, and a map drawn from
// the feed alone would pretend they never existed. So every station ever seen
// is remembered — on the device, on top of a seed committed to the repo
// (data/station-catalog.json, refreshed by scripts/healthcheck.mjs) — and the
// ones missing from the current snapshot are shown as "not on the network".

const CATALOG_KEY = 'nur-station-catalog-v1';
const CATALOG_SEED_URL = 'data/station-catalog.json';
const CATALOG_TTL_MS = 120 * 24 * 60 * 60 * 1000; // then it was dismantled, not switched off
const CATALOG_SAVE_MS = 60 * 60 * 1000;           // rewrite ~40 KB hourly, not every 30s

class StationCatalog {
  constructor() {
    this.entries = new Map(); // id → row
    this._savedAt = 0;
    try {
      this.merge(JSON.parse(localStorage.getItem(CATALOG_KEY)));
    } catch (_) { /* no storage, or a corrupt entry: start from the seed */ }
  }

  /** Rows are [id, name, address, lat, lng, kW, tariff, connectors, schedule, lastSeen (s)]. */
  merge(data) {
    if (data?.v !== 1 || !Array.isArray(data.stations)) return false;
    let changed = false;
    for (const row of data.stations) {
      if (!Array.isArray(row) || !Number.isFinite(row[3]) || !Number.isFinite(row[4]) || !Number.isFinite(row[9])) continue;
      const id = String(row[0]);
      const known = this.entries.get(id);
      if (known && known[9] >= row[9]) continue;
      this.entries.set(id, row);
      changed = true;
    }
    return changed;
  }

  remember(stations, now = Date.now()) {
    const seen = Math.floor(now / 1000);
    let added = false;
    // One that was here on the last poll and is gone now: store when, or a
    // reload would report it "last seen" up to an hour early.
    const live = new Set(stations.map((s) => String(s.id)));
    const vanished = [...this.entries.values()].some((row) => row[9] === this._lastSeen && !live.has(String(row[0])));
    this._lastSeen = seen;
    for (const s of stations) {
      const id = String(s.id);
      if (!this.entries.has(id)) added = true;
      this.entries.set(id, [id, s.name, s.address === s.name ? '' : s.address, s.lat, s.lng,
        s.capacityKw, s.tariff, s.totalConnectors, s.schedule, seen]);
    }
    for (const [id, row] of this.entries) {
      if (now - row[9] * 1000 > CATALOG_TTL_MS) this.entries.delete(id);
    }
    if (added || vanished || now - this._savedAt > CATALOG_SAVE_MS) this._save(now);
  }

  _save(now) {
    try {
      localStorage.setItem(CATALOG_KEY, JSON.stringify({ v: 1, stations: [...this.entries.values()] }));
      this._savedAt = now;
    } catch (_) { /* quota or private mode: the seed still covers most stations */ }
  }

  /** Known stations absent from this snapshot, in the normalized station shape. */
  missingFrom(stations, now = Date.now()) {
    const live = new Set(stations.map((s) => String(s.id)));
    return [...this.entries.values()]
      .filter((row) => !live.has(String(row[0])) && now - row[9] * 1000 <= CATALOG_TTL_MS)
      .map(([id, name, address, lat, lng, kw, tariff, connectors, schedule, seen]) => ({
        id, name, address: address || name, lat, lng,
        totalPlaces: connectors, zoneName: '', schedule: schedule || '',
        tariff, tariffUnit: '',
        capacity: kw ? `${kw}kW` : '', capacityKw: kw, capacityWatts: kw, city: '',
        connectors: [], freeConnectors: 0, totalConnectors: connectors,
        hasAvailable: false, avgChargeLevel: 0, maxChargeLevel: 0,
        isOffline: true, isClosed: false, lastSeen: seen * 1000,
      }));
  }
}

const SITE_RADIUS_M = 250;

/**
 * Units of one site are separate records named "<site> №3". Give them a shared
 * `siteKey`. The name alone is not enough: "CityPower" is two places 2 km apart.
 * A bare number ("Райхон 4") may be a house number, so it only counts as a unit
 * when another unit with the same base stands on the same spot.
 */
function assignSites(stations) {
  const sites = new Map();
  const bare = (s) => String(s.name).match(/^(.*\D)\s+(\d{1,2})\s*$/s);
  const spot = (s, base) => `${base}|${s.lat.toFixed(4)}|${s.lng.toFixed(4)}`;
  const twins = new Map();
  for (const s of stations) {
    const m = bare(s);
    if (m) twins.set(spot(s, m[1]), (twins.get(spot(s, m[1])) || 0) + 1);
  }
  for (const s of stations) {
    const m = bare(s);
    const [, base, unit] = m && !m[1].includes('№') && twins.get(spot(s, m[1])) > 1 ? m
      : String(s.name).match(/^(.*?)(?:\s*№\s*(\d+))?\s*$/s) || [null, s.name, null];
    s.siteName = base.replace(/\s+/g, ' ').trim() || s.name;
    s.unit = unit ? Number(unit) : null;
    const name = s.siteName.toLowerCase();
    const list = sites.get(name) || sites.set(name, []).get(name);
    // Equirectangular metres at Dushanbe's latitude — plenty for 250 m.
    let site = list.find((x) => Math.hypot((x.lat - s.lat) * 111320, (x.lng - s.lng) * 87090) <= SITE_RADIUS_M);
    if (!site) {
      site = { key: list.length ? `${name}#${list.length}` : name, lat: s.lat, lng: s.lng };
      list.push(site);
    }
    s.siteKey = site.key;
  }
  return stations;
}

class StationAPI {
  constructor() {
    this.stations = [];        // live: exactly what the feed reports
    this.offlineStations = []; // remembered, but absent from the last snapshot
    this.catalog = new StationCatalog();
    this.lastFetch = null;
    this.isLoading = false;
    this.lastError = null;
  }

  /** Merge the committed seed; resolves true if it added stations. */
  async loadCatalog() {
    try {
      const response = await fetch(CATALOG_SEED_URL);
      if (!response.ok || !this.catalog.merge(await response.json())) return false;
      // Before the first snapshot there is nothing to compare against, and
      // everything would look switched off.
      if (this.lastFetch) this._annotate();
      return true;
    } catch (_) {
      return false; // the device's own memory still works
    }
  }

  /** Everything derived from the snapshot as a whole rather than one record. */
  _annotate() {
    this.offlineStations = this.catalog.missingFrom(this.stations);
    assignSites([...this.stations, ...this.offlineStations]);
    // Outside working hours the feed still says "Available". Believe the
    // schedule — unless a car is charging on the site, which proves it open.
    const operating = new Set(this.stations
      .filter((s) => s.connectors.some((c) => c.isCharging || c.isStarting))
      .map((s) => s.siteKey));
    for (const s of this.stations) {
      const hours = typeof parseSchedule === 'function' ? parseSchedule(s.schedule) : null;
      s.isOffline = false;
      s.isClosed = hours?.isOpen === false && !operating.has(s.siteKey);
    }
  }

  fetchStations(options) {
    // Concurrent callers await the same snapshot instead of stale data.
    if (this._pending) return this._pending;
    this._pending = this._fetchStations(options).finally(() => { this._pending = null; });
    return this._pending;
  }

  async _fetchStations() {
    if (this.isLoading) return this.stations;
    this.isLoading = true;

    try {
      const data = await fetchFeed({
        direct: API_URL,
        relay: API_RELAY,
        valid: (d) => Number(d?.code) === 200 && Array.isArray(d.powers),
      });
      this.stations = data.powers.map(s => this.normalizeStation(s)).filter(Boolean);
      this.lastFetch = new Date();
      this.lastError = null;
      this.catalog.remember(this.stations, this.lastFetch.getTime());
      this._annotate();
      console.log(`✅ Loaded ${this.stations.length} stations, ${this.offlineStations.length} known but off`);
      window.dispatchEvent(new CustomEvent('stationsLoaded', {
        detail: { stations: this.stations, timestamp: this.lastFetch }
      }));
    } catch (error) {
      this.lastError = error;
      console.error('API Error:', error);
      window.dispatchEvent(new CustomEvent('stationsError', { detail: { error } }));
    } finally {
      this.isLoading = false;
    }

    return this.stations;
  }

  normalizeStation(raw) {
    if (!raw || typeof raw !== 'object' || raw.id == null) return null;
    const lat = Number.parseFloat(raw.marker1), lng = Number.parseFloat(raw.marker2);
    if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 ||
        Math.abs(lng) > 180 || (lat === 0 && lng === 0)) return null;
    // The API reports three states, not two: "Start charging" is a session
    // that has just begun, which means the longest wait of all — treating it
    // as plain "occupied" hid that from anyone looking for a free plug.
    const connectors = (Array.isArray(raw.connectors_info) ? raw.connectors_info : []).filter(c => c && typeof c === 'object').map(c => {
      const status = String(c.status || '').trim().toLowerCase();
      return {
        id: c.connector_id,
        status: c.status || 'Unknown',
        chargeLevel: Math.max(0, Math.min(100, parseFloat(c.charging_level) || 0)),
        color: c.color || null,
        isAvailable: status === 'available',
        isCharging: status === 'charging',
        isStarting: status === 'start charging',
      };
    });

    const freeConnectors = connectors.filter(c => c.isAvailable).length;
    const totalConnectors = connectors.length;

    return {
      id: raw.id,
      name: raw.name || `Station #${raw.id}`,
      address: /^адрес+ не указан/i.test(raw.address || '') ? '' : raw.address || '',
      lat,
      lng,
      totalPlaces: parseInt(raw.all_place) || 0,
      zoneName: raw.zone_name || '',
      schedule: raw.work_schedule || '',
      tariff: parseFloat(raw.TariffValue) || 0,
      tariffUnit: raw.tarif || '',
      // The feed writes capacity as "120W", but a 120 W charger would take
      // weeks — these are kilowatts, and the rest of the app (ETA maths)
      // already treats the number as kW. Only the label was wrong.
      capacity: raw.connector_capacity || '',
      capacityKw: parseInt(raw.connector_capacity) || 0,
      capacityWatts: parseInt(raw.connector_capacity) || 0, // legacy alias, same kW value
      city: raw.city || '',
      connectors,
      freeConnectors,
      totalConnectors,
      hasAvailable: freeConnectors > 0,
      avgChargeLevel: connectors.length > 0 
        ? connectors.reduce((sum, c) => sum + c.chargeLevel, 0) / connectors.length 
        : 0,
      maxChargeLevel: connectors.length > 0 
        ? Math.max(...connectors.map(c => c.chargeLevel)) 
        : 0,
    };
  }

  getStations() {
    return this.stations;
  }

  /** Live and switched-off stations together, for the map and search. */
  getMapStations() {
    return [...this.stations, ...this.offlineStations];
  }

  getAvailableStations() {
    return this.stations.filter(s => s.hasAvailable);
  }

  getStationById(id) {
    const same = (s) => String(s.id) === String(id);
    return this.stations.find(same) || this.offlineStations.find(same);
  }

  getStats() {
    const total = this.stations.length;
    const withFree = this.stations.filter(s => s.hasAvailable).length;
    const totalConnectors = this.stations.reduce((s, st) => s + st.totalConnectors, 0);
    const freeConnectors = this.stations.reduce((s, st) => s + st.freeConnectors, 0);
    return {
      total, withFree, totalConnectors, freeConnectors,
      // Free and usable now: the feed calls plugs of closed stations free too.
      openFree: this.stations.reduce((s, st) => s + (st.isClosed ? 0 : st.freeConnectors), 0),
      offline: this.offlineStations.length,
      closed: this.stations.filter(s => s.isClosed).length,
    };
  }
}

const stationAPI = new StationAPI();
