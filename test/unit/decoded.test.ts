import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, it } from 'node:test';
import { readAvro } from '../../src/core/avro';
import { avroToJson, jsonSafe } from '../../src/host/handlers';
import { fixture } from './helpers';

describe('decoded Avro as JSON', () => {
  it('prints bytes as hex even when they are Node Buffers', () => {
    assert.deepEqual(jsonSafe({ b: Buffer.from([0xca, 0xfe]), u: new Uint8Array([1]), n: 2n ** 63n - 1n, l: [Buffer.from([0])] }),
      { b: '0xcafe', u: '0x01', n: '9223372036854775807', l: ['0x00'] });
  });

  it('decodes uncompressed manifests and lists read as Buffers (desktop VS Code)', async () => {
    const dir = fixture('v2_codecs');
    // The null codec hands out subarrays of the input, so with a Buffer input the bound bytes are Buffers too.
    const lists = fs.readdirSync(dir).filter((f) => f.endsWith('.avro'));
    let checked = 0;
    for (const f of lists) {
      const { header, records } = await readAvro(fs.readFileSync(path.join(dir, f)));
      const text = avroToJson(header.meta, records);
      assert.doesNotMatch(text, /"type": "Buffer"/, f);
      const json = JSON.parse(text);
      assert.equal(json.records.length, records.length);
      if (header.codec === 'null') checked++;
    }
    assert.equal(checked, 2, 'fixture has an uncompressed manifest and manifest list');
  });
});
