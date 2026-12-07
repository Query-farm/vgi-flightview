#!/usr/bin/env python3
"""An offline stand-in for FlightView's RouteMapper services, used by the tests.

Serves trimmed copies of real responses from ``fixtures/`` so the suite is
deterministic and never touches the live service.

Endpoints (POST, JSON body like the real service)
-------------------------------------------------
``/DirectMarkersAirport.ashx``
    Origin ``RIC`` returns ``markers_RIC.json``. Any other origin returns the
    same RIC data with ``requestDetail.originCriteria = "RIC"``, which is how
    the real service answers for an origin it does not serve. Origin ``ERR``
    always fails with HTTP 500.
``/Directs.ashx`` and ``/Connections.ashx``
    ``RIC`` -> ``BOS`` returns the fixture; any other pair returns no results.
``GET /last-request``
    The most recent POST body, so tests can inspect what the worker sent.
``GET /health``
    ``{"status": "ok"}``.

``MOCK_API_FLAKY=1``: the first POST of each distinct body answers 503 with
``Retry-After: 0``, exercising the client's retry path.

Usage::

    python3 test/mock_api/server.py            # prints PORT:<n> once listening
"""

from __future__ import annotations

import argparse
import contextlib
import json
import os
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

FIXTURES = Path(__file__).resolve().parent / "fixtures"


def fixture(name: str) -> dict:
    return json.loads((FIXTURES / name).read_text())


_lock = threading.Lock()
_flaky_seen: set[str] = set()
_last_request: dict = {}


def empty(origin: str, destination: str) -> dict:
    return {
        "error": None,
        "flightsCount": 0,
        "status": "SUCCESS",
        "requestDetail": {"originCriteria": origin, "destinationCriteria": destination},
        "results": [],
    }


class Handler(BaseHTTPRequestHandler):
    def log_message(self, format: str, *args: object) -> None:  # noqa: A002 - stdlib signature
        """Log to stderr only, so stdout carries nothing except the ``PORT:`` line."""
        sys.stderr.write("mock_flightview: " + (format % args) + "\n")

    def _send(self, status: int, body: object, headers: dict[str, str] | None = None) -> None:
        payload = json.dumps(body).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(payload)))
        for key, value in (headers or {}).items():
            self.send_header(key, value)
        self.end_headers()
        self.wfile.write(payload)

    def do_GET(self) -> None:
        if self.path == "/health":
            self._send(200, {"status": "ok"})
        elif self.path == "/last-request":
            with _lock:
                self._send(200, _last_request)
        else:
            self._send(404, {"error": "not found"})

    def do_POST(self) -> None:
        length = int(self.headers.get("Content-Length") or 0)
        raw = self.rfile.read(length).decode()
        try:
            body = json.loads(raw)
        except json.JSONDecodeError:
            self._send(400, {"error": "body must be JSON"})
            return
        with _lock:
            _last_request.clear()
            _last_request.update({"path": self.path, "body": body})
            if os.environ.get("MOCK_API_FLAKY") == "1":
                key = self.path + raw
                if key not in _flaky_seen:
                    _flaky_seen.add(key)
                    self._send(503, {"error": "try again"}, {"Retry-After": "0"})
                    return

        origin = body.get("originCriteria")
        destination = body.get("destinationCriteria")
        if origin == "ERR":
            self._send(500, {"error": "internal error"})
            return
        endpoint = self.path.rstrip("/").rsplit("/", 1)[-1]
        if endpoint == "DirectMarkersAirport.ashx":
            self._send(200, fixture("markers_RIC.json"))
        elif endpoint == "Directs.ashx":
            pair = (origin, destination) == ("RIC", "BOS")
            self._send(200, fixture("directs_RIC_BOS.json") if pair else empty(origin, destination))
        elif endpoint == "Connections.ashx":
            pair = (origin, destination) == ("RIC", "BOS")
            self._send(200, fixture("connections_RIC_BOS.json") if pair else empty(origin, destination))
        else:
            self._send(404, {"error": "not found"})


def main() -> None:
    """Start the server and print ``PORT:<n>`` once it is listening."""
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=0)
    args = parser.parse_args()
    server = ThreadingHTTPServer((args.host, args.port), Handler)
    print(f"PORT:{server.server_address[1]}", flush=True)
    with contextlib.suppress(KeyboardInterrupt):
        server.serve_forever()


if __name__ == "__main__":
    main()
