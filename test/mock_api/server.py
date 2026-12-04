#!/usr/bin/env python3
"""A dependency-free mock of the Square API endpoints vgi-square reads.

Serves test/fixtures/square.json with Square's envelopes, cursor pagination,
error shape (``{"errors": [{"category", "code", "detail"}]}``) and request
validation for the rules the worker must follow:

* ``POST /v2/orders/search``: 1-10 ``location_ids``; at most one
  ``date_time_filter`` range, and ``sort.sort_field`` must match it (Square
  rejects the request otherwise); state / customer / source filters; inclusive
  time bounds.
* ``GET /v2/refunds``: ``begin_time`` defaults to one year before now, exactly as
  Square documents, so a client that does not send it loses old refunds;
  ``end_time``, ``updated_at_begin_time``/``updated_at_end_time``, ``status``,
  ``location_id``, ``sort_order``; ``limit`` capped at 100.
* ``POST /v2/catalog/search`` (``object_types``, ``begin_time``),
  ``POST /v2/catalog/batch-retrieve``, ``POST /v2/inventory/counts/batch-retrieve``
  (``catalog_object_ids``, ``location_ids``, ``states``, ``updated_after``),
  ``POST /v2/customers/search`` (``query.filter.created_at`` / ``updated_at``),
  ``GET /v2/locations``, ``GET /v2/merchants/me``.

Every page holds at most ``MOCK_PAGE_SIZE`` (default 2) rows, so every scan is
multi-page. Requests need ``Authorization: Bearer $MOCK_API_TOKEN`` (default
``test-token``) and a ``Square-Version`` header. With ``MOCK_API_FLAKY=1`` the
first request to each endpoint answers 429 ``RATE_LIMITED`` with
``Retry-After: 0``.

Test helpers: ``GET /__requests?path=/v2/orders/search`` returns the recorded
requests for a path as newline-delimited JSON ``{"seq", "method", "path",
"params"}`` (``params`` is the query or body as a JSON string).

Usage: python3 test/mock_api/server.py [--port N]   (prints PORT:<n>)
"""

from __future__ import annotations

import argparse
import base64
import json
import os
import sys
import threading
from datetime import datetime, timedelta, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from socketserver import TCPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse

DATA = json.loads((Path(__file__).resolve().parent.parent / "fixtures" / "square.json").read_text())
PAGE = int(os.environ.get("MOCK_PAGE_SIZE", "2"))
TOKEN = os.environ.get("MOCK_API_TOKEN", "test-token")
FLAKY = os.environ.get("MOCK_API_FLAKY") == "1"

_lock = threading.Lock()
_flaky_seen: set[str] = set()
_log: list[dict] = []


class ApiError(Exception):
    def __init__(self, status: int, code: str, detail: str, category: str = "INVALID_REQUEST_ERROR"):
        super().__init__(detail)
        self.status, self.code, self.detail, self.category = status, code, detail, category


def t(s: str | None) -> datetime | None:
    return datetime.fromisoformat(s.replace("Z", "+00:00")) if s else None


def in_range(value: str | None, start: str | None, end: str | None) -> bool:
    v = t(value)
    if v is None:
        return start is None and end is None
    return (start is None or v >= t(start)) and (end is None or v <= t(end))


def page(rows: list, key: str, cursor: str | None, limit: int | None = None) -> dict:
    offset = int(base64.b64decode(cursor).decode()) if cursor else 0
    size = min(PAGE, limit or PAGE)
    body = {key: rows[offset : offset + size]}
    if offset + size < len(rows):
        body["cursor"] = base64.b64encode(str(offset + size).encode()).decode()
    return body


