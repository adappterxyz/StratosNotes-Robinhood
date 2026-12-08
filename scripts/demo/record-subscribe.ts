/**
 * Record a demo video of an investor buying units of a note on the live site (Base Sepolia) with the Demo Wallet.
 *
 *   NOTE=base-sepolia:0x..:2 KEY_FILE=.keys/investor1.json UNITS=4 OUT=/path npx tsx scripts/demo/record-subscribe.ts
 *
 * The wallet must already hold the USDC and a verified email. Writes <OUT>/<NAME>.webm (NAME default "subscribe").
 */
import { mkdirSync, renameSync } from 'node:fs';
import { chromium } from 'playwright';
import { click, installDemoWallet, showPointer } from './wallet';

const OUT = process.env.OUT ?? 'deployments/local/demo';
const APP = process.env.APP_URL ?? 'https://notes.markets/app';
const NOTE = process.env.NOTE!;
const UNITS = process.env.UNITS ?? '4';
const NAME = process.env.NAME ?? 'subscribe';
mkdirSync(OUT, { recursive: true });
const browser = await chromium.launch();
const ctx = await browser.newContext({
  viewport: { width: 1440, height: 900 },
  recordVideo: { dir: OUT, size: { width: 1440, height: 900 } },
});
await installDemoWallet(ctx, process.env.KEY_FILE!, { log: (s) => console.log('[wallet]', s) });
await showPointer(ctx);
const page = await ctx.newPage();
let ok = false;
try {
  await page.goto(`${APP}/note/${encodeURIComponent(NOTE)}`);
  await page.locator('h1').first().waitFor();
  await page.waitForTimeout(2500);
  const connect = page.getByRole('button', { name: /connect/i }).first();
  if (await connect.count()) {
    await click(page, connect, 1200);
    await click(page, page.getByText('Demo Wallet').first(), 2500);
  }
  const units = page.getByLabel(/How many units/);
  await click(page, units, 300);
  await units.fill(UNITS);
  await page.waitForTimeout(1500);
  await click(page, page.getByRole('button', { name: /^Subscribe for / }), 1000);
  // Done when the position shows the units (the approval and the subscription are both mined).
  await page.getByText(/Your position/).waitFor({ timeout: Number(process.env.WAIT ?? 180000) });
  await page.waitForFunction(
    (u) =>
      [...document.querySelectorAll('section, div')].some(
        (e) => /Your position/.test(e.textContent ?? '') && new RegExp(`\\b${u}(\\.00)?\\b`).test(e.textContent ?? ''),
      ),
    UNITS,
    { timeout: Number(process.env.WAIT ?? 180000) },
  );
  await page.waitForTimeout(6000);
  await page.screenshot({ path: `${OUT}/${NAME}.png` });
  ok = true;
} catch (e) {
  await page.screenshot({ path: `${OUT}/${NAME}-failed.png`, fullPage: true });
  console.log('FAILED', (e as Error).message.slice(0, 300));
}
const video = page.video();
await ctx.close();
if (video) renameSync(await video.path(), `${OUT}/${NAME}${ok ? '' : '-failed'}.webm`);
await browser.close();
console.log(ok ? 'done' : 'failed', OUT);
