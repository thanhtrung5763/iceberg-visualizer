# Iceberg Visualizer for VS Code — Plan

An extension that takes an Apache Iceberg table's `metadata/` folder and shows the table interactively:
snapshots, schema and partition evolution, the manifest tree, data files and their column statistics.
It reads only what is in the folder. It does not need a catalog, Spark, credentials or the data files.

Structure, build, test setup and webview style follow `../sqlite-studio-vscode`.

---

## 1. Inputs: what a `metadata/` folder contains

| File | Format | Holds |
|---|---|---|
| `vN.metadata.json`, `NNNNN-<uuid>.metadata.json` (also `.gz.metadata.json`, `.metadata.json.gz`) | JSON (gzip optional) | Table metadata: format-version, location, schemas, partition-specs, sort-orders, snapshots, snapshot-log, metadata-log, refs (branches and tags), properties, statistics, partition-statistics. v3 adds row lineage (`next-row-id`) and encryption keys. |
| `version-hint.text` | text | Current version number (Hadoop catalog tables only) |
| `snap-<snapshotId>-<attempt>-<uuid>.avro` | Avro OCF | Manifest list: one row per manifest, with counts and per-partition-field bounds |
| `<uuid>-m<N>.avro` | Avro OCF | Manifest: one row per data or delete file, with status, partition tuple, record count, size and per-column stats (bounds stored as binary). The Avro header also carries `schema`, `partition-spec`, `format-version` and `content`. |
| `*.stats`, `*.puffin` | Puffin | Table statistics (theta sketches for NDV). In v3 also deletion vectors. |
| `partition-stats-*.parquet` / `.avro` | Parquet/Avro | Partition statistics (optional; later phase) |

Paths inside metadata are absolute (`s3://bucket/wh/db/t/metadata/snap-….avro`, `hdfs://…`, `file:/…`). The resolver
maps them to local files (§4.4).

## 2. User experience

### Ways to open
1. **Explorer context menu** on a folder: *"Open in Iceberg Visualizer"*. Shown when the folder is named `metadata`
   or holds `*.metadata.json`. It also works on the table folder that contains `metadata/`.
2. **Custom editor** for `*.metadata.json`. Registered with `priority: "option"` so normal JSON editing stays the
   default, and an editor-title button switches to the visualizer. Opening any metadata file loads the whole folder
   and starts at that version.
3. **Command palette** *"Iceberg: Open Metadata Folder…"* opens a folder picker.

All three go to one `TableSession` keyed by folder URI, so the same folder opened twice shares its caches.

### Views (tabs in one webview)
| View | Shows | Interaction |
|---|---|---|
| **Overview** | UUID, location, format version, current snapshot, last updated, totals from the current snapshot summary (records, data files, delete files, size), properties table, health hints | Click a hint to jump to the related view |
| **Snapshots** | Timeline or DAG of snapshots (x = time, lanes = branches). Coloured by operation (append, overwrite, replace, delete). Tags and branches drawn as labels. The metadata-log sits as a second track. | Hover for the summary; click to select (drives the other views); pick two snapshots to diff |
| **Tree** | metadata.json → snapshot → manifest list → manifests (data/delete) → files. Each node shows counts and sizes. | Lazy expand (Avro is read only when a node opens); "reveal file" opens the raw file in VS Code |
| **Files** | Virtual grid of data and delete files for the selected snapshot: path, content, format, partition, records, size, status (added/existing/deleted), sequence numbers | Filter, sort, group by partition; a row opens a detail panel with per-column stats (null/NaN/value counts, decoded lower/upper bounds, column sizes) |
| **Schema** | Field tree (struct/list/map, ids, required, types, docs, v3 defaults) for any schema id | Diff two schema ids by field id: added, dropped, renamed, type-promoted, required/optional change |
| **Partitions & Sort** | Partition specs (source field → transform), sort orders, which specs are still referenced by live manifests | Partition heatmap: files or records per partition value |
| **Charts** | Summary metrics over snapshots (total-records, total-data-files, total-files-size, added/deleted per commit); file-size histogram with the target-file-size line (`write.target-file-size-bytes`); manifests per snapshot | Brush on the time axis to pick snapshots |
| **Diff** | Two snapshots: files added and removed, record and byte delta, schema and spec changes between them | — |

### Health hints (computed, no data reads)
- Small files: share of files under 25% of the target size.
- Many manifests per snapshot, or small manifests (suggests `rewrite_manifests`).
- Delete-file ratio and position vs equality deletes (suggests compaction).
- Snapshot count and age beyond `history.expire.*` (suggests `expire_snapshots`).
- Metadata files kept vs `write.metadata.previous-versions-max`.
- Orphan metadata: Avro/JSON files in the folder that no metadata version references, and referenced files that are
  missing locally.

## 3. Architecture

Same split as sqlite-studio: **core** (no `vscode` import), **host** (RPC handlers, no `vscode` import), **webview**
(dependency-free TS + SVG), with thin desktop and web entry points.

