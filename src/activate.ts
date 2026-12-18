// Shared activation for the desktop and web entry points.
import * as vscode from 'vscode';
import { AvroEditorProvider, avroDocs } from './avroEditor';
import { registerDecodedDocs } from './decodedDocs';
import { MetadataEditorProvider } from './editorProvider';
import { activeView, attach, views, type AttachedView } from './webviewHost';
import { baseName, resolveMetadataFolder } from './vscodeSource';

/** Returned API: lets integration tests reach open views. */
export interface Api { views(): AttachedView[]; active(): AttachedView | undefined; open(uri: vscode.Uri): Promise<AttachedView | undefined>; avroDocs(): typeof avroDocs }

export function activate(context: vscode.ExtensionContext): Api {
  MetadataEditorProvider.register(context);
  registerDecodedDocs(context);
  AvroEditorProvider.register(context);

  const open = async (uri: vscode.Uri | undefined): Promise<AttachedView | undefined> => {
    if (!uri) return;
    let target: Awaited<ReturnType<typeof resolveMetadataFolder>>;
    try {
      target = await resolveMetadataFolder(uri);
    } catch (e) {
      void vscode.window.showErrorMessage(`Cannot read ${uri.fsPath || uri.toString()}: ${e instanceof Error ? e.message : e}`);
      return;
    }
    if (!target) {
      void vscode.window.showWarningMessage(`${baseName(uri)} has no Iceberg metadata (*.metadata.json) and no metadata/ folder.`);
      return;
    }
    const existing = [...views].find((v) => v.folder.toString() === target.folder.toString() && !target.file);
    if (existing) { existing.panel.reveal(); return existing; }
    const tableName = baseName(vscode.Uri.joinPath(target.folder, '..'));
    const panel = vscode.window.createWebviewPanel('icebergVisualizer.panel', `Iceberg: ${tableName}`, vscode.ViewColumn.Active, { retainContextWhenHidden: true });
    return attach(context, panel, target.folder, target.file && /\.metadata\.json(\.gz)?$/.test(target.file) ? target.file : undefined);
  };

  context.subscriptions.push(
    vscode.commands.registerCommand('icebergVisualizer.openFolder', async () => {
      const picked = await vscode.window.showOpenDialog({ canSelectFolders: true, canSelectFiles: true, canSelectMany: false, title: 'Open Iceberg metadata folder (or the table folder)', openLabel: 'Visualize' });
      return open(picked?.[0]);
    }),
    vscode.commands.registerCommand('icebergVisualizer.openFromExplorer', (uri?: vscode.Uri) => open(uri ?? vscode.window.activeTextEditor?.document.uri)),
    vscode.commands.registerCommand('icebergVisualizer.openAvro', (uri?: vscode.Uri) => {
      const u = uri ?? vscode.window.activeTextEditor?.document.uri;
      if (u) return vscode.commands.executeCommand('vscode.openWith', u, AvroEditorProvider.viewType);
    }),
    vscode.commands.registerCommand('icebergVisualizer.openFromEditor', (uri?: vscode.Uri) => {
      const u = uri ?? vscode.window.activeTextEditor?.document.uri;
      if (u) return vscode.commands.executeCommand('vscode.openWith', u, MetadataEditorProvider.viewType);
    }),
  );
  return { views: () => [...views], active: () => activeView, open, avroDocs: () => avroDocs };
}
