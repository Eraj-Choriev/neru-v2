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
          (b.station.capacityKw || 0) - (a.station.capacityKw || 0) ||
          this._connectorCollator.compare(String(a.station.name), String(b.station.name)))[0];
        const distance = GeoLocation.distanceBetween(userLat, userLng, station.lat, station.lng);
        return {
          ...station,
          distance,
          distanceFormatted: GeoLocation.formatDistance(distance),
          availableConnectors: available,
          recommendedConnector: this.getRecommendedConnector(station),
          statusTag: station.isClosed ? 'closed' : 'freeNow',
          siteUnits: site.units,
          siteFree: site.free,
          siteTotal: site.total,
        };
      })
      .sort((a, b) => Boolean(a.isClosed) - Boolean(b.isClosed) ||
        a.distance - b.distance ||
        b.siteFree - a.siteFree ||
        (b.capacityKw || 0) - (a.capacityKw || 0))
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

const stationFinder = new StationFinder();
