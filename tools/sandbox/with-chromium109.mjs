// with-chromium109.mjs  (DBOTS-147 #6)
//
// Playwright with a REAL Chromium 109 instead of the installed chromium-1254.
// The Win7 shell line renders in WebView2 Fixed 109, so a layout/visual check must not use the
// newest Chromium: it would pass on CSS the target cannot render.
//
// The binary is found in this order:
//   1. $C109_EXE
//   2. E:\dsbot-work\tmp-verify\*\chromium109\chrome-win\chrome.exe   (what is on this machine)
//   3. C:\Program Files (x86)\Microsoft\EdgeWebView\Application\109.*\msedgewebview2.exe
//
// CLI:  node with-chromium109.mjs <url-or-file> <out.png> [width] [height]
// Lib:  import { launchChromium109, findChromium109 } from './with-chromium109.mjs'
//
import fs from 'node:fs';
import path from 'node:path';

export function findChromium109() {
  const candidates = [];
  if (process.env.C109_EXE) candidates.push(process.env.C109_EXE);
  const root = 'E:\\dsbot-work\\tmp-verify';
  if (fs.existsSync(root)) {
    for (const d of fs.readdirSync(root)) {
      const exe = path.join(root, d, 'chromium109', 'chrome-win', 'chrome.exe');
      if (fs.existsSync(exe)) candidates.push(exe);
    }
  }
  const wv = 'C:\\Program Files (x86)\\Microsoft\\EdgeWebView\\Application';
  if (fs.existsSync(wv)) {
    for (const d of fs.readdirSync(wv)) {
      if (!d.startsWith('109.')) continue;
      const exe = path.join(wv, d, 'msedgewebview2.exe');
      if (fs.existsSync(exe)) candidates.push(exe);
    }
  }
  return candidates[0] || null;
}

export async function importPlaywrightCore() {
  const candidates = [
    process.env.PW_CORE,
    'E:\\dsbot-work\\LobsterAI\\node_modules\\playwright-core\\index.mjs',
    'D:\\LinkBots\\data\\profiles\\linkbot\\node_modules\\playwright-core\\index.mjs',
  ].filter(Boolean);
  for (const c of candidates) {
    if (fs.existsSync(c)) return import('file:///' + c.replace(/\\/g, '/'));
  }
  try { return await import('playwright-core'); } catch { }
  throw new Error('playwright-core not found: set PW_CORE to its index.mjs');
}

export async function launchChromium109(playwrightChromium, options = {}) {
  const mod = playwrightChromium || (await importPlaywrightCore()).chromium;
  const executablePath = options.executablePath || findChromium109();
  if (!executablePath) {
    const err = new Error('Chromium 109 not found: set C109_EXE to a chrome.exe / msedgewebview2.exe of 109.x');
    err.code = 'NO_CHROMIUM_109';
    throw err;
  }
  const browser = await mod.launch({
    executablePath,
    headless: options.headless !== false,
    args: ['--no-first-run', '--no-default-browser-check', '--disable-extensions', ...(options.args || [])],
  });
  return { browser, executablePath, version: browser.version() };
}

// --- CLI ------------------------------------------------------------------
const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
if (isMain) {
  const [, , target, out = 'shot.png', w = '1440', h = '900'] = process.argv;
  if (!target) {
    console.error('usage: node with-chromium109.mjs <url-or-file> [out.png] [width] [height]');
    process.exit(2);
  }
  const playwright = await importPlaywrightCore();
  const { browser, version, executablePath } = await launchChromium109(playwright.chromium, { headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: Number(w), height: Number(h) } });
    const url = /^[a-z]+:\/\//i.test(target) ? target : 'file:///' + path.resolve(target).replace(/\\/g, '/');
    await page.goto(url, { waitUntil: 'load', timeout: 60000 });
    await page.waitForTimeout(600);
    const png = await page.screenshot({ fullPage: false });
    fs.writeFileSync(out, png);
    const info = await page.evaluate(() => ({
      ua: navigator.userAgent,
      colorMix: CSS.supports('color: color-mix(in srgb, red 50%, blue)'),
      hasCssSupports: CSS.supports('color: rgb(0 0 0 / 50%)'),
    }));
    console.log(JSON.stringify({ executablePath, version, out, bytes: png.length, ...info }, null, 2));
  } finally {
    await browser.close();
  }
}
