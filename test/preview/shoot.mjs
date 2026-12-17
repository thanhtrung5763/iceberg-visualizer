// Drives the preview harness with headless Chrome: runs a script of steps and saves screenshots.
// Usage: node test/preview/shoot.mjs <url> <outDir> <steps.mjs>
import puppeteer from 'puppeteer-core';
import path from 'node:path';

const [url, outDir, stepsFile] = process.argv.slice(2);
const browser = await puppeteer.launch({
  executablePath: process.env.CHROME ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  headless: true,
  defaultViewport: { width: 1280, height: 720, deviceScaleFactor: 1 },
});
const page = await browser.newPage();
const logs = [];
page.on('console', (m) => logs.push(`[${m.type()}] ${m.text()}`));
page.on('pageerror', (e) => logs.push(`[pageerror] ${e.message}`));
await page.goto(url, { waitUntil: 'networkidle0' });
const shot = (name) => page.screenshot({ path: path.join(outDir, `${name}.png`) });
const { default: steps } = await import(path.resolve(stepsFile));
try {
  await steps({ page, shot, sleep: (ms) => new Promise((r) => setTimeout(r, ms)) });
} finally {
  console.log(logs.join('\n'));
  await browser.close();
}
