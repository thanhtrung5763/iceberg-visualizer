// Launches VS Code for the Web (headless Chromium via playwright) with the web entry of this extension,
// mounts test/fixtures as the workspace and runs test/web/suite.ts inside the extension host web worker.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { runTests } from '@vscode/test-web';

async function main() {
  const root = path.resolve(__dirname, '..');
  const dataDir = path.join(root, '.vscode-test-web');
  // Reuse an already downloaded build (any vscode-web-<quality>-<commit> folder) so the test runs offline.
  // VSCODE_WEB_COMMIT / VSCODE_WEB_QUALITY override; otherwise the latest insiders build is downloaded.
  let quality = process.env.VSCODE_WEB_QUALITY as 'insiders' | 'stable' | undefined;
  let commit = process.env.VSCODE_WEB_COMMIT;
  if (!commit && fs.existsSync(dataDir)) {
    const cached = fs.readdirSync(dataDir).map((d) => /^vscode-web-(insider|stable)-([0-9a-f]{40})$/.exec(d)).find((m) => m);
    if (cached) { quality = cached[1] === 'stable' ? 'stable' : 'insiders'; commit = cached[2]; }
  }
  try {
    await runTests({
      browserType: 'chromium',
      headless: process.env.HEADLESS !== '0',
      extensionDevelopmentPath: root,
      extensionTestsPath: path.join(__dirname, 'webSuite.js'),
      folderPath: path.join(root, 'test/fixtures'),
      testRunnerDataDir: dataDir,
      quality,
      commit,
      printServerLog: !!process.env.VERBOSE,
    });
  } catch (e) {
    console.error('VS Code for the Web tests failed', e);
    process.exit(1);
  }
}
main();
