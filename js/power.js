// ============================================
// NŪR — Real charging power
// ============================================
//
// The feed gives one power figure per unit, the nameplate: "120". That is the
// whole cabinet, and it has two plugs, so a car gets about half of it. What a
// plug really delivers is not in the feed at all — but the car's battery level
// is, and it moves. So the power is measured from how fast the level climbs:
//
//   exact     +1.6 % per minute          (read off the feed)
//   estimate  1.6 % × 60 kWh = 58 kW     (assumes a typical battery)
//
// The battery size is the one assumption. It is wrong for any single car and
// about right for a dozen of them, which is why a station's own figure is the
// median of several charges, leaning on the network's while they are few, and
// every number is printed with "≈".
//
// A station with no charges of its own yet gets the network's typical figure,
// and with no measurements at all the answer is nameplate ÷ plugs. The card
// always says which of the three it is.

const POWER_KEY = 'nur-power-v1';
const POWER_SEED_URL = 'data/station-power.json'; // written by scripts/measure-power.mjs

class PowerMeter {
  constructor() {
    this.BATTERY_KWH = 60;           // typical battery of the city's cars
    this.TOP_UP_KWH = 30;            // "how long will it take" is asked for half of one
    this.MIN_RISE = 3;               // % climbed before a rate is a rate
    this.MIN_SPAN_MS = 2 * 60000;    // polls are 30 s apart, so shorter spans are mostly rounding
    this.WINDOW_MS = 10 * 60000;     // "now" is the last ten minutes, not the whole charge
    this.GAP_MS = 150000;            // unseen for longer: may be another car by now
    this.TAPER = 80;                 // above this the car slows itself; says nothing about the station
    this.MIN_CHARGES = 3;            // fewer is one car's battery, not the station
    this.MIN_NETWORK = 30;           // charges before they speak for the whole network
    this.PRIOR = 5;                  // the network counts as this many charges in a station's figure
                                     // (616 charges, 2026-12-28: stations explain 18 % of the spread)
    this.KEEP = 12;                  // charges remembered per station
    this.TTL_S = 180 * 86400;        // cabinets rarely change; forgetting means 'nameplate ÷ plugs' again
    this.sessions = new Map();       // "station:plug" → the charge being watched
    this.history = new Map();        // station id → [[kW, neighbour busy 0|1, started (s)], …]
    this._savedAt = 0;
    this._network = undefined;       // network(), until a charge is added or changes
    try { this.merge(JSON.parse(localStorage.getItem(POWER_KEY))); } catch (_) { /* start empty */ }
  }

  // ── Memory ──────────────────────────────────────────────────────────────

  /** Fold in { v: 1, st: { id: rows } }; returns true if it taught us anything. */
  merge(data, now = Date.now()) {
    if (data?.v !== 1 || !data.st || typeof data.st !== 'object') return false;
    let changed = false;
    for (const [id, rows] of Object.entries(data.st)) {
      if (!Array.isArray(rows)) continue;
      const known = this.history.get(id) || [];
      const seen = new Set(known.map((r) => r[2]));
      const fresh = rows.filter((r) => Array.isArray(r) && r[0] > 0 && Number.isFinite(r[2]) &&
        !seen.has(r[2]) && now / 1000 - r[2] < this.TTL_S);
      if (!fresh.length) continue;
      this.history.set(id, [...known, ...fresh].sort((a, b) => a[2] - b[2]).slice(-this.KEEP));
      changed = true;
    }
    if (changed) this._network = undefined;
    return changed;
  }

  async loadSeed() {
    try {
      const response = await fetch(POWER_SEED_URL);
      return response.ok && this.merge(await response.json());
    } catch (_) {
      return false; // the device still measures for itself
    }
  }

  toJSON() {
    return { v: 1, st: Object.fromEntries(this.history) };
  }

  _save(now) {
    if (now - this._savedAt < 60000) return;
    this._savedAt = now;
    try { localStorage.setItem(POWER_KEY, JSON.stringify(this)); } catch (_) { /* quota: measure again next time */ }
  }

  // ── Measuring ───────────────────────────────────────────────────────────

