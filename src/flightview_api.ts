/**
 * Client for the FlightView RouteMapper JSON services (operated by OAG).
 *
 * Three POST endpoints under `<base>/`:
 *
 * - `DirectMarkersAirport.ashx`: the airports reachable nonstop from an origin
 *   over a date range (the markers the RouteMapper draws).
 * - `Directs.ashx`: scheduled nonstop/direct flights between two airports on a day.
 * - `Connections.ashx`: connecting itineraries between two airports on a day.
 *
 * Everything here is plain functions so it can be unit-tested without a worker:
 * request bodies, HTTP with retries, a small response cache, request pacing and
 * the parsers that turn FlightView's JSON into rows.
 */

import { attachOption } from "@query-farm/vgi";
import { log } from "./log.ts";
import { VERSION } from "./meta.ts";

export const DEFAULT_BASE_URL = "https://tracker.flightview.com/RMServices/ConnectionBuilder";
export const TIMEOUT_MS = 30_000;
export const MAX_ATTEMPTS = 4;
/** Base retry delay; attempt n waits BACKOFF_MS * 2^n unless Retry-After says otherwise. */
export const BACKOFF_MS = 250;
/** Responses are cached per process: schedules change weekly, not by the minute. */
export const CACHE_TTL_MS = 60 * 60 * 1000;
export const CACHE_MAX_ENTRIES = 512;
/** Minimum gap between two requests from one worker process. */
export const MIN_REQUEST_INTERVAL_MS = 250;
const USER_AGENT = `vgi-flightview-worker/${VERSION}`;

/** FlightView answered with an error, or with data for a different query than asked. */
export class FlightViewError extends Error {}

// ------------------------------------------------------------------ arguments

/** Upper-case a 3-letter IATA airport code, or throw. */
export function normalizeAirport(code: string, what: string): string {
  const c = code.trim().toUpperCase();
  if (!/^[A-Z]{3}$/.test(c)) throw new FlightViewError(`${what} must be a 3-letter IATA airport code, got '${code}'`);
  return c;
}

/** Format a Date as `YYYY-MM-DD` using its UTC calendar fields. */
export function isoDate(d: Date): string {
  return d.toISOString().slice(0, 10);
}

/**
 * Resolve the `departure_date` argument to `YYYY-MM-DD`.
 * DuckDB DATE values arrive as a Date (UTC midnight), days since epoch, or a string;
 * NULL means tomorrow (UTC), FlightView's own default.
 */
export function resolveDate(value: unknown, now: Date = new Date()): string {
  if (value === null || value === undefined) {
    return isoDate(new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1)));
  }
  // Dates can come from another JS realm, so test the shape rather than instanceof.
  if (typeof value === "object" && typeof (value as Date).toISOString === "function") return isoDate(value as Date);
  if (typeof value === "number" || typeof value === "bigint") return isoDate(new Date(Number(value) * 86_400_000));
  if (typeof value === "string") {
    if (/^\d{4}-\d{2}-\d{2}/.test(value)) return value.slice(0, 10);
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return isoDate(new Date(parsed));
  }
  throw new FlightViewError(`departure_date must be a DATE, got ${String(value)}`);
}

/** `YYYY-MM-DD` plus `days`. */
export function addDays(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return isoDate(d);
}

// ------------------------------------------------------------- request bodies

/** Fields every RouteMapper search sends. No customer configuration key is sent. */
function baseBody(origin: string, destination: string, date: string): Record<string, unknown> {
  return {
    carrier1Criteria: "***",
    carrier2Criteria: "***",
    destinationCriteria: destination,
    destinationCriteriaLocationType: "A",
    enableOnline: false,
    interAirportConnections: false,
    lowCostConnectionsIndicator: "B",
    maxCT1: 400,
    maxCircuity: 200,
    maxElapsedTime: 2400,
    originCriteria: origin,
    originCriteriaLocationType: "A",
    requestDate: date,
    requestTime: "00:01:00",
    sortOrder: "D",
    via1Criteria: "***",
    via1CriteriaLocationType: "A",
    via2Criteria: "",
    via2CriteriaLocationType: "A",
    excludeCarrierCriteria: "",
    includeRoutes: true,
    includeResults: true,
    includeMarkers: true,
    requestType: "outbound",
    language: "en",
    description: "",
    includeCodeShare: false,
    timeFormat: "hh:mm tt",
  };
}

