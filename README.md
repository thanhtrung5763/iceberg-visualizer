# Iceberg Visualizer for VS Code

Explore an Apache Iceberg table from its `metadata/` folder: snapshots and branches, schema and partition
evolution, manifests, data and delete files, column statistics, and maintenance hints. It also includes an
[Avro Viewer](#avro-viewer) that opens any `.avro` file as a searchable, sortable table.

The extension only reads the folder. It needs no catalog, Spark, cloud credentials or data files, so it works on a
folder copied from S3, HDFS or a local warehouse, over Remote-SSH, and in VS Code for the Web.

![Overview of a table: totals, health hints, branches and tags, recent commits and metadata history](media/screenshots/overview.png)

## Open a table

- **Explorer:** right-click the table folder, its `metadata/` folder, or a `*.metadata.json`, then choose
  **Open in Iceberg Visualizer**.
- **Command palette:** run **Iceberg: Open Metadata Folder…**.
- **From a metadata file:** open it with **Open With… → Iceberg Visualizer**, or use the graph button in the
  editor title bar. The visualizer starts at that version.
- **Another table in the same window:** use **📂 Open table…** in the top bar, which also lists recent tables.

Only the `metadata/` folder is needed; the data files are never read.

Every view of the same folder shares one session and cache. When a new commit writes a metadata file, the view
switches to it, or offers to if you are looking at an older version.

## Views

| View | What it shows |
|---|---|
| **Overview** | Location, UUID, format version, current totals, branches and tags with retention, properties, metadata history, Puffin statistics (NDV per column), and health hints |
| **Snapshots** | History graph with one lane per branch, coloured by operation, with tag and branch labels and dimmed unreachable snapshots. Spacing is by order or by commit time; zoom with Ctrl/⌘+wheel. Below it, a table of every snapshot and the selected snapshot's summary. Shift-click a second snapshot to compare. |
| **Tree** | Every metadata version → snapshots, branches and tags, schemas, specs and statistics files → manifest list → manifests → files, each read only when its node opens. Selecting a version or snapshot drives every other view, and a selection made elsewhere is revealed here. Filter, keyboard navigation, and a right-click menu on each node. |
| **Graph** | A node-link canvas in the style of JSON Crack. *Table* mode draws metadata → snapshots → manifest list → manifests → files as cards that load as you open them. *JSON* mode draws the metadata file, a manifest list or a manifest as written. Pan, zoom, minimap, search, collapse, keyboard navigation, and export to SVG. |
| **Files** | Every data and delete file of a snapshot in a scrolling table: live files, files changed by the snapshot, or all manifest entries. Filter, sort, and open a file to see its partition values and per-column stats (value, null and NaN counts, sizes, decoded lower and upper bounds). |
| **Schema** | Field tree for each schema id (nested structs, lists and maps, identifier fields, partition and sort sources, v3 defaults), diffed by field id against another schema: added, dropped, renamed, type promoted, required/optional |
| **Partitions** | Partition specs and sort orders with resolved source columns. For the selected snapshot: a heatmap of records over the first two partition fields, or bars when there is one field. Click to list the files. |
| **Charts** | Records, files, size and manifests per snapshot along `main`; records added and removed per commit; data file size histogram against `write.target-file-size-bytes`; largest partitions. Click to select a snapshot or open the matching files. |
| **Diff** | Two snapshots: files, records, bytes and delete files added and removed, the commits between them, schema changes, per-partition deltas, and the file lists |

Use Ctrl/⌘+1…9 to switch views.

![Snapshots: history graph with branches and tags, the snapshot table and the selected snapshot's summary](media/screenshots/snapshots.png)

![Tree: metadata versions, snapshots, manifest lists and manifests, with a manifest's entries shown as a table in the details panel](media/screenshots/tree.png)

![Graph: snapshots, manifest lists, manifests and files as linked cards](media/screenshots/graph.png)

![Files: every data and delete file of a snapshot, with a file's partition values and column statistics](media/screenshots/files.png)

![Charts: records, size, files, average file size and manifests over the snapshots](media/screenshots/charts.png)

![Schema: the field tree diffed against the previous schema by field id](media/screenshots/schema.png)

### Health hints

Hints are computed from the metadata, then from the current snapshot's manifests:

- Snapshots past `history.expire.max-snapshot-age-ms` → `expire_snapshots`
- Small data files compared with the target size → `rewrite_data_files`
- Many or small manifests → `rewrite_manifests`
- Delete files (position, equality, deletion vectors) per data file → compaction
- Data files still under an older partition spec
- Partition skew
- Manifest lists that are missing from the folder, or that no snapshot references → `remove_orphan_files`
- Too many old metadata files

## What it reads

| | Support |
|---|---|
| Format versions | 1, 2 and 3: row lineage, deletion vectors, `initial-default`/`write-default` |
| Table metadata | `NNNNN-<uuid>.metadata.json` (catalog tables) and `vN.metadata.json` with `version-hint.text` (Hadoop tables), plain or gzip (`.gz.metadata.json`, `.metadata.json.gz`). 64-bit ids keep full precision. |
| Manifests and manifest lists | Avro with the `null`, `deflate`, `snappy` and `zstandard` codecs. Snapshot ids, sequence numbers and first row ids are inherited from the manifest list as the spec requires. |
| Values | All primitive types, including decimals, UUIDs, `time`, `timestamp[tz]` and `timestamp[tz]_ns`, in bounds and partition tuples, shown the way Iceberg prints them (`2026-03-01`, `2026-03-01-05`, `bucket[16]=3`) |
| Puffin | Footer of table statistics files: blobs, fields, NDV |

Paths in metadata are absolute (`s3://…`, `hdfs://…`, `file:/…`). They are matched to files in the opened folder by
the part after `/metadata/`, then by file name. Files that aren't there are marked as missing, and the rest still
works. Data files are never read.

Not supported: reading straight from object storage, bzip2-compressed Avro, LZ4-compressed Puffin footers, and the
contents of Puffin blobs (sketches, deletion-vector bitmaps).

## Avro Viewer

Any `*.avro` file (Avro object container) opens as a table: Iceberg manifests, Kafka or Spark output, anything.
From the Iceberg window, manifests and manifest lists have an **Open in Avro Viewer** action.

![Avro Viewer: a filtered table of 20,000 trips with column statistics for fare](media/screenshots/avro-viewer.png)

- **Any size.** On desktop, a local file is read in byte ranges. Opening reads the header and indexes the blocks
  without decoding them, and only the blocks on screen are decoded and cached. Elsewhere (VS Code for the Web,
  remote or virtual file systems), the file is read whole, up to `icebergVisualizer.avro.maxInMemoryMegabytes`.
- **Table:** scroll through every row and jump to a row number. Headers show short types (`string?`, `array<string>`,
  `enum Plan`, `decimal(10,2)`). Hide, reorder and resize columns; the layout is kept per file.
- **Details:** click a cell to see its full value (nested values as formatted JSON) and the whole row. Copy a cell,
  a row as JSON or TSV, or open a row in an editor.
- **Logical types:** date, time, timestamp and local-timestamp (millis, micros, nanos), decimal on bytes and fixed,
  uuid and duration. Longs beyond 2^53 stay exact.
- **Codecs:** null, deflate, snappy, zstandard. Files that use bzip2 or xz show a message naming the codec.
- **Search** one column or all, case-insensitive.
- **Filter** expressions such as `fare > 50 and payment = card`:
  - comparisons: `= != < <= > >=`
  - text tests: `contains`, `starts with`, `ends with`, `matches /re/`
  - sets and blanks: `in (…)`, `is [not] empty`, `is [not] null`
  - combined with `and`, `or`, `not` and parentheses
  - dates and timestamps compare with ISO literals (`pickup >= 2024-01-01T08:00`)
  - mistakes get a did-you-mean message with the position
- **Sort** the whole file by any column; nulls go last.
- **Statistics:** right-click a header for nulls, distinct count (exact up to 100,000), min/max/mean, the most common
  values (click one to filter by it) and a histogram. **Profile** reports every column as Markdown or CSV.
- **Export** the matching rows, the whole file or 1,000 rows to CSV, JSON or JSON Lines. Exports are streamed to
  disk on desktop and always go to a new file.
- **Schema:** the field table, the schema JSON, and `CREATE TABLE` for PostgreSQL, DuckDB, BigQuery, Spark SQL and
  Snowflake. **Metadata** shows the codec, blocks, sync marker and header metadata.
  ![Avro Viewer schema tab: fields, CREATE TABLE for five SQL dialects, and the schema JSON](media/screenshots/avro-schema.png)
- **Compare…** another Avro file: schema changes (added, removed, retyped) and rows added, removed or changed, matched
  by a key column or by row position. The result opens as a Markdown report.
- Long jobs (search, filter, sort, stats, export, compare) show progress and can be cancelled (Esc).

Keys in the table: `↑ ↓ PgUp PgDn Home End` move, `⌘/Ctrl+C` copies the cell, `⌘/Ctrl+Shift+C` copies the row,
`/` or `⌘/Ctrl+F` searches, `⌘/Ctrl+G` goes to a row.

On a 1,000,000-row, 22 MB file (M1 Pro): opens in about 10 ms, pages in under 10 ms, and filters, sorts or computes
stats over every row in about 1 s (`bench/avro-perf.ts`).

## Development

```sh
npm install
npm run build          # esbuild: dist/extension.js, dist/web/extension.js, dist/webview.js
npm run watch
npm run typecheck
npm test               # unit tests (node:test) over the fixtures
npm run test:vscode    # integration tests in VS Code (Electron)
npm run test:web       # smoke test in VS Code for the Web
npm run preview -- test/fixtures/v2_evolution   # webview in a browser, backed by the real session
node dist-test-vscode/avroServer.js file.avro   # the Avro viewer in a browser (after npm run build)
npm run package        # .vsix
```

Fixtures in `test/fixtures/` are real tables. Only their `metadata/` folders are kept.

- `npm run fixtures` writes them with PyIceberg: v1, v2 with schema and partition evolution, branches and tags,
  every primitive type, every Avro codec, and gzip metadata.
- `npm run fixtures:spark` writes them with Spark and Iceberg 1.10 (needs Java 11): merge-on-read position
  deletes, and v3 deletion vectors, row lineage and Puffin statistics.
- `npm run fixtures:avro` writes the Avro viewer's files with fastavro: every type and logical type, each codec
  with many blocks, non-record and empty files, and a 20,000-row dataset with a modified copy for Compare.
- `uv run … scripts/gen-fixtures.py --big N` writes a large table to `bench/big/` for performance checks.

### How it's built

| Part | Where |
|---|---|
| File access | `FileSource` over `vscode.workspace.fs` (`src/vscodeSource.ts`), or `node:fs` for tests and the preview |
| Core, with no `vscode` imports | `src/core/`: lossless JSON, metadata normalisation, Avro OCF reader, value decoding, manifests, schema diff, analysis, health hints, Puffin footer, and `TableSession` (caches, lazy reads, paging) |
| RPC | `src/shared/protocol.ts` lists the typed methods; `src/host/handlers.ts` implements them |
| Avro viewer | `src/avro/`: block index and cache (`file.ts`), byte-range sources, column codecs for logical types (`types.ts`), filter parser (`query.ts`), streaming stats, compare, SQL, and `AvroSession`; its webview is `src/avro/webview/` |
| Webview | Plain TypeScript with no dependencies: hand-written SVG charts and snapshot graph (`src/webview/svg/`), and a virtual table |

The core uses only web APIs. `fflate` handles deflate and gzip and `fzstd` handles zstd; both are pure JS. So
desktop and web run the same code and there is one universal `.vsix`.
