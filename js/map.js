// NŪR — 2GIS MapGL. Coordinates at the SDK boundary are [longitude, latitude].

/** Phones (and short landscape screens): the tab bar shows, sheets dock to the bottom. */
const PHONE_QUERY = '(max-width: 768px), (max-width: 1024px) and (max-height: 500px)';

// What a pin says. Colour never carries it alone: a closed station shows a
// clock and a switched-off one a struck-through bolt.
const PIN = {
  free: '#15834b',    // every connector free
  soon: '#ad750c',    // some free, or a car almost full
  busy: '#c44343',
  closed: '#566274',  // outside its opening hours
  offline: '#868e9d', // missing from the operator's feed
};
class StationMap {
  constructor() {
    this.map = null;
    this.stations = new Map();
    this.zones = new Map();
    this.parkingVisible = false;
    this.parkingRegion = null;
    this.stationsVisible = true;
    this.parkingLines = [];
    this._icons = new Map();
    this._followUser = false;
    this.trafficEnabled = false;
    this._statusKey = null; // i18n key of the current map failure
  }

  /** Tell the app what is wrong with the map; null means it recovered. */
  _reportStatus(key) {
    if (key === this._statusKey) return;
    this._statusKey = key;
    window.dispatchEvent(new CustomEvent('mapStatus', { detail: { key } }));
  }

  /**
   * MapGL's own `error` event. A disabled key is only visible here: the
   * loader, the style and even the key check still answer 200, and only the
   * tiles get a 403.
   */
  _onMapError(type) {
    if (type === 'invalidtilekey') {
      if (this._statusKey !== 'mapUnavailable') {
        console.error('2GIS rejected the map key (403 on tiles). Check its status and expiry in the 2GIS Platform Manager.');
      }
      this._reportStatus('mapUnavailable');
      setTimeout(() => this._hideSdkKeyNotice()); // the SDK may add it after this handler
    } else if (type === 'styleloaderror') {
      this._reportStatus('mapLoadFailed');
    } else if (type === 'webglcontextlost' || type === 'webgpucontextlost' || type === 'webgpuinitfailed') {
      this._reportStatus('mapRenderFailed'); // the SDK destroys the map after these
    }
  }

  /**
   * On a bad key MapGL covers the map with an English "contact api@2gis.com"
   * text meant for developers. Our banner replaces it. Its class names are
   * hashed per SDK release, so it is found by its text; if the wording ever
   * changes, the notice simply stays.
   */
  _hideSdkKeyNotice() {
    for (const el of this.container.querySelectorAll('div')) {
      if (el.childElementCount || !/MapGL key is invalid/i.test(el.textContent)) continue;
      const wrap = el.parentElement;
      (wrap.childElementCount === 1 ? wrap : el).style.display = 'none';
    }
  }

  init(containerId = 'map') {
    try {
      return this._init(containerId);
    } catch (error) {
      // No `mapgl` global: the loader script itself did not arrive.
      this._reportStatus(typeof mapgl === 'undefined' ? 'mapLoadFailed' : 'mapRenderFailed');
      throw error;
    }
  }

  _init(containerId) {
    this.container = document.getElementById(containerId);
    if (!window.NUR_MAP_CONFIG?.key) {
      throw new Error('2GIS key missing: js/config.js was not generated. Run `node scripts/build-config.mjs` (see .env.example).');
    }
    this.map = new mapgl.Map(containerId, {
      key: window.NUR_MAP_CONFIG.key,
      center: window.NUR_MAP_CONFIG.center,
      zoom: 13, minZoom: 8, maxZoom: 20, pitch: 0,
      disablePitchByUserInteraction: true,
      disableRotationByUserInteraction: true,
      zoomControl: false,
      // Clear of every floating control: the 2GIS licence wants it readable.
      copyright: 'bottomLeft',
      controlsLayoutPadding: this._isPhone()
        ? { top: 144, right: 16, bottom: 144, left: 16 }
        : { top: 96, right: 16, bottom: 84, left: 20 },
    });
    this.map.on('error', (event) => this._onMapError(event?.type));
    this.map.on('styleload', () => {
      if (this._statusKey === 'mapLoadFailed') this._reportStatus(null);
    });
    this._bindTrafficToggle();
    this.stationCluster = this._cluster(false);
    this.parkingCluster = this._cluster(true);
    const zoom = document.createElement('div');
    zoom.className = 'nur-map-zoom';
    zoom.dataset.glass = '';
    for (const [delta, key, text] of [[1, 'zoomIn', '+'], [-1, 'zoomOut', '−']]) {
      const button = document.createElement('button');
      button.type = 'button'; button.textContent = text;
      const label = () => button.setAttribute('aria-label', i18n.t(key));
      label(); window.addEventListener('langchange', label);
      button.onclick = () => { this._closeSpider(); this.closePopup(); this.map.setZoom(Math.max(8, Math.min(20, this.map.getZoom() + delta)), this._animation()); };
      zoom.append(button);
    }
    this.container.parentNode.append(zoom);
    // Capture native input before the SDK dispatches a marker click. A new
    // cluster can then open normally; an existing overlay never follows a drag.
    this.container.addEventListener('pointerdown', () => {
      this._closeSpider();
      this.closePopup();
      this._followUser = false;
      document.getElementById('loc-btn')?.classList.remove('is-following');
    }, { capture: true, passive: true });
    this.container.addEventListener('wheel', () => {
      this._closeSpider(); this.closePopup();
    }, { capture: true, passive: true });
    this.map.on('movestart', () => {
      // Also covers keyboard zoom, follow-mode movement and programmatic moves.
      // A normal card's own camera centering must not close that card.
      if (this._spider) { this._closeSpider(); this.closePopup(); }
    });
    // 'move' fires every animation frame; coalesce to one layout pass per frame.
    this.map.on('move', () => this._schedulePositionCard());
    this._resizeObserver = new ResizeObserver(() => {
      this._closeSpider();
      this._chromeRects = null;
      this._positionCard();
    });
    this._resizeObserver.observe(this.container);
    document.addEventListener('keydown', e => {
      // Esc closes the topmost layer only: a sheet or the results come first.
      if (e.key !== 'Escape' || e.defaultPrevented || document.querySelector('.an-modal.is-open, .sidebar.open')) return;
      this.closePopup(); this._closeSpider();
    });
    return this.map;
  }

  _bindTrafficToggle() {
    const button = document.getElementById('traffic-toggle');
    if (!button || !this.map) return;
    const sync = (enabled) => {
      this.trafficEnabled = Boolean(enabled);
      button.setAttribute('aria-pressed', String(this.trafficEnabled));
      button.classList.toggle('is-active', this.trafficEnabled);
      const label = i18n.t(this.trafficEnabled ? 'trafficHide' : 'trafficShow');
      button.setAttribute('aria-label', label);
      button.title = label;
    };
    button.addEventListener('click', () => {
      const enabled = typeof this.map.isTrafficOn === 'function'
        ? !this.map.isTrafficOn()
        : !this.trafficEnabled;
      if (enabled) this.map.showTraffic();
      else this.map.hideTraffic();
      sync(enabled);
    });
    this.map.on('trafficshow', () => sync(true));
    this.map.on('traffichide', () => sync(false));
    window.addEventListener('langchange', () => sync(this.trafficEnabled));
    sync(typeof this.map.isTrafficOn === 'function' ? this.map.isTrafficOn() : false);
  }

  _isPhone() { return window.matchMedia(PHONE_QUERY).matches; }

