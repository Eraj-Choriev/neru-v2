// ============================================
// NŪR — Analytics
// ============================================
// The API is a snapshot: it says what is free right now and nothing about
// what came before. Everything interesting — which stations are reliably
// free, when the city is busiest — only exists if we remember. The app
// already polls every 30s, so this module records each poll locally and
// derives the history from it. Nothing leaves the device.
//
// "Free" here means a driver could charge. The feed keeps saying Available all
// night, when the whole network is shut; counted at face value that made every
// station look free and every night look like the best time to come. So closed
// stations are neither shown as free nor recorded.

const ANALYTICS_KEY = 'nur-analytics-v1';
const AN_DAY_MS = 24 * 60 * 60 * 1000;

/** Hour of day in Dushanbe (UTC+5, no DST), wherever the phone thinks it is. */
const dushanbeHour = (ms) => new Date(ms + 5 * 60 * 60 * 1000).getUTCHours();

class StationAnalytics {
  constructor() {
    this.BUCKET_MS = 5 * 60 * 1000;  // one trend point per 5 minutes
    this.MAX_TREND = 288;            // 24 hours of them
    this.MIN_SAMPLES = 20;           // ten minutes of polls; below this a per-station rate is noise
    this.GAP_MS = 20 * 60 * 1000;    // no line is drawn across a longer silence
    this.LIST_ROWS = 5;              // before "show all"
    // A rate printed on a card is a claim to a driver about to drive there,
    // so it needs more evidence than a row in a ranking list: ~20 minutes of
    // polling for the rate, and six separate hours for a claim about time.
    this.CARD_MIN_SAMPLES = 40;
    this.CARD_MIN_HOUR_SAMPLES = 20;
    this.CARD_MIN_HOURS = 6;
    this.data = this._load();
    this.lastRecordedAt = null;
  }

  // ---- persistence -------------------------------------------------

  _load() {
    try {
      const raw = localStorage.getItem(ANALYTICS_KEY);
      if (raw) {
        const p = JSON.parse(raw);
        if (p?.v === 2) return p;
        if (p?.v === 1) return this._withoutNights(p);
      }
    } catch (_) {}
    return { v: 2, since: Date.now(), trend: [], st: {} };
  }

  /** Version 1 also counted closed hours as free; the network runs 08:00–22:00. */
  _withoutNights(old) {
    const open = (hour) => hour >= 8 && hour < 22;
    const st = {};
    for (const [id, r] of Object.entries(old.st || {})) {
      const h = Object.fromEntries(Object.entries(r.h || {}).filter(([hour]) => open(+hour)));
      const sum = (i) => Object.values(h).reduce((n, x) => n + x[i], 0);
      if (sum(0)) st[id] = { n: r.n, c: sum(0), f: sum(1), h };
    }
    const trend = (old.trend || []).filter(([t]) => open(dushanbeHour(t)));
    return { v: 2, since: old.since || Date.now(), trend, st };
  }

  _save() {
    try {
      localStorage.setItem(ANALYTICS_KEY, JSON.stringify(this.data));
    } catch (_) {
      // Quota exceeded — drop the oldest half of the trend and retry once.
      this.data.trend = this.data.trend.slice(-Math.floor(this.MAX_TREND / 2));
      try { localStorage.setItem(ANALYTICS_KEY, JSON.stringify(this.data)); } catch (_) {}
    }
  }

  reset() {
    this.data = { v: 2, since: Date.now(), trend: [], st: {} };
    this._save();
  }

  // ---- recording ---------------------------------------------------

  /** Fold one poll of stations into the stored history. */
  record(stations, now = Date.now()) {
    if (!Array.isArray(stations) || !stations.length) return;

    const hour = dushanbeHour(now);
    const live = { total: stations.length, working: 0, stationsFree: 0, plugs: 0, free: 0, starting: 0, charging: 0, other: 0, closed: 0, avgLevel: 0 };
    let levelSum = 0, levelN = 0;

