// Launches VS Code (Electron) with this extension and runs test/vscode/suite.ts inside it.
import * as path from 'node:path';
import { runTests } from '@vscode/test-electron';

async function main() {
  const root = path.resolve(__dirname, '..');
  try {
    await runTests({
      extensionDevelopmentPath: root,
      extensionTestsPath: path.join(__dirname, 'suite.js'),
      launchArgs: ['--disable-extensions', '--disable-workspace-trust', '--skip-welcome', path.join(root, 'test/fixtures')],
    });
  } catch (e) {
    console.error('VS Code tests failed', e);
    process.exit(1);
  }
}
main();
