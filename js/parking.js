// ============================================
// NŪR — Paid Parking Zones (api.parking.dc.tj)
// ============================================
//
// Second feed from the same operator as the charger map. It is a static
// reference list of kerbside parking strips with no live occupancy, so it is
// fetched once and cached for a day rather than folded into the 30s station
// refresh. Region names come from each record's `city` field.

const PARKING_URL = 'https://api.parking.dc.tj/api/v1/getMarkerParking';

// Same-origin relay; see fetchFeed() in js/api.js.
const PARKING_RELAY = '/api/feed/parking';

const PARKING_CACHE_KEY = 'nur-parking-v3';
const PARKING_CACHE_TTL = 24 * 60 * 60 * 1000; // 24h — the list barely changes
// A country-sized guard keeps valid regional coordinates while rejecting
// corrupt points such as the feed's old 0.0 placeholders.
const TAJIKISTAN_BOUNDS = { minLat: 36, maxLat: 42, minLng: 66, maxLng: 76 };

// Public facts about the paid-parking scheme, from neru.tj/question-parking
// and neru.tj/rule-fine-parking. Kept here so the timer, the popups and the
// rules sheet can never disagree with each other.
const PARKING = {
  TARIFF_TJS: 3,      // сомони per hour — every zone in the feed reports "3"
  FREE_MINUTES: 10,   // free grace period from the moment of entry
  // Art. 324 of the Code of Administrative Offences = one "показатель для
  // расчётов". The indicator is re-set every 1 January; 78 TJS from 2026-01-01.
  PRR_TJS: 78,
  SMS_SHORT: '7788',
  SUPPORT_TEL: '+992778807788',
  SUPPORT_SHORT: '77-88',
};

// Dushanbe sits at ~38.56°N, so a degree of longitude is cos(38.56°) as long
// as a degree of latitude. Good to ~0.1% over a city — and cheap enough to run
// against every zone on every GPS tick.
const M_PER_DEG_LAT = 111320;
const M_PER_DEG_LNG = 111320 * Math.cos(38.56 * Math.PI / 180); // ≈ 87090

/**
 * A region key is a city ("Душанбе") or one of its districts
 * ("Душанбе|н. Сино"); null is everywhere. The map, the counters and the list
 * all filter through here.
 */
function zoneInRegion(zone, key) {
  if (key === null) return true;
  const [city, district] = String(key).split('|');
  return String(zone.city || '').trim() === city.trim() &&
    (district === undefined || String(zone.district || '').trim() === district.trim());
}

class ParkingAPI {
  constructor() {
    this.zones = [];
    this.regionStats = [];
    this.apiRecordCount = 0;
    this.lastFetch = null;
    this.isLoading = false;
    this.lastError = null;
  }

  // ── Fetching ──────────────────────────────────────────────────────────────

  fetchZones(options) {
    // Concurrent callers await the same snapshot instead of stale data.
    if (this._pending) return this._pending;
    this._pending = this._fetchZones(options).finally(() => { this._pending = null; });
    return this._pending;
  }