  /** Fold in one snapshot of the feed. */
  observe(stations, now = Date.now()) {
    let learned = false;
    for (const s of stations) {
      for (const c of s.connectors || []) {
        const key = `${s.id}:${c.id}`;
        if (!c.isCharging) { this.sessions.delete(key); continue; }
        const level = Math.round(c.chargeLevel);
        if (!level) continue; // the feed sends null for some charging cars: unknown, not empty
        let x = this.sessions.get(key);
        const sameCar = x && now - x.seen <= this.GAP_MS && level >= x.level &&
          level - x.level <= Math.max(5, (now - x.seen) / 60000 * 10); // no car gains 10 % a minute
        if (!sameCar) {
          // The level was already this when we arrived; when it became so is
          // unknown, so timing starts from the first change we witness.
          x = { level, ticks: [], seen: now, shared: 0, alone: 0 };
          this.sessions.set(key, x);
          continue;
        }
        if (s.connectors.some((o) => o !== c && o.isCharging)) x.shared++; else x.alone++;
        if (level > x.level) x.ticks.push([now, level]);
        x.level = level;
        x.seen = now;
        if (this._learn(s, x)) learned = true;
      }
    }
    // Plugs of a station that left the feed are not charging either.
    for (const [key, x] of this.sessions) if (now - x.seen > this.GAP_MS) this.sessions.delete(key);
    if (learned) this._save(now);
  }

  /** Percent per minute between two moments the level was seen to change. */
  _rate(ticks) {
    if (ticks.length < 2) return null;
    const [t0, a] = ticks[0], [t1, b] = ticks[ticks.length - 1];
    if (b - a < this.MIN_RISE || t1 - t0 < this.MIN_SPAN_MS) return null;
    return (b - a) / ((t1 - t0) / 60000);
  }

  _kw(rate, station) {
    const kw = rate / 100 * this.BATTERY_KWH * 60;
    return Math.min(kw, station.capacityKw || kw); // a small battery fills "faster" than the unit can push
  }

  /** Keep this charge in the station's history, updating its own row as it goes on. */
  _learn(station, x) {
    const rate = this._rate(x.ticks.filter(([, level]) => level <= this.TAPER));
    if (rate === null) return false;
    const id = String(station.id);
    const rows = this.history.get(id) || this.history.set(id, []).get(id);
    const started = Math.floor(x.ticks[0][0] / 1000);
    const row = [Math.round(this._kw(rate, station)), x.shared > x.alone ? 1 : 0, started];
    const last = rows.findIndex((r) => r === x.row);
    if (last >= 0) {
      if (rows[last][0] === row[0] && rows[last][1] === row[1]) return false;
      rows[last] = row;
    } else {
      rows.push(row);
      if (rows.length > this.KEEP) rows.shift();
    }
    x.row = row;
    this._network = undefined;
    return true;
  }

  // ── Answers ─────────────────────────────────────────────────────────────

  /**
   * One charging plug right now: { kw, perMin, to80 } once measured, else null.
   * `to80` is minutes to 80 %, where charging slows and most people leave.
   */
  plug(station, connector) {
    const x = this.sessions.get(`${station.id}:${connector.id}`);
    if (!x || !connector.isCharging) return null;
    // The last ten minutes, stretched back until they hold enough to measure.
    let from = x.ticks.findIndex(([t]) => x.seen - t <= this.WINDOW_MS);
    if (from < 0) from = x.ticks.length - 1;
    while (from > 0 && this._rate(x.ticks.slice(from)) === null) from--;
    const recent = x.ticks.slice(Math.max(0, from));
    let rate = this._rate(recent);
    if (rate === null) return null;
    // A level that has stopped moving caps the rate from above.
    const [t0, a] = recent[0];
    rate = Math.min(rate, (x.level + 1 - a) / ((x.seen - t0) / 60000));
    return {
      kw: Math.max(1, Math.round(this._kw(rate, station))),
      perMin: rate,
      to80: x.level < this.TAPER ? Math.max(1, Math.round((this.TAPER - x.level) / rate)) : null,
    };
  }

  /**
   * What this station has been delivering: { kw, n }, or null below MIN_CHARGES.
   * Most of the spread between charges is the cars' (their batteries), not the
   * station's, so a few charges are pulled towards the network's figure, less
   * and less as the station gathers its own.
   */
  typical(id) {
    const rows = this.history.get(String(id)) || [];
    if (rows.length < this.MIN_CHARGES) return null;
    const own = PowerMeter.median(rows.map((r) => r[0]));
    const network = this.network();
    const kw = network ? (rows.length * own + this.PRIOR * network.kw) / (rows.length + this.PRIOR) : own;
    return { kw: Math.round(kw), n: rows.length };
  }

