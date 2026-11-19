#!/usr/bin/env python3
"""Generate test/fixtures/square.json: a small, internally consistent Square seller.

Shapes follow the Square API reference (Square-Version 2026-11-18): Location,
Merchant, Order (line_items, modifiers, fulfillments, tenders, refunds,
service_charges), PaymentRefund, CatalogObject (ITEM with nested ITEM_VARIATION),
InventoryCount and Customer. Money is integer minor units, as Square sends it;
every order total is computed here so the fixtures reconcile exactly.

Edge cases on purpose: JPY (0 decimals) and KWD (3 decimals) orders, a fully
refunded KWD order created more than a year ago (ListPaymentRefunds defaults
begin_time to one year back), a partially refunded order, a REJECTED refund, an
unlinked refund, a cancelled order, a DRAFT order, an authorized-only order with a
fractional (by-weight) quantity, a marketplace order, 12 locations (two
SearchOrders location chunks, with an order in the second), an archived item, a
variable-priced variation and an untracked variation.

Run: python3 test/fixtures/build_fixtures.py  (rewrites square.json)
"""

from __future__ import annotations

import json
from datetime import datetime, timedelta
from fractions import Fraction
from pathlib import Path

MERCHANT_ID = "MLX3SQMERCH01"


def money(amount: int, currency: str) -> dict:
    return {"amount": amount, "currency": currency}


def iso(s: str, plus_hours: float = 0) -> str:
    t = datetime.fromisoformat(s.replace("Z", "+00:00")) + timedelta(hours=plus_hours)
    return t.strftime("%Y-%m-%dT%H:%M:%S.") + f"{t.microsecond // 1000:03d}Z"


LOCATIONS = [
    {"id": "L1MAINST0001", "name": "Main St Cafe", "type": "PHYSICAL", "status": "ACTIVE", "currency": "USD",
     "country": "US", "timezone": "America/New_York", "mcc": "5814",
     "address": {"address_line_1": "1 Main St", "locality": "Springfield", "administrative_district_level_1": "IL",
                 "postal_code": "62701", "country": "US"}, "created_at": "2022-01-10T09:00:00.000Z"},
    {"id": "L2TOKYO00002", "name": "Tokyo Kiosk", "type": "PHYSICAL", "status": "ACTIVE", "currency": "JPY",
     "country": "JP", "timezone": "Asia/Tokyo", "mcc": "5814",
     "address": {"locality": "Shibuya", "administrative_district_level_1": "Tokyo", "country": "JP"},
     "created_at": "2023-03-01T00:00:00.000Z"},
    {"id": "L3KUWAIT0003", "name": "Kuwait Pop-up", "type": "MOBILE", "status": "ACTIVE", "currency": "KWD",
     "country": "KW", "timezone": "Asia/Kuwait", "mcc": "5499",
     "address": {"locality": "Kuwait City", "country": "KW"}, "created_at": "2023-05-01T00:00:00.000Z"},
] + [
    {"id": f"L9FILLER000{i}", "name": f"Closed Store {i}", "type": "PHYSICAL", "status": "INACTIVE",
     "currency": "USD", "country": "US", "timezone": "America/Chicago", "created_at": "2021-06-01T00:00:00.000Z"}
    for i in range(1, 10)
]
for loc in LOCATIONS:
    loc["merchant_id"] = MERCHANT_ID
    loc["business_name"] = "Bean There"

MERCHANT = {"id": MERCHANT_ID, "business_name": "Bean There", "country": "US", "language_code": "en-US",
            "currency": "USD", "status": "ACTIVE", "main_location_id": "L1MAINST0001",
            "created_at": "2021-05-20T12:00:00.000Z"}


