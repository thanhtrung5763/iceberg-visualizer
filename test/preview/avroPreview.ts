// The Avro viewer served in a browser, for the preview harnesses: /avro/<name> is the viewer of one file,
// backed by a real AvroSession over node:fs. Several files can be open at once (one session each).
import * as fs from 'node:fs';
import type * as http from 'node:http';
import * as path from 'node:path';
import { createAvroHandlers, dispatchAvro, type AvroHandlers } from '../../src/avro/handlers';
import { nodeByteSource } from '../../src/avro/nodeByteSource';
import { nodeWriter } from '../../src/avro/nodeWriter';
import type { AvroEvent } from '../../src/avro/protocol';
import { AvroSession } from '../../src/avro/session';
import { THEME } from './theme';

export interface AvroPreviewOptions {
  dist: string;
  /** Absolute path of a file name the page asks for, or null when it isn't allowed. */
  resolve(name: string): string | null;
  /** Shows text (a report, a row, SQL); returns the URL that opens it. */
  openText(content: string, language: string, title: string): string;
}

const shim = (base: string) => `
window.acquireVsCodeApi = () => ({
  getState: () => JSON.parse(sessionStorage.getItem(${JSON.stringify(`state:${base}`)}) || 'null') ?? undefined,
  setState: (s) => sessionStorage.setItem(${JSON.stringify(`state:${base}`)}, JSON.stringify(s)),
  postMessage: async (m) => {
    const r = await fetch(${JSON.stringify(`${base}/rpc`)}, { method: 'POST', body: JSON.stringify(m) });
    for (const url of (r.headers.get('x-open') || '').split(',').filter(Boolean)) window.open(url, '_blank');
    window.postMessage(JSON.parse(await r.text()), '*');
  },
});
setInterval(async () => { for (const event of (await (await fetch(${JSON.stringify(`${base}/events`)})).json())) window.postMessage({ type: 'event', event }, '*'); }, 1000);`;

export function avroPreview(opts: AvroPreviewOptions) {
  const files = new Map<string, Promise<{ handlers: AvroHandlers; events: AvroEvent[]; opened: string[] }>>();
  const open = (name: string) => {
    let f = files.get(name);
    if (!f) {
      const abs = opts.resolve(name);
      if (!abs) return null;
      f = (async () => {
        const events: AvroEvent[] = [], opened: string[] = [];
        const session = await AvroSession.open(await nodeByteSource(abs), {
          fileName: name,
          progress: (task, done, total) => events.push({ name: 'progress', task, done, total }),
          stats: (stats) => events.push({ name: 'stats', stats }),
          openText: async (content, language, title) => { opened.push(opts.openText(content, language, title)); },
          // No save dialog in a browser: exports go next to the file with a fixed name.
          pickExport: async (base, format) => nodeWriter(path.join(path.dirname(abs), `${base}.preview-export.${format}`), `${base}.preview-export.${format}`),
          pickOtherFile: async () => null,
        }, true);
        return { handlers: createAvroHandlers(session), events, opened };
      })();
      f.catch(() => files.delete(name));
      files.set(name, f);
    }
    return f;
  };

  return {
    /** URL of the viewer page for a file. */
    url: (name: string) => `/avro/${encodeURIComponent(name)}`,

    /** Serves /avro/<name>, /avro/<name>/rpc and /avro/<name>/events; false for other URLs. */
    async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<boolean> {
      const m = /^\/avro\/([^/?]+)(\/rpc|\/events)?\/?(\?.*)?$/.exec(req.url ?? '');
      if (req.url === '/avro.js' || req.url === '/avro.css') {
        res.setHeader('content-type', req.url.endsWith('.js') ? 'text/javascript' : 'text/css');
        res.end(fs.readFileSync(path.join(opts.dist, req.url)));
        return true;
      }
      if (!m) return false;
      const name = decodeURIComponent(m[1]);
      const base = `/avro/${m[1]}`;
      if (!m[2]) {
        res.setHeader('content-type', 'text/html');
        res.end(`<!DOCTYPE html><html><head><meta charset="utf-8"><title>${name.replace(/</g, '&lt;')}</title><link rel="stylesheet" href="/avro.css"><style>:root{${THEME}}</style></head>
<body><div id="app"></div><script>${shim(base)}</script><script src="/avro.js"></script></body></html>`);
        return true;
      }
      res.setHeader('content-type', 'application/json');
      const f = open(name);
      if (m[2] === '/events') {
        res.end(JSON.stringify(f ? (await f.catch(() => null))?.events.splice(0) ?? [] : []));
        return true;
      }
      let body = '';
      for await (const c of req) body += c;
      const msg = JSON.parse(body);
      try {
        if (!f) throw new Error(`${name} is not in this folder`);
        const file = await f;
        file.opened.length = 0;
        const result = await dispatchAvro(file.handlers, msg.method, msg.args);
        if (file.opened.length) res.setHeader('x-open', file.opened.join(','));
        res.end(JSON.stringify({ type: 'res', id: msg.id, result }));
      } catch (e) {
        res.end(JSON.stringify({ type: 'res', id: msg.id, error: (e as Error).message }));
      }
      return true;
    },
  };
}
