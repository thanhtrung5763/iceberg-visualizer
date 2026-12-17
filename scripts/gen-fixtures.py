"""Writes small Iceberg tables with PyIceberg and copies their metadata/ folders to test/fixtures/.

Run with `npm run fixtures` (needs `uv`). Each table exercises different metadata features; data files are
not copied, as the extension never reads them.
"""
import datetime as dt
import decimal
import gzip
import shutil
import sys
from pathlib import Path

import pyarrow as pa
from pyiceberg.catalog.sql import SqlCatalog
from pyiceberg.expressions import EqualTo, LessThan
from pyiceberg.partitioning import PartitionField, PartitionSpec
from pyiceberg.schema import Schema
from pyiceberg.table.sorting import SortField, SortOrder
from pyiceberg.transforms import (BucketTransform, DayTransform, HourTransform, IdentityTransform, MonthTransform,
                                  TruncateTransform, YearTransform)
from pyiceberg.types import (BinaryType, BooleanType, DateType, DecimalType, DoubleType, FixedType, FloatType,
                             IntegerType, ListType, LongType, MapType, NestedField, StringType, StructType, TimestampType,
                             TimestamptzType, TimeType)

ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / "test" / "fixtures"
WAREHOUSE = Path("/tmp/iceberg-visualizer-fixtures")

if WAREHOUSE.exists():
    shutil.rmtree(WAREHOUSE)
WAREHOUSE.mkdir(parents=True)
catalog = SqlCatalog("fixtures", uri=f"sqlite:///{WAREHOUSE}/catalog.db", warehouse=f"file://{WAREHOUSE}")
catalog.create_namespace("db")

T0 = dt.datetime(2026, 1, 1, tzinfo=dt.timezone.utc)


def export(name: str, table) -> None:
    src = Path(table.location().removeprefix("file://")) / "metadata"
    dst = OUT / name / "metadata"
    if dst.parent.exists():
        shutil.rmtree(dst.parent)
    shutil.copytree(src, dst)
    print(f"{name}: {len(list(dst.iterdir()))} files")


# --- v1: unpartitioned, format version 1 -------------------------------------------------------------
def v1_simple():
    schema = Schema(
        NestedField(1, "id", LongType(), required=True),
        NestedField(2, "name", StringType()),
        NestedField(3, "score", DoubleType()),
    )
    t = catalog.create_table("db.v1_simple", schema, properties={"format-version": "1"})
    for batch in range(3):
        n = 50
        t.append(pa.Table.from_pylist(
            [{"id": batch * n + i, "name": f"user{batch * n + i}", "score": (batch * n + i) * 0.5 if i % 7 else None}
             for i in range(n)],
            schema=t.schema().as_arrow()))
    export("v1_simple", t)


# --- v2: schema + partition evolution, overwrite, delete, branch and tag ------------------------------
def v2_evolution():
    schema = Schema(
        NestedField(1, "id", IntegerType(), required=True),
        NestedField(2, "ts", TimestamptzType(), required=True),
        NestedField(3, "category", StringType()),
        NestedField(4, "amount", DoubleType()),
        NestedField(5, "note", StringType()),
    )
    spec = PartitionSpec(PartitionField(source_id=2, field_id=1000, transform=DayTransform(), name="ts_day"))
    order = SortOrder(SortField(source_id=1, transform=IdentityTransform()))
    t = catalog.create_table("db.v2_evolution", schema, partition_spec=spec, sort_order=order,
                             properties={"format-version": "2", "write.target-file-size-bytes": "134217728",
                                         "history.expire.max-snapshot-age-ms": "432000000",
                                         "commit.manifest-merge.enabled": "false"})

    def rows(start, n, days, cat_fn=lambda i: ["books", "games", "music"][i % 3]):
        return [{"id": start + i, "ts": T0 + dt.timedelta(days=days[i % len(days)], hours=i % 24),
                 "category": cat_fn(i), "amount": round((start + i) * 1.25, 2), "note": None if i % 5 else "promo"}
                for i in range(n)]

    arrow = lambda r: pa.Table.from_pylist(r, schema=t.schema().as_arrow())
    t.append(arrow(rows(0, 120, [0, 1, 2])))
    t.append(arrow(rows(120, 80, [2, 3])))
    t.append(arrow(rows(200, 40, [4])))
    t.manage_snapshots().create_tag(t.current_snapshot().snapshot_id, "v1.0-release").commit()

    # schema evolution: add a column, rename one, widen int -> long, drop one
    with t.update_schema() as u:
        u.add_column("region", StringType(), doc="Sales region")
        u.rename_column("amount", "total")
        u.update_column("id", field_type=LongType())
        u.delete_column("note")
    arrow = lambda r: pa.Table.from_pylist(r, schema=t.schema().as_arrow())

    def rows2(start, n, days):
        return [{"id": start + i, "ts": T0 + dt.timedelta(days=days[i % len(days)], hours=i % 24),
                 "category": ["books", "games", "music", "film"][i % 4], "total": round((start + i) * 1.5, 2),
                 "region": ["eu", "us", "apac"][i % 3]} for i in range(n)]

    t.append(arrow(rows2(240, 90, [5, 6])))

    # partition evolution: day(ts) -> also bucket(8, id) and identity(category)
    with t.update_spec() as u:
        u.add_field("id", BucketTransform(8), "id_bucket")
        u.add_field("category", IdentityTransform(), "category")
    t.append(arrow(rows2(330, 160, [7, 8])))

    # a branch with its own commits
    main_head = t.current_snapshot().snapshot_id
    t.manage_snapshots().create_branch(main_head, "audit").commit()
    t.append(arrow(rows2(1000, 30, [9])), branch="audit")

    # delete (copy-on-write rewrites affected files) and overwrite
    t.delete(LessThan("id", 60))
    t.overwrite(arrow(rows2(2000, 50, [10])), overwrite_filter=EqualTo("category", "film"))
    t.append(arrow(rows2(3000, 25, [11])))
    with t.transaction() as tx:
        tx.set_properties({"owner": "analytics", "comment": "fixture table"})
    export("v2_evolution", t)