    for (const s of stations) {
      live.plugs += s.totalConnectors || 0;
      if (s.isClosed) { live.closed += s.totalConnectors || 0; continue; }
      live.working++;
      if (s.hasAvailable) live.stationsFree++;

      for (const c of s.connectors || []) {
        if (c.isAvailable) live.free++;
        else if (c.isStarting) live.starting++;
        else if (c.isCharging) live.charging++;
        else live.other++;
        if ((c.isCharging || c.isStarting) && c.chargeLevel > 0) { levelSum += c.chargeLevel; levelN++; }
      }

      const rec = this.data.st[s.id] || (this.data.st[s.id] = { n: s.name, c: 0, f: 0, h: {} });
      rec.n = s.name;
      rec.c++;
      if (s.hasAvailable) rec.f++;
      const h = rec.h[hour] || (rec.h[hour] = [0, 0]);
      h[0]++;
      if (s.hasAvailable) h[1]++;
    }
    live.avgLevel = levelN ? levelSum / levelN : 0;

    // One trend point per bucket: overwrite inside the current bucket so a
    // 30s poll cadence doesn't blow up storage.
    if (live.working) {
      const bucket = Math.floor(now / this.BUCKET_MS) * this.BUCKET_MS;
      const last = this.data.trend[this.data.trend.length - 1];
      const point = [bucket, live.free, live.starting + live.charging + live.other, live.stationsFree];
      if (last && last[0] === bucket) this.data.trend[this.data.trend.length - 1] = point;
      else this.data.trend.push(point);
      if (this.data.trend.length > this.MAX_TREND) this.data.trend = this.data.trend.slice(-this.MAX_TREND);
    }

    this.lastRecordedAt = now;
    this.live = live;
    this._save();
  }

  // ---- derived views ----------------------------------------------

  /** How long the network was actually watched — not how long ago that began. */
  coverage() {
    const points = this.data.trend.length;
    return { hours: points * this.BUCKET_MS / 3600000, points };
  }

  /** Stations ranked by how often they had a free connector. */
  ranked(order = 'free', limit = 5) {
    const rows = Object.entries(this.data.st)
      .filter(([, r]) => r.c >= this.MIN_SAMPLES)
      .map(([id, r]) => ({ id, name: r.n, rate: r.f / r.c, samples: r.c }));
    // Equal rates are common (many stations are never full): better evidence first.
    rows.sort((a, b) => (order === 'free' ? b.rate - a.rate : a.rate - b.rate) || b.samples - a.samples);
    return rows.slice(0, limit);
  }

  /** Free-connector trend over the last 24 hours, oldest first. */
  trend(now = Date.now()) {
    return this.data.trend.filter(([t]) => now - t <= AN_DAY_MS).map(([t, free, busy, stationsFree]) => ({ t, free, busy, stationsFree }));
  }

  /**
   * Availability by hour of day, averaged over every station and every day
   * seen. Answers "is it usually free at this time?".
   */
  byHour() {
    const acc = Array.from({ length: 24 }, () => [0, 0]);
    for (const r of Object.values(this.data.st)) {
      for (const [h, [samples, freeSamples]] of Object.entries(r.h || {})) {
        acc[+h][0] += samples;
        acc[+h][1] += freeSamples;
      }
    }
    return acc.map(([samples, freeSamples], hour) => ({
      hour,
      rate: samples ? freeSamples / samples : null,
      samples,
    }));
  }

  /**
   * What the history says about one station, or null when it does not yet
   * say anything worth printing.
   *
   * Two claims, gated separately, because they need different amounts of
   * evidence. "Free in N% of observations" only needs enough polls to stop
   * being a coin flip. "Usually busy 18:00–20:00" is a claim about the clock,
   * so it needs samples spread across the clock — six hours of them, twenty
   * polls each. Below either threshold the corresponding field is null and
   * the card prints nothing rather than a number the data cannot support.
   */
  stationInsight(id) {
    const r = this.data.st?.[id];
    if (!r || !r.c) return null;

    const rate = r.c >= this.CARD_MIN_SAMPLES ? r.f / r.c : null;

    // Hours with enough polls to compare against each other.
    const hours = Object.entries(r.h || {})
      .map(([h, [samples, freeSamples]]) => ({ hour: +h, samples, rate: freeSamples / samples }))
      .filter((x) => x.samples >= this.CARD_MIN_HOUR_SAMPLES)
      .sort((a, b) => a.hour - b.hour);

    let busy = null;
    if (rate !== null && hours.length >= this.CARD_MIN_HOURS) {
      // Hours the station is meaningfully tighter than its own average. An
      // absolute cut-off would flag every hour of a busy station and none of
      // a quiet one; relative to itself, "busy for this station" is the
      // thing a driver can act on.
      const cut = rate * 0.75;
      const tight = hours.filter((x) => x.rate <= cut);
      if (tight.length) {
        // Longest consecutive run, so the answer is a window and not a list.
        let best = null, run = [tight[0]];
        for (let i = 1; i <= tight.length; i++) {
          const prev = tight[i - 1], cur = tight[i];
          if (cur && cur.hour === prev.hour + 1) { run.push(cur); continue; }
          if (!best || run.length > best.length) best = run;
          if (cur) run = [cur];
        }
        if (best) busy = { from: best[0].hour, to: (best[best.length - 1].hour + 1) % 24 };
      }
    }

    const nowHour = dushanbeHour(Date.now());
    const atNow = hours.find((x) => x.hour === nowHour) || null;

    return { rate, samples: r.c, hours: hours.length, busy, atNow };
  }

