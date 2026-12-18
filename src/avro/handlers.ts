// RPC handlers of one Avro viewer webview (no vscode imports, shared with the browser preview).
import type { AvroMethods } from './protocol';
import type { AvroSession } from './session';

export type AvroHandlers = { [K in keyof AvroMethods]: (args: AvroMethods[K][0]) => Promise<AvroMethods[K][1]> | AvroMethods[K][1] };

export function createAvroHandlers(s: AvroSession): AvroHandlers {
  return {
    init: () => s.info(),
    page: ({ offset, limit }) => s.page(offset, limit),
    cell: ({ row, column }) => s.cell(row, column),
    row: ({ row }) => s.row(row),
    rowsJson: ({ rows }) => s.rowsJson(rows),
    setView: (q) => s.setView(q),
    stats: ({ column }) => s.stats(column),
    profile: ({ format }) => s.profile(format),
    export: ({ format, scope, columns, offset, limit }) => s.export(format, scope, columns, offset, limit),
    sql: ({ dialect, table }) => s.sql(dialect, table),
    compare: async () => { const r = await s.compare(); return r && { added: r.added, removed: r.removed, changed: r.changed, unchanged: r.unchanged, schema: r.schema.length }; },
    openText: ({ content, language, title }) => s.env.openText(content, language, title),
    cancel: () => s.cancel(),
  };
}

export async function dispatchAvro(h: AvroHandlers, method: string, args: unknown): Promise<unknown> {
  const fn = (h as Record<string, (a: unknown) => unknown>)[method];
  if (!fn) throw new Error(`unknown method ${method}`);
  return fn(args);
}