export function destinationsBody(origin: string, date: string, days: number): Record<string, unknown> {
  return {
    ...baseBody(origin, "***", date),
    requestDateEffectiveFrom: date,
    requestDateEffectiveTo: addDays(date, days),
    operatingCarrierOnly: false,
    numberOfStops: 0,
    nonStopDirect: true,
  };
}

export function directsBody(origin: string, destination: string, date: string): Record<string, unknown> {
  return { ...baseBody(origin, destination, date), operatingCarrierOnly: false, nonStopDirect: false };
}

export function connectionsBody(origin: string, destination: string, date: string): Record<string, unknown> {
  return { ...baseBody(origin, destination, date), operatingCarrierOnly: true, nonStopDirect: false };
}

// ----------------------------------------------------------------------- HTTP

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

interface CacheEntry {
  at: number;
  value: unknown;
}
const cache = new Map<string, CacheEntry>();
let lastRequestAt = 0;

/** Drop every cached response (tests use this). */
export function clearCache(): void {
  cache.clear();
}

/** Wait so requests from this process are at least MIN_REQUEST_INTERVAL_MS apart. */
async function pace(): Promise<void> {
  const wait = lastRequestAt + MIN_REQUEST_INTERVAL_MS - Date.now();
  if (wait > 0) await sleep(wait);
  lastRequestAt = Date.now();
}

/** Name of the ATTACH option that sets the service root (a proxy or mock). */
export const BASE_URL_OPTION = "base_url";

/**
 * The service root for a call: the catalog's `base_url` ATTACH option, or the
 * public FlightView endpoint when it was not given.
 */
export function resolveBaseUrl(attachOpaqueData: Uint8Array | null | undefined): string {
  const value = attachOption(attachOpaqueData, BASE_URL_OPTION);
  if (value === undefined || value === null || value === "") return DEFAULT_BASE_URL;
  if (typeof value !== "string" || !/^https?:\/\//.test(value)) {
    throw new FlightViewError(`the base_url ATTACH option must be an http(s) URL, got '${String(value)}'`);
  }
  return value;
}

/**
 * POST `body` as JSON to `<baseUrl>/<endpoint>` and decode the JSON reply.
 * Identical requests within CACHE_TTL_MS are served from memory. 429, 5xx and
 * network errors are retried with backoff (honouring Retry-After).
 */
export async function postJson(baseUrl: string, endpoint: string, body: Record<string, unknown>): Promise<unknown> {
  const url = `${baseUrl.replace(/\/+$/, "")}/${endpoint}`;
  const payload = JSON.stringify(body);
  const key = `${url}\n${payload}`;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.value;

  const headers = { Accept: "application/json", "Content-Type": "application/json", "User-Agent": USER_AGENT };
  for (let attempt = 1; ; attempt++) {
    await pace();
    let response: Response;
    try {
      response = await fetch(url, { method: "POST", headers, body: payload, signal: AbortSignal.timeout(TIMEOUT_MS) });
    } catch (err) {
      if (attempt >= MAX_ATTEMPTS) throw new FlightViewError(`POST ${url} failed: ${(err as Error).message}`);
      await sleep(BACKOFF_MS * 2 ** attempt);
      continue;
    }
    if (response.ok) {
      const value = await response.json();
      if (cache.size >= CACHE_MAX_ENTRIES) {
        const oldest = cache.keys().next().value;
        if (oldest !== undefined) cache.delete(oldest);
      }
      cache.set(key, { at: Date.now(), value });
      return value;
    }
    const retryable = response.status === 429 || response.status >= 500;
    if (!retryable || attempt >= MAX_ATTEMPTS) {
      const text = (await response.text()).slice(0, 300);
      throw new FlightViewError(`POST ${url} failed with HTTP ${response.status}: ${text}`);
    }
    await response.body?.cancel();
    const retryAfter = response.headers.get("Retry-After");
    const delay = retryAfter && /^\d+$/.test(retryAfter) ? Number(retryAfter) * 1000 : BACKOFF_MS * 2 ** attempt;
    log.debug(`POST ${url}: HTTP ${response.status}, retrying in ${delay} ms`);
    await sleep(Math.min(delay, 30_000));
  }
}