  /**
   * What this device has seen of a station, in the driver's words:
   * { band: 'often busy', window: 'busiest 17:00–20:00' | '' }, or null until
   * there is enough to say. The map card and the results read the same answer.
   */
  stationUsage(id) {
    const insight = this.stationInsight(id);
    if (!insight || insight.rate === null) return null;

    // A percentage was the wrong unit here. "Free in 100% of observations"
    // names our sampling method, not the station, and the number invites a
    // precision the history does not have — 100% of forty polls is not a
    // promise. The card says what the driver would say: usually free,
    // sometimes busy, often busy.
    const band = insight.rate >= 0.85 ? 'histUsuallyFree'
      : insight.rate >= 0.45 ? 'histSometimesBusy'
      : 'histOftenBusy';
    const hh = (h) => `${String(h).padStart(2, '0')}:00`;
    return {
      band: i18n.t(band),
      window: insight.busy ? i18n.t('histBusyWindow')
        .replace('{from}', hh(insight.busy.from))
        .replace('{to}', hh(insight.busy.to)) : '',
    };
  }

  /** The same as one line, for a card in the results. */
  stationHistoryHtml(id) {
    const usage = this.stationUsage(id);
    if (!usage) return '';

    return `
      <p class="hist-row">
        <svg class="hist-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 12a9 9 0 1 0 3-6.7"/><path d="M3 4v5h5"/><path d="M12 8v4l3 2"/></svg>
        <span class="hist-text">${esc([usage.band, usage.window].filter(Boolean).join(' · '))}</span>
      </p>`;
  }

  // ---- panel -------------------------------------------------------

  open() {
    const modal = document.getElementById('an-modal');
    if (!modal) return;
    // Content first, then the sheet: it must never rise half-empty and
    // change height on the way up.
    this.render();
    const body = document.getElementById('an-body');
    if (body && modal.hidden) body.scrollTop = 0;
    ui.openSheet(modal, { onDismiss: () => this.close(), focus: document.getElementById('an-close') });
    clearInterval(this._timer);
    this._timer = setInterval(() => this._tickCountdown(), 1000);
  }

  close() {
    clearInterval(this._timer);
    ui.closeSheet(document.getElementById('an-modal'));
  }

  isOpen() {
    return !!document.getElementById('an-modal')?.classList.contains('is-open');
  }

  toggle() { this.isOpen() ? this.close() : this.open(); }

  /** Re-render only while visible, so background polls stay cheap. */
  refresh() { if (this.isOpen()) this.render(); }

  /** Stations missing from the feed, one row per site, latest to vanish first. */
  offlineSites() {
    const units = new Map(); // siteKey → units still in the feed
    for (const s of stationAPI.getStations()) units.set(s.siteKey, (units.get(s.siteKey) || 0) + 1);
    const sites = new Map();
    for (const s of stationAPI.offlineStations) {
      const site = sites.get(s.siteKey) || { id: s.id, name: s.siteName || s.name, off: 0, kw: 0, lastSeen: 0 };
      sites.set(s.siteKey, site);
      site.off++;
      site.kw += s.capacityKw || 0;
      site.lastSeen = Math.max(site.lastSeen, s.lastSeen);
      site.units = site.off + (units.get(s.siteKey) || 0);
    }
    return [...sites.values()].sort((a, b) => b.lastSeen - a.lastSeen || b.off - a.off);
  }

  /** When the shut network opens, or null while any of it is working. */
  opensAt() {
    if (!this.live || this.live.working) return null;
    const times = stationAPI.getStations().map((s) => parseSchedule(s.schedule)?.open).filter(Boolean).sort();
    return times[0] || null;
  }