Desktop and web can share almost everything. Everything is read through a `FileSource` interface, and the VS Code
version of it uses `vscode.workspace.fs`. That works on local disk, Remote-SSH/WSL/containers, and vscode.dev
(GitHub repos, File System Access). Decompression uses `DecompressionStream`, which exists in Node 20+ and in
browsers/web workers. So there is no native module and no per-platform build, unlike sqlite-studio's Rust engine.

```
src/
  extension.ts            desktop entry → activateWith(context)
  web/extension.ts        web entry (same activate; built as browser CJS)
  activate.ts             registers editor provider, folder command, context menu, watcher
  editorProvider.ts       CustomReadonlyEditorProvider for *.metadata.json
  panel.ts                WebviewPanel for "open folder"; shared html()/CSP/RPC wiring (copied from sqlite-studio)
  core/
    fileSource.ts         interface FileSource { list(): Promise<string[]>; read(name): Promise<Uint8Array> }
                          + vscodeFileSource (host) + nodeFileSource (tests, preview)
    avro.ts               Avro OCF reader: header, schema, sync markers, blocks; codecs null/deflate/snappy(+CRC);
                          zstd through a lazily loaded `fzstd` (small, pure JS). Schema-driven decode of
                          record/array/map/union/fixed/bytes/long (bigint when beyond 2^53).
    metadata.ts           parse + normalise table metadata v1/v2/v3 into one TableMetadata type
                          (v1 `schema`/`partition-spec` → v2 lists; snapshots without manifest-list → inline manifests)
    versions.ts           list metadata versions, pick current (version-hint.text, else highest sequence/last-updated)
    manifestList.ts       v1/v2/v3 manifest-list rows → ManifestFile
    manifest.ts           manifest entries → DataFile (bounds and partition decoded via the header schema and spec)
    values.ts             Iceberg single-value binary decoding: boolean, int, long, float, double, date, time,
                          timestamp(tz)/timestamp_ns, string, uuid, fixed, binary, decimal(P,S);
                          partition transforms for display (bucket[N], truncate[W], year/month/day/hour)
    resolve.ts            absolute path → local file (§4.4)
    schemaDiff.ts         diff by field id
    health.ts             hints in §2
    session.ts            TableSession: cache (LRU by bytes), lazy loads, aggregation, cancellation
  host/handlers.ts        createHandlers(session, env) / dispatch(): the RPC surface, as in sqlite-studio
  shared/
    protocol.ts           Methods map [args, result], HostEvent, ToHost/ToWebview
    model.ts              TableMetadata, Snapshot, ManifestFile, DataFile, … shared by host and webview
  webview/
    main.ts, rpc.ts (copied), ui.ts (el/dialog/contextMenu), grid.ts (virtual grid adapted from sqlite-studio)
    views/overview.ts, snapshots.ts, tree.ts, files.ts, schema.ts, partitions.ts, charts.ts, diff.ts
    svg/chart.ts          line, bar and histogram with axes and tooltip; uses VS Code theme variables
    svg/dag.ts            lane layout for the snapshot DAG
    style.css
```

### RPC surface (`shared/protocol.ts`)
```ts
interface Methods {
  init:          [void, { folderName: string; versions: VersionInfo[]; current: string }];
  metadata:      [{ version: string }, TableMetadata];                 // whole, already normalised
  manifestList:  [{ snapshotId: string }, ManifestFile[]];
  manifest:      [{ path: string }, { header: ManifestHeader; count: number }];
  files:         [FilesQuery, Uint8Array];                             // paged and columnar, like sqlite-studio
  fileDetail:    [{ manifest: string; index: number }, DataFileDetail]; // decoded stats
  aggregate:     [{ snapshotId: string; by: 'partition' | 'sizeBucket' | 'manifest' }, AggRow[]];
  diffSnapshots: [{ a: string; b: string }, SnapshotDiff];
  schemaDiff:    [{ a: number; b: number }, FieldChange[]];
  health:        [{ version: string }, Hint[]];
  openRaw:       [{ path: string }, void];                             // open the file in VS Code
  cancel:        [void, void];
}
type HostEvent = { name: 'versions'; versions: VersionInfo[]; current: string } // watcher: new commit
               | { name: 'progress'; done: number; total: number }             // reading manifests
               | { name: 'command'; command: string };
```
Snapshot ids are int64, so they travel as strings everywhere. Do not let them pass through JS `number`.

## 4. Key technical points

### 4.1 Avro without a dependency
`avsc` is large, built around Node `Buffer`, and needs polyfills on the web. An OCF reader for the subset Iceberg uses
is about 300 lines:
- magic `Obj\x01`, header map (`avro.schema`, `avro.codec`, Iceberg keys), 16-byte sync
- blocks: count (zigzag long), byte size, payload, sync
- codecs: `null`; `deflate` (raw deflate via `DecompressionStream('deflate-raw')`, the Java default); `snappy`
  (block format + 4-byte CRC, about 80 lines); `zstd` (lazy `fzstd`)
- decode against the writer schema; field ids come from the `field-id` attributes in the schema