  async _fetchZones({ force = false } = {}) {
    if (this.zones.length && !force && !this.lastError && this.lastFetch &&
        Date.now() - this.lastFetch.getTime() < PARKING_CACHE_TTL) return this.zones;
    if (this.isLoading) return this.zones;

    // Serve the cache immediately when it is fresh — the list is static and a
    // cold network hit through a proxy can take seconds.
    if (!force && !this.lastError) {
      const cached = this._readCache();
      if (cached) {
        this.zones = cached.zones;
        this.regionStats = Array.isArray(cached.regionStats) ? cached.regionStats : [];
        this.apiRecordCount = Number(cached.apiRecordCount) || this.zones.length;
        this.lastFetch = new Date(cached.ts);
        this._announce();
        // Old clients cached only normalized map zones. Show them immediately
        // while refreshing once so the regional totals include every API row.
        if (!cached._legacy) return this.zones;
      }
    }

    this.isLoading = true;
    try {
      // An empty list cannot populate this map; let the relay try instead.
      const data = await fetchFeed({
        direct: PARKING_URL,
        relay: PARKING_RELAY,
        valid: (d) => Number(d?.code) === 200 && Array.isArray(d.parks) && d.parks.length > 0,
      });
      const zones = data.parks
        .map((raw) => this.normalizeZone(raw))
        .filter(Boolean);
      if (!zones.length) throw new Error('All parking zones failed validation');

      this.zones = zones;
      this.regionStats = this._aggregateRegionStats(data.parks);
      this.apiRecordCount = data.parks.length;
      this.lastFetch = new Date();
      this.lastError = null;
      this._writeCache();
      console.log(`🅿️ Loaded ${zones.length} parking zones (${data.parks.length} raw)`);
      this._announce();
    } catch (error) {
      this.lastError = error;
      console.warn('Parking API error:', error.message);
      // Stale cache still beats an empty map.
      const stale = this._readCache({ ignoreTtl: true });
      if (stale) {
        this.zones = stale.zones;
        this.regionStats = Array.isArray(stale.regionStats) ? stale.regionStats : [];
        this.apiRecordCount = Number(stale.apiRecordCount) || this.zones.length;
        this.lastFetch = new Date(stale.ts);
        this._announce();
      } else {
        window.dispatchEvent(new CustomEvent('parkingError', { detail: { error } }));
      }
    } finally {
      this.isLoading = false;
    }

    return this.zones;
  }

  _announce() {
    window.dispatchEvent(new CustomEvent('parkingLoaded', {
      detail: { zones: this.zones, timestamp: this.lastFetch },
    }));
  }

  // ── Normalization ─────────────────────────────────────────────────────────

  /**
   * The feed is dirty in two specific ways, both of which have to be handled
   * or the map ends up with markers in the Gulf of Guinea:
   *
   *  - 16 records carry "0.0" in every coordinate field. Nothing can be
   *    recovered from them, so they are dropped.
   *  - 4 records (the н. Рӯдакӣ ones) put the LONGITUDE in marker1 and leave
   *    marker2 null. Their polygon points are fine, so the centre is rebuilt
   *    from the segment midpoint.
   *
   * Note also that `polygon1..4` is not a polygon: it is a single line segment
   * (lat1, lng1, lat2, lng2) tracing the parking strip along the kerb.
   */
  normalizeZone(raw) {
    if (!raw) return null;

    const a = this._point(raw.polygon1, raw.polygon2);
    const b = this._point(raw.polygon3, raw.polygon4);
    if (!a || !b) return null; // no geometry → nothing to draw or geofence

    let centre = this._point(raw.marker1, raw.marker2);
    if (!centre) {
      // Swapped or missing marker — the segment midpoint is within ~1m of the
      // marker on every clean record, so it is a faithful substitute.
      centre = { lat: (a.lat + b.lat) / 2, lng: (a.lng + b.lng) / 2 };
    }

    const places = parseInt(raw.all_place, 10);
    const accessible = parseInt(raw.invalid, 10);

    return {
      id: raw.id,
      // `name` is a zone code and is NOT unique (178 distinct over 243 rows),
      // so it must never be used as a key — only `id` is.
      code: raw.name || '',
      address: raw.address || '',
      lat: centre.lat,
      lng: centre.lng,
      a: [a.lat, a.lng],
      b: [b.lat, b.lng],
      places: Number.isFinite(places) ? places : null,
      accessiblePlaces: Number.isFinite(accessible) ? accessible : null,
      tariff: parseFloat(raw.tarif) || PARKING.TARIFF_TJS,
      schedule: raw.work_schedule || '',
      district: raw.zone_name || '',
      city: raw.city || '',
    };
  }