  /** The paid-parking scheme in numbers. Static by nature — the feed and the
   *  operator's published rules do not move between sessions. */
  parkingFacts() {
    if (typeof parkingAPI === 'undefined') return null;
    const st = parkingAPI.getStats();
    if (!st.zones) return null;

    const t = (k) => i18n.t(k);
    return [
      { v: st.zones, l: t('pkZonesLabel') },
      { v: st.places, l: t('pkPlaces') },
      { v: st.accessible, l: t('pkAccessible') },
      { v: `${PARKING.TARIFF_TJS} ${t('pkPerHour')}`, l: t('anPkTariff') },
      { v: `${PARKING.FREE_MINUTES} ${t('minSuffix')}`, l: t('anPkFree') },
      { v: `${PARKING.PRR_TJS} ${t('pkSomoni')}`, l: t('anPkFine') },
    ];
  }

  render() {
    const body = document.getElementById('an-body');
    if (!body) return;

    // Parking mode: the same sheet holds the parking history instead.
    if (document.body?.dataset?.mode === 'parking' && typeof parkingHistory !== 'undefined') {
      parkingHistory.render(body);
      return;
    }

    const live = this.live;
    const cov = this.coverage();
    const t = (k) => i18n.t(k);

    if (!live) {
      body.innerHTML = `
        <div class="an-empty">
          <p class="an-empty-title">${esc(t('anCollecting'))}</p>
          <p class="an-empty-hint">${esc(t('anCollectingHint'))}</p>
        </div>`;
      return;
    }

    const mostFree = this.ranked('free', 5);
    const mostBusy = this.ranked('busy', 5);
    const parking = this.parkingFacts();

    body.innerHTML = `
      ${this._nowSection()}
      ${this._powerSection()}
      ${this._offlineSection()}

      <section class="an-sec">
        <h3 class="an-h">${esc(t('anTrend24'))}<span class="an-sub">${esc(t('anTrendHint'))}</span></h3>
        ${this._trendChart()}
      </section>

      <section class="an-sec">
        <h3 class="an-h">${esc(t('anByHour'))}<span class="an-sub">${esc(t('anByHourHint'))}</span></h3>
        ${this._hourChart()}
      </section>

      <div class="an-cols">
        ${this._rankList(t('anMostFree'), mostFree, 'free')}
        ${this._rankList(t('anMostBusy'), mostBusy, 'busy')}
      </div>

      ${parking ? `
      <section class="an-sec an-sec--parking">
        <h3 class="an-h">${esc(t('anParking'))}<span class="an-sub">${esc(t('anParkingHint'))}</span></h3>
        <div class="an-tiles">
          ${parking.map((x) => `
            <div class="an-tile">
              <span class="an-tile-v">${esc(String(x.v))}</span>
              <span class="an-tile-l">${esc(x.l)}</span>
            </div>`).join('')}
        </div>
        <p class="an-note">${esc(t('anPkNote'))}</p>
      </section>` : ''}

      <footer class="an-foot">
        <!-- Label before the number: reads correctly at any count in all three languages -->
        <span>${esc(t('anObserved'))}: <strong>${this._dur(cov.hours)}</strong> · ${esc(t('anSamples'))}: <strong>${cov.points}</strong></span>
        <span class="an-next">${esc(t('anNextUpdate'))}: <strong id="an-countdown">—</strong></span>
        <div class="an-foot-actions">
          <button class="an-btn" id="an-refresh">${esc(t('anRefreshNow'))}</button>
          <button class="an-btn an-btn--quiet" id="an-reset">${esc(t('anReset'))}</button>
        </div>
      </footer>
    `;

    // The sheet is rebuilt on every poll; roll each number on from what it was.
    const before = this._shown || {};
    this._shown = {};
    body.querySelectorAll('number-flow[data-n]').forEach((el) => {
      const { key, n, suffix = '' } = el.dataset;
      if (before[key] !== undefined) setNumber(el, before[key], suffix);
      setNumber(el, Number(n), suffix);
      this._shown[key] = Number(n);
    });

    body.querySelectorAll('[data-an-station]').forEach((el) => el.addEventListener('click', () => {
      this.close();
      app.showStation(el.dataset.anStation);
    }));
    body.querySelectorAll('[data-an-more]').forEach((el) => el.addEventListener('click', () => {
      const list = el.dataset.anMore;
      this._expanded = { ...this._expanded, [list]: !this._expanded?.[list] };
      this.render();
      document.querySelector(`[data-an-more="${list}"]`)?.focus({ preventScroll: true });
    }));

    body.querySelector('#an-refresh')?.addEventListener('click', () => {
      app.loadStations().then(() => this.render());
    });
    body.querySelector('#an-reset')?.addEventListener('click', () => {
      this.reset();
      this.render();
      ui.showToast(t('anResetDone'), 'info', 2000);
    });
    this._tickCountdown();
  }