def line(uid, name, var_id, var_name, qty, base, cur, modifiers=(), discount=0, tax=0, item_type="ITEM"):
    unit = base + sum(p for _, p in modifiers)
    gross = Fraction(qty) * unit
    assert gross.denominator == 1, (name, qty, unit)
    gross = int(gross)
    li = {
        "uid": uid, "name": name, "quantity": qty, "item_type": item_type,
        "base_price_money": money(base, cur),
        "variation_total_price_money": money(int(Fraction(qty) * base), cur),
        "gross_sales_money": money(gross, cur),
        "total_discount_money": money(discount, cur),
        "total_tax_money": money(tax, cur),
        "total_money": money(gross - discount + tax, cur),
    }
    if var_id:
        li.update(catalog_object_id=var_id, catalog_version=1700000000000, variation_name=var_name)
    if modifiers:
        li["modifiers"] = [
            {"uid": f"{uid}-m{i}", "name": n, "quantity": "1", "base_price_money": money(p, cur),
             "total_price_money": money(int(Fraction(qty) * p), cur)}
            for i, (n, p) in enumerate(modifiers)
        ]
    return li


def order(oid, loc, cur, state, created, lines, source=None, tip=0, service=(), tenders=(), refunds=(),
          fulfillments=(), customer=None, updated=None, closed=None, reference=None):
    sc_total = sum(a + t for _, a, t in service)
    sc_tax = sum(t for _, _, t in service)
    total = sum(li["total_money"]["amount"] for li in lines) + sc_total + tip
    o = {
        "id": oid, "location_id": loc, "state": state, "version": 3,
        "created_at": iso(created), "updated_at": updated or iso(created, 1),
        "line_items": lines,
        "total_money": money(total, cur),
        "total_tax_money": money(sum(li["total_tax_money"]["amount"] for li in lines) + sc_tax, cur),
        "total_discount_money": money(sum(li["total_discount_money"]["amount"] for li in lines), cur),
        "total_tip_money": money(tip, cur),
        "total_service_charge_money": money(sc_total, cur),
        "net_amount_due_money": money(0 if state == "COMPLETED" else total, cur),
    }
    if source:
        o["source"] = {"name": source}
    if customer:
        o["customer_id"] = customer
    if reference:
        o["reference_id"] = reference
    if closed:
        o["closed_at"] = closed
    elif state in ("COMPLETED", "CANCELED"):
        o["closed_at"] = iso(created, 0.5)
    if service:
        o["service_charges"] = [
            {"uid": f"{oid}-sc{i}", "name": n, "type": "CUSTOM", "amount_money": money(a, cur),
             "applied_money": money(a, cur), "total_tax_money": money(t, cur), "total_money": money(a + t, cur),
             "calculation_phase": "SUBTOTAL_PHASE"}
            for i, (n, a, t) in enumerate(service)
        ]
    if tenders:
        o["tenders"] = []
        for i, (ttype, status) in enumerate(tenders):
            t = {"id": f"{oid}-T{i}", "location_id": loc, "type": ttype, "amount_money": money(total, cur),
                 "created_at": iso(created), "payment_id": f"PAY-{oid}"}
            if ttype == "CARD":
                t["card_details"] = {"status": status, "entry_method": "EMV",
                                     "card": {"card_brand": "VISA", "last_4": "1111"}}
            o["tenders"].append(t)
    if refunds:
        o["refunds"] = [
            {"id": rid, "location_id": loc, "tender_id": f"{oid}-T0", "amount_money": money(a, cur),
             "reason": reason, "status": status, "transaction_id": oid, "created_at": iso(created, 24)}
            for rid, a, reason, status in refunds
        ]
    if fulfillments:
        o["fulfillments"] = fulfillments
    return o


def shipment(uid, state, country, email=None, name="Pat Doe", kind="SHIPMENT"):
    recipient = {"display_name": name, "address": {"address_line_1": "9 Elm Rd", "locality": "Toronto",
                                                   "country": country}}
    if email:
        recipient["email_address"] = email
    key = "shipment_details" if kind == "SHIPMENT" else "delivery_details"
    return {"uid": uid, "type": kind, "state": state, key: {"recipient": recipient}}


