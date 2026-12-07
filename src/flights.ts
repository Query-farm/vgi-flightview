/**
 * `direct_flights(origin, destination, departure_date := NULL)`
 * `connecting_flights(origin, destination, departure_date := NULL)`
 *
 * The service root comes from the catalog's `base_url` ATTACH option.
 *
 * Scheduled flights between two airports on one day, from FlightView's
 * RouteMapper. Connecting itineraries come back one row per leg.
 */

import {
  batchFromColumns,
  dateDay,
  defineRowTransformFunction,
  int32,
  list,
  schema,
  timestampMicros,
  utf8,
  type VgiField,
} from "@query-farm/vgi";
import {
  connectionsBody,
  directsBody,
  type FlightLeg,
  normalizeAirport,
  parseConnections,
  parseDirects,
  postJson,
  resolveBaseUrl,
  resolveDate,
} from "./flightview_api.ts";
import { column, objectTags } from "./meta.ts";
import { INPUT_ROWS_PER_CALL, perInputRow } from "./row_transform.ts";

const LEG_COLUMNS = [
  { name: "airline", type: "VARCHAR", description: "Marketing airline name, e.g. 'Delta Air Lines'." },
  { name: "flight_number", type: "VARCHAR", description: "Flight number without the airline code, e.g. '5697'." },
  {
    name: "operated_by",
    type: "VARCHAR",
    description: "Operating carrier when different, e.g. 'REPUBLIC AIRWAYS DELTA CONNECTION'.",
  },
  { name: "origin", type: "VARCHAR", description: "IATA code of the airport this flight departs." },
  { name: "origin_terminal", type: "VARCHAR", description: "Departure terminal, e.g. 'Terminal C'; often NULL." },
  { name: "destination", type: "VARCHAR", description: "IATA code of the airport this flight arrives at." },
  { name: "destination_terminal", type: "VARCHAR", description: "Arrival terminal, e.g. 'Terminal A'; often NULL." },
  {
    name: "departure_local",
    type: "TIMESTAMP",
    description: "Scheduled departure, local time at the origin (no time zone).",
  },
  {
    name: "arrival_local",
    type: "TIMESTAMP",
    description: "Scheduled arrival, local time at the destination (no time zone).",
  },
  { name: "duration_minutes", type: "INTEGER", description: "Scheduled block time of this flight in minutes." },
  { name: "aircraft_code", type: "VARCHAR", description: "IATA aircraft type code, e.g. 'E75'." },
  { name: "aircraft_name", type: "VARCHAR", description: "Aircraft type name, e.g. 'Embraer 175'." },
  {
    name: "operating_days",
    type: "VARCHAR[]",
    description: "Weekdays the schedule operates, e.g. ['Mon','Wed','Fri'].",
  },
  { name: "effective_from", type: "DATE", description: "First date of this schedule period." },
  { name: "effective_to", type: "DATE", description: "Last date of this schedule period." },
  { name: "distance_miles", type: "INTEGER", description: "Flight distance in statute miles." },
  {
    name: "economy_classes",
    type: "VARCHAR",
    description: "Economy booking class codes offered, e.g. 'WSYBMHQKLUTXVE'.",
  },
  { name: "business_classes", type: "VARCHAR", description: "Business booking class codes offered, e.g. 'JCDIZ'." },
] as const;

const ITINERARY_COLUMNS = [
  {
    name: "itinerary",
    type: "INTEGER",
    description: "Itinerary number, 1-based in FlightView's order; legs of one trip share it.",
  },
  { name: "leg", type: "INTEGER", description: "Leg number within the itinerary, starting at 1." },
  { name: "route", type: "VARCHAR", description: "Airports of the whole itinerary, e.g. 'RIC-LGA-BOS'." },
  {
    name: "itinerary_minutes",
    type: "INTEGER",
    description: "Total trip time of the itinerary in minutes, including layovers.",
  },
] as const;

function legFields(): VgiField[] {
  const d = Object.fromEntries(LEG_COLUMNS.map((c) => [c.name, c.description])) as Record<string, string>;
  return [
    column("airline", utf8(), d.airline as string),
    column("flight_number", utf8(), d.flight_number as string),
    column("operated_by", utf8(), d.operated_by as string),
    column("origin", utf8(), d.origin as string),
    column("origin_terminal", utf8(), d.origin_terminal as string),
    column("destination", utf8(), d.destination as string),
    column("destination_terminal", utf8(), d.destination_terminal as string),
    column("departure_local", timestampMicros(), d.departure_local as string),
    column("arrival_local", timestampMicros(), d.arrival_local as string),
    column("duration_minutes", int32, d.duration_minutes as string),
    column("aircraft_code", utf8(), d.aircraft_code as string),
    column("aircraft_name", utf8(), d.aircraft_name as string),
    column("operating_days", list(utf8()), d.operating_days as string),
    column("effective_from", dateDay(), d.effective_from as string),
    column("effective_to", dateDay(), d.effective_to as string),
    column("distance_miles", int32, d.distance_miles as string),
    column("economy_classes", utf8(), d.economy_classes as string),
    column("business_classes", utf8(), d.business_classes as string),
  ];
}