  // ---- sections ----------------------------------------------------

  /** A number that rolls to its new value when the sheet is redrawn. */
  _n(key, n, suffix = '') {
    return `<number-flow data-key="${key}" data-n="${n}" data-suffix="${esc(suffix)}"></number-flow>`;
  }

  /** Every plug of the network, split into what it is doing this minute. */
  _nowSection() {
    const t = (k) => i18n.t(k);
    const live = this.live;
    const opens = this.opensAt();
    const parts = [
      ['free', live.free, t('anPlugsFree')],
      ['starting', live.starting, t('startCharging')],
      ['charging', live.charging, t('charging')],
      ['other', live.other, t('occupied')],
      ['closed', live.closed, t('anPlugsClosed')],
    ].filter(([key, n]) => n || key === 'free' || key === 'charging');
    const share = (n) => (live.plugs ? Math.round(n / live.plugs * 100) : 0);

    return `
      <section class="an-sec">
        <h3 class="an-h">${esc(t('anNow'))}</h3>
        <p class="an-lead"><strong>${this._n('free', live.free)}</strong> ${esc(t('anFreeOf').replace('{n}', live.plugs))}</p>
        ${live.plugs ? `
        <div class="an-split" role="img" aria-label="${esc(parts.map(([, n, l]) => `${l}: ${n}`).join(', '))}">
          ${parts.filter(([, n]) => n).map(([key, n, label]) => `<i class="an-c--${key}" style="flex-grow:${n}" title="${esc(label)}: ${n} (${share(n)}%)"></i>`).join('')}
        </div>` : ''}
        <ul class="an-legend">
          ${parts.map(([key, n, label]) => `<li><i class="an-c--${key}" aria-hidden="true"></i>${esc(label)} <strong>${this._n(key, n)}</strong></li>`).join('')}
        </ul>
        ${opens ? `<p class="an-note an-note--box">${esc(t('anNetClosed').replace('{time}', opens))}</p>` : ''}
        <div class="an-tiles an-tiles--3">
          ${[
            [this._n('working', live.working, `/${live.total + (stationAPI.offlineStations?.length || 0)}`), t('anWorking')],
            [this._n('stationsFree', live.stationsFree), t('anStationsFree')],
            [live.avgLevel ? this._n('avgLevel', Math.round(live.avgLevel), '%') : '—', t('anAvgCharge')],
          ].map(([v, l]) => `<div class="an-tile"><span class="an-tile-v">${v}</span><span class="an-tile-l">${esc(l)}</span></div>`).join('')}
        </div>
      </section>`;
  }