  /** Parse a lat/lng pair, rejecting placeholders and points outside Tajikistan. */
  _point(latRaw, lngRaw) {
    const lat = parseFloat(latRaw);
    const lng = parseFloat(lngRaw);
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
    if (lat < TAJIKISTAN_BOUNDS.minLat || lat > TAJIKISTAN_BOUNDS.maxLat ||
        lng < TAJIKISTAN_BOUNDS.minLng || lng > TAJIKISTAN_BOUNDS.maxLng) return null;
    return { lat, lng };
  }

  // ── Cache ─────────────────────────────────────────────────────────────────

  _readCache({ ignoreTtl = false } = {}) {
    try {
      for (const key of [PARKING_CACHE_KEY, 'nur-parking-v2', 'nur-parking-v1']) {
        const raw = localStorage.getItem(key);
        if (!raw) continue;
        const parsed = JSON.parse(raw);
        if (!parsed?.ts || !Array.isArray(parsed.zones) || !parsed.zones.length) continue;
        if (!ignoreTtl && Date.now() - parsed.ts > PARKING_CACHE_TTL) continue;
        return { ...parsed, _legacy: key !== PARKING_CACHE_KEY };
      }
      return null;
    } catch (_) {
      return null;
    }
  }

  _writeCache() {
    try {
      localStorage.setItem(PARKING_CACHE_KEY, JSON.stringify({
        ts: Date.now(),
        zones: this.zones,
        regionStats: this.regionStats,
        apiRecordCount: this.apiRecordCount,
      }));
    } catch (_) { /* quota — the map still works, it just refetches next time */ }
  }

  // ── Accessors ─────────────────────────────────────────────────────────────

  getZones() { return this.zones; }

  getZoneById(id) {
    return this.zones.find((z) => String(z.id) === String(id)) || null;
  }

  getZonesForRegion(region = null) {
    return region === null ? this.zones : this.zones.filter((zone) => zoneInRegion(zone, region));
  }

  /** One row per city, with its districts inside, counted over every API record. */
  _aggregateRegionStats(records) {
    const regions = new Map();
    const count = (map, key, name, raw) => {
      const row = map.get(key) || { key, name, zones: 0, places: 0, accessible: 0 };
      map.set(key, row);
      row.zones += 1;
      row.places += parseInt(raw?.all_place, 10) || 0;
      row.accessible += parseInt(raw?.invalid, 10) || 0;
      return row;
    };
    for (const raw of records) {
      const city = String(raw?.city || '').trim();
      const district = String(raw?.zone_name || '').trim();
      const region = count(regions, city, city || (typeof i18n !== 'undefined' ? i18n.t('pkUnknownRegion') : 'Other'), raw);
      region._districts ||= new Map();
      if (district) count(region._districts, `${city}|${district}`, district, raw);
    }
    return [...regions.values()].map(({ _districts, ...region }) => ({
      ...region,
      // A lone district is the city again under another name.
      districts: _districts.size > 1 ? [..._districts.values()].sort((a, b) => b.zones - a.zones) : [],
    }));
  }

  getStats(region = null) {
    const rows = region === null ? this.regionStats : [this.findRegion(region)].filter(Boolean);
    const mappedZones = this.getZonesForRegion(region).length;
    if (!rows.length) return { ...this.getMappedStats(region), mappedZones };
    const sum = (field) => rows.reduce((n, row) => n + row[field], 0);
    return { zones: sum('zones'), places: sum('places'), accessible: sum('accessible'), mappedZones };
  }

  getMappedStats(region = null) {
    const zones = this.getZonesForRegion(region);
    return {
      zones: zones.length,
      places: zones.reduce((sum, z) => sum + (z.places || 0), 0),
      accessible: zones.reduce((sum, z) => sum + (z.accessiblePlaces || 0), 0),
    };
  }