export const DIRECT_SCHEMA = schema(legFields());
export const CONNECTING_SCHEMA = schema([
  column("itinerary", int32, ITINERARY_COLUMNS[0].description, false),
  column("leg", int32, ITINERARY_COLUMNS[1].description, false),
  column("route", utf8(), ITINERARY_COLUMNS[2].description),
  column("itinerary_minutes", int32, ITINERARY_COLUMNS[3].description),
  ...legFields(),
]);

function legColumns(rows: FlightLeg[]): Record<string, unknown[]> {
  const cols: Record<string, unknown[]> = {};
  for (const c of LEG_COLUMNS) cols[c.name] = rows.map((r) => r[c.name as keyof FlightLeg] ?? null);
  // TIMESTAMP columns are microseconds; FlightView gives milliseconds.
  for (const name of ["departure_local", "arrival_local"]) {
    cols[name] = (cols[name] ?? []).map((v) => (typeof v === "number" ? BigInt(v) * 1000n : null));
  }
  return cols;
}

/** Bind-time options; origin and destination are per-row input columns, read from the batch. */
interface FlightOptions {
  departure_date: unknown;
}

const FLIGHT_INPUT = { origin: utf8(), destination: utf8() };
const FLIGHT_OPTIONS = { departure_date: dateDay() };
const FLIGHT_ARG_DEFAULTS = { departure_date: null };
const FLIGHT_ARG_DOCS = {
  origin:
    "IATA code of the departure airport, e.g. 'RIC', or a column of codes. Case-insensitive; NULL rows are skipped.",
  destination:
    "IATA code of the arrival airport, e.g. 'BOS', or a column of codes. Case-insensitive; NULL rows are skipped.",
  departure_date: "Day of travel, in the origin's local calendar. NULL (the default) means tomorrow.",
};

export const directFlights = defineRowTransformFunction<FlightOptions>({
  name: "direct_flights",
  description: "Scheduled nonstop flights between two airports on a given day",
  args: FLIGHT_INPUT,
  namedArgs: FLIGHT_OPTIONS,
  argDefaults: FLIGHT_ARG_DEFAULTS,
  argDocs: FLIGHT_ARG_DOCS,
  onBind: () => ({ outputSchema: DIRECT_SCHEMA }),
  inputRowsPerCall: INPUT_ROWS_PER_CALL,
  process: async (params, batch, out) => {
    const date = resolveDate(params.args.departure_date);
    const baseUrl = resolveBaseUrl(params.initCall.bind_call.attach_opaque_data);
    const { rows, metadata } = await perInputRow(batch, ["origin", "destination"], async ([o, d]) => {
      const origin = normalizeAirport(o as string, "origin");
      const destination = normalizeAirport(d as string, "destination");
      const body = await postJson(baseUrl, "Directs.ashx", directsBody(origin, destination, date));
      return parseDirects(body, origin, destination);
    });
    out.emit(batchFromColumns(legColumns(rows), params.outputSchema), metadata);
  },
  tags: {
    ...objectTags({
      title: "Nonstop Flights Between Two Airports",
      category: "schedules",
      keywords:
        "flight schedule, nonstop flights, direct flights, timetable, departures, flight numbers, aircraft type, airline, flightview, oag",
      docLlm:
        "Return one row per scheduled nonstop flight from `origin` to `destination` (3-letter IATA " +
        "codes) operating on `departure_date` (named `DATE` argument, default NULL = tomorrow). " +
        "Columns: airline, flight_number, operated_by, origin, origin_terminal, destination, " +
        "destination_terminal, departure_local and arrival_local (`TIMESTAMP` in each airport's local " +
        "time, no zone), duration_minutes, aircraft_code, aircraft_name, operating_days (`VARCHAR[]` " +
        "such as ['Mon','Tue']), effective_from/effective_to (the schedule period), distance_miles, " +
        "economy_classes and business_classes (booking class letters). This is published schedule " +
        "data from FlightView/OAG: no prices, seat availability or live status. origin and destination " +
        "may be literals or columns: in a LATERAL join over nonstop_destinations it returns flights for " +
        "every route, calling FlightView once per distinct (origin, destination) pair.",
      docMd:
        "## direct_flights(origin, destination, departure_date := NULL)\n\n" +
        "Scheduled nonstop flights between two airports on one day, with airline, flight number, " +
        "local times, aircraft, operating days and schedule period.\n\n" +
        "Times are local to each airport. Schedule data only: no fares or live status.",
    }),
    "vgi.result_columns_schema": JSON.stringify(LEG_COLUMNS),
  },
  examples: [
    {
      sql:
        "SELECT airline, flight_number, departure_local, arrival_local, aircraft_name " +
        "FROM flightview.main.direct_flights('RIC', 'BOS', departure_date := DATE '2026-12-08') ORDER BY departure_local",
      description: "Richmond to Boston nonstops on a given day, earliest first",
    },
    {
      sql:
        "SELECT d.destination, count(f.flight_number) AS flights " +
        "FROM flightview.main.nonstop_destinations('RIC') d, " +
        "LATERAL flightview.main.direct_flights(d.origin, d.destination) f " +
        "GROUP BY d.destination ORDER BY flights DESC LIMIT 5",
      description: "The five busiest nonstop routes from Richmond tomorrow",
    },
  ],
});

