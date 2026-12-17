// Read-only custom editor for *.metadata.json and version-hint.text: shows the whole folder,
// starting at the opened version.
import * as vscode from 'vscode';
import { attach } from './webviewHost';
import { baseName } from './vscodeSource';

export class MetadataEditorProvider implements vscode.CustomReadonlyEditorProvider {
  static readonly viewType = 'icebergVisualizer.metadata';

  static register(context: vscode.ExtensionContext) {
    context.subscriptions.push(vscode.window.registerCustomEditorProvider(MetadataEditorProvider.viewType, new MetadataEditorProvider(context), {
      supportsMultipleEditorsPerDocument: true,
      webviewOptions: { retainContextWhenHidden: true },
    }));
  }

  constructor(private readonly context: vscode.ExtensionContext) {}

  openCustomDocument(uri: vscode.Uri): vscode.CustomDocument {
    return { uri, dispose() {} };
  }

  resolveCustomEditor(doc: vscode.CustomDocument, panel: vscode.WebviewPanel) {
    const name = baseName(doc.uri);
    attach(this.context, panel, vscode.Uri.joinPath(doc.uri, '..'), name.endsWith('.metadata.json') || name.endsWith('.metadata.json.gz') ? name : undefined);
  }
}
