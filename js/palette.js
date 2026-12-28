// ============================================
// NŪR — Search and commands (⌘K / Ctrl K)
// ============================================
//
// The command menu pattern of cmdk 1.1.1 (github.com/pacocoursey/cmdk, MIT ©
// Paco Coursey) in plain DOM: its scoring, group sorting and keyboard model.
// It opens in the app's own sheet (ui.openSheet), from the top so a phone's
// keyboard cannot cover it.

// ── command-score, ported from cmdk ─────────────────────────────────────────

const SCORE = {
  CONTINUE: 1, SPACE_JUMP: 0.9, WORD_JUMP: 0.8, CHARACTER_JUMP: 0.17,
  TRANSPOSITION: 0.1, SKIPPED: 0.999, NOT_COMPLETE: 0.99,
};
const GAP_CHAR = /[\\/_+.#"@[({&]/, GAP_CHARS = /[\\/_+.#"@[({&]/g;
const SPACE_CHAR = /[\s-]/, SPACE_CHARS = /[\s-]/g;

/** 0…1: how well `query` abbreviates `text`. Both already folded. */
function commandScore(text, query) {
  const memo = new Map();
  const inner = (ti, qi) => {
    if (qi === query.length) return ti === text.length ? SCORE.CONTINUE : SCORE.NOT_COMPLETE;
    const key = ti * 1024 + qi;
    if (memo.has(key)) return memo.get(key);
    let high = 0;
    for (let i = text.indexOf(query[qi], ti); i >= 0; i = text.indexOf(query[qi], i + 1)) {
      let score = inner(i + 1, qi + 1);
      if (score > high) {
        if (i === ti) score *= SCORE.CONTINUE;
        else if (GAP_CHAR.test(text[i - 1])) {
          score *= SCORE.WORD_JUMP;
          const breaks = text.slice(ti, i - 1).match(GAP_CHARS);
          if (breaks && ti > 0) score *= SCORE.SKIPPED ** breaks.length;
        } else if (SPACE_CHAR.test(text[i - 1])) {
          score *= SCORE.SPACE_JUMP;
          const breaks = text.slice(ti, i - 1).match(SPACE_CHARS);
          if (breaks && ti > 0) score *= SCORE.SKIPPED ** breaks.length;
        } else {
          score *= SCORE.CHARACTER_JUMP;
          if (ti > 0) score *= SCORE.SKIPPED ** (i - ti);
        }
      }
      if ((score < SCORE.TRANSPOSITION && text[i - 1] === query[qi + 1]) ||
          (query[qi + 1] === query[qi] && text[i - 1] !== query[qi])) {
        high = Math.max(high, inner(i + 1, qi + 2) * SCORE.TRANSPOSITION);
      }
      high = Math.max(high, score);
    }
    memo.set(key, high);
    return high;
  };
  return inner(0, 0);
}

// ── One alphabet for three languages ────────────────────────────────────────

const FOLD = {
  а: 'a', б: 'b', в: 'v', г: 'g', ғ: 'g', д: 'd', е: 'e', ё: 'e', ж: 'j', з: 'z', и: 'i', ӣ: 'i', й: 'i',
  к: 'k', қ: 'k', л: 'l', м: 'm', н: 'n', о: 'o', п: 'p', р: 'r', с: 's', т: 't', у: 'u', ӯ: 'u', ф: 'f',
  х: 'h', ҳ: 'h', ц: 'c', ч: 'ch', ҷ: 'j', ш: 'sh', щ: 'sh', ъ: '', ы: 'i', ь: '', э: 'e', ю: 'iu', я: 'ia',
};

/** "Рӯдакӣ", "Рудаки" and "Rudaki" all become "rudaki". */
function foldText(text) {
  return String(text ?? '').normalize('NFC').toLowerCase()
    .replace(/[а-яёғӣқӯҳҷ]/g, (c) => FOLD[c] ?? c)
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '') // ū → u
    .replace(/kh/g, 'h').replace(/gh/g, 'g').replace(/zh|dzh/g, 'j').replace(/ts/g, 'c')
    .replace(/y/g, 'i').replace(/q/g, 'k').replace(/w/g, 'v')
    .replace(/[«»"'’`№()]/g, ' ').replace(/\s+/g, ' ').trim();
}

const PALETTE_ICONS = {
  near: '<path d="M3.5 11.5 20.5 3.5 12.5 20.5l-2-7Z"/>',
  locate: '<circle cx="12" cy="12" r="6.5"/><path d="M12 2.5v3M12 18.5v3M2.5 12h3M18.5 12h3"/><circle cx="12" cy="12" r="1.5" fill="currentColor"/>',
  parking: '<rect x="3.5" y="3.5" width="17" height="17" rx="5"/><path d="M10 16.5v-9h3a2.7 2.7 0 0 1 0 5.4h-3"/>',
  bolt: '<path d="M13 3 5 13.5h6L10 21l8-10.5h-6Z"/>',
  chart: '<path d="M5 19v-7M12 19V5M19 19v-4"/>',
  rules: '<path d="M7 3.5h7.5L19 8v12.5H7Z"/><path d="M10 12.5h6M10 16h6"/>',
  traffic: '<path d="M4 19h16M6 15h12M8 11h8M10 7h4"/>',
  off: '<path d="M13 3 8.5 9M6.6 11.5 5 13.5h6L10 21l5-6.5M16.5 12.5l1.5-2h-6"/><path d="m4 4 16 16"/>',
};

class CommandPalette {
  constructor() {
    this.items = [];
    this.shown = [];
    this.active = 0;
    this.scope = null; // null | 'offline'
  }

  init() {
    this.modal = document.getElementById('cmd-modal');
    this.input = document.getElementById('cmd-input');
    this.listEl = document.getElementById('cmd-list');
    if (!this.modal || !this.input || !this.listEl) return;

    document.getElementById('search-trigger')?.addEventListener('click', () => this.open());
    document.getElementById('offline-chip')?.addEventListener('click', () => this.open({ scope: 'offline' }));
    document.getElementById('cmd-close')?.addEventListener('click', () => this.close());
    this.modal.addEventListener('click', (e) => { if (e.target === this.modal) this.close(); });
    document.addEventListener('keydown', (e) => {
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.code === 'KeyK') { // the key, whatever the layout
        e.preventDefault();
        this.isOpen() ? this.close() : this.open();
      } else if (e.key === 'Escape' && this.isOpen()) {
        e.preventDefault(); // tells the map not to close its card as well
        this.close();
      }
    });

    this.input.addEventListener('input', () => this._filter());
    this.input.addEventListener('keydown', (e) => this._onKey(e));
    this.listEl.addEventListener('pointermove', (e) => {
      const row = e.target.closest('[data-index]');
      if (row && e.pointerType === 'mouse') this._setActive(Number(row.dataset.index), false);
    });
    this.listEl.addEventListener('click', (e) => {
      const row = e.target.closest('[data-index]');
      if (row) this._run(this.shown[Number(row.dataset.index)]);
    });
    // iOS lays the keyboard over the page instead of shrinking it.
    const fit = () => this.modal.style.setProperty('--vvh', `${Math.round(window.visualViewport?.height ?? window.innerHeight)}px`);
    window.visualViewport?.addEventListener('resize', fit);
    fit();
    const refresh = () => { if (this.isOpen()) { this._collect(); this._filter({ keep: true }); } };
    window.addEventListener('stationsLoaded', refresh);
    window.addEventListener('langchange', refresh);
  }

  isOpen() { return Boolean(this.modal?.classList.contains('is-open')); }

  open({ scope = null } = {}) {
    if (!this.modal) return;
    this.scope = scope;
    this.input.value = '';
    this._collect();
    this._filter();
    ui.openSheet(this.modal, { onDismiss: () => this.close(), focus: this.input });
  }

  close() { ui.closeSheet(this.modal); }

  // ── What can be found ───────────────────────────────────────────────────

  _collect() {
    const t = (k) => i18n.t(k);
    const parkingMode = ui.statsMode === 'parking';
    const items = [];
    const add = (item) => items.push({ sub: '', words: [], ...item, hay: foldText([item.title, ...(item.words || [])].join(' ')) });

    if (!this.scope) {
      add({ group: 'actions', icon: 'near', title: t(parkingMode ? 'findNearestParking' : 'findNearestStation'), run: () => app.handleFindNearest() });
      add({ group: 'actions', icon: 'locate', title: t('myLocation'), run: () => app.handleMyLocation() });
      add({ group: 'actions', icon: parkingMode ? 'bolt' : 'parking', title: t(parkingMode ? 'showStations' : 'showParking'), run: () => app.toggleParking(!parkingMode) });
      add({ group: 'actions', icon: 'chart', title: t(parkingMode ? 'pkHistoryTitle' : 'analytics'), sheet: true, run: () => stationAnalytics.open() });
      add({ group: 'actions', icon: 'rules', title: t('cmdRules'), sheet: true, run: () => parkingRules.open() });
      add({ group: 'actions', icon: 'traffic', title: t(stationMap.trafficEnabled ? 'trafficHide' : 'trafficShow'), run: () => document.getElementById('traffic-toggle')?.click() });
    }

    const pos = geoLocation.getPosition();
    const away = (lat, lng) => (pos.isLocated ? GeoLocation.distanceBetween(pos.lat, pos.lng, lat, lng) : null);
    const far = (km) => {
      if (km == null) return '';
      const d = GeoLocation.formatDistance(km);
      return `${d.value} ${t(d.unit)}`;
    };

    const sites = new Map();
    for (const s of stationAPI.getMapStations()) {
      const list = sites.get(s.siteKey) || sites.set(s.siteKey, []).get(s.siteKey);
      list.push(s);
    }
    for (const units of sites.values()) {
      const live = units.filter((s) => !s.isOffline);
      const off = !live.length;
      const closed = !off && live.every((s) => s.isClosed);
      // The offline list also names the sites that lost only some units.
      if (this.scope === 'offline' && !off && !closed && live.length === units.length) continue;
      const free = live.reduce((n, s) => n + s.freeConnectors, 0);
      const total = live.reduce((n, s) => n + s.totalConnectors, 0);
      const best = [...(live.length ? live : units)].sort((a, b) => b.freeConnectors - a.freeConnectors || (a.unit ?? 0) - (b.unit ?? 0))[0];
      const km = away(best.lat, best.lng);
      const kw = Math.max(0, ...units.map((s) => powerMeter.expected(s)?.kw || 0));
      add({
        group: off ? 'offline' : 'stations',
        icon: off ? 'off' : 'bolt',
        tone: off || closed ? 'off' : free === 0 ? 'busy' : free === total ? 'free' : 'soon',
        title: best.siteName,
        sub: [
          best.address && best.address !== best.name && best.address !== best.siteName ? best.address : null,
          kw ? `≈${kw} ${t('kwUnit')}` : null, far(km),
        ].filter(Boolean).join(' · '),
        meta: off ? t('stationOffline') : closed ? t('stationClosed') : `${free}/${total}`,
        missing: !off && live.length < units.length ? units.length - live.length : 0,
        words: [...new Set(units.map((s) => s.address)), ...units.map((s) => s.id)],
        order: km ?? -free,
        run: () => app.showStation(best.id),
      });
    }

    if (!this.scope) {
      for (const z of parkingAPI.getZones()) {
        const km = away(z.lat, z.lng);
        add({
          group: 'parking', icon: 'parking', tone: 'parking',
          title: z.address || `${t('pkPaidZone')} ${z.code || ''}`,
          sub: [z.code, z.district, far(km)].filter(Boolean).join(' · '),
          meta: z.places != null ? `${z.places} ${t('cmdPlaces')}` : '',
          words: [z.code, z.district, z.city],
          order: km ?? 0,
          run: () => app.showZone(z.id),
        });
      }
    }
    this.items = items;
  }

  // ── Filtering ───────────────────────────────────────────────────────────

  /** Below this a "match" is letters scattered across a long address. */
  static MIN_SCORE = 0.02;

  _filter({ keep = false } = {}) {
    const query = foldText(this.input.value);
    const groups = ['actions', 'stations', 'offline', 'parking'];
    if (ui.statsMode === 'parking') groups.splice(1, 3, 'parking', 'stations', 'offline');
    if (this.scope === 'offline') groups.splice(1, 2, 'offline', 'stations');
    let ranked = groups.map((key) => {
      const all = this.items.filter((item) => item.group === key);
      if (!query) {
        // Untyped, the list is a shortlist: what is near, not everything.
        const limit = this.scope ? 60 : key === 'actions' ? 6 : key === 'stations' ? 6 : key === 'offline' || ui.statsMode === 'parking' ? 4 : 0;
        return { key, top: 0, rows: (key === 'actions' ? all : all.sort((a, b) => a.order - b.order)).slice(0, limit) };
      }
      const rows = all.map((item) => ({ item, score: commandScore(item.hay, query) }))
        .filter((r) => r.score >= CommandPalette.MIN_SCORE)
        .sort((a, b) => b.score - a.score || (a.item.order ?? 0) - (b.item.order ?? 0));
      return { key, top: rows[0]?.score || 0, rows: rows.slice(0, 20).map((r) => r.item) };
    }).filter((g) => g.rows.length);
    // Best match first; between equals, the layer that is on the map.
    const other = ui.statsMode === 'parking' ? ['stations', 'offline'] : ['parking'];
    ranked.forEach((g) => { if (other.includes(g.key)) g.top *= 0.8; });
    if (query) ranked = ranked.sort((a, b) => b.top - a.top);

    const activeKey = keep ? this.shown[this.active]?.hay : null;
    this.shown = ranked.flatMap((g) => g.rows);
    this._render(ranked);
    const kept = activeKey ? this.shown.findIndex((i) => i.hay === activeKey) : -1;
    this._setActive(Math.max(0, kept), !keep);
  }

  _render(groups) {
    const t = (k) => i18n.t(k);
    this.input.placeholder = t(this.scope ? 'cmdOffline' : 'searchPlaceholder');
    this.input.setAttribute('aria-label', this.input.placeholder);
    if (!groups.length) {
      this.listEl.innerHTML = `<div class="cmd-empty"><strong>${esc(t('searchEmpty'))}</strong><span>${esc(t('searchEmptyHint'))}</span></div>`;
      return;
    }
    const titles = { actions: 'cmdActions', stations: 'tabStations', offline: 'cmdOffline', parking: 'tabParking' };
    let index = 0;
    this.listEl.innerHTML = groups.map(({ key, rows }) => `
      <div class="cmd-group" role="group" aria-labelledby="cmd-g-${key}">
        <div class="cmd-heading" id="cmd-g-${key}">${esc(t(titles[key]))}</div>
        ${rows.map((item) => `
        <div class="cmd-item" role="option" id="cmd-i-${index}" data-index="${index++}" aria-selected="false">
          <span class="cmd-icon" data-tone="${item.tone || ''}" aria-hidden="true"><svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">${PALETTE_ICONS[item.icon]}</svg></span>
          <span class="cmd-copy">
            <span class="cmd-title">${esc(item.title)}</span>
            ${item.sub || item.missing ? `<span class="cmd-sub">${esc([item.sub, item.missing ? `${item.missing} ${t('chipOffline')}` : ''].filter(Boolean).join(' · '))}</span>` : ''}
          </span>
          ${item.meta ? `<span class="cmd-meta" data-tone="${item.tone || ''}">${esc(item.meta)}</span>` : ''}
        </div>`).join('')}
      </div>`).join('');
  }

  _setActive(index, scroll = true) {
    this.listEl.querySelector('[aria-selected="true"]')?.setAttribute('aria-selected', 'false');
    this.active = index;
    const row = document.getElementById(`cmd-i-${index}`);
    if (!row) { this.input.removeAttribute('aria-activedescendant'); return; }
    row.setAttribute('aria-selected', 'true');
    this.input.setAttribute('aria-activedescendant', row.id);
    if (!scroll) return;
    if (index === 0) this.listEl.scrollTop = 0; // show the first heading too
    else row.scrollIntoView({ block: 'nearest' });
  }

  _onKey(e) {
    if (e.isComposing) return;
    const last = this.shown.length - 1;
    const to = { ArrowDown: Math.min(last, this.active + 1), ArrowUp: Math.max(0, this.active - 1), Home: 0, End: last }[e.key];
    if (to !== undefined && last >= 0) {
      if ((e.key === 'Home' || e.key === 'End') && this.input.value) return; // the caret's keys while typing
      e.preventDefault();
      this._setActive(to);
    } else if (e.key === 'Enter') {
      e.preventDefault();
      this._run(this.shown[this.active]);
    }
  }

  _run(item) {
    if (!item) return;
    // Opening another sheet replaces this one; anything else acts on the map.
    if (!item.sheet) this.close();
    item.run();
  }
}

const commandPalette = new CommandPalette();