ORDERS = [
    order("ORD1USDPOS", "L1MAINST0001", "USD", "COMPLETED", "2026-02-03T15:04:05.123Z", [
        line("o1-l1", "Latte", "VARLATTE_L", "Large", "2", 450, "USD", [("Oat milk", 75)], discount=105, tax=80),
        line("o1-l2", "Croissant", "VARCROISS", "Regular", "1", 375, "USD", discount=37, tax=29),
    ], source="Square Point of Sale", tip=200, tenders=[("CARD", "CAPTURED")],
        refunds=[("REF4REJECT", 200, "Duplicate", "REJECTED")], customer="CUST1"),
    order("ORD2USDWEB", "L1MAINST0001", "USD", "COMPLETED", "2026-03-10T18:00:00.000Z", [
        line("o2-l1", "Coffee Beans", "VARBEANS_KG", "1 kg", "1", 2400, "USD"),
    ], source="Square Online", service=[("Shipping", 599, 0)], tenders=[("CARD", "CAPTURED")],
        refunds=[("REF1USDWEB", 500, "Damaged in transit", "APPROVED")], customer="CUST2", reference="1002",
        fulfillments=[shipment("o2-f1", "COMPLETED", "CA", email="pat@example.com")]),
    order("ORD3USDCXL", "L1MAINST0001", "USD", "CANCELED", "2026-04-01T11:00:00.000Z", [
        line("o3-l1", "Croissant", "VARCROISS", "Regular", "1", 375, "USD"),
    ], source="Square Point of Sale", closed="2026-04-01T12:00:00.000Z"),
    order("ORD4USDDASH", "L1MAINST0001", "USD", "OPEN", "2026-05-05T12:30:00.000Z", [
        line("o4-l1", "Latte", "VARLATTE_S", "Small", "1", 400, "USD", tax=34),
    ], source="DoorDash", fulfillments=[{"uid": "o4-f1", "type": "PICKUP", "state": "PROPOSED",
                                         "pickup_details": {"recipient": {"display_name": "Sam Eater",
                                                                          "email_address": "eat@example.com"}}}]),
    order("ORD5JPYPOS", "L2TOKYO00002", "JPY", "COMPLETED", "2026-01-20T03:00:00.000Z", [
        line("o5-l1", "Matcha", "VARMATCHA", "Regular", "3", 1200, "JPY", tax=360),
    ], source="Square Point of Sale", tenders=[("CASH", None)]),
    order("ORD6KWDPOP", "L3KUWAIT0003", "KWD", "COMPLETED", "2023-06-15T10:00:00.000Z", [
        line("o6-l1", "Dates Box", "VARDATES", "Box", "1", 1250, "KWD"),
        line("o6-l2", "Qahwa", "VARQAHWA", "Cup", "2", 375, "KWD"),
    ], tenders=[("CARD", "CAPTURED")], refunds=[("REF2KWD", 2000, "Customer request", "APPROVED")]),
    order("ORD7USDDRAFT", "L1MAINST0001", "USD", "DRAFT", "2026-06-01T09:00:00.000Z", [
        line("o7-l1", "Catering deposit", None, None, "1", 1000, "USD", item_type="CUSTOM_AMOUNT"),
    ], source="Acme Integration"),
    order("ORD8USDAUTH", "L1MAINST0001", "USD", "OPEN", "2026-06-15T16:00:00.000Z", [
        line("o8-l1", "Coffee Beans", "VARBEANS_LB", "By weight", "1.5", 1000, "USD"),
        line("o8-l2", "Mug", "VARMUG", "Regular", "1", 1800, "USD"),
    ], source="Square Online", tenders=[("CARD", "AUTHORIZED")],
        fulfillments=[shipment("o8-f1", "COMPLETED", "US"), shipment("o8-f2", "PROPOSED", "US")]),
    order("ORD9USDWEB2", "L1MAINST0001", "USD", "COMPLETED", "2026-06-30T20:00:00.000Z", [
        line("o9-l1", "Latte", "VARLATTE_L", "Large", "1", 450, "USD", discount=45, tax=34),
    ], source="Square Online", tenders=[("SQUARE_GIFT_CARD", None)], updated="2026-07-01T08:00:00.000Z",
        fulfillments=[shipment("o9-f1", "COMPLETED", "US", kind="DELIVERY")]),
    order("ORDAUSDFILL", "L9FILLER0009", "USD", "COMPLETED", "2026-02-14T10:00:00.000Z", [
        line("oa-l1", "Croissant", "VARCROISS", "Regular", "4", 375, "USD"),
    ], source="Square Point of Sale", tenders=[("CASH", None)]),
]