// -------------------------------------------------------------------- parsing

type Json = Record<string, unknown>;

const str = (v: unknown): string | null => (typeof v === "string" && v.trim() !== "" ? v.trim() : null);
const num = (v: unknown): number | null => {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v))) return Number(v);
  return null;
};
const obj = (v: unknown): Json => (v && typeof v === "object" ? (v as Json) : {});

/**
 * Check FlightView's envelope and that it answered the question asked.
 * FlightView can silently answer for a different airport than requested (seen
 * when a customer configuration key restricts origins). Returning those rows
 * would be wrong data, so this throws instead.
 */
export function checkEnvelope(body: unknown, origin: string, destination?: string): Json[] {
  const b = obj(body);
  if (b.status !== "SUCCESS") {
    throw new FlightViewError(`FlightView returned status ${String(b.status)}: ${String(b.error ?? "no detail")}`);
  }
  const detail = obj(b.requestDetail);
  const gotOrigin = str(detail.originCriteria);
  if (gotOrigin && gotOrigin !== origin) {
    throw new FlightViewError(`FlightView does not serve origin ${origin}: it answered for ${gotOrigin} instead.`);
  }
  const gotDest = str(detail.destinationCriteria);
  if (destination && gotDest && gotDest !== destination) {
    throw new FlightViewError(`FlightView answered for destination ${gotDest} instead of ${destination}`);
  }
  return Array.isArray(b.results) ? (b.results as Json[]) : [];
}

export interface Destination {
  origin: string;
  destination: string;
  city: string | null;
  airport_name: string | null;
  state: string | null;
  country: string | null;
  latitude: number | null;
  longitude: number | null;
}

/** Markers -> destination rows. The origin's own marker is dropped. */
export function parseDestinations(body: unknown, origin: string): Destination[] {
  const rows: Destination[] = [];
  const seen = new Set<string>();
  for (const m of checkEnvelope(body, origin)) {
    const code = str(m.code);
    if (!code || !/^[A-Z]{3}$/.test(code) || code === origin || seen.has(code)) continue;
    seen.add(code);
    const loc = obj(m.location);
    const latLng = obj(m.latLng);
    rows.push({
      origin,
      destination: code,
      city: str(m.name),
      airport_name: str(m.portName),
      state: str(obj(loc.state).code),
      country: str(obj(loc.country).code),
      latitude: num(latLng.lat),
      longitude: num(latLng.lng),
    });
  }
  return rows.sort((a, b) => a.destination.localeCompare(b.destination));
}

const DAY_NAMES = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"] as const;

/** OAG frequency string (position 1-7 = Mon-Sun, digit if it operates) -> day names. */
export function operatingDays(frequency: unknown): string[] | null {
  if (typeof frequency !== "string" || frequency.length === 0) return null;
  const days: string[] = [];
  for (let i = 0; i < 7; i++) {
    const ch = frequency[i];
    if (ch && ch !== " ") days.push(DAY_NAMES[i] as string);
  }
  return days;
}

/** FlightView encodes local wall-clock times as epoch ms in UTC; keep them as-is (TIMESTAMP without zone). */
const localMillis = (v: unknown): number | null => num(v);
/** Epoch ms at UTC midnight -> Date for a DATE column. */
const dateOf = (v: unknown): Date | null => {
  const n = num(v);
  return n === null ? null : new Date(n);
};

export interface FlightLeg {
  airline: string | null;
  flight_number: string | null;
  operated_by: string | null;
  origin: string | null;
  origin_terminal: string | null;
  destination: string | null;
  destination_terminal: string | null;
  departure_local: number | null;
  arrival_local: number | null;
  duration_minutes: number | null;
  aircraft_code: string | null;
  aircraft_name: string | null;
  operating_days: string[] | null;
  effective_from: Date | null;
  effective_to: Date | null;
  distance_miles: number | null;
  economy_classes: string | null;
  business_classes: string | null;
}