def search_orders(body: dict) -> dict:
    locs = body.get("location_ids") or []
    if not 1 <= len(locs) <= 10:
        raise ApiError(400, "INVALID_VALUE", "location_ids must contain between 1 and 10 location ids")
    query = body.get("query") or {}
    f = query.get("filter") or {}
    rows = [o for o in DATA["orders"] if o["location_id"] in locs]
    if "state_filter" in f:
        states = f["state_filter"].get("states") or []
        if not states:
            raise ApiError(400, "MISSING_REQUIRED_PARAMETER", "state_filter.states is required")
        rows = [o for o in rows if o["state"] in states]
    sort_field = (query.get("sort") or {}).get("sort_field", "CREATED_AT")
    dt = f.get("date_time_filter") or {}
    if len(dt) > 1:
        raise ApiError(400, "INVALID_VALUE", "only one date_time_filter range may be used")
    for field, rng in dt.items():
        if sort_field.lower() != field:
            raise ApiError(400, "INVALID_SORT_FIELD", f"sort_field must be {field.upper()} when filtering on {field}")
        rows = [o for o in rows if in_range(o.get(field), rng.get("start_at"), rng.get("end_at"))]
    if "customer_filter" in f:
        ids = f["customer_filter"].get("customer_ids") or []
        rows = [o for o in rows if o.get("customer_id") in ids]
    if "source_filter" in f:
        names = f["source_filter"].get("source_names") or []
        rows = [o for o in rows if (o.get("source") or {}).get("name") in names]
    order = (query.get("sort") or {}).get("sort_order", "DESC")
    key = sort_field.lower()
    rows.sort(key=lambda o: (o.get(key) or "", o["id"]), reverse=order == "DESC")
    return page(rows, "orders", body.get("cursor"), body.get("limit"))


def list_refunds(q: dict) -> dict:
    now = datetime.now(timezone.utc)
    begin = q.get("begin_time") or (now - timedelta(days=365)).isoformat()
    rows = [r for r in DATA["refunds"] if in_range(r["created_at"], begin, q.get("end_time"))]
    if q.get("updated_at_begin_time") or q.get("updated_at_end_time"):
        rows = [r for r in rows if in_range(r["updated_at"], q.get("updated_at_begin_time"), q.get("updated_at_end_time"))]
    if q.get("status"):
        rows = [r for r in rows if r["status"] == q["status"]]
    if q.get("location_id"):
        rows = [r for r in rows if r["location_id"] == q["location_id"]]
    rows.sort(key=lambda r: (r["created_at"], r["id"]), reverse=q.get("sort_order", "DESC") == "DESC")
    return page(rows, "refunds", q.get("cursor"), min(int(q.get("limit", "100")), 100))


def search_catalog(body: dict) -> dict:
    types = body.get("object_types") or ["ITEM"]
    rows = [o for o in DATA["catalog"] if o["type"] in types]
    if body.get("begin_time"):
        rows = [o for o in rows if t(o["updated_at"]) > t(body["begin_time"])]
    return page(rows, "objects", body.get("cursor"), body.get("limit"))


def batch_retrieve_catalog(body: dict) -> dict:
    ids = set(body.get("object_ids") or [])
    if not ids:
        raise ApiError(400, "MISSING_REQUIRED_PARAMETER", "object_ids is required")
    objs = []
    for item in DATA["catalog"]:
        if item["id"] in ids:
            objs.append(item)
        objs.extend(v for v in item["item_data"]["variations"] if v["id"] in ids)
    return {"objects": objs}


def inventory_counts(body: dict) -> dict:
    rows = DATA["inventory"]
    if body.get("catalog_object_ids"):
        rows = [c for c in rows if c["catalog_object_id"] in body["catalog_object_ids"]]
    if body.get("location_ids"):
        rows = [c for c in rows if c["location_id"] in body["location_ids"]]
    if body.get("states"):
        rows = [c for c in rows if c["state"] in body["states"]]
    if body.get("updated_after"):
        rows = [c for c in rows if t(c["calculated_at"]) >= t(body["updated_after"])]
    return page(rows, "counts", body.get("cursor"), body.get("limit"))


def search_customers(body: dict) -> dict:
    if body.get("limit", 100) > 100:
        raise ApiError(400, "INVALID_VALUE", "limit must be at most 100")
    f = (body.get("query") or {}).get("filter") or {}
    rows = list(DATA["customers"])
    for field in ("created_at", "updated_at"):
        if field in f:
            rows = [c for c in rows if in_range(c.get(field), f[field].get("start_at"), f[field].get("end_at"))]
    rows.sort(key=lambda c: (c["created_at"], c["id"]))
    return page(rows, "customers", body.get("cursor"), body.get("limit"))


