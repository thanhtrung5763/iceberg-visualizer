// Requests to the extension host and its events, for the Avro viewer webview.
import type { AvroEvent, AvroMethods, ToAvroHost, ToAvroWebview } from '../protocol';

declare function acquireVsCodeApi(): { postMessage(m: unknown): void; getState<T>(): T | undefined; setState<T>(s: T): void };
export const vscode = acquireVsCodeApi();

let nextId = 1;
const pending = new Map<number, { resolve(v: unknown): void; reject(e: Error): void }>();
const listeners: ((e: AvroEvent) => void)[] = [];

window.addEventListener('message', (ev: MessageEvent<ToAvroWebview>) => {
  const m = ev.data;
  if (m.type === 'res') {
    const p = pending.get(m.id);
    if (!p) return;
    pending.delete(m.id);
    if (m.error !== undefined) p.reject(new Error(m.error)); else p.resolve(m.result);
  } else if (m.type === 'event') for (const l of listeners) l(m.event);
});

export function call<K extends keyof AvroMethods>(method: K, ...args: AvroMethods[K][0] extends void ? [] : [AvroMethods[K][0]]): Promise<AvroMethods[K][1]> {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve: resolve as (v: unknown) => void, reject });
    vscode.postMessage({ type: 'req', id, method, args: args[0] } satisfies ToAvroHost);
  });
}

export function onEvent(f: (e: AvroEvent) => void) { listeners.push(f); }