  /** Region rows are derived from the feed so new cities appear automatically. */
  getRegions() {
    const stats = this.regionStats.length
      ? this.regionStats
      : this._aggregateRegionStats(this.zones.map((zone) => ({
        city: zone.city, zone_name: zone.district, all_place: zone.places, invalid: zone.accessiblePlaces,
      })));
    const mapped = (row) => ({ ...row, mappedZones: this.getZonesForRegion(row.key).length });
    return stats.map((region) => ({ ...mapped(region), districts: (region.districts || []).map(mapped) }))
      .sort((a, b) => b.zones - a.zones || a.name.localeCompare(b.name));
  }

  /** The row of a city or district key, or null. */
  findRegion(key) {
    return this.regionStats.flatMap((region) => [region, ...(region.districts || [])]).find((row) => row.key === key) || null;
  }

  /**
   * Is parking charged right now? { paid, until, tariff } for a set of zones:
   * `until` is when that changes. Zones on other hours than the majority are
   * outvoted — today all 243 share 07:00–22:00.
   */
  paidStatus(zones) {
    const votes = new Map();
    for (const zone of zones) {
      const hours = parseSchedule(zone.schedule);
      if (!hours) continue;
      const key = JSON.stringify([hours.isOpen, hours.is24 ? null : hours.isOpen ? hours.close : hours.open, zone.tariff]);
      votes.set(key, (votes.get(key) || 0) + 1);
    }
    if (!votes.size) return null;
    const [paid, until, tariff] = JSON.parse([...votes].sort((a, b) => b[1] - a[1])[0][0]);
    return { paid, until, tariff };
  }

  /** Zones of a region for a list: nearest first when we know where the driver is, else largest. */
  listZones(region, position = null) {
    const rows = this.getZonesForRegion(region).map((zone) => ({
      zone, meters: position ? this.distanceToZone(position.lat, position.lng, zone) : null,
    }));
    return rows.sort((a, b) => (position ? a.meters - b.meters : (b.zone.places || 0) - (a.zone.places || 0)));
  }

  // ── Geometry ──────────────────────────────────────────────────────────────

  /**
   * Perpendicular distance in metres from a point to a zone's parking strip
   * (a line segment, not its centre) — a 440m strip would otherwise read as
   * "220m away" while the driver is parked right on it.
   */
  distanceToZone(lat, lng, zone) {
    if (!zone) return Infinity;

    // Project to a local metre grid so the segment maths is plain 2D.
    const px = (lng - zone.a[1]) * M_PER_DEG_LNG;
    const py = (lat - zone.a[0]) * M_PER_DEG_LAT;
    const bx = (zone.b[1] - zone.a[1]) * M_PER_DEG_LNG;
    const by = (zone.b[0] - zone.a[0]) * M_PER_DEG_LAT;

    const lenSq = bx * bx + by * by;
    if (lenSq === 0) return Math.hypot(px, py); // degenerate strip → point distance

    // Clamp the projection to [0,1] so we measure to the segment, not the
    // infinite line it lies on.
    let t = (px * bx + py * by) / lenSq;
    t = Math.max(0, Math.min(1, t));

    return Math.hypot(px - t * bx, py - t * by);
  }

  /** Closest zone to a point. Returns { zone, meters } or null when no zones are loaded. */
  nearestZone(lat, lng) {
    let best = null;
    let bestMeters = Infinity;
    for (const zone of this.zones) {
      const meters = this.distanceToZone(lat, lng, zone);
      if (meters < bestMeters) { bestMeters = meters; best = zone; }
    }
    return best ? { zone: best, meters: bestMeters } : null;
  }

  /** Zones within `meters` of a point, nearest first. */
  zonesWithin(lat, lng, meters) {
    return this.zones
      .map((zone) => ({ zone, meters: this.distanceToZone(lat, lng, zone) }))
      .filter((r) => r.meters <= meters)
      .sort((x, y) => x.meters - y.meters);
  }
}

const parkingAPI = new ParkingAPI();
