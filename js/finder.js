// ============================================
// NŪR — Nearby available connector recommendations
// ============================================

class StationFinder {
  constructor() {
    this.results = [];
    this._connectorCollator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
  }

  getAvailableConnectors(station) {
    return (Array.isArray(station?.connectors) ? station.connectors : [])
      .filter((connector) => connector?.isAvailable === true &&
        connector.id != null && String(connector.id).trim() !== '')
      .sort((a, b) => this._connectorCollator.compare(String(a.id), String(b.id)));
  }

  getRecommendedConnector(station) {
    const activeRoute = typeof stationRouter !== 'undefined' ? stationRouter.activeRoute : null;
    if (activeRoute && String(activeRoute.station?.id) === String(station?.id)) {
      const current = this.getAvailableConnectors(station)
        .find((connector) => String(connector.id) === String(activeRoute.connectorId));
      if (current) return current;
    }
    return this.getAvailableConnectors(station)[0] || null;
  }

  /** Power a car would get at a plug here; the nameplate only if nothing better is known. */
  _power(station) {
    const expected = typeof powerMeter !== 'undefined' ? powerMeter.expected(station)?.kw : null;
    return expected ?? station.capacityKw ?? 0;
  }

  /**
   * Extra minutes a weak station costs against the network's usual plug (60 kW
   * until that is measured), for the same 30 kWh. Added to the drive, so a slow unit next door gives way to a
   * normal one a few minutes further. Capped: the button says "nearest", and
   * the power is an estimate.
   */
  slowMinutes(station) {
    const kw = this._power(station);
    const usual = (typeof powerMeter !== 'undefined' && powerMeter.network()?.kw) || 60;
    return kw > 0 ? Math.min(StationFinder.SLOW_CAP_MIN, Math.max(0, (30 / kw - 30 / usual) * 60)) : 0;
  }

  /**
   * One recommendation per site, nearest first. A site is a row of separate
   * units sharing a forecourt ("Амфитеатр №1…№8"), and a list of five units
   * from the same row is one answer printed five times. The unit named is the
   * one the active route already leads to, else the one with most free plugs.
   *
   * Only connectors whose live status is exactly Available count. Sites that
   * are closed by their schedule go last: at night the feed still calls their
   * plugs available, but nobody can charge there.
   */
  findNearestStations(stations, userLat, userLng, limit = 10) {
    if (!Array.isArray(stations) || !Number.isFinite(userLat) || !Number.isFinite(userLng)) {
      this.results = [];
      return this.results;
    }

    const activeRoute = typeof stationRouter !== 'undefined' ? stationRouter.activeRoute : null;
    const routedId = activeRoute ? String(activeRoute.station?.id) : null;
    const sites = new Map();
    for (const station of stations) {
      if (!Number.isFinite(station.lat) || !Number.isFinite(station.lng)) continue;
      const key = station.siteKey ?? `#${station.id}`;
      const site = sites.get(key) || { units: 0, free: 0, total: 0, options: [] };
      sites.set(key, site);
      const available = this.getAvailableConnectors(station);
      site.units++;
      site.free += available.length;
      site.total += station.totalConnectors ?? station.connectors?.length ?? 0;
      if (available.length) site.options.push({ station, available });
    }

    this.results = [...sites.values()]
      .filter((site) => site.options.length)
      .map((site) => {
        const { station, available } = site.options.sort((a, b) =>
          (String(b.station.id) === routedId) - (String(a.station.id) === routedId) ||
          b.available.length - a.available.length ||
          this._power(b.station) - this._power(a.station) ||
          this._connectorCollator.compare(String(a.station.name), String(b.station.name)))[0];
        const distance = GeoLocation.distanceBetween(userLat, userLng, station.lat, station.lng);
        return {
          ...station,
          distance,
          distanceFormatted: GeoLocation.formatDistance(distance),
          availableConnectors: available,
          recommendedConnector: this.getRecommendedConnector(station),
          statusTag: station.isClosed ? 'closed' : 'freeNow',
          slowMinutes: this.slowMinutes(station),
          siteUnits: site.units,
          siteFree: site.free,
          siteTotal: site.total,
        };
      })
      .sort((a, b) => Boolean(a.isClosed) - Boolean(b.isClosed) ||
        (a.distance + a.slowMinutes * StationFinder.KM_PER_MIN) - (b.distance + b.slowMinutes * StationFinder.KM_PER_MIN) ||
        b.siteFree - a.siteFree)
      .slice(0, limit);

    return this.results;
  }

  /**
   * Compatibility name for callers that want the best available chargers.
   * Connector availability now takes precedence over inferred charge-level
   * estimates, which are not a reliable promise that a plug will free soon.
   */
  findBestStations(stations, userLat, userLng, limit = 5) {
    return this.findNearestStations(stations, userLat, userLng, limit);
  }

  setResults(results) {
    this.results = Array.isArray(results) ? results : [];
    return this.results;
  }

  getResults() {
    return this.results;
  }

  getBestStation() {
    return this.results.length > 0 ? this.results[0] : null;
  }
}

StationFinder.SLOW_CAP_MIN = 10;
StationFinder.KM_PER_MIN = 0.35; // straight-line km a car covers in a city minute

const stationFinder = new StationFinder();
