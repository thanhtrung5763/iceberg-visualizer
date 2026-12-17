import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, it } from 'node:test';
import { metadataHints } from '../../src/core/health';
import { parseJsonLossless } from '../../src/core/json';
import { flattenFields, normaliseMetadata, typeToString } from '../../src/core/metadata';
import { makeResolver } from '../../src/core/resolve';
import { diffSchemas } from '../../src/core/schemaDiff';
import { currentVersion, listVersions, versionOf } from '../../src/core/versions';
import { currentMetadata, fixture, openFixture } from './helpers';

describe('parseJsonLossless', () => {
  it('keeps 64-bit integers exact and leaves the rest alone', () => {
    const v = parseJsonLossless('{"a": 3639323725859297515, "b": -9223372036854775808, "c": 12, "d": "4611686018427387904", "e": 1.5e300, "f": [9007199254740993]}') as Record<string, unknown>;
    assert.equal(v.a, '3639323725859297515');
    assert.equal(v.b, '-9223372036854775808');
    assert.equal(v.c, 12);
    assert.equal(v.d, '4611686018427387904');
    assert.equal(v.e, 1.5e300);
    assert.deepEqual(v.f, ['9007199254740993']);
  });
  it('ignores digits inside strings, including escaped quotes', () => {
    const v = parseJsonLossless('{"s": "x\\" 12345678901234567890", "n": 12345678901234567890}') as Record<string, unknown>;
    assert.equal(v.s, 'x" 12345678901234567890');
    assert.equal(v.n, '12345678901234567890');
  });
});

describe('versions', () => {
  it('parses both file name styles', () => {
    assert.equal(versionOf('00012-1fc3af3d-622b-44ed-9ab5-420ab204df51.metadata.json'), 12);
    assert.equal(versionOf('00003-1fc3af3d-622b-44ed-9ab5-420ab204df51.gz.metadata.json'), 3);
    assert.equal(versionOf('v7.metadata.json'), 7);
    assert.equal(versionOf('v7.metadata.json.gz'), 7);
    assert.equal(versionOf('snap-1.avro'), null);
  });
  it('orders numerically and follows version-hint.text', () => {
    const v = listVersions(['v10.metadata.json', 'v9.metadata.json', 'v2.metadata.json', 'x.avro']);
    assert.deepEqual(v.map((x) => x.seq), [2, 9, 10]);
    assert.equal(currentVersion(v, null)?.file, 'v10.metadata.json');
    assert.equal(currentVersion(v, '9\n')?.file, 'v9.metadata.json');
    assert.equal(currentVersion(v, 'v2.metadata.json')?.file, 'v2.metadata.json');
    assert.equal(currentVersion(v, '42')?.file, 'v10.metadata.json');
  });
  it('uses version-hint.text in a Spark (Hadoop catalog) table', async () => {
    const s = openFixture('v2_mor');
    const r = await s.versions();
    assert.equal(r.hint, String(r.versions[r.versions.length - 1].seq));
    assert.equal(r.current, `v${r.hint}.metadata.json`);
  });
});

