// Shared state types and helpers for the views.
import type { Hint, Snapshot, TableMetadata, VersionInfo } from '../shared/model';
import { el } from './ui';

export interface Ctx {
  label: string;
  versions: VersionInfo[];
  /** Version the folder considers current (version-hint or newest). */
  latest: string | null;
  file: string;
  meta: TableMetadata;
  hints: Hint[] | null;
  selected: Snapshot | null;
  compare: Snapshot | null;
  select(id: string | null, additive?: boolean): void;
  setVersion(file: string): void;
  go(view: string, opts?: Record<string, unknown>): void;
  openRaw(path: string): void;
  /** Opens a manifest or manifest list in the Avro viewer. */
  openAvro(path: string): void;
  toast(message: string, error?: boolean): void;
  /** Per-view state that survives re-renders and reloads. */
  viewState<T extends object>(view: string): T;
  saveViewState(view: string, patch: object): void;
}

export interface ViewInstance { el: HTMLElement; update?(ctx: Ctx): void; dispose?(): void }
export interface ViewDef { id: string; label: string; create(ctx: Ctx): ViewInstance; /** Re-create (not update) when these change. */ key?(ctx: Ctx): string }

export const OP_COLORS: Record<string, string> = {
  append: 'var(--vscode-charts-green, #89d185)',
  overwrite: 'var(--vscode-charts-orange, #d18616)',
  replace: 'var(--vscode-charts-blue, #3794ff)',
  delete: 'var(--vscode-charts-red, #f14c4c)',
};
export const opColor = (op: string) => OP_COLORS[op] ?? 'var(--vscode-charts-purple, #b180d7)';

export function opBadge(op: string) {
  const b = el('span', 'op', op);
  b.style.setProperty('--op', opColor(op));
  return b;
}

/** Snapshot ids are long; show the head and tail. */
export const shortId = (id: string) => (id.length > 12 ? `${id.slice(0, 6)}…${id.slice(-4)}` : id);

export const num = (v: string | undefined) => (v === undefined || v === '' ? null : Number(v));
export const fmtInt = (v: number | string | null | undefined) => (v === null || v === undefined || v === '' ? '—' : Number(v).toLocaleString());

/** Refs pointing at each snapshot. */
export function refsBySnapshot(m: TableMetadata) {
  const out = new Map<string, { name: string; type: 'branch' | 'tag' }[]>();
  for (const r of m.refs) out.set(r.snapshotId, [...(out.get(r.snapshotId) ?? []), { name: r.name, type: r.type }]);
  return out;
}

/** Snapshots reachable from any ref (others are dangling: kept until expired). */
export function reachable(m: TableMetadata): Set<string> {
  const byId = new Map(m.snapshots.map((s) => [s.id, s]));
  const seen = new Set<string>();
  for (const r of m.refs) {
    let s = byId.get(r.snapshotId);
    while (s && !seen.has(s.id)) { seen.add(s.id); s = s.parentId ? byId.get(s.parentId) : undefined; }
  }
  return seen;
}

export function refPill(r: { name: string; type: 'branch' | 'tag' }) {
  return el('span', `ref ref-${r.type}`, r.type === 'tag' ? `◆ ${r.name}` : `⑂ ${r.name}`);
}