The schema-driven reader also handles v1, v2 and v3 field differences, because fields are looked up by name and id
rather than by position.

### 4.2 Scale
Large tables can have thousands of manifests and millions of file entries.
- metadata.json is read eagerly. Everything Avro is lazy and cached by path (manifests never change).
- Aggregations (`aggregate`, `health`, Charts) run in the host while streaming manifests: read in blocks, report
  `progress`, and stop when cancelled. Totals come from the manifest list and snapshot summary first, so the charts
  draw before any manifest is opened.
- The Files grid pages columnar batches from the host. Reuse sqlite-studio's `columnar.ts` and virtual `grid.ts`.

### 4.3 Bounds and partitions
`lower_bounds`/`upper_bounds` are `map<int, binary>` (an array of `{key, value}` records in Avro). They are decoded
by looking up the field id in the schema from the manifest header. That schema is the one in force when the manifest
was written, not necessarily the current one. Partition tuples are decoded through the manifest's
`partition-spec`. Display values honour the transform: day ordinal → date, bucket → `bucket[16]=3`.

### 4.4 Path resolution
1. If the path contains `/metadata/`, take the part after the last one and look it up in the opened folder.
2. Otherwise look it up by basename (filenames carry UUIDs, so this is safe).
3. Else mark it **missing**. It shows up in the tree and in the health hints, and the view keeps working with
   whatever is present.

Data files are expected to be missing. The extension never needs them.

### 4.5 Live updates
A `FileSystemWatcher` on the folder fires when a new `*.metadata.json` or `version-hint.text` appears. It sends a
`versions` event, and the webview offers "New commit, jump to latest". A version picker in the toolbar time-travels
across metadata files. Each one is a full table state.

### 4.6 Webview
- CSP and nonce as in sqlite-studio. No remote resources. Theme comes from `--vscode-*` variables, so light, dark and
  high-contrast work.
- Selection state (version, snapshot, view, filters) is kept with `vscode.setState`. The panel uses
  `retainContextWhenHidden`, as sqlite-studio does.
- No chart or graph library. Hand-written SVG keeps the bundle small and matches the reference project. The DAG is
  simple: snapshots form a tree, with one lane per branch.

## 5. Testing

| Layer | How |
|---|---|
| Fixtures | `scripts/gen-fixtures.py` (PyIceberg + SQL catalog, or Spark in Docker) writes small tables to `test/fixtures/`, committed: v1 table; v2 with partition evolution, schema evolution (add/rename/promote/drop), position and equality deletes, a branch and a tag; v3 with deletion vectors and row lineage; a gzip-metadata table; a table written with the snappy and zstd Avro codecs; a table with some files removed (missing-file handling) |
| Unit (`node:test`, as in the reference) | avro codecs and decode; values.ts for every type; metadata v1/v2/v3 normalisation; resolve.ts; schemaDiff; health; handlers against `nodeFileSource` |
| Integration | `@vscode/test-electron` suite: open a folder through the command, open `*.metadata.json` through the custom editor, call handlers through the exported API (same pattern as `test/vscode/suite.ts`) |
| Web | `@vscode/test-web` smoke test: the web bundle activates and loads a fixture |
| Preview harness | `npm run preview -- path/to/metadata` serves the webview in a browser over HTTP (copy of `test/preview/server.ts`), plus puppeteer screenshots for visual checks |

## 6. Milestones

| # | Scope | Value at the end |
|---|---|---|
| **M0** | Scaffold: package.json, esbuild script, tsconfig, entries, panel + custom editor showing "hello", test harnesses, fixture generator | Builds, launches, tests run |
| **M1** | metadata.json only: versions.ts, metadata.ts, Overview, Snapshots timeline/DAG, Schema tree + diff, Partitions & Sort, version picker, watcher | Useful already: history, refs, schema evolution, no Avro needed |
| **M2** | Avro reader + manifest list + manifests + values.ts + resolve.ts: Tree view, Files grid, file detail with decoded stats | Full drill-down to file level |
| **M3** | Aggregations: Charts, partition heatmap, snapshot Diff, health hints, progress/cancel | Analysis and maintenance advice |
| **M4** | Puffin stats (NDV), v3 deletion vectors view, gzip metadata, web verification, README, packaging (`vsce package`, one universal VSIX since there is no native code), release workflow | Publishable |

## 7. Open decisions (recommendation first)

1. **Entry point**: all three (context menu + custom editor as `option` + command), *or* only the folder command.
2. **Avro**: own reader (recommended: small, works on the web) *or* `avsc` (faster to start, needs polyfills).
3. **Graphics**: hand-written SVG (recommended, matches the reference) *or* a library (d3 / ELK) if the tree or DAG
   layouts become complex.
4. **Fixture source**: PyIceberg (light, Python only) *or* Spark in Docker (covers more writer paths, such as
   equality deletes and v3 features, which PyIceberg may not write yet).
5. **Scope of remote reads**: local and `vscode.workspace.fs` only (recommended) *or* also read `s3://` directly with
   credentials (large added scope, defer).
