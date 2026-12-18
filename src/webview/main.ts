// Webview entry: toolbar with the version picker, view tabs, and the shared selection state.
import type { Hint, TableMetadata, VersionInfo } from '../shared/model';
import type { InitResult } from '../shared/protocol';
import type { Ctx, ViewDef, ViewInstance } from './common';
import { call, onEvent, vscode } from './rpc';
import { contextMenu, el, h, kindIcon, toolButton } from './ui';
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
  readonly openBtn = toolButton('📂 Open table…', 'Show another Iceberg table in this window: its folder, or its metadata/ folder', () => this.openMenu(this.openBtn), 'small open-table');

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
      h('header', 'topbar', kindIcon('version', '▦'), h('span', 'app-titles', this.title, this.titlePath), this.openBtn, el('span', 'spacer'),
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

  async start(given?: InitResult) {
    try {
      this.info = given ?? await call('init');
      const parts = this.info.label.split('/').filter(Boolean);
      const table = parts[parts.length - 1] === 'metadata' && parts.length > 1 ? parts[parts.length - 2] : parts[parts.length - 1] ?? this.info.label;
      this.title.textContent = table;
      this.titlePath.textContent = this.info.label;
      this.titlePath.title = this.info.folder ?? this.info.label;
      this.versions = this.info.versions;
      this.latest = this.info.current;
      if (!this.versions.length) { this.content.replaceChildren(this.emptyFolder('No *.metadata.json files in this folder.')); return; }
      const want = this.info.initialFile ?? (this.saved.followLatest === false && this.saved.file && this.versions.some((v) => v.file === this.saved.file) ? this.saved.file : this.latest);
      this.fillVersions();
      await this.setVersion(want ?? this.versions[this.versions.length - 1].file, false);
    } catch (e) {
      this.content.replaceChildren(this.emptyFolder(`Could not open the folder: ${(e as Error).message}`, true));
    }
  }

  /** Empty or failed folder: says why and offers another table. */
  emptyFolder(message: string, error = false) {
    const open = toolButton('📂 Open table…', 'Choose another Iceberg table', () => this.openMenu(open), '');
    return h('div', `empty${error ? ' error' : ''}`, el('div', '', message), h('div', 'empty-actions', open));
  }

  /** Open table… : a folder picker (VS Code) or a path box (browser preview), plus recent tables. */
  async openMenu(anchor: HTMLElement) {
    const r = anchor.getBoundingClientRect();
    const recent = await call('recentFolders').catch(() => []);
    const canPick = this.info?.canPickFolder ?? false;
    contextMenu(r.left, r.bottom + 2, [
      canPick ? { label: 'Choose a folder…', action: () => void this.switchTo() } : { label: 'Enter a folder path…', action: () => this.askPath(anchor) },
      ...(recent.length ? ['-' as const, ...recent.map((f) => ({ label: `↺  ${f.label}`, action: () => void this.switchTo(f.path) }))] : []),
    ]);
  }

  /** A small path box under the button (no native folder dialog in a browser). */
  askPath(anchor: HTMLElement) {
    document.querySelector('.path-pop')?.remove();
    const r = anchor.getBoundingClientRect();
    const input = el('input', 'path-input');
    input.placeholder = '/path/to/table  or  /path/to/table/metadata';
    input.value = this.info?.folder ? this.info.folder.replace(/\/metadata\/?$/, '') : '';
    const err = el('div', 'path-err');
    const go = toolButton('Open', 'Open this table', () => submit(), 'small primary');
    const pop = h('div', 'path-pop', el('div', 'path-title', 'Open an Iceberg table'), h('div', 'path-row', input, go), err,
      el('div', 'muted small', 'The table folder (with metadata/ inside) or the metadata folder itself. Data files are not needed.'));
    pop.style.left = `${Math.max(8, Math.min(r.left, innerWidth - 520))}px`;
    pop.style.top = `${r.bottom + 4}px`;
    const close = () => { pop.remove(); removeEventListener('mousedown', away, true); };
    const away = (e: MouseEvent) => { if (!pop.contains(e.target as Node)) close(); };
    const submit = async () => {
      err.textContent = '';
      try { if (await this.switchTo(input.value, true)) close(); } catch (e) { err.textContent = (e as Error).message; }
    };
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter') void submit(); if (e.key === 'Escape') close(); });
    addEventListener('mousedown', away, true);
    document.body.append(pop);
    input.focus();
    input.select();
  }

  /** Switches this window to another folder; with `rethrow`, errors go to the caller instead of a toast. */
  async switchTo(path?: string, rethrow = false): Promise<boolean> {
    let info: InitResult | null;
    try {
      info = await call('switchFolder', { path });
    } catch (e) {
      if (rethrow) throw e;
      this.toast((e as Error).message, true);
      return false;
    }
    if (!info) return false;
    // A different table: forget the version, selection and comparison, keep layout preferences.
    this.instance?.inst.dispose?.();
    this.instance = null;
    this.file = null; this.meta = null; this.hints = null; this.selected = null; this.compare = null;
    this.banner.hidden = true;
    this.save({ file: null, followLatest: true, selected: null, compare: null });
    this.generation++;
    await this.start(info);
    this.toast(`Opened ${this.title.textContent}`);
    return true;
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