ROUTES = {
    ("GET", "/v2/locations"): lambda q, b: {"locations": DATA["locations"]},
    ("GET", "/v2/merchants/me"): lambda q, b: {"merchant": DATA["merchant"]},
    ("POST", "/v2/orders/search"): lambda q, b: search_orders(b),
    ("GET", "/v2/refunds"): lambda q, b: list_refunds(q),
    ("POST", "/v2/catalog/search"): lambda q, b: search_catalog(b),
    ("POST", "/v2/catalog/batch-retrieve"): lambda q, b: batch_retrieve_catalog(b),
    ("POST", "/v2/inventory/counts/batch-retrieve"): lambda q, b: inventory_counts(b),
    ("POST", "/v2/customers/search"): lambda q, b: search_customers(b),
}


class Handler(BaseHTTPRequestHandler):
    def log_message(self, format: str, *args: object) -> None:  # noqa: A002
        return

    def _send(self, status: int, body: object, headers: dict | None = None, ndjson: bool = False) -> None:
        data = body.encode() if isinstance(body, str) else json.dumps(body).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/x-ndjson" if ndjson else "application/json")
        self.send_header("Content-Length", str(len(data)))
        for k, v in (headers or {}).items():
            self.send_header(k, v)
        self.end_headers()
        self.wfile.write(data)

    def _error(self, status: int, code: str, detail: str, category: str, headers: dict | None = None) -> None:
        self._send(status, {"errors": [{"category": category, "code": code, "detail": detail}]}, headers)

    def _handle(self, method: str) -> None:
        url = urlparse(self.path)
        q = {k: v[0] for k, v in parse_qs(url.query).items()}
        if url.path == "/health":
            return self._send(200, {"status": "ok"})
        if url.path == "/__requests":
            with _lock:
                rows = [r for r in _log if not q.get("path") or r["path"] == q["path"]]
            text = "".join(json.dumps(r) + "\n" for r in rows) or json.dumps({"seq": 0, "method": "", "path": "", "params": "{}"}) + "\n"
            return self._send(200, text, ndjson=True)
        body: dict = {}
        if method == "POST":
            raw = self.rfile.read(int(self.headers.get("Content-Length") or 0))
            try:
                body = json.loads(raw or b"{}")
            except json.JSONDecodeError:
                return self._error(400, "BAD_REQUEST", "body is not JSON", "INVALID_REQUEST_ERROR")
        with _lock:
            _log.append({"seq": len(_log) + 1, "method": method, "path": url.path,
                         "params": json.dumps(body if method == "POST" else q, sort_keys=True)})
        if self.headers.get("Authorization") != f"Bearer {TOKEN}":
            return self._error(401, "UNAUTHORIZED", "This request could not be authorized.", "AUTHENTICATION_ERROR")
        if not self.headers.get("Square-Version"):
            return self._error(400, "INVALID_SQUARE_VERSION_FORMAT", "Square-Version header missing", "INVALID_REQUEST_ERROR")
        route = ROUTES.get((method, url.path))
        if not route:
            return self._error(404, "NOT_FOUND", f"{method} {url.path} not found", "INVALID_REQUEST_ERROR")
        if FLAKY:
            with _lock:
                first = url.path not in _flaky_seen
                _flaky_seen.add(url.path)
            if first:
                return self._error(429, "RATE_LIMITED", "Rate limit exceeded", "RATE_LIMIT_ERROR", {"Retry-After": "0"})
        try:
            return self._send(200, route(q, body))
        except ApiError as e:
            return self._error(e.status, e.code, e.detail, e.category)

    def do_GET(self) -> None:  # noqa: N802
        self._handle("GET")

    def do_POST(self) -> None:  # noqa: N802
        self._handle("POST")




class LoopbackHTTPServer(ThreadingHTTPServer):
    """Fixture servers need no reverse-DNS lookup during HTTPServer.server_bind."""
    def server_bind(self):
        TCPServer.server_bind(self)
        self.server_name = 'localhost'
        self.server_port = self.server_address[1]


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--port", type=int, default=0)
    args = parser.parse_args()
    server = LoopbackHTTPServer(("127.0.0.1", args.port), Handler)
    print(f"PORT:{server.server_address[1]}", flush=True)
    sys.stdout.flush()
    server.serve_forever()


if __name__ == "__main__":
    main()
