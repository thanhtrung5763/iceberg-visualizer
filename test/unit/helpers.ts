import * as path from 'node:path';
import { nodeSource } from '../../src/core/nodeSource';
import { TableSession } from '../../src/core/session';

/** Tests are bundled into dist-test/, next to the repository's test/ folder. */
export const FIXTURES = path.resolve(__dirname, '../test/fixtures');
export const fixture = (name: string) => path.join(FIXTURES, name, 'metadata');
export const openFixture = (name: string) => new TableSession(nodeSource(fixture(name)));

export async function currentMetadata(name: string) {
  const s = openFixture(name);
  const v = await s.versions();
  return { session: s, meta: await s.metadata(v.current!), versions: v };
}