  _icon(color, glyph = 'bolt') {
    const key = color + glyph;
    if (!this._icons.has(key)) {
      const shape = glyph === 'bolt'
        ? '<path d="M23 9L13 23h8l-1 10 11-15h-9z" fill="white"/>'
        : glyph === 'off' ? `<path d="M23 9L13 23h8l-1 10 11-15h-9z" fill="white" opacity=".8"/><path d="M11.5 11.5l21 21" stroke="${color}" stroke-width="7"/><path d="M12 12l20 20" stroke="white" stroke-width="2.5" stroke-linecap="round"/>`
        : glyph === 'clock' ? '<circle cx="22" cy="22" r="9.5" fill="none" stroke="white" stroke-width="2.8"/><path d="M22 16.5V22l4 2.8" fill="none" stroke="white" stroke-width="2.8" stroke-linecap="round" stroke-linejoin="round"/>'
        : glyph === 'P' ? '<path d="M17 31V12h8a6 6 0 010 12h-4v7zm4-11h4a2 2 0 000-4h-4z" fill="white"/>' : '';
      this._icons.set(key, 'data:image/svg+xml,' + encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="44" height="44" viewBox="0 0 44 44"><circle cx="22" cy="22" r="20" fill="${color}" stroke="white" stroke-width="3"/>${shape}</svg>`));
    }
    return this._icons.get(key);
  }

  _state(s) {
    if (s.isOffline) return 'offline';
    if (s.isClosed) return 'closed';
    if (s.freeConnectors > 0 && s.freeConnectors === s.totalConnectors) return 'free';
    return s.freeConnectors > 0 || s.maxChargeLevel >= 80 ? 'soon' : 'busy';
  }

  _color(s) { return PIN[this._state(s)]; }

  _stationIcon(s) {
    const state = this._state(s);
    return this._icon(PIN[state], state === 'offline' ? 'off' : state === 'closed' ? 'clock' : 'bolt');
  }

  /**
   * A cluster is a small donut: the ring shows what share of its stations can
   * take a car now, is busy, or is shut. It used to turn green as soon as one
   * station of thirty was free. Shares are rounded to twelfths, so a whole
   * city of clusters needs a few dozen icons, not one each.
   */
  _ringIcon(points) {
    const states = points.map((p) => p.userData?.state);
    const parts = [['free', PIN.free], ['soon', '#d99a2b'], ['busy', PIN.busy], ['off', '#b4bac5']]
      .map(([state, color]) => ({ color, n: states.filter((s) => s === state ||
        (state === 'off' && s !== 'free' && s !== 'soon' && s !== 'busy')).length }))
      .filter((part) => part.n);
    // Largest remainder, but whatever is present keeps at least one slice.
    const slices = parts.map(({ n }) => Math.max(1, Math.floor(n / points.length * 12)));
    while (slices.reduce((a, b) => a + b, 0) !== 12) {
      const total = slices.reduce((a, b) => a + b, 0);
      const lag = parts.map(({ n }, i) => n / points.length * 12 - slices[i]);
      const i = lag.indexOf(total < 12 ? Math.max(...lag) : Math.min(...lag.filter((_, j) => slices[j] > 1)));
      slices[i] += total < 12 ? 1 : -1;
    }
    const key = `ring${slices.map((n, i) => n + parts[i].color).join()}`;
    if (!this._icons.has(key)) {
      const R = 18, C = 2 * Math.PI * R, gap = parts.length > 1 ? 2 : 0;
      let at = 0;
      const arcs = slices.map((n, i) => {
        const length = n / 12 * C;
        const arc = `<circle cx="22" cy="22" r="${R}" fill="none" stroke="${parts[i].color}" stroke-width="4.5" stroke-dasharray="${(length - gap).toFixed(2)} ${(C - length + gap).toFixed(2)}" stroke-dashoffset="${(-at - gap / 2).toFixed(2)}" transform="rotate(-90 22 22)"/>`;
        at += length;
        return arc;
      }).join('');
      this._icons.set(key, 'data:image/svg+xml,' + encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="44" height="44" viewBox="0 0 44 44"><circle cx="22" cy="22" r="21.5" fill="white"/><circle cx="22" cy="22" r="21.25" fill="none" stroke="#0d1220" stroke-opacity=".16" stroke-width=".5"/>${arcs}</svg>`));
    }
    return this._icons.get(key);
  }

  /** One icon for a WebGL cluster and for the DOM hub drawn over it. */
  _groupIcon(points, parking) {
    return parking ? this._icon('#087eac', 'cluster') : this._ringIcon(points);
  }

  _cluster(parking) {
    const cluster = new mapgl.Clusterer(this.map, {
      radius: 48,
      clusterStyle: (count, target) => ({
        type: 'webgl', size: [44, 44], zIndex: 3, // above the route line
        icon: this._groupIcon(target.data, parking),
        labelText: parking ? `P ${count}` : String(count),
        labelColor: parking ? '#ffffff' : '#0d1220', labelFontSize: 14,
      }),
    });
    cluster.on('click', e => {
      if (e.target.type === 'marker') {
        parking ? this.openZonePopup(e.target.data.userData.id) : this.openStationPopup(e.target.data.userData.id);
      } else {
        const data = e.target.data;
        // Co-located stations remain selectable even when zooming cannot separate them.
        if (data.length <= 20 || this.map.getZoom() >= 18 || data.every(m => m.coordinates.every((v, i) => Math.abs(v - data[0].coordinates[i]) < .00002))) {
          // The cluster's own coordinates, not the tap's: the hub has to land
          // exactly on the circle that was tapped.
          const at = cluster.clusters?.get?.(e.target.id)?.coordinates || e.lngLat;
          this._openGroup(data, parking, at);
        } else {
          const zoom = Math.min(20, cluster.getClusterExpansionZoom(e.target.id) + .2);
          this.map.setCenter(e.lngLat, this._animation());
          this.map.setZoom(zoom, this._animation());
        }
      }
    });
    return cluster;
  }

  _animation() {
    return { duration: 350, animate: !window.matchMedia('(prefers-reduced-motion: reduce)').matches };
  }

  renderStations(stations) {
    this.stations = new Map(stations.map(s => [String(s.id), s]));
    this._syncStations();
    if (this.popupType === 'station') {
      const station = this.stations.get(this.popupId);
      station ? this._setCard(this.buildPopup(station)) : this.closePopup();
    }
  }

  _syncStations() {
    if (!this.stationCluster) return; // the map never started; keep the data
    const stations = this.stationsVisible ? [...this.stations.values()] : [];
    // Compare compact fields, not the ~600-char icon data URI of every marker.
    const signature = JSON.stringify(stations.map(s => [s.id, s.lng, s.lat, this._state(s)]));
    if (signature !== this._stationSignature) {
      this.stationCluster.load(stations.map(s => ({
        coordinates: [s.lng, s.lat], icon: this._stationIcon(s),
        size: s.isOffline ? [28, 28] : [36, 36], // out of service, out of the way
        zIndex: 3,
        userData: { id: String(s.id), state: this._state(s) },
      })));
      this._stationSignature = signature;
    }
  }

  renderParkingZones(zones) {
    this.zones = new Map(zones.map(z => [String(z.id), z]));
    this._syncParking();
  }

  _syncParking() {
    if (!this.parkingCluster) return;
    const zones = this.parkingVisible
      ? [...this.zones.values()].filter((zone) => this.parkingRegion === null || zoneInRegion(zone, this.parkingRegion))
      : [];
    const signature = JSON.stringify(zones.map(z => [z.id, z.lat, z.lng, z.a, z.b]));
    if (signature === this._parkingSignature) return;
    this._parkingSignature = signature;
    this.parkingLines.forEach(line => line.destroy());
    this.parkingLines = zones.map(z => {
      const line = new mapgl.Polyline(this.map, {
        coordinates: [z.a, z.b].map(([lat, lng]) => [lng, lat]),
        color: '#1a9cd080', width: 9,
      });
      line.on('click', () => this.openZonePopup(z.id));
      return line;
    });
    this.parkingCluster.load(zones.map(z => ({
      coordinates: [z.lng, z.lat], icon: this._icon('#087eac', 'P'), size: [34, 34],
      userData: { id: String(z.id) },
    })));
  }

  setParkingVisible(on) {
    this._closeSpider();
    this.parkingVisible = !!on;
    this.setStationsVisible(!on);
    this._syncParking();
    this.closePopup();
  }
  setParkingRegion(region = null) {
    const next = region === null ? null : String(region).trim();
    if (next === this.parkingRegion) return;
    this._closeSpider();
    this.closePopup();
    this.parkingRegion = next;
    this._syncParking();
  }
  focusParkingRegion(zones) {
    if (!zones?.length || !this.map) return;
    this._closeSpider();
    this.closePopup();
    const points = zones.flatMap((zone) => [zone.a, zone.b, [zone.lat, zone.lng]])
      .filter((point) => Array.isArray(point) && Number.isFinite(Number(point[0])) && Number.isFinite(Number(point[1])));
    if (!points.length) return;
    const lats = points.map((point) => Number(point[0]));
    const lngs = points.map((point) => Number(point[1]));
    if (typeof this.map.fitBounds === 'function') {
      this.map.fitBounds({
        southWest: [Math.min(...lngs), Math.min(...lats)],
        northEast: [Math.max(...lngs), Math.max(...lats)],
      }, {
        padding: { top: 112, bottom: 184, left: 40, right: 40 },
        maxZoom: 15,
        animation: this._animation(),
      });
      return;
    }
    this.flyTo(lats.reduce((sum, value) => sum + value, 0) / lats.length,
      lngs.reduce((sum, value) => sum + value, 0) / lngs.length, 14);
  }
  setStationsVisible(on) { this.stationsVisible = !!on; this._syncStations(); }
  isParkingVisible() { return this.parkingVisible; }
  refreshParkingPopups(zones) {
    this.zones = new Map(zones.map(z => [String(z.id), z]));
    const zone = this.zones.get(this.popupId);
    if (this.popupType === 'parking' && zone) this._setCard(this._buildZonePopup(zone));
  }

  /** The stations a card can step through: the open web, or the rest of its site. */
  _groupIds(id, parking) {
    if (this._spider) return this._spider.parking === parking ? this._spider.ids : [];
    const siteKey = parking ? null : this.stations.get(String(id))?.siteKey;
    if (!siteKey) return [];
    return [...this.stations.values()].filter((s) => s.siteKey === siteKey)
      .sort((a, b) => (a.unit ?? 0) - (b.unit ?? 0) || String(a.id).localeCompare(String(b.id), undefined, { numeric: true }))
      .map((s) => String(s.id));
  }

  _openCard(type, id, html) {
    const stepping = Boolean(this.card) && this.popupType === type; // ‹ › : swap, don't re-enter
    this.closePopup({ instant: true });
    this.popupType = type;
    this.popupId = String(id);
    this.card = document.createElement('section');
    this.card.className = 'nur-map-card neru-popup';
    this.card.setAttribute('role', 'dialog');
    this.card.setAttribute('aria-label', type === 'parking' ? i18n.t('pkPaidZone') : i18n.t('stations'));
    this.card.innerHTML = '<div class="nur-map-grab" aria-hidden="true"></div><button class="nur-map-close" type="button" aria-label="' + this._esc(i18n.t('closePanel')) + '">×</button><div class="nur-map-card-body"></div>';
    const ids = this._groupIds(id, type === 'parking');
    if (ids.length > 1) {
      const nav = document.createElement('nav');
      nav.className = 'nur-group-nav';
      nav.setAttribute('aria-label', i18n.t('groupNavigation'));
      nav.innerHTML = `<button type="button" data-group-step="-1" aria-label="${this._esc(i18n.t('previousStation'))}">‹</button><span>${ids.indexOf(String(id)) + 1} / ${ids.length}</span><button type="button" data-group-step="1" aria-label="${this._esc(i18n.t('nextStation'))}">›</button>`;
      this.card.querySelector('.nur-map-card-body').before(nav);
    }
    this.card.querySelector('.nur-map-close').onclick = () => this.closePopup();
    this.card.addEventListener('click', e => {
      const step = e.target.closest('[data-group-step]');
      if (step) {
        const parking = this.popupType === 'parking';
        const ids = this._groupIds(this.popupId, parking);
        if (!ids.length) return;
        const index = (ids.indexOf(this.popupId) + Number(step.dataset.groupStep) + ids.length) % ids.length;
        parking ? this.openZonePopup(ids[index]) : this.openStationPopup(ids[index]);
        this.card?.querySelector(`[data-group-step="${step.dataset.groupStep}"]`)?.focus({ preventScroll: true });
        return;
      }
      const button = e.target.closest('[data-action]');
      if (!button) return;
      if (button.dataset.action === 'route') window.dispatchEvent(new CustomEvent('routeRequest', {
        detail: { stationId: button.dataset.stationId, connectorId: button.dataset.connectorId },
      }));
      if (button.dataset.action === 'zone-rules') window.dispatchEvent(new CustomEvent('parkingRulesRequest'));
      if (button.dataset.action === 'zone-start') window.dispatchEvent(new CustomEvent('parkingStartRequest', { detail: { zoneId: button.dataset.id } }));
      if (button.dataset.action === 'select-station') this.openStationPopup(button.dataset.id);
      if (button.dataset.action === 'select-zone') this.openZonePopup(button.dataset.id);
    });
    // Sibling of the SDK container: no map gestures leak through the card.
    this.container.parentNode.append(this.card);
    this._setCard(html);
    document.body.classList.add('has-popup');
    if (typeof stationNotifications !== 'undefined') stationNotifications.dismissNearby();
    this.card.querySelector('.nur-map-close').focus({ preventScroll: true });
    if (this._isPhone() && typeof Drawer !== 'undefined') {
      new Drawer(this.card, { scroller: this.card, onClose: () => this.closePopup() });
    }
    if (!stepping && !window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      // Movement only: Safari drops the glass blur while opacity animates.
      this._isPhone()
        ? this.card.animate([{ transform: 'translate3d(0, calc(100% + 96px), 0)' }, { transform: 'none' }],
          { duration: 420, easing: 'cubic-bezier(0.32, 0.72, 0, 1)' })
        : this.card.animate([{ transform: 'translateY(10px) scale(.97)' }, { transform: 'none' }],
          { duration: 240, easing: 'cubic-bezier(.2,.7,.2,1)' });
    }
  }
  _setCard(html) {
    const body = this.card?.querySelector('.nur-map-card-body');
    if (body && body.innerHTML !== html) body.innerHTML = html;
    if (body && this._spider) {
      const number = this._spider.ids.indexOf(this.popupId) + 1;
      const title = body.querySelector('.popup-title');
      if (number && title && !title.querySelector('.popup-map-number')) {
        const badge = document.createElement('span');
        badge.className = 'popup-map-number'; badge.textContent = `#${number}`; title.prepend(badge);
      }
    }
    this._positionCard();
  }
  _schedulePositionCard() {
    if (!this.card || this._positionFrame) return;
    this._positionFrame = requestAnimationFrame(() => {
      this._positionFrame = null;
      this._positionCard({ cachedChrome: true });
    });
  }
  // Reads all geometry first, then writes only what changed, so a camera
  // animation does not force a synchronous layout on every frame. Header and
  // dock never move during a pan, so their rects are cached until a resize.
  _positionCard({ cachedChrome = false } = {}) {
    if (!this.card) return;
    const record = (this.popupType === 'parking' ? this.zones : this.stations).get(this.popupId);
    if (!record || !this.map) return;
    // On a phone the card is a sheet docked above the tab bar; CSS places it.
    if (this._isPhone()) {
      if (this.card.style.left) Object.assign(this.card.style, { left: '', top: '', right: '', bottom: '', width: '', maxHeight: '' });
      return;
    }
    if (!cachedChrome || !this._chromeRects) {
      this._chromeRects = {
        bounds: this.container.getBoundingClientRect(),
        header: document.querySelector('.header')?.getBoundingClientRect(),
        dock: document.querySelector('.tabbar-dock')?.getBoundingClientRect(),
      };
    }
    const { bounds, header, dock } = this._chromeRects;
    const projected = this.map.project([record.lng, record.lat]);
    const point = this._spider?.positions.get(this.popupId) || projected;
    const top = Math.max(8, header?.bottom || 80) + 8;
    const bottom = dock?.height ? dock.top - 8 : bounds.bottom - 24;
    const width = `${Math.min(306, bounds.width - 32)}px`;
    const maxHeight = `${Math.max(100, bottom - top)}px`;
    if (this.card.style.width !== width) this.card.style.width = width;
    if (this.card.style.maxHeight !== maxHeight) this.card.style.maxHeight = maxHeight;
    const height = this.card.offsetHeight;
    const w = parseFloat(width);
    const x = Math.max(bounds.left + 16, Math.min(bounds.right - w - 16, bounds.left + point[0] - w / 2));
    const y = Math.max(top, Math.min(bottom - height, bounds.top + point[1] - height - 28));
    Object.assign(this.card.style, { left: `${x}px`, top: `${y}px`, right: 'auto', bottom: 'auto' });
  }
  closePopup({ instant = false } = {}) {
    this.highlightedId = null;
    // The ring can outlive the card: "nearest" on a phone marks a station
    // without opening one.
    this.selectedMarker?.destroy(); this.selectedMarker = null;
    if (!this.card) return;
    if (this._positionFrame) { cancelAnimationFrame(this._positionFrame); this._positionFrame = null; }
    const card = this.card;
    if (instant || !this._isPhone() || window.matchMedia('(prefers-reduced-motion: reduce)').matches) card.remove();
    else {
      // From wherever the finger left it, down behind the tab bar.
      card.inert = true;
      card.animate([{ transform: card.style.transform || 'none' }, { transform: 'translate3d(0, calc(100% + 96px), 0)' }],
        { duration: 260, easing: 'cubic-bezier(0.32, 0.72, 0, 1)', fill: 'forwards' }).finished.finally(() => card.remove());
    }
    this.card = null; this.popupType = null; this.popupId = null;
    document.body.classList.remove('has-popup');
    window.dispatchEvent(new CustomEvent('popupClosed'));
  }
  _select(lat, lng, color = PIN.free) {
    if (!this.map) return;
    this.selectedMarker?.destroy();
    this.selectedMarker = this._ring(lat, lng, color);
    // Opening a station during navigation must not zoom away from the route.
    if (!this._spider && !this.routeLine) this.flyTo(lat, lng, Math.max(16, this.map.getZoom()), this._covered());
    this._positionCard();
  }
  /**
   * The halo around a chosen pin. An icon, not mapgl.CircleMarker: that one
   * reads `radius` as a diameter and ignores the fill's alpha, so it used to
   * paint a solid disc over the very pin it was pointing at.
   */
  _ring(lat, lng, color) {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="60" height="60" viewBox="0 0 60 60"><circle cx="30" cy="30" r="27" fill="${color}" fill-opacity=".14" stroke="white" stroke-width="5"/><circle cx="30" cy="30" r="27" fill="none" stroke="${color}" stroke-width="3"/></svg>`;
    return new mapgl.Marker(this.map, {
      coordinates: [lng, lat], icon: 'data:image/svg+xml,' + encodeURIComponent(svg), size: [60, 60], interactive: false, zIndex: 2,
    });
  }
  /** Where the map becomes free: under the header or, on a phone, its filter row. */
  _toolsBottom() {
    const bottom = (q) => document.querySelector(q)?.getBoundingClientRect().bottom || 0;
    return Math.max(bottom('.header'), bottom('.search-trigger'));
  }
  /** Pixels of the map hidden along each edge by the header, card and results. */
  _covered() {
    const sheet = document.querySelector('.sidebar.open');
    if (!this._isPhone()) {
      // The card stands above its pin, the results along the right edge.
      return { top: this._toolsBottom() + (this.card ? this.card.offsetHeight + 28 : 0), right: sheet?.offsetWidth ?? 0 };
    }
    const bounds = this.container.getBoundingClientRect();
    const dock = document.querySelector('.tabbar-dock')?.getBoundingClientRect().top ?? bounds.bottom;
    const bottom = this.card ? this.card.offsetHeight + bounds.bottom - dock
      : sheet ? sheet.offsetHeight - (parseFloat(sheet.style.getPropertyValue('--snap-y')) || 0) : 0;
    return { top: this._toolsBottom(), bottom };
  }
  clearSelection() {
    if (this.card) return; // the ring belongs to the open card
    this.selectedMarker?.destroy(); this.selectedMarker = null;
    this.highlightedId = null;
  }
  /** Mark a station and bring it into view without opening its card. */
  focusStation(station) {
    this._closeSpider();
    this.closePopup();
    this._select(station.lat, station.lng, this._color(station));
  }
  openStationPopup(id) {
    const s = this.stations.get(String(id));
    if (!s) return;
    this._openCard('station', id, this.buildPopup(s));
    this._select(s.lat, s.lng, this._color(s));
  }
  openZonePopup(id) {
    const z = this.zones.get(String(id));
    if (!z) return;
    this._openCard('parking', id, this._buildZonePopup(z));
    this._select(z.lat, z.lng, '#087eac');
  }
  // ---- Spider: a group opened in place, as a web around its cluster ----
  //
  // The hub is drawn exactly over the WebGL cluster it opens, at the same
  // size and colour, so the cluster and the hub read as one circle. If the web
  // would spill off-screen the map moves, never the hub: a hub nudged away
  // from its cluster is what showed up as two overlapping circles.

  /** Rings around the hub, packed as tight as the markers allow. */
  _spiderLayout(count, maxExtent = Infinity) {
    const HUB_R = 21.5, GAP = 6;
    let layout = null;
    for (const size of [36, 32, 28]) {
      const pitch = size + GAP;                    // centre-to-centre, along a ring and between rings
      const minR = HUB_R + GAP + 2 + size / 2;     // first ring clears the hub
      const ringR = n => Math.max(minR, n > 1 ? pitch / (2 * Math.sin(Math.PI / n)) : minR);
      layout = { size, rings: [{ r: ringR(count), n: count }], extent: ringR(count) + size / 2 };
      // A second ring only when it makes the web clearly smaller; up to about
      // a dozen, one ring is both tighter and calmer.
      for (let r1 = minR; count > 6 && r1 <= minR + pitch; r1 += 2) {
        const caps = [];
        let total = 0;
        for (let r = r1; total < count; r += pitch) {
          // Neighbours are a chord apart, not an arc: fit by the chord.
          const c = Math.floor(Math.PI / Math.asin(Math.min(1, pitch / (2 * r))));
          caps.push({ r, c });
          total += c;
        }
        const extent = caps[caps.length - 1].r + size / 2;
        if (caps.length < 2 || extent > layout.extent - 10) continue;
        // Share the markers out in proportion to each ring's length, so every
        // ring has the same spacing.
        const share = caps.map(({ r, c }) => ({ r, c, n: Math.floor(count * c / total), f: (count * c / total) % 1 }));
        let left = count - share.reduce((sum, s) => sum + s.n, 0);
        for (const s of [...share].sort((a, b) => b.f - a.f)) {
          if (!left) break;
          if (s.n < s.c) { s.n++; left--; }
        }
        const rings = share.filter(s => s.n > 0).map(({ r, n }) => ({ r, n }));
        layout = { size, rings, extent: rings[rings.length - 1].r + size / 2 };
      }
      if (layout.extent <= maxExtent) break;
    }
    layout.offsets = [];
    layout.rings.forEach(({ r, n }, ring) => {
      // Alternate rings sit half a step round, so legs to the outer ring pass
      // between the inner markers instead of through them.
      const start = -Math.PI / 2 + (ring % 2 ? Math.PI / n : 0);
      for (let i = 0; i < n; i++) {
        const a = start + i * 2 * Math.PI / n;
        layout.offsets.push([Math.cos(a) * r, Math.sin(a) * r]);
      }
    });
    return layout;
  }

  _closeSpider() {
    const spider = this._spider;
    this._pendingGroup = null;
    if (!spider) return;
    this._spider = null;
    spider.animations.forEach(animation => animation.cancel());
    spider.element.style.pointerEvents = 'none';
    spider.element.querySelectorAll('button').forEach(button => { button.disabled = true; });
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches || !spider.reveal.length) {
      spider.element.remove();
      return;
    }
    // Everything folds back into the hub, quicker than it came out.
    const n = spider.reveal.length;
    const fold = { duration: 220, easing: 'cubic-bezier(.4,0,1,1)', fill: 'forwards' };
    const closing = spider.reveal.flatMap(({ button, line, dx, dy }, i) => [
      button.animate([
        { transform: 'translate(-50%, -50%) scale(1)', opacity: 1 },
        { transform: `translate(calc(-50% + ${dx}px), calc(-50% + ${dy}px)) scale(.3)`, opacity: 0 },
      ], { ...fold, delay: Math.min((n - 1 - i) * 6, 60) }),
      line.animate([{ opacity: 1 }, { opacity: 0 }], { ...fold, duration: 160 }),
    ]);
    for (const web of spider.webs || []) closing.push(web.animate([{ opacity: 1 }, { opacity: 0 }], { ...fold, duration: 160 }));
    Promise.all(closing.map(animation => animation.finished.catch(() => {}))).then(() => spider.element.remove());
  }

  _openGroup(points, parking, coordinates = points[0].coordinates, { panned = false } = {}) {
    this.closePopup();
    this._closeSpider();
    const records = parking ? this.zones : this.stations;
    const sorted = [...points].filter(p => records.has(String(p.userData.id))).sort((a,b) => String(a.userData.id).localeCompare(String(b.userData.id), undefined, { numeric: true }));
    if (!sorted.length) return;

    const bounds = this.container.getBoundingClientRect();
    // Whichever is on screen: the phone's tab bar or the desktop's button.
    const dock = ['.tabbar-dock', '.fab'].map(q => document.querySelector(q)?.getBoundingClientRect()).find(r => r?.height);
    const area = {
      left: 8, right: bounds.width - 8,
      top: this._toolsBottom() - bounds.top + 8,
      bottom: (dock?.height ? dock.top - bounds.top : bounds.height) - 8,
    };
    const layout = this._spiderLayout(sorted.length, Math.min(area.right - area.left, area.bottom - area.top) / 2);
    const fitRadius = layout.extent + 10;
    const origin = this.map.project(coordinates);

    // Fit the web on screen by moving the map, then open over the cluster's
    // new position.
    const need = (lo, hi, at) => at - fitRadius < lo && at + fitRadius > hi ? (lo + hi) / 2 - at
      : at - fitRadius < lo ? lo - (at - fitRadius) : at + fitRadius > hi ? hi - (at + fitRadius) : 0;
    const dx = need(area.left, area.right, origin[0]), dy = need(area.top, area.bottom, origin[1]);
    if (!panned && (Math.abs(dx) > 1 || Math.abs(dy) > 1) && this.map.unproject && this.map.getCenter) {
      const token = this._pendingGroup = {};
      const reopen = () => {
        this.map.off?.('moveend', reopen);
        if (this._pendingGroup !== token) return;
        this._pendingGroup = null;
        this._openGroup(points, parking, coordinates, { panned: true });
      };
      const center = this.map.project(this.map.getCenter());
      this.map.on('moveend', reopen);
      this.map.setCenter(this.map.unproject([center[0] - dx, center[1] - dy]), this._animation());
      setTimeout(reopen, 520); // in case the SDK settles without a moveend
      return;
    }

    const [ox, oy] = origin;
    const count = sorted.length;
    const layer = document.createElement('div'); layer.className = 'nur-spider';

    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg'); layer.append(svg);
    const ns = svg.namespaceURI;
    const webs = layout.rings.map(({ r }) => {
      const web = document.createElementNS(ns, 'circle');
      for (const [key, value] of Object.entries({ cx: ox, cy: oy, r, class: 'nur-spider-web' })) web.setAttribute(key, value);
      svg.append(web);
      return web;
    });

    const hub = document.createElement('button');
    hub.type = 'button'; hub.className = `nur-spider-hub${parking ? ' is-parking' : ''}`;
    hub.textContent = parking ? `P ${count}` : String(count);
    hub.setAttribute('aria-label', `${count} · ${i18n.t('closePanel')}`);
    hub.style.cssText = `left:${ox}px;top:${oy}px;--hub-icon:url("${this._groupIcon(points, parking)}")`;
    hub.onclick = e => { e.stopPropagation(); this.closePopup(); this._closeSpider(); };

    const positions = new Map(), reveal = [];
    sorted.forEach((p, index) => {
      const s = records.get(String(p.userData.id));
      const [offX, offY] = layout.offsets[index];
      const x = ox + offX, y = oy + offY;
      const dist = Math.hypot(offX, offY), ux = offX / dist, uy = offY / dist;
      const line = document.createElementNS(ns, 'line');
      for (const [key, value] of Object.entries({ x1: ox + ux * 23, y1: oy + uy * 23, x2: x - ux * layout.size / 2, y2: y - uy * layout.size / 2 })) line.setAttribute(key, value);
      line.setAttribute('pathLength', '1');
      line.setAttribute('class', 'nur-spider-leg');
      svg.append(line);
      const button = document.createElement('button');
      button.type = 'button'; button.className = 'nur-spider-marker';
      button.textContent = String(index + 1); button.title = parking ? s.address : s.name;
      button.setAttribute('aria-label', `${index + 1}. ${button.title}`);
      button.style.cssText = `left:${x}px;top:${y}px;--spider-size:${layout.size}px;--pin-color:${parking ? '#087eac' : this._color(s)}`;
      button.onclick = e => { e.stopPropagation(); parking ? this.openZonePopup(s.id) : this.openStationPopup(s.id); };
      reveal.push({ button, line, dx: -offX, dy: -offY });
      layer.append(button); positions.set(String(s.id), [x, y]);
    });
    layer.append(hub); // last, so the hub paints over the legs' roots
    this.container.parentNode.append(layer);

    const animations = [];
    if (!window.matchMedia('(prefers-reduced-motion: reduce)').matches && hub.animate) {
      // Tap acknowledged at once, then the web unfolds from the hub on a
      // spring: transform and opacity only, so it runs on the compositor.
      animations.push(hub.animate([
        { transform: 'translate(-50%, -50%) scale(1)' },
        { transform: 'translate(-50%, -50%) scale(.86)', offset: .3 },
        { transform: 'translate(-50%, -50%) scale(1.05)', offset: .7 },
        { transform: 'translate(-50%, -50%) scale(1)' },
      ], { duration: 420, easing: 'ease-out' }));
      webs.forEach((web, ring) => animations.push(web.animate([{ opacity: 0 }, { opacity: 1 }],
        { duration: 360, delay: 120 + ring * 60, easing: 'ease-out', fill: 'backwards' })));
      const step = Math.min(22, 220 / count);
      reveal.forEach(({ button, line, dx, dy }, i) => {
        const delay = 50 + i * step;
        animations.push(line.animate([{ strokeDashoffset: 1 }, { strokeDashoffset: 0 }],
          { duration: 300, delay, easing: 'cubic-bezier(.2,.8,.2,1)', fill: 'backwards' }));
        animations.push(button.animate([
          { transform: `translate(calc(-50% + ${dx}px), calc(-50% + ${dy}px)) scale(.2)`, opacity: 0 },
          { transform: 'translate(-50%, -50%) scale(1)', opacity: 1 },
        ], { duration: 460, delay, easing: 'cubic-bezier(.34,1.42,.64,1)', fill: 'backwards' }));
      });
    }
    this._spider = { element: layer, positions, animations, reveal, webs, hub, parking, origin: [ox, oy], ids: sorted.map(p => String(p.userData.id)) };
  }
  setUserLocation(lat, lng, { accuracy, heading } = {}) {
    if (!this.map) return;
    const coordinates = [lng, lat];
    if (!this.userMarker) {
      this.userElement = document.createElement('div');
      this.userElement.className = 'user-marker';
      this.userElement.innerHTML = '<div class="user-marker-cone"></div><div class="user-marker-dot"></div>';
      this.userMarker = new mapgl.HtmlMarker(this.map, { coordinates, html: this.userElement, anchor: [14,14] });
    } else this.userMarker.setCoordinates(coordinates);
    const cone = this.userElement.querySelector('.user-marker-cone');
    cone.style.opacity = Number.isFinite(heading) ? '1' : '0';
    cone.style.transform = `translate(-50%,-50%) rotate(${heading || 0}deg)`;
    // A stationary phone repeats the same fix every second; rebuilding the
    // WebGL circle each time is pure churn.
    const circleKey = Number.isFinite(accuracy) && accuracy > 0
      ? `${lng.toFixed(6)},${lat.toFixed(6)},${Math.round(accuracy)}` : null;
    if (circleKey !== this._accuracyKey) {
      this._accuracyKey = circleKey;
      this.userAccuracyCircle?.destroy(); this.userAccuracyCircle = null;
      if (circleKey) this.userAccuracyCircle = new mapgl.Circle(this.map, {
        coordinates, radius: accuracy, color: '#15834b15', strokeColor: '#15834b55', strokeWidth: 1,
      });
    }
    if (this._followUser) this.map.setCenter(coordinates, this._animation());
  }
  setFollowUser(on) { this._followUser = !!on; }
  isFollowingUser() { return this._followUser; }
  /** The insets are covered pixels: the point lands in the middle of the rest. */
  flyTo(lat, lng, zoom = 16, { top = 0, right = 0, bottom = 0 } = {}) {
    if (!this.map) return;
    const degrees = 360 / (256 * 2 ** zoom); // of longitude per pixel, Web Mercator
    lng += right / 2 * degrees;
    lat -= (bottom - top) / 2 * degrees * Math.cos(lat * Math.PI / 180);
    this.map.setCenter([lng, lat], this._animation());
    this.map.setZoom(zoom, this._animation());
  }
  /** Point at a station from the results. No card: the results already say it all. */
  highlightStation(station) {
    this.focusStation(station);
    this.highlightedId = String(station.id);
  }
  highlightZone(zone) {
    this.clearZoneHighlight();
    if (zone && this.map) this.zoneHighlight = new mapgl.Polyline(this.map, {
      coordinates: [zone.a, zone.b].map(([lat,lng]) => [lng,lat]), color: '#087eac', width: 14,
    });
  }
  clearZoneHighlight() { this.zoneHighlight?.destroy(); this.zoneHighlight = null; }
  clearHighlight() {
    this.routeLine?.destroy(); this.routeLine = null;
    this.highlightCircle?.destroy(); this.highlightCircle = null;
    this._routeSignature = null;
  }
  drawOSRMRoute(coords, station, fit = true) {
    if (!this.map) return;
    const signature = JSON.stringify([coords, station.id]);
    if (signature !== this._routeSignature) {
      this.clearHighlight();
      this.routeLine = new mapgl.Polyline(this.map, {
        coordinates: coords.map(([lat,lng]) => [lng,lat]), color: '#15834b', width: 6, zIndex: 1,
      });
      this.highlightCircle = this._ring(station.lat, station.lng, PIN.free);
      this._routeSignature = signature;
    }
    if (fit && coords.length) this.map.fitBounds({
      southWest: [Math.min(...coords.map(c => c[1])), Math.min(...coords.map(c => c[0]))],
      northEast: [Math.max(...coords.map(c => c[1])), Math.max(...coords.map(c => c[0]))],
    }, { padding: { top: 150, bottom: 210, left: 40, right: 40 }, maxZoom: 17, animation: this._animation() });
  }

  _buildZonePopup(zone) {
    const esc = (v) => this._esc(v);

    // Same schedule treatment as a station card, so a place reads identically
    // wherever the user meets it.
    const sch = (typeof parseSchedule === 'function') ? parseSchedule(zone.schedule) : null;
    let scheduleRow = '';
    let statusRow = '';
    const CLOCK_SVG = `<svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 3"/></svg>`;
    if (sch || zone.schedule) {
      const time = sch ? (sch.is24 ? '24/7' : `${sch.open}–${sch.close}`) : zone.schedule;
      let badge = '';
      if (sch?.is24) {
        badge = `<span class="open-now">${esc(i18n.t('open247'))}</span>`;
      } else if (sch) {
        // Outside the paid window the strip is simply free to use.
        badge = sch.isOpen
          ? `<span class="open-now pk-status-paid">${esc(i18n.t('pkPaidNow'))}</span>`
          : `<span class="open-now pk-status-free">${esc(i18n.t('pkFreeNow'))}</span>`;
      }
      statusRow = badge ? `<div class="pk-current-status">${badge}</div>` : '';
      scheduleRow = `
        <div class="popup-schedule-row">
          <span class="popup-schedule-icon">${CLOCK_SVG}</span>
          <span class="popup-schedule-time">${esc(time)}</span>
        </div>`;
    }

    // Distance chip — only when we know where the user is
    const PIN_SVG = `<svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 10c0 7-9 13-9 13s-9-6-9-13a9 9 0 0 1 18 0z"/><circle cx="12" cy="10" r="3"/></svg>`;
    let distChip = '';
    if (typeof geoLocation !== 'undefined' && geoLocation.userLat != null && geoLocation.userLng != null) {
      // Distance to the strip itself, not to its midpoint — a 400m strip would
      // otherwise report 200m while the user stands on one end of it.
      const meters = parkingAPI.distanceToZone(geoLocation.userLat, geoLocation.userLng, zone);
      const d = GeoLocation.formatDistance(meters / 1000);
      distChip = `
        <div class="chip chip--dist">
          <span class="chip-icon">${PIN_SVG}</span>
          <span class="chip-value">${esc(d.value)}<span class="unit">${esc(i18n.t(d.unit))}</span></span>
        </div>`;
    }

    const placesRow = zone.places != null
      ? `<div class="pk-fact">
           <span class="pk-fact-label">${esc(i18n.t('pkPlaces'))}</span>
           <span class="pk-fact-val">${esc(zone.places)}</span>
         </div>`
      : '';

    const accessibleRow = zone.accessiblePlaces != null
      ? `<div class="pk-fact">
           <span class="pk-fact-label">${esc(i18n.t('pkAccessible'))}</span>
           <span class="pk-fact-val">${esc(zone.accessiblePlaces)}</span>
         </div>`
      : '';

    const districtRow = zone.district
      ? `<div class="pk-fact">
           <span class="pk-fact-label">${esc(i18n.t('pkDistrict'))}</span>
           <span class="pk-fact-val">${esc(zone.district)}</span>
         </div>`
      : '';

    // Manual start: for when the geofence missed (weak GPS, location off) or
    // the user said "not now" and changed their mind.
    const canStart = typeof parkingSession !== 'undefined' && !parkingSession.isActive();

    return `
      <div class="popup-content popup-content--parking">
        <div class="popup-head">
          <div class="popup-status-row">
            <span class="pk-badge" aria-hidden="true">P</span>
            <span class="popup-dot-label">${esc(i18n.t('pkPaidZone'))}${zone.code ? ` · ${esc(zone.code)}` : ''}</span>
          </div>
          <h3 class="popup-title">${esc(zone.address || i18n.t('pkPaidZone'))}</h3>
        </div>

        <div class="popup-divider"></div>

        ${statusRow}

        <div class="chip-row">
          <div class="chip chip--tariff">
            <span class="chip-icon" aria-hidden="true"><svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M9.5 8.5h3a2 2 0 0 1 0 4h-3v4"/><path d="M9.5 12.5h3.5"/></svg></span>
            <span class="chip-value">${esc(zone.tariff)}<span class="unit"> ${esc(i18n.t('pkPerHour'))}</span></span>
          </div>
          ${distChip}
        </div>

        ${scheduleRow}

        <div class="pk-facts">
          ${placesRow}
          ${accessibleRow}
          ${districtRow}
        </div>

        <p class="pk-free-note">${esc(i18n.t('pkFreeMinutesNote'))}</p>

        ${canStart ? `
        <div class="popup-actions">
          <button class="btn btn-primary" data-action="zone-start" data-id="${esc(zone.id)}">${esc(i18n.t('pkStartHere'))}</button>
          <button class="btn btn-ghost" data-action="zone-rules">${esc(i18n.t('pkRules'))}</button>
        </div>` : `
        <div class="popup-actions popup-actions--single">
          <button class="btn btn-primary" data-action="zone-rules">${esc(i18n.t('pkRules'))}</button>
        </div>`}
      </div>
    `;
  }

  _esc(v) {
    return String(v ?? '').replace(/[&<>"']/g, c =>
      ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])
    );
  }

  /** "27 дек., 18:40" in Dushanbe time and the app's language. */
  _when(ms) {
    const locale = { tj: 'tg-TJ', ru: 'ru-RU', en: 'en-GB' }[i18n.getLang()] || 'ru-RU';
    const format = (options) => new Intl.DateTimeFormat(locale, { timeZone: 'Asia/Dushanbe', ...options });
    const day = format({ dateStyle: 'short' });
    const time = { hour: '2-digit', minute: '2-digit' };
    // Today needs no date.
    return format(day.format(ms) === day.format(Date.now()) ? time : { day: 'numeric', month: 'short', ...time }).format(ms);
  }

  buildPopup(station) {
    const escHtml = (v) => this._esc(v);
    const activeRoute = typeof stationRouter !== 'undefined' ? stationRouter.activeRoute : null;
    const routeTargetsStation = activeRoute && String(activeRoute.station?.id) === String(station.id);
    const recommendedConnector = routeTargetsStation
      ? station.connectors.find((connector) => String(connector.id) === String(activeRoute.connectorId))
      : stationFinder.getRecommendedConnector(station);
    const targetConnectorId = recommendedConnector?.id ?? null;

    // Schedule parsing
    const sch = (typeof parseSchedule === 'function') ? parseSchedule(station.schedule) : null;
    let scheduleTime = '';
    let scheduleIsOpen = null;
    let scheduleIs24 = false;
    if (sch) {
      scheduleIsOpen = sch.isOpen;
      scheduleIs24 = sch.is24;
      scheduleTime = sch.is24 ? '24/7' : `${sch.open}–${sch.close}`;
    } else if (station.schedule) {
      scheduleTime = station.schedule;
    }

    // Schedule row — shown once, with open/closed indicator
    const CLOCK_SVG = `<svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 3"/></svg>`;
    let scheduleRow = '';
    if (scheduleTime) {
      let openBadge = '';
      if (scheduleIs24) {
        openBadge = `<span class="open-now">${escHtml(i18n.t('open247'))}</span>`;
      } else if (scheduleIsOpen !== null && !station.isOffline && (scheduleIsOpen || station.isClosed)) {
        // Past closing time with cars still charging it is evidently open: no badge.
        openBadge = !scheduleIsOpen
          ? `<span class="open-closed">${escHtml(i18n.t('opensAt'))} ${escHtml(sch.open)}</span>`
          : sch.closesIn <= 60
            ? `<span class="open-soon">${escHtml(i18n.t('closesAt'))} ${escHtml(sch.close)}</span>`
            : `<span class="open-now">${escHtml(i18n.t('openNow'))}</span>`;
      }
      scheduleRow = `
        <div class="popup-schedule-row">
          <span class="popup-schedule-icon">${CLOCK_SVG}</span>
          ${scheduleIs24 ? '' : `<span class="popup-schedule-time">${escHtml(scheduleTime)}</span>`}
          ${openBadge}
        </div>`;
    }

    // Distance chip — only when user location is known; no schedule fallback
    const PIN_SVG = `<svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 10c0 7-9 13-9 13s-9-6-9-13a9 9 0 0 1 18 0z"/><circle cx="12" cy="10" r="3"/></svg>`;
    let distChip = '';
    if (typeof geoLocation !== 'undefined' && geoLocation.userLat != null && geoLocation.userLng != null) {
      const km = GeoLocation.distanceBetween(geoLocation.userLat, geoLocation.userLng, station.lat, station.lng);
      const d = GeoLocation.formatDistance(km);
      distChip = `
        <div class="chip chip--dist">
          <span class="chip-icon">${PIN_SVG}</span>
          <span class="chip-value">${escHtml(d.value)}<span class="unit">${escHtml(i18n.t(d.unit))}</span></span>
        </div>`;
    }

    // Status indicator
    const free = station.freeConnectors;
    const total = station.totalConnectors;
    const dotCls = station.isOffline || station.isClosed ? 'status-off'
      : total > 0 && free === total ? 'status-all-free' : free > 0 ? 'status-partial' : 'status-busy';
    const dotLabel = station.isOffline ? escHtml(i18n.t('stationOffline'))
      : station.isClosed ? escHtml(i18n.t('stationClosed'))
      : total > 0 && free === total
      ? escHtml(i18n.t('freeNow'))
      : free > 0
        ? `${free}/${total} · ${escHtml(i18n.t('available'))}`
        : escHtml(i18n.t('busy'));

    // Address only if different from station name
    const showAddress = station.address && station.address.trim() !== station.name.trim();

    // Connector rows.
    // Each row answers one question in order: which plug, what state, and —
    // when it is busy — when it frees up. The meter shows the real charge
    // level, so its width always matches the number printed beside it.
    const connRows = station.connectors.map((c) => {
      if (c.isAvailable) {
        const isTarget = targetConnectorId != null && String(c.id) === String(targetConnectorId);
        return `
          <div class="conn conn--free ${isTarget ? 'conn--target' : ''}">
            <span class="conn-id" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 3v5m8-5v5M6 8h12v3a6 6 0 0 1-6 6 6 6 0 0 1-6-6V8Zm6 9v4"/></svg></span>
            <span class="conn-number">${escHtml(i18n.t('connectorLabel'))} ${escHtml(c.id)}${isTarget ? `<small class="conn-target-label">${escHtml(i18n.t(routeTargetsStation ? 'routeTarget' : 'recommendedConnector'))}</small>` : ''}</span>
            <span class="conn-state">
              <svg class="conn-state-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="m8 12 2.5 2.5L16 9"/></svg>
              ${escHtml(i18n.t('available'))}
            </span>
          </div>`;
      }

      const isTarget = targetConnectorId != null && String(c.id) === String(targetConnectorId);
      const level = Math.max(0, Math.min(100, Math.round(c.chargeLevel || 0)));
      if (c.isCharging || c.isStarting || level > 0) {
        const tone = level >= 80 ? 'tone-high' : level >= 40 ? 'tone-mid' : 'tone-low';
        return `
          <div class="conn conn--charging ${isTarget ? 'conn--target' : ''}">
            <span class="conn-id" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 3v5m8-5v5M6 8h12v3a6 6 0 0 1-6 6 6 6 0 0 1-6-6V8Zm6 9v4"/></svg></span>
            <span class="conn-number">${escHtml(i18n.t('connectorLabel'))} ${escHtml(c.id)}${isTarget ? `<small class="conn-target-label">${escHtml(i18n.t('routeTarget'))}</small>` : ''}</span>
            <div class="conn-body">
              <div class="conn-line">
                <span class="conn-state conn-state--charging"><svg class="conn-state-icon" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M13 2 4 13h6l-1 9 11-13h-7z"/></svg>${escHtml(i18n.t(c.isStarting ? 'startCharging' : 'charging'))}</span>
              </div>
              ${level ? `<div class="conn-gauge">
                <div class="conn-meter" role="progressbar" aria-valuenow="${level}" aria-valuemin="0" aria-valuemax="100" aria-label="${escHtml(i18n.t('chargeLabel'))}">
                  <span class="conn-meter-fill ${tone}" style="width:${level}%"></span>
                </div>
                <span class="conn-pct ${tone}">${level}<i>%</i></span>
              </div>` : '' /* the feed does not always know the level; that is not 0 % */}
              ${typeof powerMeter !== 'undefined' ? powerMeter.plugHtml(station, c) : ''}
            </div>
          </div>`;
      }

      return `
        <div class="conn conn--busy ${isTarget ? 'conn--target' : ''}">
          <span class="conn-id" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 3v5m8-5v5M6 8h12v3a6 6 0 0 1-6 6 6 6 0 0 1-6-6V8Zm6 9v4"/></svg></span>
          <span class="conn-number">${escHtml(i18n.t('connectorLabel'))} ${escHtml(c.id)}${isTarget ? `<small class="conn-target-label">${escHtml(i18n.t('routeTarget'))}</small>` : ''}</span>
          <span class="conn-state conn-state--busy"><svg class="conn-state-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M8 12h8"/></svg>${escHtml(i18n.t('occupied'))}</span>
        </div>`;
    }).join('');
    const connSectionHead = station.connectors.length
      ? `<div class="conn-section-head"><span>${escHtml(i18n.t('connectors'))}</span></div>`
      : '';

    const directionsUrl = `https://www.google.com/maps/dir/?api=1&destination=${station.lat},${station.lng}`;

    // Say what is known — it is missing from the operator's list — and when it
    // was last there. The feed never gives a reason, so neither does the card.
    const offlineNote = station.isOffline
      ? `<p class="popup-offline">${escHtml(i18n.t('offlineNote'))} <strong>${escHtml(i18n.t('lastSeenAt'))} ${escHtml(this._when(station.lastSeen))}</strong></p>`
      : '';

    return `
      <div class="popup-content">
        <div class="popup-head">
          <div class="popup-status-row">
            <span class="popup-dot ${dotCls}" aria-hidden="true"></span>
            <span class="popup-dot-label">${dotLabel}</span>
          </div>
          <h3 class="popup-title">${escHtml(station.name)}</h3>
          ${showAddress ? `<p class="popup-address">${escHtml(station.address)}</p>` : ''}
        </div>

        <div class="popup-divider"></div>

        <div class="chip-row">
          <div class="chip chip--tariff">
            <span class="chip-icon" aria-hidden="true"><svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M9.5 8.5h3a2 2 0 0 1 0 4h-3v4"/><path d="M9.5 12.5h3.5"/></svg></span>
            <span class="chip-value">${escHtml(station.tariff)}<span class="unit"> ${escHtml(i18n.t('somoniPerKwh'))}</span></span>
          </div>
          ${distChip}
        </div>

        ${offlineNote}
        ${typeof powerMeter !== 'undefined' ? powerMeter.stationHtml(station) : ''}
        ${scheduleRow}
        ${typeof stationAnalytics !== 'undefined' ? stationAnalytics.stationHistoryHtml(station.id) : ''}
        ${connSectionHead}
        <div class="conn-list">${connRows}</div>

        ${station.isOffline ? `
        <div class="popup-actions popup-actions--single">
          <a href="${directionsUrl}" target="_blank" rel="noopener" class="btn btn-ghost">${escHtml(i18n.t('openGoogleMaps'))}</a>
        </div>
      </div>` : `
        <div class="popup-actions">
          <button class="btn btn-primary" data-action="route" data-station-id="${escHtml(station.id)}" data-connector-id="${escHtml(targetConnectorId ?? '')}" aria-label="${escHtml(i18n.t('routeToConnector'))} #${escHtml(targetConnectorId ?? '')}" ${targetConnectorId == null ? 'disabled' : ''}>
            <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="3 12 5 10 9 14 15 8 19 12"/><path d="M3 18h18"/></svg>
            ${escHtml(i18n.t('routeLabel'))}
            <span class="btn-arrow" aria-hidden="true">→</span>
          </button>
          <a href="${directionsUrl}" target="_blank" rel="noopener" class="btn btn-ghost btn-icon-only" title="${escHtml(i18n.t('openGoogleMaps'))}">
            <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/><polyline points="15 3 21 3 21 9"/><line x1="10" y1="14" x2="21" y2="3"/></svg>
          </a>
        </div>
      </div>`}
    `;
  }

}

const stationMap = new StationMap();
