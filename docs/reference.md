# vgi-flightview reference

Column definitions and operating behaviour for the three table functions. For runnable
examples see the [Orchard page](https://query.farm/products/orchard/connectors/flightview/).

## ATTACH options

| Option | Default | Meaning |
|---|---|---|
| `base_url` | `https://tracker.flightview.com/RMServices/ConnectionBuilder` | Root URL of the FlightView RouteMapper services. Set it to use a proxy or a mock. |

```sql
ATTACH 'flightview' AS flightview (TYPE vgi, LOCATION 'github-auto://Query-farm/vgi-flightview', base_url 'http://127.0.0.1:8765');
```

## Columns

**nonstop_destinations**: `origin`, `destination`, `city`, `airport_name`, `state`,
`country` (ISO-2), `latitude`, `longitude`.

**direct_flights**: `airline`, `flight_number`, `operated_by`, `origin`,
`origin_terminal`, `destination`, `destination_terminal`, `departure_local` and
`arrival_local` (`TIMESTAMP`, local time at each airport), `duration_minutes`,
`aircraft_code`, `aircraft_name`, `operating_days` (`VARCHAR[]`, e.g. `[Mon, Wed]`),
`effective_from` / `effective_to` (schedule period), `distance_miles`,
`economy_classes`, `business_classes` (booking class letters).

**connecting_flights**: `itinerary`, `leg`, `route` (e.g. `RIC-LGA-BOS`),
`itinerary_minutes`, then the same per-flight columns as `direct_flights`.

## Behaviour

- **Schedule data only.** No fares, seat availability or live flight status.
- **Wrong-airport guard.** If FlightView answers for a different airport than requested,
  the function raises an error instead of returning that airport's rows.
- **Caching and pacing.** Responses are cached for an hour per worker process, requests
  from one process are at least 250 ms apart, and 429/5xx responses are retried with
  backoff (honouring `Retry-After`). DuckDB may run several worker processes in parallel,
  each pacing its own requests.
- **Stock DuckDB 2.0.0 and LATERAL.** With the `query_farm` VGI extension `ebf28ead27`,
  a LATERAL call that also passes a named option (`departure_date :=`, `days :=`) fails to
  bind ("No function matches..."). LATERAL without named options works, as does everything
  on Haybarn. Until the extension is fixed, omit named options in LATERAL calls; the date
  then defaults to tomorrow.
- **Literals or columns.** Airport arguments can be typed values or columns from another
  table, so `LATERAL` joins work. Each distinct input row costs one FlightView request
  (flights for all 37 Richmond routes took about 2 seconds in testing); repeats within an
  hour come from the cache.
- **Undocumented upstream.** The RouteMapper services are not a published API, so their
  shape or availability can change without notice.
