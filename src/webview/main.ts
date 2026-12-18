// Webview entry: toolbar with the version picker, view tabs, and the shared selection state.
import type { Hint, TableMetadata, VersionInfo } from '../shared/model';
import type { InitResult } from '../shared/protocol';
import type { Ctx, ViewDef, ViewInstance } from './common';
import { call, onEvent, vscode } from './rpc';
import { el, h, kindIcon } from './ui';
import { opColor, shortId } from './common';
import { overviewView } from './views/overview';
import { partitionsView } from './views/partitions';
import { schemaView } from './views/schema';
import { chartsView } from './views/charts';
import { diffView } from './views/diff';
import { filesView } from './views/files';
import { snapshotsView } from './views/snapshots';
import { treeView } from './views/tree';
import { graphView } from './views/graph';

const VIEWS: ViewDef[] = [overviewView, snapshotsView, treeView, graphView, filesView, schemaView, partitionsView, chartsView, diffView];
const TAB_ICONS: Record<string, string> = { overview: '◧', snapshots: '◉', tree: '☰', graph: '⊚', files: '▤', schema: '{}', partitions: '▦', charts: '▁▃▅', diff: '±' };
const IS_MAC = /Mac|iPhone|iPad/.test(navigator.platform);

interface Saved { view?: string; file?: string | null; followLatest?: boolean; selected?: string | null; compare?: string | null; viewStates?: Record<string, object> }

class App {
  saved: Saved = vscode.getState<Saved>() ?? {};
  info!: InitResult;
  versions: VersionInfo[] = [];
  latest: string | null = null;
  file: string | null = null;
  meta: TableMetadata | null = null;
  hints: Hint[] | null = null;
  view = this.saved.view ?? 'overview';
  selected: string | null = this.saved.selected ?? null;
  compare: string | null = this.saved.compare ?? null;
  viewStates: Record<string, object> = this.saved.viewStates ?? {};
  instance: { def: ViewDef; key: string; inst: ViewInstance } | null = null;
  generation = 0;

  readonly root = el('div', 'app');
  readonly title = el('span', 'app-title');
  readonly titlePath = el('span', 'app-path muted');
  readonly versionState = el('span', 'version-state');
  readonly toLatest = el('button', 'tbtn small', 'Go to current');
  readonly snapChip = el('button', 'snap-chip');
  readonly versionSelect = el('select', 'version-select');
  readonly banner = el('div', 'banner');
  readonly tabs = el('nav', 'tabs');
  readonly content = el('div', 'content');
  readonly toasts = el('div', 'toast');
  readonly progressEl = el('div', 'progress');

  constructor() {
    this.versionSelect.title = 'Metadata version: every metadata file is a full table state';
    this.versionSelect.addEventListener('change', () => this.setVersion(this.versionSelect.value, true));
    const reload = el('button', 'icon', '⟳');
    reload.title = 'Reload the folder';
    reload.addEventListener('click', () => void this.reloadFolder());
    this.banner.hidden = true;
    this.progressEl.hidden = true;
    this.toLatest.addEventListener('click', () => { if (this.latest) void this.setVersion(this.latest, true); });
    this.toLatest.title = 'Show the version the folder considers current';
    this.snapChip.addEventListener('click', () => this.go('snapshots'));
    this.root.append(this.progressEl,
      h('header', 'topbar', kindIcon('version', '▦'), h('span', 'app-titles', this.title, this.titlePath), el('span', 'spacer'),
        this.versionState, this.toLatest, h('label', 'version-pick', el('span', 'muted small', 'Version'), this.versionSelect), reload),
      this.banner, h('div', 'tabbar', this.tabs, this.snapChip), this.content, this.toasts);
    document.getElementById('app')!.append(this.root);
    for (const v of VIEWS) {
      const i = VIEWS.indexOf(v) + 1;
      const b = h('button', 'tab', el('span', 'tab-icon', TAB_ICONS[v.id] ?? '•'), el('span', '', v.label));
      b.dataset.view = v.id;
      b.title = `${v.label}  (${IS_MAC ? '⌘' : 'Ctrl+'}${i})`;
      b.setAttribute('role', 'tab');
      b.addEventListener('click', () => this.go(v.id));
      this.tabs.append(b);
    }
    onEvent((e) => {
      if (e.name === 'versions') this.onVersions(e.versions, e.current);
      else if (e.name === 'command') this.go(e.command);
      else if (e.name === 'progress') this.progress(e.done, e.total);
    });
    addEventListener('keydown', (e) => {
      if ((e.metaKey || e.ctrlKey) && /^[1-9]$/.test(e.key)) {
        const v = VIEWS[Number(e.key) - 1];
        if (v) { e.preventDefault(); this.go(v.id); }
      }
    });
  }

