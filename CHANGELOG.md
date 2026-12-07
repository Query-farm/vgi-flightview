# Changelog

## 0.1.0 (2026-12-07)

Initial release.

- `nonstop_destinations(origin, departure_date := NULL, days := 7)`: airports served nonstop from an origin during a date window.
- `direct_flights(origin, destination, departure_date := NULL)`: scheduled nonstop flights between two airports on a day, with local times, aircraft, operating days and schedule period.
- `connecting_flights(origin, destination, departure_date := NULL)`: connecting itineraries, one row per leg.
- Airport arguments accept literals or columns (row-transform functions), so LATERAL joins work.
- `base_url` ATTACH option for a proxy or mock; defaults to the public FlightView endpoint.
- Wrong-airport guard, per-process response cache, request pacing and retries with backoff.

Targets: @query-farm/vgi 0.52 · VGI protocol 3.4 · Haybarn 2.0.1rc3 · vgi-lint-check 2.x (unpinned)