  /** Nameplate against what plugs deliver, and every car charging now. */
  _powerSection() {
    if (typeof powerMeter === 'undefined') return '';
    const t = (k) => i18n.t(k);
    const kw = t('kwUnit');
    const stations = stationAPI.getStations();
    const rated = stations.map((s) => s.capacityKw).filter((n) => n > 0);
    if (!rated.length) return '';
    const expected = stations.map((s) => powerMeter.expected(s)?.kw).filter(Boolean);
    const active = powerMeter.active(stations);
    const measured = active.filter((x) => x.now).map((x) => x.now.kw);

    const rows = this._cut('power', active).map(({ station: s, connector: c, now }) => {
      const share = now ? Math.min(100, Math.round(now.kw / (s.capacityKw || now.kw) * 100)) : 0;
      return `
        <li><button class="an-item" type="button" data-an-station="${esc(s.id)}">
          <span class="an-item-main">
            <span class="an-item-name">${esc(s.name)}</span>
            <span class="an-item-sub">${esc([`${t('connectorLabel')} ${c.id}`, c.chargeLevel ? `${t('anLevel')} ${Math.round(c.chargeLevel)}%` : null, now?.to80 ? t('pwTo80').replace('{min}', now.to80) : null].filter(Boolean).join(' · '))}</span>
            <span class="pw-meter" aria-hidden="true"><i style="width:${share}%"></i></span>
          </span>
          <span class="an-item-val${now ? '' : ' is-pending'}">${now ? `≈${now.kw} ${esc(kw)}<small>${esc(t('pwOf').replace('{kw}', s.capacityKw))}</small>` : esc(t(c.isStarting ? 'startCharging' : 'pwMeasuring'))}</span>
        </button></li>`;
    }).join('');

    const known = stations.map((s) => ({ id: s.id, name: s.name, ...powerMeter.typical(s.id) })).filter((s) => s.kw)
      .sort((a, b) => b.kw - a.kw);
    const top = known[0]?.kw || 1;
    const bars = (list) => list.map((s) => ({ ...s, rate: s.kw / top, value: `≈${s.kw} ${kw}` }));

    return `
      <section class="an-sec">
        <h3 class="an-h">${esc(t('anPower'))}<span class="an-sub">${esc(t('anPowerHint'))}</span></h3>
        <div class="an-tiles an-tiles--3">
          ${[
            [`${PowerMeter.median(rated)} ${kw}`, t('anRated')],
            [`≈${PowerMeter.median(expected)} ${kw}`, t('anPerPlug')],
            [measured.length ? `≈${PowerMeter.median(measured)} ${kw}` : '—', t('anMeasuredNow')],
          ].map(([v, l]) => `<div class="an-tile"><span class="an-tile-v">${esc(v)}</span><span class="an-tile-l">${esc(l)}</span></div>`).join('')}
        </div>
        <h4 class="an-h4">${esc(t('anChargingNow'))} <span>${active.length}</span></h4>
        ${active.length ? `<ul class="an-items">${rows}</ul>${this._more('power', active)}` : `<p class="an-note">${esc(t('anNobody'))}</p>`}
        ${known.length >= 6 ? `<div class="an-cols an-cols--gap">
          ${this._rankList(t('anStrong'), bars(known.slice(0, 5)), 'free')}
          ${this._rankList(t('anWeak'), bars(known.slice(-5).reverse()), 'busy')}
        </div>` : ''}
        <p class="an-note an-note--after">${esc(t('anPowerNote'))}</p>
      </section>`;
  }

  _offlineSection() {
    const t = (k) => i18n.t(k);
    const sites = this.offlineSites();
    const units = sites.reduce((n, s) => n + s.off, 0);
    return `
      <section class="an-sec">
        <h3 class="an-h">${esc(t('anOffTitle'))}<span class="an-sub">${esc(t('anOffHint'))}</span></h3>
        ${sites.length ? `
        <p class="an-lead"><strong>${this._n('offline', units)}</strong> ${esc(t('anOffLead').replace('{kw}', sites.reduce((n, s) => n + s.kw, 0)))}</p>
        <ul class="an-items">
          ${this._cut('offline', sites).map((s) => `
          <li><button class="an-item" type="button" data-an-station="${esc(s.id)}">
            <span class="an-item-main">
              <span class="an-item-name">${esc(s.name)}</span>
              <span class="an-item-sub">${esc(t('anOffUnits').replace('{n}', s.off).replace('{all}', s.units))} · ${s.kw} ${esc(t('kwUnit'))}</span>
            </span>
            <span class="an-item-val"><small>${esc(t('anOffSince'))}</small>${esc(stationMap._when(s.lastSeen))}</span>
          </button></li>`).join('')}
        </ul>${this._more('offline', sites)}` : `<p class="an-note">${esc(t('anOffNone'))}</p>`}
      </section>`;
  }

  _cut(list, rows) {
    return this._expanded?.[list] ? rows : rows.slice(0, this.LIST_ROWS);
  }

  _more(list, rows) {
    if (rows.length <= this.LIST_ROWS) return '';
    const open = this._expanded?.[list];
    return `<button class="an-btn an-more" type="button" data-an-more="${list}" aria-expanded="${!!open}">${esc(i18n.t(open ? 'anShowLess' : 'anShowAll'))}${open ? '' : ` · ${rows.length}`}</button>`;
  }