  async start() {
    try {
      this.info = await call('init');
      const parts = this.info.label.split('/').filter(Boolean);
      const table = parts[parts.length - 1] === 'metadata' && parts.length > 1 ? parts[parts.length - 2] : parts[parts.length - 1] ?? this.info.label;
      this.title.textContent = table;
      this.titlePath.textContent = this.info.label;
      this.titlePath.title = this.info.label;
      this.versions = this.info.versions;
      this.latest = this.info.current;
      if (!this.versions.length) { this.content.replaceChildren(el('div', 'empty', 'No *.metadata.json files in this folder.')); return; }
      const want = this.info.initialFile ?? (this.saved.followLatest === false && this.saved.file && this.versions.some((v) => v.file === this.saved.file) ? this.saved.file : this.latest);
      this.fillVersions();
      await this.setVersion(want ?? this.versions[this.versions.length - 1].file, false);
    } catch (e) {
      this.content.replaceChildren(el('div', 'empty error', `Could not open the folder: ${(e as Error).message}`));
    }
  }

  fillVersions() {
    this.versionSelect.replaceChildren(...[...this.versions].reverse().map((v) => {
      const o = new Option(`${v.seq >= 0 ? `#${v.seq} ` : ''}${v.file}${v.file === this.latest ? '  (current)' : ''}`, v.file);
      return o;
    }));
    if (this.file) this.versionSelect.value = this.file;
  }

  async setVersion(file: string, user: boolean) {
    this.file = file;
    this.versionSelect.value = file;
    this.banner.hidden = true;
    this.content.classList.add('loading');
    try {
      this.meta = await call('metadata', { file });
    } catch (e) {
      this.content.classList.remove('loading');
      this.content.replaceChildren(el('div', 'empty error', `Could not read ${file}: ${(e as Error).message}`));
      return;
    }
    this.content.classList.remove('loading');
    const ids = new Set(this.meta.snapshots.map((s) => s.id));
    if (!this.selected || !ids.has(this.selected)) this.selected = this.meta.currentSnapshotId;
    if (this.compare && !ids.has(this.compare)) this.compare = null;
    this.hints = null;
    this.save({ file, followLatest: user ? file === this.latest : this.saved.followLatest ?? true });
    this.render(true);
    const m = this.meta;
    call('health', { file }).then(async (h) => {
      if (this.meta !== m) return;
      this.hints = h;
      this.render();
      // Hints from the manifests come later: they read every manifest of the current snapshot.
      const deep = await call('deepHealth', { file }).catch(() => []);
      if (this.meta === m && deep.length) { this.hints = [...h, ...deep]; this.render(); }
    }, () => { this.hints = []; });
  }

  onVersions(versions: VersionInfo[], current: string | null) {
    const prevLatest = this.latest;
    this.versions = versions;
    this.latest = current;
    this.fillVersions();
    if (current && current !== prevLatest) {
      if (this.file === prevLatest && this.saved.followLatest !== false) { void this.setVersion(current, false); this.toast(`New commit: switched to ${current}`); return; }
      this.banner.replaceChildren(el('span', '', `A newer metadata version was written: ${current}`), el('span', 'spacer'));
      const go = el('button', 'primary', 'Show latest');
      go.addEventListener('click', () => void this.setVersion(current, true));
      this.banner.append(go);
      this.banner.hidden = false;
    }
  }

  async reloadFolder() {
    const info = await call('init');
    this.onVersions(info.versions, info.current);
    this.toast(`${info.versions.length} metadata versions`);
  }

  go(view: string, opts?: Record<string, unknown>) {
    if (!VIEWS.some((v) => v.id === view)) return;
    this.view = view;
    if (opts) this.viewStates[view] = { ...(this.viewStates[view] ?? {}), ...opts };
    this.save({ view });
    this.render();
  }

  select(id: string | null, additive = false) {
    if (additive && id && this.selected && id !== this.selected) this.compare = this.compare === id ? null : id;
    else { this.selected = id; if (this.compare === id) this.compare = null; }
    this.save({ selected: this.selected, compare: this.compare });
    this.render();
  }

  ctx(): Ctx {
    const m = this.meta!;
    return {
      label: this.info.label,
      versions: this.versions,
      latest: this.latest,
      file: this.file!,
      meta: m,
      hints: this.hints,
      selected: m.snapshots.find((s) => s.id === this.selected) ?? null,
      compare: m.snapshots.find((s) => s.id === this.compare) ?? null,
      select: (id, additive) => this.select(id, additive),
      setVersion: (f) => void this.setVersion(f, true),
      go: (v, o) => this.go(v, o),
      openAvro: (p) => void call('openInAvroViewer', { path: p }).then(
        (ok) => { if (!ok) this.toast(`${p.split('/').pop()} is not in this folder`, true); },
        (e: Error) => this.toast(`Could not open ${p.split('/').pop()}: ${e.message}`, true),
      ),
      openRaw: (p) => void call('openRaw', { path: p }).then(
        (ok) => { if (!ok) this.toast(`${p.split('/').pop()} is not in this folder`, true); },
        (e: Error) => this.toast(`Could not open ${p.split('/').pop()}: ${e.message}`, true),
      ),
      toast: (msg, err) => this.toast(msg, err),
      viewState: <T extends object>(v: string) => (this.viewStates[v] ?? {}) as T,
      saveViewState: (v, patch) => { this.viewStates[v] = { ...(this.viewStates[v] ?? {}), ...patch }; this.save({}); },
    };
  }

  /** Version status and selected-snapshot chip in the bars. */
  chrome() {
    const idx = this.versions.findIndex((v) => v.file === this.file);
    const latestIdx = this.versions.findIndex((v) => v.file === this.latest);
    const behind = latestIdx >= 0 && idx >= 0 ? latestIdx - idx : 0;
    const isLatest = this.file === this.latest;
    this.versionState.className = `version-state ${isLatest ? 'ok' : 'old'}`;
    this.versionState.textContent = isLatest ? 'current' : behind > 0 ? `${behind} version${behind === 1 ? '' : 's'} behind` : 'not current';
    this.toLatest.hidden = isLatest || !this.latest;
    const s = this.meta?.snapshots.find((x) => x.id === this.selected);
    const c = this.meta?.snapshots.find((x) => x.id === this.compare);
    this.snapChip.hidden = !s;
    if (s) {
      this.snapChip.replaceChildren(el('span', 'muted small', 'Snapshot'), kindIcon('snapshot', 'S', opColor(s.operation)), el('span', 'mono', shortId(s.id)), el('span', 'muted small', s.operation),
        ...(c ? [el('span', 'muted', '↔'), kindIcon('snapshot', 'S', opColor(c.operation)), el('span', 'mono', shortId(c.id))] : []),
        s.id === this.meta!.currentSnapshotId ? el('span', 'badge', 'current') : el('span'));
      this.snapChip.title = `Selected snapshot ${s.id}${c ? ` compared with ${c.id}` : ''}: every tab shows it. Click to open Snapshots.`;
    }
  }

  render(versionChanged = false) {
    if (!this.meta) return;
    this.chrome();
    for (const b of this.tabs.querySelectorAll<HTMLButtonElement>('.tab')) b.classList.toggle('active', b.dataset.view === this.view);
    const def = VIEWS.find((v) => v.id === this.view) ?? VIEWS[0];
    const ctx = this.ctx();
    if (versionChanged) this.generation++;
    const key = `${def.id}|${def.key?.(ctx) ?? ''}|${this.generation}`;
    if (this.instance?.key === key && this.instance.inst.update) {
      this.instance.inst.update(ctx);
      return;
    }
    this.instance?.inst.dispose?.();
    try {
      const inst = def.create(ctx);
      this.instance = { def, key, inst };
      this.content.replaceChildren(inst.el);
    } catch (e) {
      console.error(e);
      this.instance = null;
      this.content.replaceChildren(el('div', 'empty error', `This view failed: ${(e as Error).message}`));
    }
  }

  save(patch: Partial<Saved>) {
    this.saved = { ...this.saved, ...patch, viewStates: this.viewStates };
    vscode.setState(this.saved);
  }

  private progressTimer: ReturnType<typeof setTimeout> | undefined;
  progress(done: number, total: number) {
    const bar = this.progressEl;
    bar.hidden = done >= total;
    bar.style.setProperty('--p', `${Math.round((done / Math.max(1, total)) * 100)}%`);
    bar.title = `Reading manifests: ${done} of ${total}`;
    clearTimeout(this.progressTimer);
    this.progressTimer = setTimeout(() => { bar.hidden = true; }, 10_000);
  }

  toast(message: string, error = false) {
    const t = el('div', `toast-item${error ? ' error' : ''}`, message);
    t.addEventListener('click', () => t.remove());
    this.toasts.append(t);
    setTimeout(() => t.remove(), error ? 8000 : 4000);
  }
}

void new App().start();