REFUNDS = [
    {"id": "REF1USDWEB", "status": "COMPLETED", "location_id": "L1MAINST0001", "amount_money": money(500, "USD"),
     "payment_id": "PAY-ORD2USDWEB", "order_id": "ORD2USDWEB", "reason": "Damaged in transit",
     "destination_type": "CARD", "processing_fee": [{"effective_at": "2026-03-12T10:00:00.000Z",
                                                    "type": "INITIAL", "amount_money": money(-15, "USD")}],
     "created_at": "2026-03-12T10:00:00.000Z", "updated_at": "2026-03-12T10:05:00.000Z"},
    {"id": "REF2KWD", "status": "COMPLETED", "location_id": "L3KUWAIT0003", "amount_money": money(2000, "KWD"),
     "payment_id": "PAY-ORD6KWDPOP", "order_id": "ORD6KWDPOP", "reason": "Customer request",
     "destination_type": "CARD", "created_at": "2023-07-01T08:00:00.000Z", "updated_at": "2023-07-01T08:01:00.000Z"},
    {"id": "REF3UNLINKED", "status": "COMPLETED", "location_id": "L1MAINST0001", "amount_money": money(1500, "USD"),
     "unlinked": True, "destination_type": "CASH", "reason": "Goodwill", "created_at": "2026-04-20T14:00:00.000Z",
     "updated_at": "2026-04-20T14:00:00.000Z"},
    {"id": "REF4REJECT", "status": "REJECTED", "location_id": "L1MAINST0001", "amount_money": money(200, "USD"),
     "payment_id": "PAY-ORD1USDPOS", "order_id": "ORD1USDPOS", "reason": "Duplicate", "destination_type": "CARD",
     "created_at": "2026-02-04T15:04:05.000Z", "updated_at": "2026-02-04T16:00:00.000Z"},
]


def variation(vid, item_id, name, sku, price, cur, track, pricing="FIXED_PRICING"):
    vd = {"item_id": item_id, "name": name, "sku": sku, "ordinal": 1, "pricing_type": pricing,
          "track_inventory": track, "sellable": True, "stockable": True}
    if pricing == "FIXED_PRICING":
        vd["price_money"] = money(price, cur)
    return {"type": "ITEM_VARIATION", "id": vid, "version": 1700000000000, "is_deleted": False,
            "present_at_all_locations": True, "item_variation_data": vd}


def item(iid, name, created, updated, variations, product_type="REGULAR", archived=False, categories=("CATDRINKS",)):
    for v in variations:
        v["created_at"] = created
        v["updated_at"] = updated
    data = {"name": name, "product_type": product_type, "variations": variations, "is_archived": archived,
            "categories": [{"id": c, "ordinal": 0} for c in categories]}
    return {"type": "ITEM", "id": iid, "version": 1700000000000, "is_deleted": False,
            "present_at_all_locations": True, "created_at": created, "updated_at": updated, "item_data": data}