/** A nonstop flight is the record's top-level fields. */
function directLeg(f: Json): FlightLeg {
  return {
    airline: str(f.airline),
    flight_number: str(f.flightNo),
    operated_by: str(f.oagOpByCarrierName),
    origin: str(f.depart),
    origin_terminal: str(f.departureTerminal),
    destination: str(f.arrival),
    destination_terminal: str(f.arrivalTerminal),
    departure_local: localMillis(f.departureDate),
    arrival_local: localMillis(f.arrivalDate),
    duration_minutes: num(f.travelTime),
    aircraft_code: str(f.aircraft),
    aircraft_name: str(f.aircraftName),
    operating_days: operatingDays(f.frequency),
    effective_from: dateOf(f.effectiveFrom),
    effective_to: dateOf(f.effectiveTo),
    distance_miles: num(f.statuteMiles),
    economy_classes: str(f.classesEconomy),
    business_classes: str(f.classesBusiness),
  };
}

export function parseDirects(body: unknown, origin: string, destination: string): FlightLeg[] {
  return checkEnvelope(body, origin, destination)
    .map(directLeg)
    .sort((a, b) => (a.departure_local ?? 0) - (b.departure_local ?? 0));
}

export interface ItineraryLeg extends FlightLeg {
  itinerary: number;
  leg: number;
  route: string | null;
  itinerary_minutes: number | null;
}

/** Fields of connecting leg n (2 or 3), stored with the `connxLeg<n>` prefix. */
function connxLeg(f: Json, n: number): Json {
  const p = `connxLeg${n}`;
  const g = (k: string) => f[`${p}${k}`];
  return {
    airline: g("Airline"),
    flightNo: g("FlightNo"),
    oagOpByCarrierName: g("OagOpByCarrierName"),
    depart: g("Depart"),
    departureTerminal: g("DepartureTerminal"),
    departureDate: g("DepartureDate"),
    travelTime: g("TravelTime"),
    aircraft: g("Aircraft"),
    aircraftName: g("AircraftName"),
    frequency: g("Frequency"),
    effectiveFrom: g("EffectiveFrom"),
    effectiveTo: g("EffectiveTo"),
    statuteMiles: g("StatuteMiles"),
    classesEconomy: g("ClassesEconomy"),
    classesBusiness: g("ClassesBusiness"),
  };
}

/**
 * A connecting itinerary -> one row per leg.
 * Leg 1 is the top-level fields, arriving at `connxLeg1Arrival*`; leg n>1 is
 * `connxLeg<n>*`; the last leg arrives at the record's top-level `arrival*`.
 */
export function itineraryLegs(f: Json, itinerary: number): ItineraryLeg[] {
  const hasLeg3 = str(f.connxLeg3FlightNo) !== null;
  const count = hasLeg3 ? 3 : str(f.connxLeg2FlightNo) !== null ? 2 : 1;
  const legs: FlightLeg[] = [];
  for (let n = 1; n <= count; n++) {
    const src = n === 1 ? f : connxLeg(f, n);
    const leg = directLeg(src);
    const last = n === count;
    if (last) {
      leg.destination = str(f.arrival);
      leg.destination_terminal = str(f.arrivalTerminal);
      leg.arrival_local = localMillis(f.arrivalDate);
    } else {
      leg.destination = str(f[`connxLeg${n}Arrival`]);
      leg.destination_terminal = str(f[`connxLeg${n}ArrivalTerminal`]);
      leg.arrival_local = localMillis(f[`connxLeg${n}ArrivalDate`]);
    }
    legs.push(leg);
  }
  return legs.map((leg, i) => ({
    itinerary,
    leg: i + 1,
    route: str(f.routeKey),
    itinerary_minutes: num(f.totalTravelTime),
    ...leg,
  }));
}

export function parseConnections(body: unknown, origin: string, destination: string): ItineraryLeg[] {
  return checkEnvelope(body, origin, destination).flatMap((f, i) => itineraryLegs(f, i + 1));
}
