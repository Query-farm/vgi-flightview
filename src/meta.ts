/**
 * Discovery metadata: the one file to edit when you rename or extend the worker.
 *
 * DuckDB, coding agents and the `vgi-lint` metadata checker all read these
 * tags. Keep every object documented and `make lint-explain` stays at 100.
 *
 * - Catalog-level tags (title, license, author, links, long description) live in
 *   `CATALOG_TAGS` below.
 * - Every function carries `objectTags(...)`: a title, a category from
 *   `SCHEMA_CATEGORIES`, search keywords, and LLM- and human-facing docs.
 */

import { field, type VgiDataType, type VgiField } from "@query-farm/vgi";

export const CATALOG_NAME = "flightview";
export const VERSION = "0.1.0";

export const SOURCE_URL = "https://github.com/Query-farm/vgi-flightview";

/**
 * Categories group functions in docs and agent tools. Every object's
 * `vgi.category` must name one of these.
 */
export const SCHEMA_CATEGORIES = [
  { name: "routes", title: "Routes", description: "Which airports are served nonstop from an origin." },
  {
    name: "schedules",
    title: "Schedules",
    description: "Scheduled flights and connecting itineraries between airports.",
  },
] as const;

export type Category = (typeof SCHEMA_CATEGORIES)[number]["name"];

/** Turn `"a, b, c"` into the JSON array string `vgi.keywords` requires. */
export function keywordsArray(keywords: string): string {
  return JSON.stringify(
    keywords
      .split(",")
      .map((k) => k.trim())
      .filter(Boolean),
  );
}

/** Build the standard per-object discovery tags. */
export function objectTags(opts: {
  title: string;
  category: Category;
  keywords: string;
  docLlm: string;
  docMd: string;
}): Record<string, string> {
  return {
    "vgi.title": opts.title,
    "vgi.category": opts.category,
    "vgi.keywords": keywordsArray(opts.keywords),
    "vgi.doc_llm": opts.docLlm,
    "vgi.doc_md": opts.docMd,
  };
}

/** Build an Arrow field whose `comment` shows up in DuckDB's `DESCRIBE` and agent tools. */
export function column(name: string, type: VgiDataType, comment: string, nullable = true): VgiField {
  return field(name, type, nullable, new Map([["comment", comment]]));
}

export const CATALOG_DOC_LLM =
  "Airline route and schedule data in SQL, read live from FlightView's RouteMapper services (OAG " +
  "schedule data). `nonstop_destinations(origin, departure_date := NULL, days := 7)` lists the " +
  "airports served nonstop from an origin during a date window. `direct_flights(origin, " +
  "destination, departure_date := NULL)` lists the scheduled nonstop flights between two airports " +
  "on a day: airline, flight number, local departure and arrival times, aircraft, operating days " +
  "and schedule period. `connecting_flights(origin, destination, departure_date := NULL)` lists " +
  "connecting itineraries one row per leg. Airports are 3-letter IATA codes. Results are published " +
  "schedules (no fares, seat availability or live status). If FlightView answers for a different " +
  "airport than requested, the function raises an error instead of returning wrong rows.";

export const CATALOG_DOC_MD =
  "# FlightView routes and schedules\n\n" +
  "**Nonstop destinations, flight schedules and connections as DuckDB table functions.** The " +
  "worker reads the JSON services behind [FlightView](https://www.flightview.com/)'s RouteMapper " +
  "widget, which serves [OAG](https://www.oag.com/) airline schedule data, and returns typed rows: " +
  "IATA codes, local departure and arrival timestamps, aircraft types, operating days and schedule " +
  "periods.\n\n" +
  "Responses are cached for an hour per worker process and requests are paced, so repeated " +
  "queries stay polite. Schedule data only: no fares or live flight status. See the " +
  "[VGI documentation](https://query.farm/vgi/docs/) for how workers attach to DuckDB.";

// The catalog comment is the one-line description directories show: one plain
// paragraph, no Markdown, no function list. The long overview is CATALOG_DOC_MD.
export const CATALOG_COMMENT =
  "Airline routes and flight schedules from FlightView's RouteMapper (OAG data) as DuckDB table " +
  "functions: nonstop destinations from an airport, and nonstop or connecting flights between two airports.";

