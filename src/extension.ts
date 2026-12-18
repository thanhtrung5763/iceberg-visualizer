// Desktop entry point. Everything else is shared with the web entry; on desktop, local Avro files are
// also read in byte ranges and exports are streamed to disk with node:fs.
import type * as vscode from 'vscode';
import { activate as activateShared } from './activate';
import { nodeByteSource } from './avro/nodeByteSource';
import { nodeWriter } from './avro/nodeWriter';
import { setLocalFiles } from './avro/platform';

export function activate(context: vscode.ExtensionContext) {
  setLocalFiles(nodeByteSource, nodeWriter);
  return activateShared(context);
}
export function deactivate() {}
