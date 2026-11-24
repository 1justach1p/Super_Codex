// The phone flow over the network address, in the browser engines phones really use: WebKit
// (every browser on an iPhone) and Gecko (Firefox for Android). It pairs with the six-digit code,
// reads the conversation, sends a message, watches the agent work and stops it.
//
// Playwright is not a dependency of this project; add it to this checkout without saving it:
//   npm i --no-save playwright && npx playwright install webkit firefox
//
// Run it against the demo scene, whose scripted model answers with four commands and then
// keeps "thinking" (so there is something to stop):
//   node scripts/demo-scene.ts seed --data-dir <dir> --provider-port 4970
//   node scripts/demo-scene.ts serve --port 4970
//   node server/main.ts --port 4771 --lan --require-auth --data-dir <dir>      (prints the code)
//   node scripts/phone-check.mjs --url http://<this-computer's-address>:4771 --code <code> [--engine webkit] [--out <dir>]
//
// A pairing code works once: start the server again (or read the next code under Remote access)
// before checking a second engine.

import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
const flag = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : fallback;
};
const url = (flag('url', '') || '').replace(/[/]+$/, '');
const code = flag('code', '');
const outDir = flag('out', '');
const engines = flag('engine', 'webkit').split(',');
if (!url || !code) {
  console.error('usage: node scripts/phone-check.mjs --url http://<address>:<port> --code <pairing code> [--engine webkit,firefox] [--out <dir>]');
  process.exit(2);
}

let pw;
try {
  pw = await import('playwright');
} catch {
  console.error('Playwright is not installed here. Add it without saving it:  npm i --no-save playwright && npx playwright install webkit firefox');
  process.exit(2);
}
if (outDir) fs.mkdirSync(outDir, { recursive: true });

const PROFILES = {
  webkit: () => ({ launcher: pw.webkit, context: { ...pw.devices['iPhone 15'], locale: 'zh-CN' } }),
  // Playwright's Firefox has no touch or mobile emulation: a phone-sized viewport and the UA of Firefox for Android.
  firefox: () => ({ launcher: pw.firefox, context: { viewport: { width: 390, height: 844 }, userAgent: 'Mozilla/5.0 (Android 15; Mobile; rv:144.0) Gecko/144.0 Firefox/144.0', locale: 'zh-CN' } }),
  chromium: () => ({ launcher: pw.chromium, context: { ...pw.devices['Pixel 7'], locale: 'zh-CN' } }),
};

