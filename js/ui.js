// ============================================
// NerU v2 — UI Module
// ============================================

const esc = (str) => String(str ?? '').replace(/[&<>"']/g, (c) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
}[c]));

/**
 * Try to determine whether the station is open right now
 * from its work_schedule string (e.g. "от 08:00 до 22:00",
 * "08:00-22:00", "24/7", "24 соат").
 */
function parseSchedule(str) {
  if (!str || typeof str !== 'string') return null;
  const s = str.toLowerCase().trim();

  if (/24\s*\/\s*7|24\s*соат|24\s*час|24\s*ч\b|24h\b|круглосут|ҳамавақт|нон.?стоп|non.?stop/.test(s)) {
    return { is24: true, isOpen: true, open: '00:00', close: '24:00' };
  }

  // The feed writes the same hours five different ways — "07:00 - 22:00",
  // "07:00 то 22:00", "07.00 - 22.00" — so the separator has to be either.
  const times = [...s.matchAll(/(\d{1,2})[:.](\d{2})/g)];
  if (times.length < 2) return null;

  const h1 = +times[0][1], m1 = +times[0][2];
  const h2 = +times[1][1], m2 = +times[1][2];

  if (h1 > 23 || m1 > 59 || h2 > 24 || m2 > 59 || (h2 === 24 && m2 !== 0)) return null;

  // Same open/close time or 0:00-24:00 → 24h station
  if ((h1 === h2 && m1 === m2) || (h1 === 0 && m1 === 0 && h2 >= 23 && m2 >= 59) || (h1 === 0 && m1 === 0 && h2 === 24)) {
    return { is24: true, isOpen: true, open: '00:00', close: '24:00' };
  }

  const now = new Date();
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Dushanbe', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(now);
  const nowMin = +parts.find(p => p.type === 'hour').value * 60 + +parts.find(p => p.type === 'minute').value;
  const openMin = h1 * 60 + m1;
  const closeMin = h2 * 60 + m2;

  const isOpen = closeMin > openMin
    ? (nowMin >= openMin && nowMin < closeMin)
    : (nowMin >= openMin || nowMin < closeMin);

  const fmt = (h, m) => `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;

  return {
    is24: false,
    isOpen,
    open: fmt(h1, m1),
    close: fmt(h2, m2),
    closesIn: isOpen ? (closeMin - nowMin + 1440) % 1440 : null, // minutes
  };
}

/**
 * Put a number into a <number-flow> (js/vendor/number-flow.js): its digits
 * roll to the new value. Falls back to plain text if the component is absent.
 */
function setNumber(el, value, suffix = '') {
  if (!el) return;
  const key = `${value}${suffix}`;
  if (el._shown === key) return; // called on every GPS fix
  el._shown = key;
  if (typeof el.update !== 'function' || !Number.isFinite(value)) { el.textContent = key; return; }
  el.numberSuffix = suffix;
  el.format = Number.isInteger(value) ? SET_NUMBER_INT : SET_NUMBER_TENTHS;
  el.update(value);
}
const SET_NUMBER_INT = { useGrouping: false };
const SET_NUMBER_TENTHS = { minimumFractionDigits: 1, maximumFractionDigits: 1 };

/** Walking ETA assuming ~5 km/h. Returns {val, type} where type is 'minSuffix'|'hrSuffix', or null. */
function walkingEta(km) {
  if (!km || km <= 0) return null;
  const min = Math.round(km * 12);
  if (min < 1) return { val: '<1', type: 'minSuffix' };
  if (min < 60) return { val: String(min), type: 'minSuffix' };
  return { val: (km / 5).toFixed(1), type: 'hrSuffix' };
}

class UI {
  constructor() {
    this.sidebarOpen = false;
    this.currentFilter = 'all';
    this.statsMode = 'ev'; // 'ev' | 'parking'
    this.currentParkingRegion = null;
    this.loadingTimer = null;
  }

  init() {
    this.cacheElements();
    this.bindEvents();
    i18n.updateDOM();
    this._syncFindLabels();
    // Position the segmented indicators and the tab lens once fonts/layout settle
    requestAnimationFrame(() => {
      this.moveIndicator(this.filterSeg);
      this.moveIndicator(this.langSeg);
      this.moveTabLens({ instant: true });
    });
    this.watchTabLens();
    // Held selection lifts into a lens (Liquid Glass): the tab bar and every
    // segmented control share one behaviour.
    this.bindLensPress(this.tabbar, this.tabLens, {
      glow: true,
      item: '.tabbar-item',
      preview: (item) => this.moveTabLens({ target: item }),
      resync: () => this.moveTabLens(),
    });
    document.querySelectorAll('.segmented').forEach((seg) => {
      this.bindLensPress(seg, seg.querySelector('.seg-indicator'), {
        item: '.seg-btn',
        preview: (btn) => this.moveIndicator(seg, btn),
        resync: () => this.moveIndicator(seg),
      });
    });
    // On a phone the results are a sheet: it opens part-way so the map stays
    // in view, and can be pulled up to read the whole list.
    this.sidebarDrawer = new Drawer(this.sidebar, {
      head: this.sidebar.querySelector('.sidebar-header'),
      scroller: this.sidebarContent,
      snaps: [0.66, 1],
      onClose: () => this.closeSidebar(),
      enabled: () => window.matchMedia(PHONE_QUERY).matches,
    });
    // Language change re-flows widths — re-measure after DOM updates. The tab
    // lens is sized off its label, so a new language resizes it too.
    window.addEventListener('langchange', () => {
      this._syncFindLabels();
      if (typeof parkingAPI !== 'undefined') {
        this.renderParkingRegions(parkingAPI.getRegions(), this.currentParkingRegion);
      }
      requestAnimationFrame(() => {
        this.moveIndicator(this.filterSeg);
        this.moveIndicator(this.langSeg);
        this.moveTabLens({ instant: true });
      });
    });
  }

  cacheElements() {
    this.sidebar = document.getElementById('sidebar');
    this.sidebarOverlay = document.getElementById('sidebar-overlay');
    this.sidebarContent = document.getElementById('sidebar-results');
    this.sidebarTitle = document.getElementById('sidebar-title');
    this.fabBtn = document.getElementById('fab-find');
    this.statsTotal = document.getElementById('stat-total');
    this.statsFree = document.getElementById('stat-free');
    this.lastUpdateEl = document.getElementById('last-update');

    this.filterSeg = document.getElementById('filter-seg');
    this.langSeg = document.getElementById('lang-seg');
    this.filterBtns = this.filterSeg?.querySelectorAll('.filter-btn') || [];
    this.langBtns = this.langSeg?.querySelectorAll('.lang-btn') || [];

    this.statsBusy = document.getElementById('stat-busy');

    this.pkRegionTrigger = document.getElementById('pk-region-trigger');
    this.pkRegionCurrent = document.getElementById('pk-region-current');
    this.pkRegionCount = document.getElementById('pk-region-count');
    this.pkRegionsModal = document.getElementById('pk-regions-modal');
    this.pkRegionsBody = document.getElementById('pk-regions-body');
    this.pkRegionsUpdated = document.getElementById('pk-regions-updated');
    this.pkRegionsClose = document.getElementById('pk-regions-close');

    this.tabbar = document.getElementById('tabbar');
    this.tabLens = document.getElementById('tab-lens');
  }

  bindEvents() {
    this.fabBtn?.addEventListener('click', (e) => {
      this.rippleFromEvent(e, this.fabBtn);
      window.dispatchEvent(new CustomEvent('findNearest'));
    });

    document.getElementById('sidebar-close')?.addEventListener('click', () => this.closeSidebar());
    this.sidebarOverlay?.addEventListener('click', () => this.closeSidebar());

    // Language switcher
    this.langBtns.forEach((btn) => {
      btn.addEventListener('click', (e) => {
        const lang = btn.getAttribute('data-lang');
        this.rippleFromEvent(e, btn);
        i18n.setLang(lang);
        this.setActive(this.langBtns, btn);
        this.moveIndicator(this.langSeg);
      });
    });

    // Filter switcher
    this.filterBtns.forEach((btn) => {
      btn.addEventListener('click', (e) => {
        this.rippleFromEvent(e, btn);
        this.setFilter(btn.dataset.filter);
      });
    });

    // Delegate sidebar button clicks (no inline onclick)
    this.sidebarContent?.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-action]');
      if (!btn) return;
      const action = btn.getAttribute('data-action');
      const id = btn.getAttribute('data-station-id');
      if (action === 'show-map' && id) {
        e.preventDefault();
        app.showOnMap(id);
      }
      if (action === 'route' && id) {
        e.preventDefault();
        window.dispatchEvent(new CustomEvent('routeRequest', {
          detail: { stationId: id, connectorId: btn.dataset.connectorId },
        }));
      }
    });

    this.pkRegionTrigger?.addEventListener('click', () => this.openParkingRegions());
    this.pkRegionsClose?.addEventListener('click', () => this.closeParkingRegions());
    this.pkRegionsModal?.addEventListener('click', (e) => {
      if (e.target === this.pkRegionsModal) this.closeParkingRegions();
    });
    this.pkRegionsBody?.addEventListener('click', (e) => {
      const zone = e.target.closest('[data-zone-id]');
      if (zone) { window.dispatchEvent(new CustomEvent('parkingZoneRequest', { detail: { id: zone.dataset.zoneId } })); return; }
      const toggle = e.target.closest('[data-region-toggle], [data-region-all]');
      if (toggle) { this._toggleRegionList(toggle); return; }
      const option = e.target.closest('[data-region-key]');
      if (!option) return;
      const region = option.dataset.regionKey === '*' ? null : option.dataset.regionKey;
      window.dispatchEvent(new CustomEvent('parkingRegionRequest', { detail: { region } }));
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && this.pkRegionsModal?.classList.contains('is-open')) {
        e.preventDefault();
        this.closeParkingRegions();
      }
    });

    document.getElementById('route-clear')?.addEventListener('click', () => {
      stationRouter.clear();
    });

    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && this.sidebarOpen && !e.defaultPrevented) { e.preventDefault(); this.closeSidebar(); }
    });

    window.addEventListener('resize', () => {
      this.moveIndicator(this.filterSeg);
      this.moveIndicator(this.langSeg);
    });


  }

  setFilter(filter) {
    if (filter === this.currentFilter) return;
    this.currentFilter = filter;
    const btn = [...this.filterBtns].find((b) => b.dataset.filter === filter);
    if (btn) this.setActive(this.filterBtns, btn);
    this.moveIndicator(this.filterSeg);
    window.dispatchEvent(new CustomEvent('filterChanged', { detail: { filter } }));
  }

  setActive(nodeList, activeBtn) {
    nodeList.forEach((b) => {
      b.classList.toggle('is-active', b === activeBtn);
      b.setAttribute('aria-selected', String(b === activeBtn));
    });
  }

  /**
   * Slide a segmented control's lens onto its active button.
   *
   * Same glass and the same travel as the tab bar's lens — it stretches the
   * way it is going and its rim disperses while it moves. Two selections in
   * one app should not move in two different ways.
   */
  moveIndicator(segEl, target = null) {
    if (!segEl) return;
    const indicator = segEl.querySelector('.seg-indicator');
    const active = target || segEl.querySelector('.seg-btn.is-active');
    if (!indicator || !active) return;

    const { offsetLeft, offsetWidth } = active;
    const prev = this._segX instanceof Map ? this._segX.get(segEl) : undefined;
    if (!(this._segX instanceof Map)) this._segX = new Map();

    if (prev !== undefined && offsetLeft !== prev) {
      indicator.style.setProperty('--lens-skew', offsetLeft > prev ? '4deg' : '-4deg');
      indicator.classList.remove('is-traveling');
      void indicator.offsetWidth;
      indicator.classList.add('is-traveling');
      clearTimeout(this._segTimers?.get(segEl));
      if (!this._segTimers) this._segTimers = new Map();
      this._segTimers.set(segEl, setTimeout(() => indicator.classList.remove('is-traveling'), 600));
    }

    indicator.style.transform = `translate3d(${offsetLeft}px, 0, 0)`;
    indicator.style.width = `${offsetWidth}px`;
    this._setLift(indicator, offsetWidth, indicator.offsetHeight);
    this._segX.set(segEl, offsetLeft);
  }

  /**
   * Light up a tab. The badge rises out of the bar for the active one and
   * settles back for the rest.
   *
   * Overlay tabs (analytics) borrow the raised badge while their panel is
   * open; `syncTabToMode()` hands it back on close, so the bar always ends
   * up showing the layer the map is actually on.
   */
  setActiveTab(tab) {
    const bar = this.tabbar;
    if (!bar) return;

    bar.querySelectorAll('.tabbar-item').forEach((item) => {
      const on = item.dataset.tab === tab;
      const was = item.classList.contains('is-active');
      item.classList.toggle('is-active', on);

      if (on) {
        item.setAttribute('aria-current', 'page');
        // Only animate the arrival, never the restore of a tab that was
        // already up — a badge that re-springs on every state sync reads as
        // a glitch rather than as feedback.
        if (!was && !this._skipLanding) {
          item.classList.add('is-landing');
          setTimeout(() => item.classList.remove('is-landing'), 420);
        }
      } else {
        item.removeAttribute('aria-current');
      }
    });

    this.moveTabLens();
  }

  /**
   * Slide the glass lens onto the active tab.
   *
   * The lens is one element for the whole bar rather than a background per
   * item, because a moving piece of glass is the selection: it stretches the
   * way it travels and disperses at its rim while it does. CSS owns both —
   * this only supplies the geometry, the direction of travel, and the flag
   * that turns the stretch on for the length of one move.
   *
   * `instant` places it without travel: first paint, a resize, a rotation.
   * Animating from wherever the lens happened to sit before a re-measure is
   * a slide the user never asked for.
   */
  moveTabLens({ instant = false, target = null } = {}) {
    const bar = this.tabbar;
    const lens = this.tabLens;
    if (!bar || !lens) return;

    const item = target || bar.querySelector('.tabbar-item.is-active');
    // The bar is display:none on desktop, so everything measures 0. Bail and
    // let the ResizeObserver place it if the viewport ever narrows.
    if (!item || !bar.offsetWidth) return;

    // Equal-width slots contain both the icon and the longest clipped caption.
    const width = item.offsetWidth - 4;
    const x = Math.round(item.offsetLeft + (item.offsetWidth - width) / 2);
    const first = this._lensX === undefined;
    const moved = !first && x !== this._lensX;

    if (instant || first) {
      lens.classList.add('is-instant');
      // Force the placement to land before transitions come back on,
      // otherwise the class removal below is coalesced into the same frame
      // and the lens animates anyway.
      lens.style.setProperty('--lens-w', `${width}px`);
      lens.style.setProperty('--lens-x', `${x}px`);
      void lens.offsetWidth;
      lens.classList.remove('is-instant');
    } else {
      if (moved) {
        lens.style.setProperty('--lens-skew', x > this._lensX ? '5deg' : '-5deg');
        // Restart the stretch even on a rapid second tap: drop the class,
        // flush, add it back.
        lens.classList.remove('is-traveling');
        void lens.offsetWidth;
        lens.classList.add('is-traveling');
        clearTimeout(this._lensTimer);
        this._lensTimer = setTimeout(() => lens.classList.remove('is-traveling'), 600);
      }
      lens.style.setProperty('--lens-w', `${width}px`);
      lens.style.setProperty('--lens-x', `${x}px`);
    }

    this._setLift(lens, width, lens.offsetHeight);
    this._lensX = x;
    bar.classList.add('is-lens-ready');
  }

  /** Held, a lens grows by Glisse's 24×16px — as a scale, from its own box. */
  _setLift(lens, width, height) {
    if (!width || !height) return;
    lens.style.setProperty('--lift-x', (1 + 24 / width).toFixed(4));
    lens.style.setProperty('--lift-y', (1 + 16 / height).toFixed(4));
  }

  /**
   * Press-and-hold lifts the selection: the pill (or thumb) moves under the
   * finger and becomes a clear lens over the control, then settles when the
   * finger lets go. A quick tap still shows the lift for a beat, so the press
   * is never invisible. After release the lens is re-synced with whatever is
   * actually selected, so a press whose click changed nothing (a layer that
   * has not loaded yet) slides back instead of staying on the wrong item.
   * `glow` also lights the bar from inside under the finger.
   */
  bindLensPress(control, lens, { glow = false, item = 'button', preview = null, resync = null } = {}) {
    if (!control || !lens) return;
    const MIN_HOLD = 140;
    let downAt = 0;
    let timer = null;
    const down = (e) => {
      if (!e.isPrimary || (e.pointerType === 'mouse' && e.button !== 0)) return;
      const pressed = e.target.closest(item);
      if (!pressed || !control.contains(pressed)) return;
      clearTimeout(timer);
      downAt = performance.now();
      if (preview && !pressed.classList.contains('is-active')) preview(pressed);
      lens.classList.add('is-held');
      if (glow) {
        const box = control.getBoundingClientRect();
        control.style.setProperty('--press-x', `${((e.clientX - box.left) / box.width) * 100}%`);
        control.classList.add('is-pressed');
      }
    };
    const up = () => {
      if (!downAt) return;
      const wait = Math.max(0, MIN_HOLD - (performance.now() - downAt));
      downAt = 0;
      clearTimeout(timer);
      // After this gesture's click has run.
      if (resync) setTimeout(resync, 0);
      timer = setTimeout(() => {
        lens.classList.remove('is-held');
        control.classList.remove('is-pressed');
      }, wait);
    };
    control.addEventListener('pointerdown', down);
    control.addEventListener('pointerup', up);
    control.addEventListener('pointercancel', up);
    control.addEventListener('pointerleave', up);
    window.addEventListener('blur', up);
  }

  /** Keep the lens on its tab through rotation, resize and desktop→phone. */
  watchTabLens() {
    const bar = this.tabbar;
    if (!bar) return;

    const replace = () => this.moveTabLens({ instant: true });
    window.addEventListener('resize', replace);
    window.addEventListener('orientationchange', replace);
    if (window.ResizeObserver) {
      // Also fires when the media query flips the bar from none to flex,
      // which is the one case a resize listener alone measures too early.
      new ResizeObserver(replace).observe(bar);
    }
  }

  /** Return the raised badge to whichever map layer is showing. */
  syncTabToMode() {
    this.setActiveTab(this.statsMode === 'parking' ? 'parking' : 'ev');
  }

  /**
   * Press feedback. The badge dips under the finger and a short pulse fires
   * where the platform has a motor — Safari on iOS has neither Vibration API
   * nor a web haptics hook, so the guard means most of our users get the
   * visual dip alone. That is the whole feedback there, which is why the dip
   * is not optional.
   */
  bindTabPressure() {
    const bar = this.tabbar;
    if (!bar) return;

    bar.addEventListener('pointerdown', (e) => {
      const item = e.target.closest('.tabbar-item');
      if (!item) return;
      item.classList.add('is-pressing');
      // Only a real finger may buzz: Chrome logs an error for vibrate() on a
      // synthetic event, and a programmatic tab change should not buzz anyway.
      if (e.isTrusted && navigator.vibrate) {
        try { navigator.vibrate(10); } catch (_) {}
      }
    });

    const release = () => {
      bar.querySelectorAll('.is-pressing').forEach((i) => i.classList.remove('is-pressing'));
    };
    bar.addEventListener('pointerup', release);
    bar.addEventListener('pointercancel', release);
    bar.addEventListener('pointerleave', release);

    this.bindTabDrag();
  }

  /**
   * The lens can be dragged along the bar, the way the iOS tab bar lets you
   * carry the selection between tabs instead of only tapping one.
   *
   * A tap and a drag start identically, so this stays out of the way until
   * the finger has actually travelled DRAG_SLOP; below that the pointer
   * sequence ends in an ordinary click and the existing handler does its job.
   * Once dragging, the lens leaves its transition behind and is written
   * straight to a custom property each frame — one style write per move, no
   * layout reads, since every measurement is taken once on pointerdown.
   *
   * Release hands the tab over to the same click path a tap would take, so
   * there is exactly one place that knows what a tab does.
   */
  bindTabDrag() {
    const bar = this.tabbar;
    const lens = this.tabLens;
    if (!bar || !lens) return;

    const DRAG_SLOP = 8;
    let d = null;

    const nearest = (centre) => d.items.reduce(
      (best, it) => (Math.abs(it.centre - centre) < Math.abs(best.centre - centre) ? it : best),
      d.items[0]
    );

    bar.addEventListener('pointerdown', (e) => {
      if (!e.isPrimary || !bar.offsetWidth) return;
      const barRect = bar.getBoundingClientRect();
      const items = [...bar.querySelectorAll('.tabbar-item')].map((el) => {
        const r = el.getBoundingClientRect();
        return { el, centre: r.left - barRect.left + r.width / 2 };
      });
      d = {
        id: e.pointerId,
        startX: e.clientX,
        lensX: this._lensX ?? 0,
        width: parseFloat(lens.style.getPropertyValue('--lens-w')) || 60,
        max: bar.clientWidth,
        from: e.target.closest('.tabbar-item'),
        items,
        dragging: false,
        over: null,
      };
    });

    bar.addEventListener('pointermove', (e) => {
      if (!d || e.pointerId !== d.id) return;
      const dx = e.clientX - d.startX;

      if (!d.dragging) {
        if (Math.abs(dx) < DRAG_SLOP) return;
        d.dragging = true;
        bar.querySelectorAll('.is-pressing').forEach((i) => i.classList.remove('is-pressing'));
        lens.classList.add('is-dragging');
        lens.classList.remove('is-traveling');
        // Hands the raised badge over to whichever tab the lens is over, so
        // the selection travels with the finger instead of staying behind on
        // the tab the app has not left yet.
        bar.classList.add('is-carrying');
        // Capture keeps the drag alive past the bar's edge, but it throws on
        // a pointer the browser no longer knows about — and it is an
        // enhancement, not the mechanism. Never let it take the drag down.
        try { bar.setPointerCapture(d.id); } catch (_) {}
      }

      const x = Math.max(4, Math.min(d.max - d.width - 4, d.lensX + dx));
      lens.style.setProperty('--lens-x', `${x}px`);
      // A little lean into the direction of travel, so the glass feels
      // carried rather than teleported.
      lens.style.setProperty('--lens-skew', `${Math.max(-6, Math.min(6, dx * 0.06))}deg`);

      const over = nearest(x + d.width / 2);
      if (over !== d.over) {
        d.over?.el.classList.remove('is-under-lens');
        over.el.classList.add('is-under-lens');
        d.over = over;
        // One tick per boundary crossed — the only feedback a finger gets
        // that it has moved far enough to change the answer.
        if (e.isTrusted && navigator.vibrate) {
          try { navigator.vibrate(8); } catch (_) {}
        }
      }
    });

    const finish = (e, cancelled) => {
      if (!d || (e && e.pointerId !== d.id)) return;
      const state = d;
      d = null;
      if (!state.dragging) {
        bar.classList.remove('is-carrying');
        return;
      }

      try { bar.releasePointerCapture(state.id); } catch (_) {}
      lens.classList.remove('is-dragging');
      lens.style.removeProperty('--lens-skew');

      // Cancelled, or dropped back where it started: settle onto the tab the
      // app is actually on rather than leaving the lens between two of them.
      if (cancelled || !state.over || state.over.el === state.from) {
        bar.classList.remove('is-carrying');
        state.over?.el.classList.remove('is-under-lens');
        this.moveTabLens();
        return;
      }

      // Same path as a tap, so a dragged tab and a tapped tab cannot drift.
      // The badge is already up and filled on this tab — it was carried here
      // — so the landing pop would be a second arrival for one gesture. The
      // carry classes come off only after the click, otherwise the badge
      // drops for a frame and springs again on the tab it never left.
      this._skipLanding = true;
      state.over.el.click();
      this._skipLanding = false;
      bar.classList.remove('is-carrying');
      state.over.el.classList.remove('is-under-lens');
    };

    bar.addEventListener('pointerup', (e) => finish(e, false));
    bar.addEventListener('pointercancel', (e) => finish(e, true));
  }

  updateLangButtons(lang) {
    let found = null;
    this.langBtns.forEach((btn) => {
      if (btn.getAttribute('data-lang') === lang) found = btn;
    });
    if (found) {
      this.setActive(this.langBtns, found);
      this.moveIndicator(this.langSeg);
    }
  }

  rippleFromEvent(e, el) {
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const x = ((e.clientX ?? (rect.left + rect.width / 2)) - rect.left) / rect.width * 100;
    const y = ((e.clientY ?? (rect.top + rect.height / 2)) - rect.top) / rect.height * 100;
    el.style.setProperty('--rx', `${x}%`);
    el.style.setProperty('--ry', `${y}%`);
  }

  openSidebar(results) {
    this.sidebarOpen = true;
    // Remove and re-add 'open' to retrigger CSS animations on every open
    this.sidebar.classList.remove('open');
    void this.sidebar.offsetHeight; // force reflow
    this.sidebar.classList.add('open');
    this.sidebarOverlay.classList.add('visible');
    document.body.classList.add('sidebar-open');
    stationNotifications.dismissNearby();
    this.renderResults(results);
    this.sidebarContent.scrollTop = 0;
    this.sidebarDrawer.snapTo(0);
  }

  closeSidebar() {
    this.sidebarOpen = false;
    this.sidebar.classList.remove('open');
    this.sidebarOverlay.classList.remove('visible');
    document.body.classList.remove('sidebar-open');
    this.sidebar.style.transform = this.sidebar.style.transition = ''; // a dragged sheet slides on from here
    stationMap.clearSelection();
    // A route in progress stays drawn; it is not part of the results.
    if (!stationRouter.activeRoute) stationMap.clearHighlight();
  }

  renderResults(results) {
    if (!results || results.length === 0) {
      this.sidebarContent.innerHTML = `
        <div class="no-results">
          <div class="no-results-icon">⚡</div>
          <p>${esc(i18n.t('noFreeStations'))}</p>
        </div>
      `;
      return;
    }

    this.sidebarContent.innerHTML = results
      .map((s, i) => this.renderCard(s, i))
      .join('');
  }

  renderCard(station, index) {
    const isBest = index === 0;
    const rank = String(index + 1).padStart(2, '0');

    // Status badge text
    let strip = { cls: 'busy', label: i18n.t('busy') };
    if (station.statusTag === 'freeNow') strip = { cls: 'free', label: i18n.t('freeNow') };
    else if (station.statusTag === 'closed') strip = { cls: 'busy', label: i18n.t('stationClosed') };

    // Distance + ETA
    const hasRoadDistance = Number.isFinite(station.driveDistance);
    const dist = hasRoadDistance
      ? GeoLocation.formatDistance(station.driveDistance / 1000)
      : station.distanceFormatted || { value: '—', unit: 'meters' };
    const driveMinutes = Number.isFinite(station.driveDuration)
      ? Math.max(1, Math.round(station.driveDuration / 60))
      : null;
    const driveEta = driveMinutes == null ? '—' : driveMinutes < 60
      ? `${driveMinutes}<span class="unit">${esc(i18n.t('minSuffix'))}</span>`
      : `${Math.floor(driveMinutes / 60)}<span class="unit">${esc(i18n.t('hrSuffix'))}</span>${driveMinutes % 60 ? ` ${driveMinutes % 60}<span class="unit">${esc(i18n.t('minSuffix'))}</span>` : ''}`;
    const targetConnectorId = station.recommendedConnector?.id;

    // Schedule
    const sch = parseSchedule(station.schedule);
    let scheduleHtml = '';
    if (sch) {
      if (sch.is24) {
        scheduleHtml = `<span class="open-now">${esc(i18n.t('open247') || '24/7')}</span>`;
      } else {
        scheduleHtml = station.isClosed
          ? `<span class="open-closed">${esc(i18n.t('opensAt'))} ${sch.open}</span>`
          : sch.isOpen && sch.closesIn <= 60
            ? `<span class="open-soon">${esc(i18n.t('closesAt'))} ${sch.close}</span>`
            : `<span class="open-now">${sch.open}–${sch.close}</span>`;
      }
    } else if (station.schedule) {
      scheduleHtml = `<span class="open-now">${esc(station.schedule)}</span>`;
    }

    // Connector dots & rows
    const stripDots = station.connectors.map((c) => {
      let cls = 'busy';
      if (c.isAvailable) cls = 'free';
      else if (c.chargeLevel >= 80) cls = 'high';
      return `<span class="strip-dot ${cls}" title="#${esc(c.id)}"></span>`;
    }).join('');

    // Same connector language as the map card, so a station reads identically
    // wherever the user meets it.
    const connRows = station.connectors.map((c) => {
      if (c.isAvailable) {
        const isTarget = targetConnectorId != null && String(c.id) === String(targetConnectorId);
        return `
          <div class="conn conn--free ${isTarget ? 'conn--target' : ''}">
            <span class="conn-id" role="img" aria-label="${esc(i18n.t('connector'))} ${esc(c.id)}"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 3v5m8-5v5M6 8h12v3a6 6 0 0 1-6 6 6 6 0 0 1-6-6V8Zm6 9v4"/></svg></span>
            <span class="conn-number" aria-hidden="true">${esc(i18n.t('connectorLabel'))} ${esc(c.id)}${isTarget ? `<small class="conn-target-label">${esc(i18n.t('recommendedConnector'))}</small>` : ''}</span>
            <span class="conn-state">
              <span class="conn-pip" aria-hidden="true"></span>
              ${esc(i18n.t('available'))}
            </span>
          </div>`;
      }

      const level = Math.max(0, Math.min(100, Math.round(c.chargeLevel || 0)));
      if (c.isCharging || c.isStarting || level > 0) {
        const tone = level >= 80 ? 'tone-high' : level >= 40 ? 'tone-mid' : 'tone-low';
        return `
          <div class="conn conn--charging">
            <span class="conn-id" role="img" aria-label="${esc(i18n.t('connector'))} ${esc(c.id)}"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 3v5m8-5v5M6 8h12v3a6 6 0 0 1-6 6 6 6 0 0 1-6-6V8Zm6 9v4"/></svg></span>
            <span class="conn-number" aria-hidden="true">${esc(i18n.t('connectorLabel'))} ${esc(c.id)}</span>
            <div class="conn-body">
              <div class="conn-line">
                <span class="conn-state conn-state--charging">${esc(i18n.t(c.isStarting ? 'startCharging' : 'charging'))}</span>
              </div>
              ${level ? `<div class="conn-gauge">
                <div class="conn-meter" role="progressbar" aria-valuenow="${level}" aria-valuemin="0" aria-valuemax="100" aria-label="${esc(i18n.t('chargeLabel'))}">
                  <span class="conn-meter-fill ${tone}" style="width:${level}%"></span>
                </div>
                <span class="conn-pct ${tone}">${level}<i>%</i></span>
              </div>` : '' /* the feed does not always know the level; that is not 0 % */}
              ${typeof powerMeter !== 'undefined' ? powerMeter.plugHtml(station, c) : ''}
            </div>
          </div>`;
      }

      return `
        <div class="conn conn--busy">
          <span class="conn-id" role="img" aria-label="${esc(i18n.t('connector'))} ${esc(c.id)}"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 3v5m8-5v5M6 8h12v3a6 6 0 0 1-6 6 6 6 0 0 1-6-6V8Zm6 9v4"/></svg></span>
            <span class="conn-number" aria-hidden="true">${esc(i18n.t('connectorLabel'))} ${esc(c.id)}</span>
          <span class="conn-state conn-state--busy">${esc(i18n.t('occupied'))}</span>
        </div>`;
    }).join('');

    const directionsUrl = `https://www.google.com/maps/dir/?api=1&destination=${station.lat},${station.lng}`;

    // Sub line: address · schedule
    const subParts = [];
    // Many stations report the address as their name; printing it twice adds
    // nothing but noise.
    if (station.address && station.address.trim() !== station.name.trim()) {
      subParts.push(`<span>${esc(station.address)}</span>`);
    }
    if (scheduleHtml) {
      if (subParts.length) subParts.push('<span class="dot-sep">·</span>');
      subParts.push(scheduleHtml);
    }

    return `
      <article class="card ${isBest ? 'card-best' : ''}" data-station-id="${esc(station.id)}" style="--i: ${index}">
        <div class="card-top">
          <div class="card-rank">
            <span class="rank-num">${rank}</span>
            <span class="rank-label">${isBest ? esc(i18n.t('bestChoice')) : esc(i18n.t('recommended'))}</span>
          </div>
          <div class="card-top-right">
            <img src="logo.png" alt="NŪR" class="card-logo" aria-hidden="true">
          </div>
        </div>

        <h3 class="card-title">${esc(station.name)}</h3>
        <p class="card-sub">${subParts.join('')}</p>

        <div class="card-data">
          <div class="data-cell">
            <span class="data-label">${esc(i18n.t(hasRoadDistance ? 'roadDistance' : 'distance'))}</span>
            <span class="data-val">${esc(dist.value)}<span class="unit">${esc(i18n.t(dist.unit))}</span></span>
          </div>
          <div class="data-cell">
            <span class="data-label">${esc(i18n.t('driving'))}</span>
            <span class="data-val">${driveEta}</span>
          </div>
          <div class="data-cell">
            <span class="data-label">${esc(i18n.t('tariff'))}</span>
            <span class="data-val">${esc(station.tariff)}<span class="unit">${esc(i18n.t('somoniPerKwh'))}</span></span>
          </div>
        </div>

        ${typeof powerMeter !== 'undefined' ? powerMeter.stationHtml(station) : ''}

        <div class="card-strip">
          <div class="strip-dots">${stripDots}</div>
          <span class="strip-text">${station.freeConnectors}/${station.totalConnectors} · ${esc(strip.label)}</span>
        </div>

        ${station.siteUnits > 1 ? `<p class="card-site">${esc(i18n.t('siteFree'))}: <strong>${station.siteFree}/${station.siteTotal}</strong></p>` : ''}

        ${typeof stationAnalytics !== 'undefined' ? stationAnalytics.stationHistoryHtml(station.id) : ''}

        <div class="conn-list">${connRows}</div>

        <div class="card-actions card-actions-3">
          <button class="btn btn-ghost" data-action="show-map" data-station-id="${esc(station.id)}">
            ${esc(i18n.t('navigateTo'))}
          </button>
          <button class="btn btn-primary" data-action="route" data-station-id="${esc(station.id)}" data-connector-id="${esc(targetConnectorId ?? '')}" aria-label="${esc(i18n.t('routeToConnector'))} #${esc(targetConnectorId ?? '')}" ${targetConnectorId == null ? 'disabled' : ''}>
            ${esc(i18n.t('routeLabel'))}
            <span class="btn-arrow" aria-hidden="true">→</span>
          </button>
          <a class="btn btn-ghost btn-icon-only" href="${esc(directionsUrl)}" target="_blank" rel="noopener" title="${esc(i18n.t('openGoogleMaps'))}">
            <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/><polyline points="15 3 21 3 21 9"/><line x1="10" y1="14" x2="21" y2="3"/></svg>
          </a>
        </div>
      </article>
    `;
  }


  updateStats(stats) {
    // While the map shows parking only, the HUD counts bays. The 30s station
    // refresh must not quietly overwrite it with charger numbers.
    if (this.statsMode === 'parking') return;
    this._writeStats(stats.total, stats.openFree, stats.totalConnectors - stats.freeConnectors);
  }

  /** How many stations each filter leaves on the map, on the filter itself. */
  updateFilterCounts(stations) {
    this.filterBtns.forEach((btn) => {
      setNumber(btn.querySelector('.seg-count'), this.applyFilter(stations, btn.dataset.filter).filter((s) => !s.isOffline).length);
    });
    this.moveIndicator(this.filterSeg);
  }

  /** What the live numbers leave out: stations missing from the feed, or shut for the night. */
  updateNetworkChip({ offline, closed }) {
    const chip = document.getElementById('offline-chip');
    if (!chip) return;
    chip.hidden = !offline && !closed;
    chip.querySelector('span').textContent = [
      offline && `${offline} ${i18n.t('chipOffline')}`, closed && `${closed} ${i18n.t('chipClosed')}`,
    ].filter(Boolean).join(' · ');
  }

  updateParkingStats(pstats) {
    if (this.statsMode !== 'parking') return;
    this._writeStats(pstats.zones, pstats.places, pstats.accessible);
  }

  renderParkingRegions(regions = parkingAPI.getRegions(), currentRegion = this.currentParkingRegion) {
    this.currentParkingRegion = currentRegion;
    const t = (k) => i18n.t(k);
    const selected = regions.flatMap((region) => [region, ...(region.districts || [])]).find((region) => region.key === currentRegion);
    const selectedName = selected?.name || t('pkAllRegions');
    const locale = ({ tj: 'tg-TJ', ru: 'ru-RU', en: 'en-US' })[i18n.getLang()] || 'ru-RU';
    const number = (value) => new Intl.NumberFormat(locale).format(Number(value) || 0);
    const selectedZones = number((selected || parkingAPI.getStats()).zones);

    if (this.pkRegionCurrent) this.pkRegionCurrent.textContent = selectedName;
    if (this.pkRegionCount) this.pkRegionCount.textContent = selectedZones;
    if (this.pkRegionTrigger) {
      this.pkRegionTrigger.setAttribute('aria-label', `${t('pkRegionFilter')}: ${selectedName}. ${selectedZones} ${t('pkZonesLabel')}`);
      this.pkRegionTrigger.setAttribute('aria-expanded', String(this.pkRegionsModal?.classList.contains('is-open')));
    }
    this.pkRegionsClose?.setAttribute('aria-label', t('pkCloseRegions'));

    if (this.pkRegionsUpdated) {
      const time = parkingAPI.lastFetch && new Intl.DateTimeFormat('en-GB', {
        timeZone: 'Asia/Dushanbe', hour: '2-digit', minute: '2-digit',
      }).format(parkingAPI.lastFetch);
      this.pkRegionsUpdated.textContent = time ? `${t('pkRegionUpdated')} ${time}` : t('pkRegionNoUpdate');
    }
    if (!this.pkRegionsBody) return;
    if (!regions.length) {
      this.pkRegionsBody.innerHTML = `<p class="pk-region-empty">${esc(t('pkRegionEmpty'))}</p>`;
      return;
    }

    const total = parkingAPI.getStats();
    const here = typeof geoLocation !== 'undefined' && geoLocation.getPosition();
    const position = here?.isLocated ? here : null;
    const away = (meters) => {
      const d = GeoLocation.formatDistance(meters / 1000);
      return `${d.value} ${t(d.unit)}`;
    };

    const row = (key, name, stats, nested = false) => {
      const pressed = currentRegion === key;
      const dataKey = esc(key ?? '*');
      const open = this._openRegion === (key ?? '*');
      const zones = parkingAPI.listZones(key, position);
      const facts = [`${number(stats.zones)} ${t('pkZonesShort')}`, `${number(stats.places)} ${t('pkPlacesShort')}`, `${number(stats.accessible)} ${t('pkAccessibleShort')}`];
      const near = position && zones[0] ? `${t('pkNearestStrip')} ${away(zones[0].meters)}` : '';
      const shown = open ? (this._regionAll ? zones : zones.slice(0, UI.REGION_ROWS)) : [];
      const unmapped = Math.max(0, stats.zones - stats.mappedZones);
      return `
        <div class="pk-region-row${nested ? ' is-nested' : ''}${pressed ? ' is-selected' : ''}">
          <button class="pk-region-option" type="button" data-region-key="${dataKey}" aria-pressed="${pressed}">
            <span class="pk-region-option-name">${esc(name)}${pressed ? `<svg viewBox="0 0 20 20" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m4 10 4 4 8-8"/></svg>` : ''}</span>
            <span class="pk-region-facts">${esc(facts.join(' · '))}</span>
            <span class="pw-meter" aria-hidden="true"><i style="width:${total.places ? Math.max(1, Math.round(stats.places / total.places * 100)) : 0}%"></i></span>
            ${near ? `<span class="pk-region-facts">${esc(near)}</span>` : ''}
          </button>
          <button class="pk-region-toggle" type="button" data-region-toggle="${dataKey}" aria-expanded="${open}" aria-label="${esc(`${t('pkStreets')}: ${name}`)}">
            <svg viewBox="0 0 20 20" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m5 8 5 5 5-5"/></svg>
          </button>
          ${open ? `
          <ul class="an-items pk-region-zones">
            ${shown.map(({ zone, meters }) => `
            <li><button class="an-item" type="button" data-zone-id="${esc(zone.id)}">
              <span class="an-item-main">
                <span class="an-item-name">${esc(zone.address || t('pkPaidZone'))}</span>
                <span class="an-item-sub">${esc([zone.code, zone.places != null && `${zone.places} ${t('pkPlacesShort')}`, zone.accessiblePlaces && `${zone.accessiblePlaces} ${t('pkAccessibleShort')}`].filter(Boolean).join(' · '))}</span>
              </span>
              ${meters == null ? '' : `<span class="an-item-val">${esc(away(meters))}</span>`}
            </button></li>`).join('')}
          </ul>
          ${zones.length > shown.length ? `<button class="an-btn an-more" type="button" data-region-all>${esc(t('anShowAll'))} · ${zones.length}</button>` : ''}
          ${unmapped ? `<p class="pk-region-map-note">${number(unmapped)} ${esc(t('pkUnmappedRecords'))}</p>` : ''}` : ''}
        </div>`;
    };

    const status = parkingAPI.paidStatus(parkingAPI.getZonesForRegion(currentRegion));
    const statusHtml = status ? `
      <div class="pk-region-status" data-paid="${status.paid}">
        <strong>${esc(t(status.paid ? 'pkPaidNow' : 'pkFreeNow'))}${status.until ? ` ${esc(t('pkUntil'))} ${esc(status.until)}` : ''}</strong>
        <span>${esc(t(status.paid ? 'pkStatusPaid' : 'pkStatusFree').replace('{tariff}', status.tariff).replace('{free}', PARKING.FREE_MINUTES))}</span>
      </div>` : '';

    this.pkRegionsBody.innerHTML = `
      ${statusHtml}
      <div class="pk-region-options">
        ${row(null, t('pkAllRegions'), total)}
        ${regions.map((region) => row(region.key, region.name, region) +
          (region.districts || []).map((district) => row(district.key, district.name, district, true)).join('')).join('')}
      </div>`;
  }

  /** Open one region's streets (closing the last), or show all of them. */
  _toggleRegionList(button) {
    const key = button.dataset.regionToggle;
    if (key === undefined) this._regionAll = true;
    else {
      this._openRegion = this._openRegion === key ? null : key;
      this._regionAll = false;
    }
    this.renderParkingRegions();
    const focus = key === undefined ? this._openRegion : key;
    [...this.pkRegionsBody.querySelectorAll('[data-region-toggle]')].find((b) => b.dataset.regionToggle === focus)?.focus({ preventScroll: true });
  }

  openParkingRegions() {
    if (!this.pkRegionsModal) return;
    this.renderParkingRegions(parkingAPI.getRegions(), this.currentParkingRegion);
    this.openSheet(this.pkRegionsModal, {
      onDismiss: () => this.closeParkingRegions(),
      focus: this.pkRegionsClose,
    });
    this.pkRegionTrigger?.setAttribute('aria-expanded', 'true');
  }

  closeParkingRegions() {
    if (!this.pkRegionsModal?.classList.contains('is-open')) return;
    this.pkRegionTrigger?.setAttribute('aria-expanded', 'false');
    this.closeSheet(this.pkRegionsModal);
  }

  _writeStats(total, mid, right) {
    setNumber(this.statsTotal, total);
    setNumber(this.statsFree, mid);
    setNumber(this.statsBusy, right);
  }

  /**
   * Swap what the three HUD cells mean. The labels keep their data-i18n
   * wiring so a language change after the swap still translates them.
   */
  setStatsMode(mode) {
    this.statsMode = mode;
    const keys = mode === 'parking'
      ? ['pkZonesLabel', 'pkPlaces', 'pkAccessible']
      : ['totalStations', 'availableNow', 'occupiedNow'];

    ['total', 'free', 'busy'].forEach((cell, i) => {
      document.getElementById(`stat-label-${cell}`)?.setAttribute('data-i18n', keys[i]);
      document.getElementById(`md-label-${cell}`)?.setAttribute('data-i18n', keys[i]);
    });

    document.body.dataset.mode = mode;

    // In parking mode the Analytics sheet is the parking history, so every
    // way into it is labelled that way.
    const pk = mode === 'parking';
    this.fabBtn?.querySelector('.fab-text-full')?.setAttribute('data-i18n', pk ? 'findNearestParking' : 'findNearest');
    document.getElementById('tab-find-label')?.setAttribute('data-i18n', pk ? 'findNearestParking' : 'findNearestStation');
    document.querySelector('#tab-analytics .tabbar-label')?.setAttribute('data-i18n', pk ? 'tabHistory' : 'tabAnalytics');
    document.querySelector('#an-trigger .an-trigger-label')?.setAttribute('data-i18n', pk ? 'tabHistory' : 'analytics');
    document.getElementById('an-trigger')?.setAttribute('data-i18n-title', pk ? 'pkHistoryTitle' : 'analytics');
    document.getElementById('an-title')?.setAttribute('data-i18n', pk ? 'pkHistoryTitle' : 'analytics');
    document.getElementById('an-subtitle')?.setAttribute('data-i18n', pk ? 'pkHistSubtitle' : 'anSubtitle');
    if (typeof stationAnalytics !== 'undefined') stationAnalytics.refresh();

    const modeSwitch = document.getElementById('map-mode-seg');
    modeSwitch?.querySelectorAll('[data-map-mode]').forEach(button => {
      const selected = button.dataset.mapMode === mode;
      button.classList.toggle('is-active', selected);
      button.setAttribute('aria-pressed', String(selected));
    });
    this.moveIndicator(modeSwitch);
    document.getElementById('filter-seg')?.classList.toggle('is-inert', mode === 'parking');
    document.getElementById('filter-seg')?.setAttribute('aria-disabled', String(mode === 'parking'));
    this.syncTabToMode();
    i18n.updateDOM();
    this._syncFindLabels();
  }

  _syncFindLabels() {
    const key = this.statsMode === 'parking' ? 'findNearestParking' : 'findNearestStation';
    const label = i18n.t(key);
    this.fabBtn?.setAttribute('aria-label', label);
    document.getElementById('tab-find')?.setAttribute('aria-label', label);
  }

  updateLastRefresh(date) {
    if (this.lastUpdateEl && date) {
      this.lastUpdateEl.textContent = date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    }
  }

  /** Work in progress is a toast too: one place for status, and it can turn into the result. */
  showLoading(titleKey = 'loading', detailKey = 'loadingDetail') {
    clearTimeout(this.loadingTimer);
    const show = () => toaster.show(i18n.t(titleKey), {
      id: 'loading', type: 'loading', description: i18n.t(detailKey), duration: Infinity,
    });
    // Avoid flashing a status when a quick request finishes immediately.
    this.loadingTimer = setTimeout(show, 140);
  }

  hideLoading() {
    clearTimeout(this.loadingTimer);
    this.loadingTimer = null;
    toaster.dismiss('loading');
  }

  // ── Bottom sheets (Analytics / History, Parking rules) ──────────────────
  //
  // Both open as one kind of sheet: it rises from the bottom (above the tab
  // bar on phones), the map stays visible behind a light dim, and the sheet
  // is glass the map reads through.
  //
  // Motion is transform-only on purpose. The previous fade animated opacity
  // on the overlay and on the card, and Safari drops backdrop-filter while an
  // element or any ancestor is fading — the glass rendered clear and then
  // snapped to frosted at the end: the blink. The dim is a pseudo-element
  // with no filter, so fading it is safe.

  /** Open `modal`; `onDismiss` is how a drag, Back or another sheet closes it. */
  openSheet(modal, { onDismiss = null, focus = null } = {}) {
    if (!modal) return;
    this._bindSheetGlobals();

    // Switching sheets is one navigation step, not a close and an open: the
    // history entry stays, and focus will go back to the original trigger.
    let returnFocus = document.activeElement;
    this._sheetSwitching = true;
    document.querySelectorAll('.an-modal.is-open').forEach((other) => {
      if (other === modal) return;
      returnFocus = other._returnFocus || returnFocus;
      (other._onDismiss || (() => this.closeSheet(other)))();
    });
    this._sheetSwitching = false;

    modal._onDismiss = onDismiss || (() => this.closeSheet(modal));
    clearTimeout(modal._sheetTimer);
    if (!modal.classList.contains('is-open')) {
      modal._returnFocus = returnFocus && !modal.contains(returnFocus) ? returnFocus : null;
    }

    // A sheet is a step in navigation: the phone's Back gesture (and the
    // browser's Back) must close it, not leave the app underneath.
    if (!history.state?.nurSheet) {
      try { history.pushState({ ...(history.state || {}), nurSheet: true }, ''); } catch (_) {}
    }

    const card = modal.querySelector('.an-card');
    if (card) { card.style.transform = ''; card.style.transition = ''; }

    if (modal.hidden) {
      modal.hidden = false;
      // Commit the closed pose first. A single rAF can land "shown" and
      // "open" in the same style pass, which skips the slide entirely.
      void modal.offsetHeight;
      modal.querySelectorAll('.an-body').forEach((body) => { body.scrollTop = 0; }); // each visit starts at the top
    }
    modal.classList.add('is-open');
    document.body.classList.add('an-open');
    this._bindSheetDrag(modal);
    focus?.focus({ preventScroll: true });
  }

  closeSheet(modal) {
    if (!modal || !modal.classList.contains('is-open')) return;
    const card = modal.querySelector('.an-card');
    // Hand a dragged card back to the stylesheet so it slides on from where
    // the finger left it.
    if (card) { card.style.transform = ''; card.style.transition = ''; }
    modal.classList.remove('is-open');
    clearTimeout(modal._sheetTimer);
    modal._sheetTimer = setTimeout(() => {
      if (!modal.classList.contains('is-open')) modal.hidden = true;
    }, 360);

    if (this._sheetSwitching) return;
    if (!document.querySelector('.an-modal.is-open')) {
      document.body.classList.remove('an-open');
      // Closed by ✕, scrim, drag or Esc: drop the entry Back would have used.
      if (!this._sheetFromPop && history.state?.nurSheet) {
        this._sheetPendingBack = true;
        try { history.back(); } catch (_) { this._sheetPendingBack = false; }
      }
      // Focus goes back to whatever opened the sheet (WAI-ARIA dialog
      // pattern) — unless the user has already moved on, e.g. tapped a tab.
      const back = modal._returnFocus;
      modal._returnFocus = null;
      const now = document.activeElement;
      if (back?.isConnected && (!now || now === document.body || modal.contains(now))) {
        back.focus?.({ preventScroll: true });
      }
    }
  }

  /** One-time listeners shared by every sheet: Back, and Tab kept inside. */
  _bindSheetGlobals() {
    if (this._sheetGlobals) return;
    this._sheetGlobals = true;

    window.addEventListener('popstate', () => {
      // Our own history.back() after a ✕/scrim/drag close — nothing to do.
      if (this._sheetPendingBack) { this._sheetPendingBack = false; return; }
      const open = [...document.querySelectorAll('.an-modal.is-open')];
      if (!open.length) return;
      this._sheetFromPop = true;
      try { open.forEach((m) => (m._onDismiss || (() => this.closeSheet(m)))()); }
      finally { this._sheetFromPop = false; }
    });

    // aria-modal promises that focus stays in the dialog; keep the promise.
    document.addEventListener('keydown', (e) => {
      if (e.key !== 'Tab') return;
      const modal = document.querySelector('.an-modal.is-open');
      if (!modal) return;
      const items = [...modal.querySelectorAll(
        'button:not([disabled]), a[href], input:not([disabled]), select, textarea, [tabindex]:not([tabindex="-1"])'
      )].filter((el) => el.offsetParent !== null || el === document.activeElement);
      if (!items.length) return;
      const first = items[0];
      const last = items[items.length - 1];
      if (!modal.contains(document.activeElement)) {
        e.preventDefault();
        first.focus();
      } else if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    });
  }

  /** The sheet follows the finger by its header, or by content already at the top. */
  _bindSheetDrag(modal) {
    if (modal._drawer) return;
    const card = modal.querySelector('.an-card');
    const head = modal.querySelector('.an-head');
    if (!card || !head) return; // the command menu hangs from the top and has no grabber
    modal._drawer = new Drawer(card, { head, scroller: modal.querySelector('.an-body'), onClose: () => modal._onDismiss?.() });
  }

  /** `extra`: { id, description, action: { label, onClick } } — see js/toast.js. */
  showToast(message, type = 'info', duration = 3000, extra = {}) {
    toaster.show(message, { type, duration, ...extra });
  }

  showRoutePanel(station, { distance, duration, connectorId = null }) {
    const panel = document.getElementById('route-panel');
    if (!panel) return;

    const destEl = document.getElementById('route-dest');
    const targetEl = document.getElementById('route-target');

    // Called on every GPS fix while driving: write only what changed, so the
    // live region is not re-announced each second with the same numbers.
    const set = (el, text) => { if (el && el.textContent !== text) el.textContent = text; };
    set(destEl, station.name);
    set(targetEl, connectorId == null ? '' : `${i18n.t('routeTarget')}: #${connectorId}`);

    const f = GeoLocation.formatDistance(distance / 1000);
    setNumber(document.getElementById('route-distance'), Number(f.value), ` ${i18n.t(f.unit)}`);

    const mins = Math.max(1, Math.round(duration / 60));
    const hoursEl = document.getElementById('route-hours');
    if (hoursEl) hoursEl.hidden = mins < 60;
    setNumber(hoursEl, Math.floor(mins / 60), ` ${i18n.t('hrSuffix')}`);
    setNumber(document.getElementById('route-duration'), mins % 60, ` ${i18n.t('minSuffix')}`);

    panel.classList.add('is-active');
  }

  hideRoutePanel() {
    document.getElementById('route-panel')?.classList.remove('is-active');
  }

  /** Switched-off stations have no live state to filter by, so only "all" shows them. */
  applyFilter(stations, filter = this.currentFilter) {
    if (filter !== 'all') stations = stations.filter((s) => !s.isOffline);
    switch (filter) {
      case 'available':
        return stations.filter((s) => s.hasAvailable && !s.isClosed);
      // "Fast" is a class of charger, not one exact rating: the feed also
      // carries 118/122/123 kW units that belong with the 120s.
      case '120w':
        return stations.filter((s) => s.capacityKw >= 100);
      case '60w':
        return stations.filter((s) => s.capacityKw > 0 && s.capacityKw < 100);
      default:
        return stations;
    }
  }
}

UI.REGION_ROWS = 8; // streets listed before "show all"

const ui = new UI();
