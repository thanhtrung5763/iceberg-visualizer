import type { HostEvent, Methods, ToHost, ToWebview } from '../shared/protocol';

declare function acquireVsCodeApi(): { postMessage(m: unknown): void; getState<T>(): T | undefined; setState<T>(s: T): void };
export const vscode = acquireVsCodeApi();

let nextId = 1;
const pending = new Map<number, { resolve(v: unknown): void; reject(e: Error): void }>();
const listeners: ((e: HostEvent) => void)[] = [];

/** Typed arrays may arrive as plain objects depending on the transport; normalise them. */
function normalise(v: unknown): unknown {
  if (v && typeof v === 'object' && !(v instanceof Uint8Array)) {
    const o = v as { type?: string; data?: number[] };
    if (o.type === 'Buffer' && Array.isArray(o.data)) return Uint8Array.from(o.data);
    if (v instanceof ArrayBuffer) return new Uint8Array(v);
  }
  return v;
}

window.addEventListener('message', (ev: MessageEvent<ToWebview>) => {
  const m = ev.data;
  if (m.type === 'res') {
    const p = pending.get(m.id);
    if (!p) return;
    pending.delete(m.id);
    if (m.error !== undefined) p.reject(new Error(m.error));
    else p.resolve(normalise(m.result));
  } else if (m.type === 'event') {
    for (const l of listeners) l(m.event);
  }
});

export function call<K extends keyof Methods>(method: K, ...args: Methods[K][0] extends void ? [] : [Methods[K][0]]): Promise<Methods[K][1]> {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve: resolve as (v: unknown) => void, reject });
    vscode.postMessage({ type: 'req', id, method, args: args[0] } satisfies ToHost);
  });
}

export function onEvent(f: (e: HostEvent) => void) { listeners.push(f); }
