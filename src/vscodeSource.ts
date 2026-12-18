// FileSource through vscode.workspace.fs: local disk, remotes and virtual file systems alike.
import * as vscode from 'vscode';
import type { FileSource } from './core/fileSource';

export const baseName = (uri: vscode.Uri) => uri.path.split('/').filter(Boolean).pop() ?? uri.path;

export function vscodeSource(folder: vscode.Uri): FileSource {
  const parent = baseName(vscode.Uri.joinPath(folder, '..'));
  return {
    label: `${parent}/${baseName(folder)}`,
    list: async () => (await vscode.workspace.fs.readDirectory(folder)).filter(([, t]) => (t & vscode.FileType.File) !== 0).map(([n]) => n),
    read: async (name) => {
      const b = await vscode.workspace.fs.readFile(vscode.Uri.joinPath(folder, name));
      // On desktop this is a Node Buffer; a plain view keeps Buffer behaviour (toJSON, slice) out of the core.
      return new Uint8Array(b.buffer, b.byteOffset, b.byteLength);
    },
  };
}

const isMetadataFile = (n: string) => /\.metadata\.json(\.gz)?$/.test(n) || n === 'version-hint.text';

/**
 * Resolves what the user picked to the metadata folder: the folder itself when it holds metadata files,
 * its metadata/ child for a table folder, or the parent folder of a metadata file.
 */
export async function resolveMetadataFolder(uri: vscode.Uri): Promise<{ folder: vscode.Uri; file?: string } | null> {
  const stat = await vscode.workspace.fs.stat(uri);
  if (!(stat.type & vscode.FileType.Directory)) return { folder: vscode.Uri.joinPath(uri, '..'), file: baseName(uri) };
  const entries = await vscode.workspace.fs.readDirectory(uri);
  if (entries.some(([n]) => isMetadataFile(n))) return { folder: uri };
  if (entries.some(([n, t]) => n === 'metadata' && t & vscode.FileType.Directory)) {
    const child = vscode.Uri.joinPath(uri, 'metadata');
    if ((await vscode.workspace.fs.readDirectory(child)).some(([n]) => isMetadataFile(n))) return { folder: child };
  }
  return null;
}
