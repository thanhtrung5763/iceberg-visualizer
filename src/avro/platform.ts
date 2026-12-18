// What differs between desktop and web for the Avro viewer: random-access reads and streamed writes of
// local files (node:fs, injected by the desktop entry point). The web bundle leaves both unset.
import type { Sink } from './session';
import type { ByteSource } from './source';

let localOpener: ((fsPath: string) => Promise<ByteSource>) | null = null;
let localWriter: ((fsPath: string, name: string) => Promise<Sink>) | null = null;

export function setLocalFiles(opener: typeof localOpener, writer: typeof localWriter) { localOpener = opener; localWriter = writer; }
export const getLocalOpener = () => localOpener;
export const getLocalWriter = () => localWriter;