CATALOG = [
    item("ITLATTE", "Latte", "2024-01-05T10:00:00.000Z", "2026-01-05T10:00:00.000Z", [
        variation("VARLATTE_S", "ITLATTE", "Small", "LAT-S", 400, "USD", True),
        variation("VARLATTE_L", "ITLATTE", "Large", "LAT-L", 450, "USD", True)]),
    item("ITCROISS", "Croissant", "2024-01-05T10:00:00.000Z", "2025-11-01T10:00:00.000Z", [
        variation("VARCROISS", "ITCROISS", "Regular", "CRO-1", 375, "USD", False)], categories=("CATFOOD",)),
    item("ITBEANS", "Coffee Beans", "2024-02-01T10:00:00.000Z", "2026-02-01T10:00:00.000Z", [
        variation("VARBEANS_KG", "ITBEANS", "1 kg", "BEAN-1KG", 2400, "USD", True),
        variation("VARBEANS_LB", "ITBEANS", "By weight", "BEAN-W", None, "USD", True, pricing="VARIABLE_PRICING")]),
    item("ITMATCHA", "Matcha", "2024-03-01T00:00:00.000Z", "2026-01-15T00:00:00.000Z", [
        variation("VARMATCHA", "ITMATCHA", "Regular", "MAT-1", 1200, "JPY", True)]),
    item("ITDATES", "Dates Box", "2023-05-01T00:00:00.000Z", "2025-06-01T00:00:00.000Z", [
        variation("VARDATES", "ITDATES", "Box", "DAT-BOX", 1250, "KWD", False)], categories=("CATFOOD",)),
    item("ITQAHWA", "Qahwa", "2023-05-01T00:00:00.000Z", "2025-06-01T00:00:00.000Z", [
        variation("VARQAHWA", "ITQAHWA", "Cup", "QAH-1", 375, "KWD", False)]),
    item("ITMUG", "Mug", "2022-01-01T00:00:00.000Z", "2024-03-01T00:00:00.000Z", [
        variation("VARMUG", "ITMUG", "Regular", "MUG-1", 1800, "USD", False)], archived=True, categories=()),
]

INVENTORY = [
    {"catalog_object_id": oid, "catalog_object_type": "ITEM_VARIATION", "state": state, "location_id": loc,
     "quantity": q, "calculated_at": at}
    for oid, loc, state, q, at in [
        ("VARLATTE_S", "L1MAINST0001", "IN_STOCK", "8", "2026-07-01T00:00:00.000Z"),
        ("VARLATTE_L", "L1MAINST0001", "IN_STOCK", "12", "2026-07-01T00:00:00.000Z"),
        ("VARLATTE_L", "L2TOKYO00002", "IN_STOCK", "3", "2026-07-02T00:00:00.000Z"),
        ("VARLATTE_L", "L1MAINST0001", "SOLD", "40", "2026-07-01T00:00:00.000Z"),
        ("VARBEANS_KG", "L1MAINST0001", "IN_STOCK", "5", "2026-06-01T00:00:00.000Z"),
        ("VARBEANS_LB", "L1MAINST0001", "IN_STOCK", "12.5", "2026-06-01T00:00:00.000Z"),
        ("VARMATCHA", "L2TOKYO00002", "IN_STOCK", "20", "2026-05-01T00:00:00.000Z"),
        ("VARCROISS", "L1MAINST0001", "IN_STOCK", "30", "2026-07-03T00:00:00.000Z"),
    ]
]

CUSTOMERS = [
    {"id": "CUST1", "created_at": "2025-02-01T10:00:00.000Z", "updated_at": "2026-02-03T15:05:00.000Z",
     "given_name": "Ada", "family_name": "Lovelace", "email_address": "ada@example.com",
     "phone_number": "+1-217-555-0101", "address": {"locality": "Springfield", "country": "US"},
     "preferences": {"email_unsubscribed": False}, "creation_source": "DIRECTORY", "group_ids": ["GRPVIP"],
     "segment_ids": ["SEGREG"], "reference_id": "crm-001", "version": 4},
    {"id": "CUST2", "created_at": "2026-03-10T17:55:00.000Z", "updated_at": "2026-03-10T17:55:00.000Z",
     "given_name": "Pat", "family_name": "Doe", "email_address": "pat@example.com",
     "address": {"locality": "Toronto", "country": "CA"}, "preferences": {"email_unsubscribed": True},
     "creation_source": "ONLINE_STORE", "version": 1},
    {"id": "CUST3", "created_at": "2026-05-01T00:00:00.000Z", "updated_at": "2026-06-01T00:00:00.000Z",
     "company_name": "Kiosk Co", "address": {"country": "JP"}, "creation_source": "THIRD_PARTY", "version": 2},
]

if __name__ == "__main__":
    out = Path(__file__).with_name("square.json")
    data = {"merchant": MERCHANT, "locations": LOCATIONS, "orders": ORDERS, "refunds": REFUNDS,
            "catalog": CATALOG, "inventory": INVENTORY, "customers": CUSTOMERS}
    out.write_text(json.dumps(data, indent=1) + "\n")
    print(f"wrote {out}")
