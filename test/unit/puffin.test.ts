import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, it } from 'node:test';
import { readPuffinFooter } from '../../src/core/puffin';
import { currentMetadata, fixture } from './helpers';

describe('puffin', () => {
  it('reads the table statistics written by Spark and agrees with the metadata', async () => {
    const { meta } = await currentMetadata('v3_dv');
    const st = meta.statistics[0];
    const name = st.path.split('/').pop()!;
    const f = readPuffinFooter(new Uint8Array(fs.readFileSync(path.join(fixture('v3_dv'), name))));
    assert.equal(f.fileSize, st.fileSizeInBytes);
    assert.equal(f.blobs.length, st.blobs.length);
    assert.ok(f.blobs.every((b) => b.type === 'apache-datasketches-theta-v1' && b.snapshotId === st.snapshotId));
    assert.deepEqual(f.blobs.map((b) => b.properties.ndv), st.blobs.map((b) => b.properties.ndv));
  });
  it('rejects other files', () => {
    assert.throws(() => readPuffinFooter(new Uint8Array(32)), /bad magic/);
  });
});
