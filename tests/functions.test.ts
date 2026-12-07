// Unit tests. The SQL-level tests live in test/sql and run through DuckDB.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Arguments, batchFromColumns, field, schema, utf8, VgiClient } from "@query-farm/vgi";
import { subprocessConnect } from "@query-farm/vgi-rpc";
import {
  addDays,
  checkEnvelope,
  clearCache,
  DEFAULT_BASE_URL,
  destinationsBody,
  normalizeAirport,
  operatingDays,
  parseConnections,
  parseDestinations,
  parseDirects,
  postJson,
  resolveBaseUrl,
  resolveDate,
} from "../src/flightview_api.ts";

const ROOT = join(import.meta.dir, "..");
const fixture = (name: string): unknown =>
  JSON.parse(readFileSync(join(ROOT, "test", "mock_api", "fixtures", name), "utf8"));

// ------------------------------------------------------------ pure functions

test("normalizeAirport upper-cases and validates", () => {
  expect(normalizeAirport(" ric ", "origin")).toBe("RIC");
  expect(() => normalizeAirport("RICH", "origin")).toThrow(/3-letter/);
});

test("resolveDate: NULL is tomorrow, Date and day numbers are formatted", () => {
  const now = new Date("2026-12-31T23:00:00Z");
  expect(resolveDate(null, now)).toBe("2027-01-01");
  expect(resolveDate(new Date("2026-12-08T00:00:00Z"))).toBe("2026-12-08");
  expect(resolveDate(20_430)).toBe("2025-12-08");
  expect(resolveDate("2026-12-08")).toBe("2026-12-08");
  expect(addDays("2026-12-28", 7)).toBe("2027-01-04");
});

test("request bodies carry no customer configuration key", () => {
  const body = destinationsBody("RIC", "2026-12-08", 7);
  expect(body.configurationKey).toBeUndefined();
  expect(body.originCriteria).toBe("RIC");
  expect(body.requestDateEffectiveTo).toBe("2026-12-15");
});

test("resolveBaseUrl defaults to the public endpoint outside an attach", () => {
  expect(resolveBaseUrl(null)).toBe(DEFAULT_BASE_URL);
});

test("operatingDays decodes OAG frequency strings", () => {
  expect(operatingDays(" 234  7")).toEqual(["Tue", "Wed", "Thu", "Sun"]);
  expect(operatingDays("12345  ")).toEqual(["Mon", "Tue", "Wed", "Thu", "Fri"]);
  expect(operatingDays(null)).toBeNull();
});

test("checkEnvelope rejects a substituted origin and failed status", () => {
  const body = fixture("markers_RIC.json");
  expect(() => checkEnvelope(body, "AMS")).toThrow(/does not serve origin AMS/);
  expect(() => checkEnvelope({ status: "FAILED", error: "boom" }, "RIC")).toThrow(/FAILED: boom/);
});

test("parseDestinations drops the origin and sorts by code", () => {
  const rows = parseDestinations(fixture("markers_RIC.json"), "RIC");
  expect(rows.map((r) => r.destination)).toEqual(["BOS", "MCO", "ORD", "SJU"]);
  const bos = rows[0];
  expect(bos?.city).toBe("Boston");
  expect(bos?.state).toBe("MA");
  expect(bos?.country).toBe("US");
  expect(typeof bos?.latitude).toBe("number");
});

test("parseDirects maps flight fields", () => {
  const rows = parseDirects(fixture("directs_RIC_BOS.json"), "RIC", "BOS");
  expect(rows.map((r) => `${r.airline} ${r.flight_number}`)).toEqual([
    "Delta Air Lines 5697",
    "Jetblue Airways Corporation 1282",
  ]);
  const first = rows[0];
  expect(first?.departure_local).toBe(Date.UTC(2026, 11, 8, 6, 3));
  expect(first?.arrival_local).toBe(Date.UTC(2026, 11, 8, 8, 7));
  expect(first?.aircraft_code).toBe("E75");
  expect(first?.operating_days).toEqual(["Tue", "Wed", "Thu", "Sun"]);
  expect(first?.distance_miles).toBe(472);
});

test("parseConnections returns one row per leg, chained through the connection", () => {
  const legs = parseConnections(fixture("connections_RIC_BOS.json"), "RIC", "BOS");
  expect(legs.map((l) => [l.itinerary, l.leg, l.origin, l.destination, l.flight_number])).toEqual([
    [1, 1, "RIC", "LGA", "5651"],
    [1, 2, "LGA", "BOS", "5853"],
  ]);
  expect(legs[0]?.route).toBe("RIC-LGA-BOS");
  expect(legs[0]?.arrival_local).toBe(Date.UTC(2026, 11, 8, 7, 40));
  expect(legs[1]?.departure_local).toBe(Date.UTC(2026, 11, 8, 9, 0));
  expect(legs[1]?.arrival_local).toBe(Date.UTC(2026, 11, 8, 10, 25));
  expect(legs[1]?.itinerary_minutes).toBe(265);
});

// ------------------------------------------------ worker + mock FlightView

