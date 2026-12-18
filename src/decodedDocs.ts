// Read-only documents for decoded binary files (Avro manifests, Puffin footers). They open as a tab named
// after the file (snap-….avro.json) instead of "Untitled-N", and closing them never asks to save.
import * as vscode from 'vscode';

export const DECODED_SCHEME = 'iceberg-decoded';
const contents = new Map<string, string>();
let counter = 0;

export function registerDecodedDocs(context: vscode.ExtensionContext) {
  context.subscriptions.push(
    vscode.workspace.registerTextDocumentContentProvider(DECODED_SCHEME, { provideTextDocumentContent: (uri) => contents.get(uri.toString()) ?? '' }),
    vscode.workspace.onDidCloseTextDocument((d) => { if (d.uri.scheme === DECODED_SCHEME) contents.delete(d.uri.toString()); }),
  );
}

export async function showDecoded(content: string, language: string, title: string) {
  // The query makes each open a fresh document, so reopening after a new read shows current contents.
  const ext = language === 'json' && !title.endsWith('.json') ? '.json' : '';
  const uri = vscode.Uri.from({ scheme: DECODED_SCHEME, path: `/${title}${ext}`, query: String(++counter) });
  contents.set(uri.toString(), content);
  let doc = await vscode.workspace.openTextDocument(uri);
  if (doc.languageId !== language) doc = await vscode.languages.setTextDocumentLanguage(doc, language);
  await vscode.window.showTextDocument(doc, { viewColumn: vscode.ViewColumn.Beside, preview: true });
}