export const connectingFlights = defineRowTransformFunction<FlightOptions>({
  name: "connecting_flights",
  description: "Scheduled connecting itineraries between two airports on a given day, one row per leg",
  args: FLIGHT_INPUT,
  namedArgs: FLIGHT_OPTIONS,
  argDefaults: FLIGHT_ARG_DEFAULTS,
  argDocs: FLIGHT_ARG_DOCS,
  onBind: () => ({ outputSchema: CONNECTING_SCHEMA }),
  inputRowsPerCall: INPUT_ROWS_PER_CALL,
  process: async (params, batch, out) => {
    const date = resolveDate(params.args.departure_date);
    const baseUrl = resolveBaseUrl(params.initCall.bind_call.attach_opaque_data);
    const { rows, metadata } = await perInputRow(batch, ["origin", "destination"], async ([o, d]) => {
      const origin = normalizeAirport(o as string, "origin");
      const destination = normalizeAirport(d as string, "destination");
      const body = await postJson(baseUrl, "Connections.ashx", connectionsBody(origin, destination, date));
      return parseConnections(body, origin, destination);
    });
    out.emit(
      batchFromColumns(
        {
          itinerary: rows.map((r) => r.itinerary),
          leg: rows.map((r) => r.leg),
          route: rows.map((r) => r.route),
          itinerary_minutes: rows.map((r) => r.itinerary_minutes),
          ...legColumns(rows),
        },
        params.outputSchema,
      ),
      metadata,
    );
  },
  tags: {
    ...objectTags({
      title: "Connecting Itineraries Between Two Airports",
      category: "schedules",
      keywords:
        "connecting flights, connections, layover, one stop, itineraries, multi-leg, flight schedule, flightview, oag",
      docLlm:
        "Return scheduled connecting itineraries from `origin` to `destination` (3-letter IATA codes) " +
        "on `departure_date` (named `DATE` argument, default NULL = tomorrow), one row per flight leg. " +
        "`itinerary` groups the legs of one trip and `leg` orders them (1, 2, ...); `route` is the " +
        "whole path such as 'RIC-LGA-BOS' and `itinerary_minutes` the total trip time including " +
        "layovers. The remaining columns are the same per-flight columns as direct_flights (airline, " +
        "flight_number, origin, destination, local departure/arrival `TIMESTAMP`s, aircraft, " +
        "operating_days, ...). To get one row per trip, filter `leg = 1` or GROUP BY itinerary. " +
        "Schedule data from FlightView/OAG: no prices or live status.",
      docMd:
        "## connecting_flights(origin, destination, departure_date := NULL)\n\n" +
        "Connecting itineraries for one day, one row per leg. Legs of one trip share `itinerary`; " +
        "`route` shows the full path and `itinerary_minutes` the total trip time.",
    }),
    "vgi.result_columns_schema": JSON.stringify([...ITINERARY_COLUMNS, ...LEG_COLUMNS]),
  },
  examples: [
    {
      sql:
        "SELECT route, min(itinerary_minutes) AS fastest_minutes, count(DISTINCT itinerary) AS options " +
        "FROM flightview.main.connecting_flights('RIC', 'BOS', departure_date := DATE '2026-12-08') " +
        "GROUP BY route ORDER BY fastest_minutes",
      description: "Connection points from Richmond to Boston, fastest first",
    },
    {
      sql:
        "SELECT itinerary, leg, airline, flight_number, origin, destination, departure_local " +
        "FROM flightview.main.connecting_flights('RIC', 'BOS') WHERE itinerary <= 3 ORDER BY itinerary, leg",
      description: "The legs of the first three connecting itineraries tomorrow",
    },
  ],
});