let failed = 0;
let codeUsed = false;
for (const name of engines) {
  if (!PROFILES[name]) {
    console.error(`unknown engine: ${name} (webkit, firefox, chromium)`);
    process.exit(2);
  }
  if (codeUsed) {
    console.error(`skipping ${name}: the pairing code was used by the previous engine; run again with a fresh one`);
    failed++;
    continue;
  }
  const prof = PROFILES[name]();
  const steps = [];
  const errors = [];
  const step = (what, ok, detail = '') => {
    steps.push(`${ok ? 'ok  ' : 'FAIL'} ${what}${detail ? ` — ${detail}` : ''}`);
    if (!ok) failed++;
  };
  const shot = async (page, file) => {
    if (outDir) await page.screenshot({ path: path.join(outDir, `${name}-${file}.png`) });
  };
  const browser = await prof.launcher.launch();
  let ua = '';
  try {
    const context = await browser.newContext(prof.context);
    const page = await context.newPage();
    page.on('pageerror', (e) => errors.push(`pageerror: ${String(e.message).slice(0, 200)}`));
    // Console noise that is no script error: the refused API calls of the unpaired page, and
    // WebKit not knowing a viewport hint that Chrome for Android uses.
    page.on('console', (m) => {
      if (m.type() === 'error' && !/status of 401|interactive-widget/.test(m.text())) errors.push(`console: ${m.text().slice(0, 200)}`);
    });

    // 1. An unpaired phone gets the pairing screen and nothing else.
    await page.goto(`${url}/`, { waitUntil: 'domcontentloaded' });
    ua = await page.evaluate(() => navigator.userAgent);
    const codeBox = page.locator('input[autocomplete="one-time-code"]');
    await codeBox.waitFor({ state: 'attached', timeout: 20_000 });
    step('unpaired: the pairing screen is shown', true);
    const denied = await page.evaluate(() => fetch('/api/bootstrap').then((r) => r.status));
    step('unpaired: the API refuses', denied === 401 || denied === 403, `HTTP ${denied}`);
    await page.waitForTimeout(900);
    await shot(page, '1-pairing');

    // 2. Pair with the six-digit code shown on the computer.
    await codeBox.focus();
    await page.keyboard.type(code, { delay: 40 });
    codeUsed = true;
    const box = page.locator('.composer textarea');
    await box.waitFor({ state: 'visible', timeout: 20_000 });
    step('paired with the 6-digit code', true);
    const cookies = await context.cookies(url);
    step('the pairing is kept in an HttpOnly cookie', cookies.some((c) => c.httpOnly), cookies.map((c) => `${c.name}${c.httpOnly ? ' (HttpOnly)' : ''}`).join(', '));
    await page.waitForTimeout(1500);

    // 3. The phone layout, without sideways scrolling, and an input that iOS will not zoom into.
    const layout = await page.evaluate(() => ({ width: innerWidth, pageWidth: document.documentElement.scrollWidth, inputFontPx: parseFloat(getComputedStyle(document.querySelector('.composer textarea')).fontSize) }));
    step('no sideways overflow', layout.pageWidth <= layout.width + 1, `page ${layout.pageWidth}px in a ${layout.width}px viewport`);
    step('the message box does not make iOS zoom (16px or more)', layout.inputFontPx >= 16, `${layout.inputFontPx}px`);
    await shot(page, '2-conversation');

    // 4. Send a message from the phone: the agent on the computer starts working.
    const text = `来自 ${name} 手机浏览器：继续排查`;
    await box.click();
    await box.fill(text);
    const send = page.locator('.send-btn.on');
    await send.waitFor({ state: 'visible', timeout: 10_000 });
    await page.waitForTimeout(400);
    await send.click();
    await page.getByText(text).first().waitFor({ state: 'visible', timeout: 15_000 });
    step('the message appears in the conversation', true);
    // (The stop button fades in; rows of earlier turns may already be on the page.)
    await page.waitForFunction(() => document.querySelectorAll('.tool-row').length >= 4 && document.querySelector('.send-btn.stop') && getComputedStyle(document.querySelector('.send-btn.stop')).opacity === '1', null, { timeout: 60_000 });
    await page.waitForTimeout(2500);
    const rows = await page.evaluate(() => [...document.querySelectorAll('.tool-row')].slice(-4).map((r) => r.textContent.replace(/\s+/g, ' ').slice(0, 40)));
    step('the agent runs: tool rows stream in and the stop button shows', true, rows.join(' | '));
    await shot(page, '3-running');

    // 5. Stop it from the phone.
    await page.locator('.send-btn.stop').click();
    await page.waitForFunction(() => getComputedStyle(document.querySelector('.send-btn.stop')).opacity === '0', null, { timeout: 20_000 });
    const state = await page.evaluate(() => fetch('/api/bootstrap').then((r) => r.json()));
    const running = (state.threads ?? []).filter((t) => t.status === 'running').length;
    step('stop from the phone ends the turn on the computer', running === 0, `${running} running threads on the server`);
    await page.waitForTimeout(600);
    await shot(page, '4-stopped');
    step('no script errors in this engine', errors.length === 0, errors.slice(0, 3).join(' ; '));
  } catch (e) {
    step(`aborted: ${String(e.message ?? e).split('\n')[0].slice(0, 220)}`, false);
  } finally {
    await browser.close();
  }
  console.log(`=== ${name}  (${ua})`);
  for (const s of steps) console.log(`  ${s}`);
}
process.exit(failed ? 1 : 0);