  /** Rows are { id, name, rate 0–1, value? }; the value defaults to the rate as a percentage. */
  _rankList(title, rows, tone) {
    const t = (k) => i18n.t(k);
    if (!rows.length) {
      return `<div>
        <h4 class="an-h4">${esc(title)}</h4>
        <p class="an-note">${esc(t('anNoRanking'))}</p>
      </div>`;
    }
    return `<div>
      <h4 class="an-h4">${esc(title)}</h4>
      <ul class="an-list">
        ${rows.map((r) => {
          const pct = Math.round(r.rate * 100);
          return `<li class="an-row">
            <span class="an-row-name" title="${esc(r.name)}">${esc(r.name)}</span>
            <span class="an-bar" aria-hidden="true"><i class="an-bar-fill an-bar-fill--${tone}" style="width:${pct}%"></i></span>
            <span class="an-row-val">${esc(r.value || `${pct}%`)}</span>
          </li>`;
        }).join('')}
      </ul>
    </div>`;
  }

  /**
   * Free-connector trend as an SVG area chart. The x axis is time, not point
   * number, and the line breaks where the app was closed or the network shut:
   * nothing is drawn for hours nobody observed.
   */
  _trendChart() {
    const pts = this.trend();
    if (pts.length < 3) return `<p class="an-note">${esc(i18n.t('anCollectingHint'))}</p>`;

    const W = 100, H = 34;
    const free = pts.map((p) => p.free);
    const max = Math.max(...free, 1), min = Math.min(...free);
    const from = pts[0].t, length = Math.max(1, pts[pts.length - 1].t - from);
    const at = (p) => [((p.t - from) / length * W).toFixed(2), (H - (p.free - min) / Math.max(1, max - min) * (H - 4) - 2).toFixed(2)];
    const runs = [];
    pts.forEach((p, i) => {
      if (!i || p.t - pts[i - 1].t > this.GAP_MS) runs.push([]);
      runs[runs.length - 1].push(at(p));
    });
    const line = runs.map((r) => `M${(r.length > 1 ? r : [r[0], r[0]]).map((xy) => xy.join()).join(' L')}`).join(' ');
    const area = runs.map((r) => `M${r.map((xy) => xy.join()).join(' L')} L${r[r.length - 1][0]},${H} L${r[0][0]},${H} Z`).join(' ');
    const hm = (ms) => new Date(ms + 5 * 60 * 60 * 1000).toISOString().slice(11, 16);
    const last = pts[pts.length - 1];
    const label = `${i18n.t('anTrendHint')}: ${min}–${max}, ${hm(last.t)} — ${last.free}`;

    return `
      <div class="an-chart">
        <svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" role="img" aria-label="${esc(label)}">
          <path d="${area}" class="an-area"/>
          <path d="${line}" class="an-line" vector-effect="non-scaling-stroke"/>
        </svg>
        <div class="an-axis">
          <span>${hm(from)}</span>
          <span class="an-axis-max">${min}–${max}</span>
          <span>${hm(last.t)}</span>
        </div>
      </div>`;
  }

  /** Availability by hour as a bar row; hours with no data stay hollow. */
  _hourChart() {
    const rows = this.byHour();
    if (!rows.some((r) => r.samples > 0)) {
      return `<p class="an-note">${esc(i18n.t('anCollectingHint'))}</p>`;
    }
    const nowH = dushanbeHour(Date.now());
    return `
      <div class="an-hours">
        ${rows.map((r) => {
          const pct = r.rate == null ? 0 : Math.round(r.rate * 100);
          const cls = r.rate == null ? ' is-empty' : '';
          const now = r.hour === nowH ? ' is-now' : '';
          const title = r.rate == null ? `${r.hour}:00 — —` : `${r.hour}:00 — ${pct}%`;
          return `<span class="an-hour${cls}${now}" title="${title}">
            <i style="height:${Math.max(pct, 3)}%"></i>
          </span>`;
        }).join('')}
      </div>
      <div class="an-hours-axis"><span>00</span><span>06</span><span>12</span><span>18</span><span>23</span></div>`;
  }

  _dur(hours) {
    if (hours < 1) return `${Math.max(1, Math.round(hours * 60))} ${i18n.t('minSuffix')}`;
    return `${hours.toFixed(1)} ${i18n.t('hrSuffix')}`;
  }

  _tickCountdown() {
    if (typeof parkingHistory !== 'undefined') parkingHistory.tickLive();
    const el = document.getElementById('an-countdown');
    if (!el || !app?.REFRESH_MS) return;
    const last = stationAPI.lastFetch ? new Date(stationAPI.lastFetch).getTime() : Date.now();
    const left = Math.max(0, Math.ceil((last + app.REFRESH_MS - Date.now()) / 1000));
    el.textContent = `${left}${i18n.t('anSecShort')}`;
  }
}

const stationAnalytics = new StationAnalytics();
