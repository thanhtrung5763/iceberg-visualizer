"""Writes Iceberg tables with Spark (Hadoop catalog) that PyIceberg cannot produce:
merge-on-read position deletes and equality-free v2 deletes, v3 deletion vectors and row lineage,
and the version-hint.text layout. Copies their metadata/ folders to test/fixtures/.

Run with `npm run fixtures:spark` (needs `uv` and Java 11 or 17).
"""
import shutil
from pathlib import Path

from pyspark.sql import SparkSession

ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / "test" / "fixtures"
WAREHOUSE = Path("/tmp/iceberg-visualizer-spark")
ICEBERG = "org.apache.iceberg:iceberg-spark-runtime-3.5_2.12:1.10.0"

if WAREHOUSE.exists():
    shutil.rmtree(WAREHOUSE)

spark = (SparkSession.builder.master("local[2]")
         .config("spark.jars.packages", ICEBERG)
         .config("spark.sql.extensions", "org.apache.iceberg.spark.extensions.IcebergSparkSessionExtensions")
         .config("spark.sql.catalog.h", "org.apache.iceberg.spark.SparkCatalog")
         .config("spark.sql.catalog.h.type", "hadoop")
         .config("spark.sql.catalog.h.warehouse", f"file://{WAREHOUSE}")
         .config("spark.sql.shuffle.partitions", "2")
         .config("spark.ui.enabled", "false")
         .getOrCreate())
spark.sparkContext.setLogLevel("ERROR")
sql = spark.sql


def export(name: str, table: str) -> None:
    src = WAREHOUSE / table.replace(".", "/") / "metadata"
    dst = OUT / name / "metadata"
    if dst.parent.exists():
        shutil.rmtree(dst.parent)
    shutil.copytree(src, dst, ignore=shutil.ignore_patterns(".*.crc"))
    print(f"{name}: {len(list(dst.iterdir()))} files")


# v2 merge-on-read: position delete files, update and merge, compaction (replace)
sql("""CREATE TABLE h.db.v2_mor (id BIGINT, kind STRING, qty INT, at DATE) USING iceberg
       PARTITIONED BY (kind)
       TBLPROPERTIES ('format-version'='2', 'write.delete.mode'='merge-on-read',
                      'write.update.mode'='merge-on-read', 'write.merge.mode'='merge-on-read')""")
for i in range(3):
    sql(f"""INSERT INTO h.db.v2_mor SELECT id, CASE WHEN id % 3 = 0 THEN 'a' WHEN id % 3 = 1 THEN 'b' ELSE 'c' END,
            CAST(id % 17 AS INT), date_add(DATE'2026-03-01', CAST(id % 10 AS INT))
            FROM range({i * 1000}, {(i + 1) * 1000})""")
sql("DELETE FROM h.db.v2_mor WHERE id % 10 = 0")
sql("UPDATE h.db.v2_mor SET qty = qty + 100 WHERE id % 7 = 0")
sql("CALL h.system.rewrite_data_files(table => 'db.v2_mor', options => map('min-input-files','2'))")
sql("DELETE FROM h.db.v2_mor WHERE id < 50")
sql("ALTER TABLE h.db.v2_mor CREATE TAG `before-cleanup`")
export("v2_mor", "db.v2_mor")

# v3: deletion vectors (Puffin), row lineage, Puffin table statistics
sql("""CREATE TABLE h.db.v3_dv (id BIGINT, name STRING, ts TIMESTAMP) USING iceberg
       PARTITIONED BY (days(ts))
       TBLPROPERTIES ('format-version'='3', 'write.delete.mode'='merge-on-read', 'write.update.mode'='merge-on-read')""")
sql("""INSERT INTO h.db.v3_dv SELECT id, concat('n', id), TIMESTAMP'2026-05-01 00:00:00' + make_interval(0,0,0,CAST(id % 4 AS INT))
       FROM range(0, 2000)""")
sql("INSERT INTO h.db.v3_dv SELECT id, concat('m', id), TIMESTAMP'2026-05-06 00:00:00' FROM range(2000, 2500)")
sql("DELETE FROM h.db.v3_dv WHERE id % 9 = 0")
sql("DELETE FROM h.db.v3_dv WHERE id % 11 = 0")
try:
    sql("CALL h.system.compute_table_stats(table => 'db.v3_dv')")
except Exception as e:  # noqa: BLE001 - optional in older runtimes
    print("compute_table_stats unavailable:", e)
export("v3_dv", "db.v3_dv")

spark.stop()
