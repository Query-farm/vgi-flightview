/**
 * `nonstop_destinations(origin, departure_date := NULL, days := 7)`
 *
 * The service root comes from the catalog's `base_url` ATTACH option.
 *
 * The airports with scheduled nonstop service from `origin` during
 * [departure_date, departure_date + days], from FlightView's RouteMapper.
 */

import { batchFromColumns, dateDay, defineRowTransformFunction, float64, int64, schema, utf8 } from "@query-farm/vgi";
import {
  destinationsBody,
  normalizeAirport,
  parseDestinations,
  postJson,
  resolveBaseUrl,
  resolveDate,
} from "./flightview_api.ts";
import { column, objectTags } from "./meta.ts";
import { INPUT_ROWS_PER_CALL, perInputRow } from "./row_transform.ts";

export const DESTINATIONS_COLUMNS = [
  { name: "origin", type: "VARCHAR", description: "IATA code of the origin airport, as requested." },
  { name: "destination", type: "VARCHAR", description: "IATA code of an airport served nonstop from the origin." },
  { name: "city", type: "VARCHAR", description: "City the destination airport serves, e.g. 'Boston'." },
  {
    name: "airport_name",
    type: "VARCHAR",
    description: "Destination airport name, e.g. 'Boston Edward L Logan Intl Apt'.",
  },
  {
    name: "state",
    type: "VARCHAR",
    description: "State or province code of the destination, e.g. 'MA'; NULL outside the US/Canada.",
  },
  { name: "country", type: "VARCHAR", description: "ISO 3166 two-letter country code of the destination, e.g. 'US'." },
  { name: "latitude", type: "DOUBLE", description: "Destination airport latitude in degrees." },
  { name: "longitude", type: "DOUBLE", description: "Destination airport longitude in degrees." },
] as const;

export const DESTINATIONS_SCHEMA = schema([
  column("origin", utf8(), DESTINATIONS_COLUMNS[0].description, false),
  column("destination", utf8(), DESTINATIONS_COLUMNS[1].description, false),
  column("city", utf8(), DESTINATIONS_COLUMNS[2].description),
  column("airport_name", utf8(), DESTINATIONS_COLUMNS[3].description),
  column("state", utf8(), DESTINATIONS_COLUMNS[4].description),
  column("country", utf8(), DESTINATIONS_COLUMNS[5].description),
  column("latitude", float64(), DESTINATIONS_COLUMNS[6].description),
  column("longitude", float64(), DESTINATIONS_COLUMNS[7].description),
]);

/** Bind-time options; origin is a per-row input column, read from the batch. */
interface DestinationOptions {
  departure_date: unknown;
  days: bigint;
}

export const nonstopDestinations = defineRowTransformFunction<DestinationOptions>({
  name: "nonstop_destinations",
  description: "Airports with scheduled nonstop flights from an origin airport over a date range",
  args: { origin: utf8() },
  namedArgs: { departure_date: dateDay(), days: int64() },
  argDefaults: { departure_date: null, days: 7 },
  argDocs: {
    origin:
      "IATA code of the origin airport, e.g. 'RIC' or 'MCO', or a column of codes. Case-insensitive; NULL rows are skipped.",
    departure_date: "First day of the window. NULL (the default) means tomorrow.",
    days: "Length of the window in days, 1 to 31. A route counts if it operates on any day in it.",
  },
  argConstraints: {
    days: { ge: 1, le: 31 },
  },

  onBind: () => ({ outputSchema: DESTINATIONS_SCHEMA }),

  inputRowsPerCall: INPUT_ROWS_PER_CALL,

  process: async (params, batch, out) => {
    const date = resolveDate(params.args.departure_date);
    const days = Number(params.args.days);
    const baseUrl = resolveBaseUrl(params.initCall.bind_call.attach_opaque_data);
    const { rows, metadata } = await perInputRow(batch, ["origin"], async ([o]) => {
      const origin = normalizeAirport(o as string, "origin");
      const body = await postJson(baseUrl, "DirectMarkersAirport.ashx", destinationsBody(origin, date, days));
      return parseDestinations(body, origin);
    });
    out.emit(
      batchFromColumns(
        {
          origin: rows.map((r) => r.origin),
          destination: rows.map((r) => r.destination),
          city: rows.map((r) => r.city),
          airport_name: rows.map((r) => r.airport_name),
          state: rows.map((r) => r.state),
          country: rows.map((r) => r.country),
          latitude: rows.map((r) => r.latitude),
          longitude: rows.map((r) => r.longitude),
        },
        params.outputSchema,
      ),
      metadata,
    );
  },
  tags: {
    ...objectTags({
      title: "Nonstop Destinations From an Airport",
      category: "routes",
      keywords:
        "nonstop destinations, route map, where can I fly, direct routes, airport routes, served airports, iata, flightview, oag",
      docLlm:
        "Return one row per airport that has scheduled nonstop service from `origin` (a 3-letter " +
        "IATA code) at any time in the window starting `departure_date` (named `DATE` argument, " +
        "default NULL = tomorrow) and lasting `days` days (named, default 7, max 31). Columns: " +
        "origin, destination (IATA), city, airport_name, state, country (ISO-2), latitude, " +
        "longitude. Use it to answer 'where can I fly nonstop from X' or to count routes by country. " +
        "`origin` may be a literal or a column (FlightView is called once per distinct origin), so it " +
        "can drive a LATERAL join into direct_flights. Data comes live from " +
        "FlightView's RouteMapper (OAG schedules), so results change with the schedule; seasonal " +
        "routes appear only in windows where they operate. If FlightView answers for a different " +
        "airport than the one requested, the function raises an error rather than returning " +
        "another airport's routes.",
      docMd:
        "## nonstop_destinations(origin, departure_date := NULL, days := 7)\n\n" +
        "Airports served nonstop from `origin` during a date window, from FlightView's " +
        "RouteMapper (OAG schedule data).\n\n" +
        "- `departure_date` defaults to tomorrow; `days` is the window length (1–31).\n" +
        "- Seasonal routes appear only when they operate in the window.\n" +
        "- If FlightView answers for a different airport than requested, the function raises an error.",
    }),
    "vgi.result_columns_schema": JSON.stringify(DESTINATIONS_COLUMNS),
  },
  examples: [
    {
      sql:
        "SELECT country, count(*) AS destinations FROM flightview.main.nonstop_destinations('MCO') " +
        "GROUP BY country ORDER BY destinations DESC",
      description: "How many nonstop destinations Orlando has in each country over the next week",
    },
    {
      sql:
        "SELECT destination, city FROM flightview.main.nonstop_destinations('RIC', " +
        "departure_date := DATE '2026-12-08', days := 30) WHERE country = 'US' ORDER BY city",
      description: "Richmond's domestic nonstop destinations during a 30-day window",
    },
  ],
});