describe('metadata', () => {
  it('normalises a v1 table', async () => {
    const { meta } = await currentMetadata('v1_simple');
    assert.equal(meta.formatVersion, 1);
    assert.equal(meta.snapshots.length, 3);
    assert.equal(meta.refs[0].name, 'main');
    assert.equal(meta.specs.length, 1);
    assert.deepEqual(meta.schemas[0].fields.map((f) => f.name), ['id', 'name', 'score']);
    assert.equal(meta.snapshots[2].summary['total-records'], '150');
  });
  it('keeps snapshot ids exact', async () => {
    const { meta } = await currentMetadata('v2_codecs');
    const raw = fs.readFileSync(path.join(fixture('v2_codecs'), meta.file), 'utf8');
    for (const s of meta.snapshots) assert.ok(raw.includes(`"snapshot-id":${s.id}`) || raw.includes(`"snapshot-id": ${s.id}`), s.id);
    assert.ok(meta.snapshots.some((s) => !Number.isSafeInteger(Number(s.id))), 'fixture has an id beyond 2^53');
    const ids = new Set(meta.snapshots.map((s) => s.id));
    for (const s of meta.snapshots) if (s.parentId) assert.ok(ids.has(s.parentId));
  });
  it('reads schema and partition evolution, branches and tags', async () => {
    const { meta } = await currentMetadata('v2_evolution');
    assert.equal(meta.formatVersion, 2);
    assert.equal(meta.schemas.length, 2);
    assert.equal(meta.specs.length, 2);
    assert.deepEqual(meta.specs[1].fields.map((f) => f.transform), ['day', 'bucket[8]', 'identity']);
    assert.deepEqual(meta.refs.map((r) => `${r.type}:${r.name}`).sort(), ['branch:audit', 'branch:main', 'tag:v1.0-release']);
    assert.ok(meta.metadataLog.length > 5);
    assert.equal(meta.sortOrders.find((o) => o.orderId === meta.defaultSortOrderId)?.fields[0].sourceIds[0], 1);
    assert.equal(meta.properties.owner, 'analytics');
  });
  it('reads gzip metadata', async () => {
    const { meta, versions } = await currentMetadata('gzip_metadata');
    assert.ok(versions.current!.endsWith('.gz.metadata.json'));
    assert.equal(meta.snapshots.length, 3);
  });
  it('reads v3 metadata with row lineage and statistics', async () => {
    const { meta } = await currentMetadata('v3_dv');
    assert.equal(meta.formatVersion, 3);
    assert.ok(meta.nextRowId !== null && meta.nextRowId > 0);
    assert.ok(meta.snapshots.every((s) => s.firstRowId !== null));
    assert.ok(meta.statistics.length >= 1);
    assert.ok(meta.statistics[0].blobs.length >= 1);
  });
  it('handles a hand-written v1 document with an inline partition spec and manifests', () => {
    const m = normaliseMetadata('v1.metadata.json', {
      'format-version': 1, 'table-uuid': 'u', location: 's3://b/t', 'last-updated-ms': 1, 'last-column-id': 2,
      schema: { type: 'struct', fields: [{ id: 1, name: 'a', required: true, type: 'int' }, { id: 2, name: 'm', required: false, type: { type: 'map', 'key-id': 3, key: 'string', 'value-id': 4, value: { type: 'list', 'element-id': 5, element: 'long', 'element-required': false }, 'value-required': false } }] },
      'partition-spec': [{ name: 'a_bucket', transform: 'bucket[4]', 'source-id': 1 }],
      'current-snapshot-id': -1,
      snapshots: [{ 'snapshot-id': 5, 'timestamp-ms': 2, manifests: ['s3://b/t/metadata/m1.avro'] }],
    });
    assert.equal(m.currentSnapshotId, null);
    assert.equal(m.refs.length, 0);
    assert.equal(m.specs[0].fields[0].fieldId, 1000);
    assert.deepEqual(m.snapshots[0].manifests, ['s3://b/t/metadata/m1.avro']);
    assert.equal(typeToString(m.schemas[0].fields[1].type), 'map<string, list<long>>');
    assert.deepEqual(flattenFields(m.schemas[0].fields).map((f) => f.path), ['a', 'm', 'm.key', 'm.value', 'm.value.element']);
  });
});

describe('schema diff', () => {
  it('finds add, rename, promotion and drop by field id', async () => {
    const { meta } = await currentMetadata('v2_evolution');
    const changes = diffSchemas(meta.schemas[0], meta.schemas[1]);
    const by = (k: string) => changes.filter((c) => c.kind === k).map((c) => c.path);
    assert.deepEqual(by('added'), ['region']);
    assert.deepEqual(by('renamed'), ['total']);
    assert.deepEqual(by('type'), ['id']);
    assert.deepEqual(by('removed'), ['note']);
    assert.equal(changes.find((c) => c.kind === 'type')?.from, 'int');
  });
  it('reports nothing for identical schemas', async () => {
    const { meta } = await currentMetadata('v2_types');
    assert.deepEqual(diffSchemas(meta.schemas[0], meta.schemas[0]), []);
  });
});

describe('resolver and hints', () => {
  it('maps absolute paths to folder files', () => {
    const r = makeResolver(['snap-1.avro', 'a-m0.avro', 'sub/x.avro']);
    assert.equal(r('s3://bucket/wh/db/t/metadata/snap-1.avro'), 'snap-1.avro');
    assert.equal(r('file:/tmp/t/metadata/a-m0.avro'), 'a-m0.avro');
    assert.equal(r('hdfs://nn/t/elsewhere/a-m0.avro'), 'a-m0.avro');
    assert.equal(r('s3://b/t/metadata/missing.avro'), null);
  });
  it('flags snapshot retention, missing lists and orphans', async () => {
    const { meta, session } = await currentMetadata('v2_evolution');
    const names = await session.listing();
    const hints = metadataHints(meta, names, makeResolver(names), meta.lastUpdatedMs + 30 * 86_400_000);
    assert.ok(hints.some((h) => h.action === 'expire_snapshots'));
    const without = names.filter((n) => n !== meta.snapshots[0].manifestList!.split('/').pop());
    assert.ok(metadataHints(meta, without, makeResolver(without)).some((h) => /missing/.test(h.title)));
  });
  it('reports delete files for merge-on-read tables', async () => {
    const { session, versions } = await currentMetadata('v2_mor');
    const hints = await session.health(versions.current!);
    assert.ok(hints.some((h) => /delete files/.test(h.title)), JSON.stringify(hints.map((h) => h.title)));
  });
});