# --- v2: many types; partition transforms over them ---------------------------------------------------
def v2_types():
    schema = Schema(
        NestedField(1, "b", BooleanType()),
        NestedField(2, "i", IntegerType()),
        NestedField(3, "l", LongType()),
        NestedField(4, "f", FloatType()),
        NestedField(5, "d", DoubleType()),
        NestedField(6, "dec", DecimalType(10, 2)),
        NestedField(7, "dt", DateType()),
        NestedField(8, "tm", TimeType()),
        NestedField(9, "ts", TimestampType()),
        NestedField(10, "tstz", TimestamptzType()),
        NestedField(11, "s", StringType()),
        NestedField(12, "bin", BinaryType()),
        NestedField(13, "fx", FixedType(4)),
        NestedField(14, "tags", ListType(element_id=15, element_type=StringType(), element_required=False)),
        NestedField(16, "attrs", MapType(key_id=17, key_type=StringType(), value_id=18, value_type=LongType(),
                                         value_required=False)),
        NestedField(19, "addr", StructType(NestedField(20, "city", StringType()), NestedField(21, "zip", IntegerType()))),
    )
    spec = PartitionSpec(
        PartitionField(7, 1000, YearTransform(), "dt_year"),
        PartitionField(9, 1001, MonthTransform(), "ts_month"),
        PartitionField(10, 1002, HourTransform(), "tstz_hour"),
        PartitionField(11, 1003, TruncateTransform(2), "s_trunc"),
        PartitionField(2, 1004, BucketTransform(4), "i_bucket"),
        PartitionField(1, 1005, IdentityTransform(), "b"),
        PartitionField(6, 1006, IdentityTransform(), "dec"),
    )
    t = catalog.create_table("db.v2_types", schema, partition_spec=spec, properties={"format-version": "2"})
    rows = []
    for k in range(24):
        rows.append({
            "b": k % 2 == 0, "i": k * 1000 - 5000, "l": k * 10_000_000_000, "f": k / 3, "d": -k * 1.5,
            "dec": decimal.Decimal(f"{k * 12.34:.2f}"), "dt": dt.date(2020 + k % 3, 1 + k % 12, 1),
            "tm": dt.time(k % 24, 30, 15), "ts": dt.datetime(2025, 1 + k % 12, 3, 4, 5, 6),
            "tstz": T0 + dt.timedelta(hours=k % 3), "s": ["alpha", "beta", "gamma", "ångström"][k % 4],
            "bin": bytes([k, 255 - k]), "fx": bytes([k, k, k, k]), "tags": [f"t{k}", "x"],
            "attrs": {"a": k, "b": None}, "addr": {"city": "Hà Nội" if k % 2 else "Paris", "zip": 10000 + k},
        })
    t.append(pa.Table.from_pylist(rows, schema=t.schema().as_arrow()))
    export("v2_types", t)


# --- v2: manifests written with each Avro codec --------------------------------------------------------
def v2_codecs():
    schema = Schema(NestedField(1, "id", LongType(), required=True), NestedField(2, "v", StringType()))
    t = catalog.create_table("db.v2_codecs", schema, properties={"format-version": "2"})
    for i, codec in enumerate(["null", "gzip", "snappy", "zstd"]):
        with t.transaction() as tx:
            tx.set_properties({"write.avro.compression-codec": codec})
        t.append(pa.Table.from_pylist([{"id": i * 10 + j, "v": codec} for j in range(10)], schema=t.schema().as_arrow()))
    export("v2_codecs", t)


# --- v2: gzip-compressed metadata JSON (copied from v1_simple and gzipped) -----------------------------
def gzip_metadata():
    src = OUT / "v1_simple" / "metadata"
    dst = OUT / "gzip_metadata" / "metadata"
    if dst.parent.exists():
        shutil.rmtree(dst.parent)
    shutil.copytree(src, dst)
    for f in dst.glob("*.metadata.json"):
        stem = f.name.removesuffix(".metadata.json")
        (dst / f"{stem}.gz.metadata.json").write_bytes(gzip.compress(f.read_bytes(), mtime=0))
        f.unlink()
    print(f"gzip_metadata: {len(list(dst.iterdir()))} files")


# --- many commits: used by perf tests and to check scale; not committed --------------------------------
def big(n_commits: int):
    schema = Schema(NestedField(1, "id", LongType(), required=True), NestedField(2, "k", StringType()))
    spec = PartitionSpec(PartitionField(2, 1000, IdentityTransform(), "k"))
    t = catalog.create_table("db.big", schema, partition_spec=spec,
                             properties={"format-version": "2", "commit.manifest-merge.enabled": "false"})
    for c in range(n_commits):
        t.append(pa.Table.from_pylist([{"id": c * 100 + j, "k": f"p{j % 20}"} for j in range(100)],
                                      schema=t.schema().as_arrow()))
    dst = ROOT / "bench" / "big" / "metadata"
    if dst.parent.exists():
        shutil.rmtree(dst.parent)
    shutil.copytree(Path(t.location().removeprefix("file://")) / "metadata", dst)
    print(f"big: {len(list(dst.iterdir()))} files")


if __name__ == "__main__":
    if "--big" in sys.argv:
        big(int(sys.argv[sys.argv.index("--big") + 1]))
    else:
        v1_simple()
        v2_evolution()
        v2_types()
        v2_codecs()
        gzip_metadata()