  /** What a plug delivers across the network: { kw, n }, or null below MIN_NETWORK. */
  network() {
    if (this._network === undefined) {
      const all = [...this.history.values()].flat().map((r) => r[0]);
      this._network = all.length >= this.MIN_NETWORK ? { kw: PowerMeter.median(all), n: all.length } : null;
    }
    return this._network;
  }

  /** What a car plugging in here would get: { kw, basis: 'measured'|'network'|'rated', n, rated, plugs, minutes }. */
  expected(station) {
    const rated = station.capacityKw || 0;
    const plugs = Math.max(1, station.totalConnectors || station.connectors?.length || 1);
    const typical = this.typical(station.id);
    const share = Math.round(rated / plugs);
    const network = typical ? null : this.network();
    // A small unit cannot give what the network's big ones do.
    const usual = network && network.kw < share ? network : null;
    const kw = (typical || usual)?.kw ?? share;
    if (!kw) return null;
    return {
      kw, basis: typical ? 'measured' : usual ? 'network' : 'rated', n: (typical || usual)?.n || 0,
      rated, plugs, minutes: Math.round(this.TOP_UP_KWH / kw * 60),
    };
  }

  /**
   * Every plug charging now, strongest first. Cars above TAPER come after the
   * rest, whatever they read: that figure is the car's doing, not the station's.
   */
  active(stations) {
    const rank = (x) => (!x.now ? 2 : x.connector.chargeLevel > this.TAPER ? 1 : 0);
    return stations.flatMap((s) => (s.connectors || []).filter((c) => c.isCharging || c.isStarting)
      .map((c) => ({ station: s, connector: c, now: this.plug(s, c) })))
      .sort((a, b) => rank(a) - rank(b) || (b.now?.kw ?? -1) - (a.now?.kw ?? -1) || b.connector.chargeLevel - a.connector.chargeLevel);
  }

  static median(values) {
    const v = [...values].sort((a, b) => a - b);
    const mid = v.length >> 1;
    return Math.round(v.length % 2 ? v[mid] : (v[mid - 1] + v[mid]) / 2);
  }

  // ── Card pieces (map card and results share them) ───────────────────────

  /** Where expected()'s figure comes from, in words. */
  basisText(x) {
    return x.basis !== 'rated'
      ? `${i18n.t(x.basis === 'measured' ? 'pwMeasured' : 'pwNetwork')}: ${x.n}`
      : i18n.t('pwRated').replace('{kw}', x.rated).replace('{n}', x.plugs);
  }

  /** The power gauge: what a plug gives, against what is written on the unit. */
  stationHtml(station) {
    const x = this.expected(station);
    if (!x || !x.rated) return '';
    const t = (k) => i18n.t(k);
    return `
      <div class="pw" data-basis="${x.basis}">
        <div class="pw-top">
          <span class="pw-label">${esc(t('pwPerPlug'))}</span>
          <span class="pw-val">≈${x.kw}<small> ${esc(t('pwOf').replace('{kw}', x.rated))}</small></span>
        </div>
        <span class="pw-meter" aria-hidden="true"><i style="width:${Math.min(100, Math.round(x.kw / x.rated * 100))}%"></i></span>
        <p class="pw-note"><span>${esc(this.basisText(x))}</span><span>${esc(t('pwTopUp').replace('{kwh}', this.TOP_UP_KWH).replace('{min}', x.minutes))}</span></p>
      </div>`;
  }

  /** The line under a charging plug's level: its power now and the time to 80 %. */
  plugHtml(station, connector) {
    if (!connector.isCharging) return '';
    const t = (k) => i18n.t(k);
    const now = this.plug(station, connector);
    if (!now && !connector.chargeLevel) return ''; // nothing to measure from
    const text = !now ? t('pwMeasuring')
      : [`≈${now.kw} ${t('kwUnit')}`, now.to80 && t('pwTo80').replace('{min}', now.to80)].filter(Boolean).join(' · ');
    return `<span class="conn-power${now ? '' : ' is-pending'}">${esc(text)}</span>`;
  }
}

const powerMeter = new PowerMeter();