describe("against the worker and the mock service", () => {
  let client: VgiClient;
  let mock: ReturnType<typeof Bun.spawn>;
  let mockUrl: string;
  let attachOpaqueData: Uint8Array;

  beforeAll(async () => {
    client = new VgiClient(subprocessConnect([process.execPath, "run", join(ROOT, "src", "worker.ts")]));
    mock = Bun.spawn([process.env.PYTHON ?? "python3", join(ROOT, "test", "mock_api", "server.py")], {
      stdout: "pipe",
      stderr: "inherit",
      env: { ...process.env, MOCK_API_FLAKY: "1" },
    });
    const reader = (mock.stdout as ReadableStream<Uint8Array>).getReader();
    let text = "";
    while (!text.includes("\n")) {
      const { value, done } = await reader.read();
      if (done) break;
      text += new TextDecoder().decode(value);
    }
    reader.releaseLock();
    const port = text.match(/^PORT:(\d+)/)?.[1];
    if (!port) throw new Error(`mock service did not report a port: ${text}`);
    mockUrl = `http://127.0.0.1:${port}`;
    // ATTACH 'flightview' (..., base_url '<mock>'): every call below carries this attach.
    attachOpaqueData = (await client.catalogAttach("flightview", { options: { base_url: mockUrl } }))
      .attach_opaque_data;
  });

  afterAll(() => {
    client?.close();
    mock?.kill();
  });

  /** Call a row-transform function with one input row per element of `inputs` (all VARCHAR columns). */
  async function table(name: string, inputs: (string | null)[][], named: Record<string, unknown> = {}) {
    const columnNames = name === "nonstop_destinations" ? ["origin"] : ["origin", "destination"];
    const inputSchema = schema(columnNames.map((c) => field(c, utf8(), true)));
    const columns = Object.fromEntries(columnNames.map((c, i) => [c, inputs.map((row) => row[i] ?? null)]));
    const rows: Record<string, unknown>[] = [];
    for await (const page of client.tableInOutFunctionRows({
      functionName: name,
      input: [batchFromColumns(columns, inputSchema)],
      arguments: new Arguments([], new Map(Object.entries(named))),
      attachOpaqueData,
      hasFinalize: false,
    })) {
      rows.push(...page);
    }
    return rows;
  }

  test("nonstop_destinations: rows from the service (after a retried 503)", async () => {
    const rows = await table("nonstop_destinations", [["ric"]]);
    expect(rows.map((r) => r.destination)).toEqual(["BOS", "MCO", "ORD", "SJU"]);
    expect(new Set(rows.map((r) => r.origin))).toEqual(new Set(["RIC"]));
  });

  test("nonstop_destinations: sends the date window and no configuration key", async () => {
    await table("nonstop_destinations", [["RIC"]], { departure_date: new Date("2026-12-08T00:00:00Z"), days: 3n });
    const last = (await (await fetch(`${mockUrl}/last-request`)).json()) as { body: Record<string, unknown> };
    expect(last.body.requestDate).toBe("2026-12-08");
    expect(last.body.requestDateEffectiveTo).toBe("2026-12-11");
    expect(last.body.configurationKey).toBeUndefined();
  });

  test("nonstop_destinations: an unserved origin is an error, not RIC's data", async () => {
    await expect(table("nonstop_destinations", [["AMS"]])).rejects.toThrow(/does not serve origin AMS/);
  });

  test("nonstop_destinations: HTTP failures name the status", async () => {
    await expect(table("nonstop_destinations", [["ERR"]])).rejects.toThrow(/HTTP 500/);
  }, 15_000);

  test("direct_flights: typed columns", async () => {
    const rows = await table("direct_flights", [["RIC", "BOS"]], { departure_date: new Date("2026-12-08T00:00:00Z") });
    expect(rows.length).toBe(2);
    expect(rows[0]?.flight_number).toBe("5697");
    expect(Array.from((rows[0]?.operating_days ?? []) as Iterable<string>)).toEqual(["Tue", "Wed", "Thu", "Sun"]);
  });

  test("direct_flights: a pair with no service returns no rows", async () => {
    expect(await table("direct_flights", [["RIC", "LAX"]])).toEqual([]);
  });

  test("connecting_flights: one row per leg", async () => {
    const rows = await table("connecting_flights", [["RIC", "BOS"]]);
    expect(rows.map((r) => [r.itinerary, r.leg, r.origin, r.destination])).toEqual([
      [1, 1, "RIC", "LGA"],
      [1, 2, "LGA", "BOS"],
    ]);
  });

  test("bad airport codes are rejected", async () => {
    await expect(table("direct_flights", [["RICH", "BOS"]])).rejects.toThrow(/3-letter/);
  });

  test("many input rows: NULLs skipped, duplicates fetched once, rows stay with their input", async () => {
    const rows = await table(
      "direct_flights",
      [
        ["RIC", "BOS"],
        [null, "BOS"],
        ["RIC", "LAX"],
        ["ric", "bos"],
      ],
      {
        departure_date: new Date("2026-12-08T00:00:00Z"),
      },
    );
    // RIC-BOS twice (2 flights each), the NULL row and RIC-LAX produce nothing.
    expect(rows.map((r) => r.flight_number)).toEqual(["5697", "1282", "5697", "1282"]);
  });

  test("a bad base_url ATTACH option is an error", async () => {
    const bad = (await client.catalogAttach("flightview", { options: { base_url: "ftp://example.com" } }))
      .attach_opaque_data;
    const rows = client.tableInOutFunctionRows({
      functionName: "nonstop_destinations",
      input: [batchFromColumns({ origin: ["RIC"] }, schema([field("origin", utf8(), true)]))],
      arguments: new Arguments([], new Map()),
      attachOpaqueData: bad,
      hasFinalize: false,
    });
    await expect(rows.next()).rejects.toThrow(/base_url ATTACH option/);
  });

  test("postJson caches identical requests", async () => {
    clearCache();
    const body = destinationsBody("RIC", "2030-01-01", 1);
    const a = await postJson(mockUrl, "DirectMarkersAirport.ashx", body);
    const b = await postJson(mockUrl, "DirectMarkersAirport.ashx", body);
    expect(b).toBe(a);
  });
});
