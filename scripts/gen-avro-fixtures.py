"""Writes small, deterministic Avro files for the Avro viewer's tests to test/fixtures/avro/.

Run with:
    uv run --python 3.12 --with fastavro --with cramjam --with backports.zstd python scripts/gen-avro-fixtures.py

Every value is fixed or comes from a seeded random generator, so reruns give the same rows (file bytes differ
only in the random sync markers, which we also pin). Logical types are written as native Python values where
fastavro can encode them (date, time, datetime, Decimal, UUID) so fastavro, not this script, does the encoding.
fastavro 1.x has no writer for timestamp-nanos / local-timestamp-nanos, uuid on fixed or duration, so those are
written as their raw long / fixed bytes (fastavro passes raw values through unchanged).
"""
import datetime as dt
import decimal
import json
import random
import struct
import uuid
from pathlib import Path

import fastavro

ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / "test" / "fixtures" / "avro"
OUT.mkdir(parents=True, exist_ok=True)
UTC = dt.timezone.utc
SYNC = bytes(range(16))  # fixed sync marker -> byte-identical reruns


def write(name, schema, records, codec="null", sync_interval=16000, metadata=None):
    path = OUT / name
    with path.open("wb") as f:
        fastavro.writer(f, fastavro.parse_schema(schema), records, codec=codec, sync_interval=sync_interval,
                        metadata=metadata or {}, sync_marker=SYNC)
    with path.open("rb") as f:
        blocks = sum(1 for _ in fastavro.block_reader(f))
    with path.open("rb") as f:
        rows = sum(1 for _ in fastavro.reader(f))
    print(f"{name:24} codec={codec:10} rows={rows:6} blocks={blocks:4} bytes={path.stat().st_size}")


def dec_bytes(p, s):
    return {"type": "bytes", "logicalType": "decimal", "precision": p, "scale": s}


def duration(months, days, millis):
    return struct.pack("<III", months, days, millis)


# ---------------------------------------------------------------- all_types.avro
ADDRESS = {
    "type": "record", "name": "Address", "doc": "A postal address",
    "fields": [
        {"name": "street", "type": "string"},
        {"name": "city", "type": "string"},
        {"name": "zip", "type": ["null", "int"], "default": None},
    ],
}
PLAN = {"type": "enum", "name": "Plan", "symbols": ["FREE", "PRO", "ENTERPRISE"], "doc": "Subscription plan"}
ALL_TYPES = {
    "type": "record", "name": "AllTypes", "namespace": "com.example", "doc": "Every Avro type",
    "fields": [
        {"name": "id", "type": "long", "doc": "Row number"},
        {"name": "flag", "type": "boolean"},
        {"name": "i32", "type": "int"},
        {"name": "i64", "type": "long"},
        {"name": "f32", "type": "float"},
        {"name": "f64", "type": "double"},
        {"name": "str", "type": "string", "doc": "It's a string"},
        {"name": "raw", "type": "bytes"},
        {"name": "opt_int", "type": ["null", "int"], "default": None},
        {"name": "opt_str", "type": ["null", "string"], "default": None, "aliases": ["maybe_str"]},
        {"name": "opt_double", "type": ["null", "double"], "default": None},
        {"name": "plan", "type": PLAN, "default": "FREE"},
        {"name": "hash", "type": {"type": "fixed", "name": "MD5", "size": 16}},
        {"name": "tags", "type": {"type": "array", "items": "string"}},
        {"name": "attrs", "type": {"type": "map", "values": "long"}},
        {"name": "home", "type": ADDRESS},
        {"name": "work", "type": ["null", "Address"], "default": None},
        {"name": "billing", "type": "com.example.Address"},
        {"name": "int_or_str", "type": ["int", "string"]},
        {"name": "contact", "type": ["null",
                                     {"type": "record", "name": "Email", "fields": [{"name": "address", "type": "string"}]},
                                     {"type": "record", "name": "Phone", "fields": [
                                         {"name": "number", "type": "string"}, {"name": "ext", "type": ["null", "int"]}]}]},
        {"name": "history", "type": {"type": "array", "items": {
            "type": "record", "name": "Event", "fields": [
                {"name": "at", "type": {"type": "long", "logicalType": "timestamp-millis"}},
                {"name": "plan", "type": "Plan"},
                {"name": "amount", "type": dec_bytes(10, 2)},
            ]}}},
        {"name": "day", "type": {"type": "int", "logicalType": "date"}},
        {"name": "t_ms", "type": {"type": "int", "logicalType": "time-millis"}},
        {"name": "t_us", "type": {"type": "long", "logicalType": "time-micros"}},
        {"name": "ts_ms", "type": {"type": "long", "logicalType": "timestamp-millis"}},
        {"name": "ts_us", "type": {"type": "long", "logicalType": "timestamp-micros"}},
        {"name": "ts_ns", "type": {"type": "long", "logicalType": "timestamp-nanos"}},
        {"name": "lts_ms", "type": {"type": "long", "logicalType": "local-timestamp-millis"}},
        {"name": "lts_us", "type": {"type": "long", "logicalType": "local-timestamp-micros"}},
        {"name": "lts_ns", "type": {"type": "long", "logicalType": "local-timestamp-nanos"}},
        {"name": "dec", "type": dec_bytes(10, 2)},
        {"name": "dec_fixed", "type": {"type": "fixed", "name": "Dec18", "size": 8, "logicalType": "decimal",
                                       "precision": 18, "scale": 4}},
        {"name": "opt_dec", "type": ["null", dec_bytes(10, 2)], "default": None},
        {"name": "uid", "type": {"type": "string", "logicalType": "uuid"}},
        {"name": "uid_fixed", "type": {"type": "fixed", "name": "Uuid16", "size": 16, "logicalType": "uuid"}},
        {"name": "dur", "type": {"type": "fixed", "name": "Duration", "size": 12, "logicalType": "duration"}},
        {"name": "opt_ts", "type": ["null", {"type": "long", "logicalType": "timestamp-micros"}], "default": None},
    ],
}

