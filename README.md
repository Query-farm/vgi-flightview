<p align="center">
  <a href="https://query.farm">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="https://query.farm/media-kit/logo/wordmark-dark.svg">
      <img src="https://query.farm/media-kit/logo/wordmark-light.svg" alt="Query.Farm" width="300">
    </picture>
  </a>
</p>

<h1 align="center">vgi-flightview</h1>

<p align="center">
  <a href="https://github.com/Query-farm/vgi-flightview/actions/workflows/ci.yml"><img src="https://github.com/Query-farm/vgi-flightview/actions/workflows/ci.yml/badge.svg?branch=main" alt="CI"></a>
  <a href="https://github.com/Query-farm/vgi-flightview/releases/latest"><img src="https://img.shields.io/github/v/release/Query-farm/vgi-flightview?sort=semver&color=45632F" alt="Latest release"></a>
  <a href="https://query.farm/products/orchard/connectors/flightview/"><img src="https://img.shields.io/badge/docs-Orchard-D9A441" alt="Documentation on Orchard"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-0BSD-blue" alt="License: 0BSD"></a>
  <a href="https://query.farm/vgi/"><img src="https://query.farm/media-kit/shields/vgi-worker.svg" alt="vgi worker: query.farm" height="20"></a>
</p>

<p align="center"><b>vgi-flightview</b> · a <a href="https://query.farm/vgi/">VGI</a> worker by <a href="https://query.farm">Query.Farm</a></p>

A TypeScript VGI worker exposing **3 SQL table functions** for airline routes and flight
schedules, read from the services behind [FlightView](https://www.flightview.com/)'s
RouteMapper ([OAG](https://www.oag.com/) schedule data). List the airports served nonstop
from any airport, the nonstop timetable between two airports, and connecting itineraries leg
by leg, with local departure and arrival times, aircraft, operating days and schedule periods.
Airport arguments accept literals or columns, so one query can cover every route from an
airport. No API key is required.

<p align="center">
  <a href="https://query.farm/products/orchard/connectors/flightview/">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="https://query.farm/media-kit/products/orchard/orchard-banner-dark.png">
      <img src="https://query.farm/media-kit/products/orchard/orchard-banner-light.png" alt="Documentation and hosting on Orchard: every function and table with runnable examples; run it yourself or let Query.Farm host it" width="640">
    </picture>
  </a>
</p>

## Quick start

```sql
SET allow_extension_repositories = 'allowed';

CREATE EXTENSION REPOSITORY IF NOT EXISTS query_farm
    WITH PREFIX 'https://duckdb-extensions.query.farm';

INSTALL vgi FROM query_farm;
LOAD vgi FROM query_farm;

ATTACH 'flightview' AS flightview (
  TYPE vgi,
  LOCATION 'github-auto://Query-farm/vgi-flightview'
);

-- Where can you fly nonstop from Amsterdam over the next week, by country?
SELECT country, count(*) AS destinations
FROM flightview.main.nonstop_destinations('AMS')
GROUP BY country
ORDER BY destinations DESC;

-- Tomorrow's flights on every nonstop route from Richmond, busiest first
SELECT d.destination, d.city, count(f.flight_number) AS flights,
  min(f.departure_local) AS first_departure
FROM flightview.main.nonstop_destinations('RIC') d,
     LATERAL flightview.main.direct_flights(d.origin, d.destination) f
GROUP BY ALL
ORDER BY flights DESC;

-- Connection points from Richmond to Boston, fastest first
SELECT route, min(itinerary_minutes) AS fastest_minutes,
  count(DISTINCT itinerary) AS options
FROM flightview.main.connecting_flights('RIC', 'BOS')
GROUP BY route
ORDER BY fastest_minutes;
```

## Documentation

- **[Orchard: vgi-flightview](https://query.farm/products/orchard/connectors/flightview/)**: every function, with examples you can run, and setup for each way to run the worker (release binary, signed Docker image, or your own server).
- [Catalog reference](https://query.farm/products/orchard/connectors/flightview/#catalog): the full list of functions with their arguments and columns.
- [Columns, ATTACH options and behaviour](docs/reference.md): caching, pacing, the wrong-airport guard and known engine limits.
- [What is VGI?](https://query.farm/vgi/): the protocol that connects workers like this one to DuckDB.

<p align="center">
  <a href="https://query.farm/vgi/"><img src="https://query.farm/media-kit/products/vgi/vgi-logo.png" alt="VGI: Vector Gateway Interface" width="160"></a>
</p>

## Development

```sh
make test-unit                 # bun unit tests against a mock FlightView service
make test-sql                  # test/sql/*.test through Haybarn 2.0 (stdio; also TRANSPORT=launch|http)
make check                     # everything CI runs: lint, unit tests, SQL tests, metadata lint
```

Tests never touch the live service: they attach with `base_url` pointing at
`test/mock_api/server.py`, which serves trimmed real responses from `test/mock_api/fixtures/`.

## License

0BSD, see [LICENSE](LICENSE). Written by [Query.Farm](https://query.farm).

Copyright 2026 Query Farm LLC - https://query.farm