export const SCHEMA_COMMENT =
  "Table functions for nonstop destinations, scheduled nonstop flights and connecting itineraries.";

export const SCHEMA_DOC_LLM =
  "The `main` schema holds three table functions, all taking 3-letter IATA airport codes. " +
  "`nonstop_destinations(origin, departure_date := NULL, days := 7)` returns one row per airport " +
  "served nonstop from `origin` in the window (destination, city, airport_name, state, country, " +
  "latitude, longitude). `direct_flights(origin, destination, departure_date := NULL)` returns one " +
  "row per scheduled nonstop flight that day. `connecting_flights(origin, destination, " +
  "departure_date := NULL)` returns connecting itineraries one row per leg, grouped by `itinerary` " +
  "and ordered by `leg`. `departure_date` defaults to tomorrow. Times are local `TIMESTAMP`s at each " +
  "airport. Airport arguments may be literals or columns, so nonstop_destinations can drive a LATERAL " +
  "join into direct_flights to cover every route from an airport (one request per distinct pair). " +
  "If FlightView answers for a different origin than requested, the function raises an error.";

export const SCHEMA_DOC_MD =
  "## main\n\n" +
  "Three table functions over FlightView's RouteMapper services. All take 3-letter IATA airport " +
  "codes and an optional travel date that defaults to tomorrow.\n\n" +
  "- **nonstop_destinations**: where you can fly nonstop from an airport during a date window.\n" +
  "- **direct_flights**: the nonstop timetable between two airports on a day.\n" +
  "- **connecting_flights**: connecting itineraries between two airports, one row per leg.\n\n" +
  "Airport arguments accept literals or columns (LATERAL joins). If FlightView answers for a different airport than requested, " +
  "the function raises an error instead of returning another airport's data.";

export const AGENT_TEST_TASKS = [
  {
    name: "nonstop_count",
    prompt:
      "Using the flightview worker, how many airports can you fly to nonstop from Richmond (RIC) " +
      "in the week starting 2026-12-08?",
  },
  {
    name: "first_flight_to_boston",
    prompt:
      "Using the flightview worker, what is the airline and flight number of the earliest nonstop " +
      "flight from RIC to BOS on 2026-12-08?",
  },
  {
    name: "connection_points",
    prompt:
      "Using the flightview worker, through which airports can you connect from RIC to BOS on " +
      "2026-12-08, and what is the fastest total trip time through each?",
  },
];

export const CATALOG_TAGS: Record<string, string> = {
  "vgi.title": "FlightView Routes and Schedules",
  "vgi.subtitle":
    "Nonstop destinations, flight schedules and connections from FlightView's RouteMapper as DuckDB table functions.",
  "vgi.doc_llm": CATALOG_DOC_LLM,
  "vgi.doc_md": CATALOG_DOC_MD,
  "vgi.source_url": SOURCE_URL,
  "vgi.icon_url": "https://query.farm/media-kit/products/vgi/vgi-logo.png",
  "vgi.license": "0BSD",
  "vgi.author": "Query.Farm",
  "vgi.copyright": "Copyright 2026 Query.Farm LLC",
  "vgi.keywords": keywordsArray("vgi, duckdb, flights, airline schedules, routes, airports, iata, flightview, oag"),
  "vgi.support_contact": `${SOURCE_URL}/issues`,
  "vgi.support_policy_url": `${SOURCE_URL}#support`,
  // Public analyst tasks for `vgi-lint simulate`; private graders live in vgi-agent-tests.yaml.
  "vgi.agent_test_tasks": JSON.stringify(AGENT_TEST_TASKS),
};

export const SCHEMA_TAGS: Record<string, string> = {
  "vgi.title": "Flightview Functions",
  domain: "aviation",
  "vgi.keywords": keywordsArray("nonstop destinations, flight schedules, connections, airports, airlines"),
  "vgi.doc_llm": SCHEMA_DOC_LLM,
  "vgi.doc_md": SCHEMA_DOC_MD,
  "vgi.categories": JSON.stringify(SCHEMA_CATEGORIES),
};