D = decimal.Decimal
U1 = uuid.UUID("123e4567-e89b-12d3-a456-426614174000")
rows = [
    # Row 0: hand-picked values the tests assert exactly.
    {
        "id": 0, "flag": True, "i32": 2147483647, "i64": 9007199254740993, "f32": 0.1, "f64": 0.1,
        "str": 'héllo, "world"', "raw": bytes(range(40)), "opt_int": None, "opt_str": None, "opt_double": None,
        "plan": "PRO", "hash": bytes.fromhex("d41d8cd98f00b204e9800998ecf8427e"),
        "tags": ["a", "b"], "attrs": {"x": 1, "y": -2},
        "home": {"street": "1 Rue de Rivoli", "city": "Paris", "zip": 75001},
        "work": None, "billing": {"street": "Main St", "city": "Springfield", "zip": None},
        "int_or_str": 42, "contact": None,
        "history": [{"at": dt.datetime(2024, 1, 2, 3, 4, 5, 678000, tzinfo=UTC), "plan": "FREE", "amount": D("9.99")}],
        "day": dt.date(2024, 2, 29), "t_ms": dt.time(13, 45, 30, 123000), "t_us": dt.time(23, 59, 59, 999999),
        "ts_ms": dt.datetime(2024, 1, 2, 3, 4, 5, 678000, tzinfo=UTC),
        "ts_us": dt.datetime(1969, 12, 31, 23, 59, 59, 999999, tzinfo=UTC),
        "ts_ns": 1700000000123456789, "lts_ms": dt.datetime(2024, 6, 1, 12, 0, 0),
        "lts_us": dt.datetime(2000, 1, 1, 0, 0, 0, 1), "lts_ns": -1,
        "dec": D("-12345678.90"), "dec_fixed": D("-99999999999999.9999"), "opt_dec": None,
        "uid": "123E4567-E89B-12D3-A456-426614174000", "uid_fixed": U1.bytes, "dur": duration(1, 2, 3004),
        "opt_ts": None,
    },
    # Row 1: zeros, minimums, specials, every nullable set.
    {
        "id": 1, "flag": False, "i32": -2147483648, "i64": -9007199254740993, "f32": float("nan"),
        "f64": float("-inf"), "str": "", "raw": b"", "opt_int": 0, "opt_str": "", "opt_double": 1e21,
        "plan": "ENTERPRISE", "hash": bytes(16), "tags": [], "attrs": {},
        "home": {"street": "", "city": "Tokyo", "zip": None},
        "work": {"street": "2 Chome", "city": "Osaka", "zip": 5300001},
        "billing": {"street": "Main St", "city": "Springfield", "zip": 12345},
        "int_or_str": "forty-two", "contact": {"number": "+1-555-0100", "ext": 7},
        "history": [],
        "day": dt.date(1970, 1, 1), "t_ms": dt.time(0, 0, 0), "t_us": dt.time(0, 0, 0, 500000),
        "ts_ms": dt.datetime(1970, 1, 1, tzinfo=UTC), "ts_us": dt.datetime(2024, 3, 10, 8, 0, 0, 500000, tzinfo=UTC),
        "ts_ns": 0, "lts_ms": dt.datetime(1999, 12, 31, 23, 59, 59, 999000),
        "lts_us": dt.datetime(1970, 1, 1), "lts_ns": 1500,
        "dec": D("0.05"), "dec_fixed": D("0.0001"), "opt_dec": D("-0.01"),
        "uid": "00000000-0000-0000-0000-000000000000", "uid_fixed": bytes(16), "dur": duration(0, 0, 0),
        "opt_ts": dt.datetime(2001, 9, 9, 1, 46, 40, tzinfo=UTC),
    },
    # Row 2: more negatives and old dates.
    {
        "id": 2, "flag": True, "i32": -1, "i64": -1, "f32": float("inf"), "f64": -0.0, "str": "日本語",
        "raw": b"\xff", "opt_int": -5, "opt_str": "x", "opt_double": float("nan"),
        "plan": "FREE", "hash": bytes([255] * 16), "tags": ["only"], "attrs": {"big": 9007199254740993},
        "home": {"street": "s", "city": "c", "zip": 1}, "work": None,
        "billing": {"street": "b", "city": "d", "zip": None},
        "int_or_str": -7, "contact": {"address": "a@example.com"},
        "history": [{"at": dt.datetime(1960, 5, 6, 7, 8, 9, tzinfo=UTC), "plan": "ENTERPRISE", "amount": D("-0.50")},
                    {"at": dt.datetime(2030, 1, 1, tzinfo=UTC), "plan": "PRO", "amount": D("100")}],
        "day": dt.date(1900, 1, 1), "t_ms": dt.time(23, 59, 59, 999000), "t_us": dt.time(12, 0, 0, 1),
        "ts_ms": dt.datetime(1900, 1, 1, 0, 0, 0, 1000, tzinfo=UTC),
        "ts_us": dt.datetime(9999, 12, 31, 23, 59, 59, 999999, tzinfo=UTC),
        "ts_ns": -1, "lts_ms": dt.datetime(1, 1, 1), "lts_us": dt.datetime(2024, 2, 29, 12, 30, 45, 123400),
        "lts_ns": 86400000000000,
        "dec": D("12"), "dec_fixed": D("12345678901234.5678"), "opt_dec": D("99999999.99"),
        "uid": str(uuid.UUID(int=2 ** 128 - 1)), "uid_fixed": bytes([0xab] * 16), "dur": duration(1000, 31, 4),
        "opt_ts": None,
    },
]
rng = random.Random(42)
CITIES = ["Paris", "Berlin", "Lisbon", "Hanoi", "Lima", "Oslo"]
for n in range(3, 50):
    base = dt.datetime(2020, 1, 1, tzinfo=UTC) + dt.timedelta(seconds=rng.randrange(0, 5 * 365 * 86400),
                                                              microseconds=rng.randrange(0, 1000000))
    rows.append({
        "id": n, "flag": n % 2 == 0, "i32": rng.randint(-1000, 1000), "i64": rng.randint(-10 ** 12, 10 ** 12),
        "f32": round(rng.uniform(-100, 100), 2), "f64": rng.uniform(-1e6, 1e6), "str": f"row-{n}",
        "raw": rng.randbytes(rng.randrange(0, 8)),
        "opt_int": None if n % 3 == 0 else rng.randint(0, 99),
        "opt_str": None if n % 4 == 0 else rng.choice(CITIES),
        "opt_double": None if n % 5 == 0 else rng.uniform(0, 1),
        "plan": rng.choice(PLAN["symbols"]), "hash": rng.randbytes(16),
        "tags": rng.sample(["red", "green", "blue", "cyan"], rng.randrange(0, 4)),
        "attrs": {f"k{j}": rng.randint(0, 100) for j in range(rng.randrange(0, 3))},
        "home": {"street": f"{n} Main St", "city": rng.choice(CITIES), "zip": None if n % 6 == 0 else 10000 + n},
        "work": None if n % 2 else {"street": f"{n} Office Rd", "city": rng.choice(CITIES), "zip": None},
        "billing": {"street": f"{n} Bill Ave", "city": rng.choice(CITIES), "zip": n},
        "int_or_str": n if n % 2 else f"s{n}",
        "contact": [None, {"address": f"u{n}@example.com"}, {"number": f"555-{n:04d}", "ext": None}][n % 3],
        "history": [{"at": base, "plan": rng.choice(PLAN["symbols"]), "amount": D(rng.randrange(-10000, 10000)) / 100}
                    for _ in range(rng.randrange(0, 3))],
        "day": base.date(), "t_ms": base.time().replace(microsecond=base.microsecond // 1000 * 1000),
        "t_us": base.time(), "ts_ms": base.replace(microsecond=base.microsecond // 1000 * 1000), "ts_us": base,
        "ts_ns": int(base.timestamp()) * 10 ** 9 + base.microsecond * 1000 + rng.randrange(0, 1000),
        "lts_ms": base.replace(tzinfo=None, microsecond=base.microsecond // 1000 * 1000),
        "lts_us": base.replace(tzinfo=None), "lts_ns": rng.randrange(0, 10 ** 18),
        "dec": D(rng.randrange(-10 ** 10 + 1, 10 ** 10)) / 100,
        "dec_fixed": D(rng.randrange(-10 ** 17, 10 ** 17)) / 10000,
        "opt_dec": None if n % 3 == 1 else D(rng.randrange(-10 ** 6, 10 ** 6)) / 100,
        "uid": str(uuid.UUID(bytes=rng.randbytes(16), version=4)), "uid_fixed": rng.randbytes(16),
        "dur": duration(rng.randrange(0, 24), rng.randrange(0, 31), rng.randrange(0, 86400000)),
        "opt_ts": None if n % 2 else base,
    })
write("all_types.avro", ALL_TYPES, rows, codec="deflate", sync_interval=4000, metadata={"writer": "gen-avro-fixtures"})

# ---------------------------------------------------------------- codec_*.avro
SIMPLE = {
    "type": "record", "name": "Simple", "fields": [
        {"name": "id", "type": "long"},
        {"name": "name", "type": "string"},
        {"name": "score", "type": ["null", "double"], "default": None},
        {"name": "tags", "type": {"type": "array", "items": "string"}},
    ],
}
rng = random.Random(7)
WORDS = ["alpha", "beta", "gamma", "delta", "epsilon", "zeta", "eta", "theta", "iota", "kappa"]
simple_rows = [{
    "id": n, "name": f"{rng.choice(WORDS)}-{n}" * rng.randrange(1, 4),
    "score": None if n % 7 == 0 else round(rng.uniform(0, 100), 3),
    "tags": rng.sample(WORDS, rng.randrange(0, 5)),
} for n in range(1000)]
for codec in ["null", "deflate", "snappy", "zstandard"]:
    write(f"codec_{codec}.avro", SIMPLE, simple_rows, codec=codec, sync_interval=1000)

# ---------------------------------------------------------------- not_record.avro
write("not_record.avro", "long", [n * n - 50 for n in range(100)])

# ---------------------------------------------------------------- empty.avro
write("empty.avro", SIMPLE, [])

# ---------------------------------------------------------------- big_ids.avro
BIG = [0, 1, -1, 2 ** 53 - 1, 2 ** 53, 2 ** 53 + 1, -(2 ** 53) - 1, 2 ** 63 - 1, -(2 ** 63), 4611686018427387904,
       -4611686018427387905, 1234567890123456789]
write("big_ids.avro", {"type": "record", "name": "Big", "fields": [
    {"name": "id", "type": "long"}, {"name": "label", "type": "string"}]},
    [{"id": v, "label": str(v)} for v in BIG])

# ---------------------------------------------------------------- trips.avro
TRIPS = {
    "type": "record", "name": "Trip", "namespace": "demo.taxi", "doc": "Taxi trips (synthetic)",
    "fields": [
        {"name": "trip_id", "type": "long"},
        {"name": "pickup", "type": {"type": "long", "logicalType": "timestamp-micros"}},
        {"name": "dropoff", "type": {"type": "long", "logicalType": "timestamp-micros"}},
        {"name": "passengers", "type": "int"},
        {"name": "distance_km", "type": "double"},
        {"name": "fare", "type": dec_bytes(10, 2)},
        {"name": "payment", "type": {"type": "enum", "name": "Payment", "symbols": ["card", "cash", "app"]}},
        {"name": "zone", "type": "string"},
        {"name": "tags", "type": {"type": "array", "items": "string"}},
        {"name": "driver", "type": {"type": "record", "name": "Driver", "fields": [
            {"name": "id", "type": "int"}, {"name": "name", "type": "string"},
            {"name": "rating", "type": ["null", "float"], "default": None}]}},
        {"name": "notes", "type": ["null", "string"], "default": None, "doc": "Free-text notes, mostly empty"},
    ],
}
rng = random.Random(2024)
ZONES = ["Midtown", "Downtown", "Airport", "Harbor", "Old Town", "University", "Riverside", "Uptown"]
FIRST = ["Ana", "Bao", "Chen", "Dara", "Eli", "Femi", "Gia", "Hugo", "Ines", "Jon"]
LAST = ["Nguyen", "Smith", "Garcia", "Kim", "Okafor", "Rossi", "Silva", "Novak"]
DRIVERS = [{"id": 1000 + k, "name": f"{rng.choice(FIRST)} {rng.choice(LAST)}",
            "rating": None if k % 9 == 0 else round(rng.uniform(3.5, 5.0), 1)} for k in range(120)]
TAGS = ["night", "airport", "shared", "long", "accessible", "pet"]
start = dt.datetime(2024, 1, 1, tzinfo=UTC)
trips = []
for n in range(20000):
    pickup = start + dt.timedelta(seconds=n * 130 + rng.randrange(0, 120), microseconds=rng.randrange(0, 1000000))
    km = round(rng.lognormvariate(1.2, 0.7), 2)
    trips.append({
        "trip_id": 5_000_000 + n, "pickup": pickup,
        "dropoff": pickup + dt.timedelta(seconds=int(km * rng.uniform(90, 240)) + 60, microseconds=rng.randrange(0, 1000000)),
        "passengers": rng.choices([1, 2, 3, 4, 5, 6], [60, 20, 8, 6, 4, 2])[0], "distance_km": km,
        "fare": (D("3.50") + D(str(km)) * D("1.75")).quantize(D("0.01")),
        "payment": rng.choices(["card", "cash", "app"], [6, 2, 3])[0], "zone": rng.choice(ZONES),
        "tags": rng.sample(TAGS, rng.choices([0, 1, 2], [70, 25, 5])[0]), "driver": rng.choice(DRIVERS),
        "notes": rng.choice(["left umbrella", "requested quiet ride", "card declined, paid cash", "detour"])
        if rng.random() < 0.03 else None,
    })
write("trips.avro", TRIPS, trips, codec="deflate", sync_interval=32000)

# ---------------------------------------------------------------- trips_v2.avro (for compare)
# A later version of trips.avro: first 2,000 trips, with rows 0-9 removed, every 100th fare changed,
# 25 new trips appended, `notes` dropped, `passengers` widened to long, a `tip` column added.
TRIPS_V2 = json.loads(json.dumps(TRIPS))
TRIPS_V2["fields"] = [f for f in TRIPS_V2["fields"] if f["name"] != "notes"]
for f in TRIPS_V2["fields"]:
    if f["name"] == "passengers":
        f["type"] = "long"
TRIPS_V2["fields"].append({"name": "tip", "type": ["null", dec_bytes(10, 2)], "default": None})
v2 = []
for n, t in enumerate(trips[:2000]):
    if n < 10:
        continue
    r = {k: v for k, v in t.items() if k != "notes"}
    if n % 100 == 0:
        r["fare"] = (r["fare"] + D("1.00")).quantize(D("0.01"))
    r["tip"] = None if n % 3 else D("2.00")
    v2.append(r)
for k in range(25):
    r = dict(v2[k])
    r["trip_id"] = 6_000_000 + k
    v2.append(r)
write("trips_v2.avro", TRIPS_V2, v2, codec="snappy", sync_interval=32000)
