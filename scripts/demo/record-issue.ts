/**
 * Record a demo video of issuing a note on the live site (notes.markets, Base Sepolia) in a headless browser:
 * connect the Demo Wallet (scripts/demo/wallet.ts), walk the wizard for a phoenix backed by TSLAx locked on Solana
 * devnet, publish, and land on the note's page. Real testnet transactions from the key file.
 *
 *   OUT=/path/to/dir npx tsx scripts/demo/record-issue.ts            # issues a note
 *   DRY=1 OUT=... npx tsx scripts/demo/record-issue.ts               # stops before Publish; nothing is sent
 *
 * SIZE (units, default 15), BOOK_MIN (book open, minutes, default 150), EVERY_MIN (minutes between checks,
 * default 15), LAG and GRACE (seconds, default 300 each; together under the interval), UNDERLYINGS (default TSLA), KEY_FILE (default
 * .keys/deployer.json), PLEDGE (TSLAx receipts pledged, default 0.5). Writes <OUT>/issue.webm, step screenshots and note.txt (the note's id).
 */
import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { chromium, type Page } from 'playwright';
import { click, installDemoWallet, showPointer } from './wallet';

const OUT = process.env.OUT ?? 'deployments/local/demo';
const DRY = process.env.DRY === '1';
const APP = process.env.APP_URL ?? 'https://notes.markets/app';
const SIZE = process.env.SIZE ?? '15';
const BOOK_MIN = process.env.BOOK_MIN ?? '150';
const EVERY_MIN = process.env.EVERY_MIN ?? '15';
const LAG = process.env.LAG ?? '300';
const GRACE = process.env.GRACE ?? '300';
const PLEDGE = process.env.PLEDGE ?? '0.5';
const COLLATERAL = process.env.COLLATERAL ?? 'TSLAx';
/** Where the collateral is held: part of a held-on choice's key ('solana', 'base'); empty keeps the default. */
const HELD_ON = process.env.HELD_ON ?? 'solana';
const UNDERLYINGS = (process.env.UNDERLYINGS ?? 'TSLA').split(',');
mkdirSync(OUT, { recursive: true });

const browser = await chromium.launch();
const ctx = await browser.newContext({
  viewport: { width: 1440, height: 900 },
  recordVideo: { dir: OUT, size: { width: 1440, height: 900 } },
});
await installDemoWallet(ctx, process.env.KEY_FILE ?? '.keys/deployer.json', { log: (s) => console.log('[wallet]', s) });
await showPointer(ctx);
const page = await ctx.newPage();
page.on('pageerror', (e) => console.log('[pageerror]', e.message.slice(0, 200)));
let n = 0;
const shot = (name: string) => page.screenshot({ path: `${OUT}/${String(++n).padStart(2, '0')}-${name}.png` });
const pause = (ms = 1200) => page.waitForTimeout(ms);
/** Clear a number field and type the value at a readable pace. */
async function type(p: Page, sel: string, value: string) {
  const f = p.locator(sel);
  await f.scrollIntoViewIfNeeded();
  const b = await f.boundingBox();
  if (b) await p.mouse.move(b.x + b.width / 2, b.y + b.height / 2, { steps: 14 });
  await f.click();
  await f.press('ControlOrMeta+a');
  await f.pressSequentially(value, { delay: 110 });
  await pause(600);
}
/** Scroll smoothly so the viewer can read the page. */
async function scrollTo(y: number) {
  await page.evaluate((to) => window.scrollTo({ top: to, behavior: 'smooth' }), y);
  await pause(1400);
}
const next = async () => {
  const b = page.getByRole('button', { name: /^Continue: / });
  await click(page, b, 1500);
  await page.evaluate(() => window.scrollTo({ top: 0, behavior: 'smooth' }));
  await pause(900);
};

await page.goto(`${APP}/issue`);
await page.locator('[data-chain-cards] [data-chain]').first().waitFor();
await pause(1500);
const connect = page.getByRole('button', { name: /connect/i }).first();
if (await connect.count()) {
  await click(page, connect, 1200);
  await click(page, page.getByText('Demo Wallet').first(), 2500);
}
await shot('connected');
console.log('chains:', await page.locator('[data-chain-cards] [data-chain]').evaluateAll((e) => e.map((x) => x.getAttribute('data-chain'))));
await click(page, page.locator(`[data-chain-cards] [data-chain="${process.env.CHAIN ?? 'base-sepolia'}"]`), 1200);
await click(page, page.locator('[data-door="wizard"]'), 1200);
await click(page, page.locator('[data-product="phoenix"]'), 1800);

// Basics: what it's on.
const chip = (sym: string) =>
  page.locator('main button', { hasText: new RegExp(`^\\s*(\\S+\\s+)?${sym}\\s*$`) }).first();
for (const u of UNDERLYINGS) await click(page, chip(u), 900);
console.log('title after underlyings:', (await page.locator('#iw-name').inputValue()) || '(none)');
await shot('basics');
await next();

// Terms: the defaults (2.5% a check above 70%, money back above 60%, early repayment at 100%).
await pause(1500);
await shot('terms');
await next();

// Schedule.
await type(page, '#is-size', SIZE);
// The field clamps to its minimum as you type, so a keystroke at a time would turn 150 into 250: set it whole.
await click(page, page.locator('#is-strike'), 300);
await page.locator('#is-strike').fill(BOOK_MIN);
await pause(700);
await page.locator('select[aria-label="Interval unit"]').selectOption('minutes');
await type(page, '#is-every', EVERY_MIN);
await shot('schedule');
await next();

// Collateral: TSLAx locked on Solana devnet by default; COLLATERAL and HELD_ON choose another.
console.log(
  'held-on choices:',
  await page.locator('[data-held-on-choice]').evaluateAll((e) => e.map((x) => x.getAttribute('data-held-on-choice'))),
);
if (HELD_ON) await click(page, page.locator(`[data-held-on-choice*="${HELD_ON}"]`).first(), 1500);
console.log(
  'collateral chips:',
  await page
    .locator('main button[aria-pressed]')
    .evaluateAll((e) => e.map((x) => `${x.textContent?.trim()}=${x.getAttribute('aria-pressed')}`)),
);
const tslax = page.locator('main button[aria-pressed]', { hasText: COLLATERAL }).first();
if ((await tslax.getAttribute('aria-pressed')) !== 'true') await click(page, tslax, 1200);
// Collateral the wizard preselects and this note does not pledge (DESELECT=USDC): every chosen asset needs an amount.
for (const name of (process.env.DESELECT ?? '').split(',').filter(Boolean)) {
  const chip = page.locator('main button[aria-pressed]', { hasText: name }).first();
  if ((await chip.getAttribute('aria-pressed')) === 'true') await click(page, chip, 1000);
}
await type(page, '#is-lag', LAG);
await type(page, '#is-grace', GRACE);
await shot('collateral');
await page.screenshot({ path: `${OUT}/collateral-full.png`, fullPage: true });
await next();

// Review.
await page.locator('[data-collateral]').waitFor();
await pause(1500);
await shot('review');
await page.screenshot({ path: `${OUT}/review-full.png`, fullPage: true });
console.log(
  'pledge inputs:',
  await page
    .locator('[data-collateral] input')
    .evaluateAll((e) => e.map((x) => `${x.id}=${(x as HTMLInputElement).value}`)),
);
console.log('review text:', (await page.locator('[data-collateral]').innerText()).replace(/\n+/g, ' | ').slice(0, 700));
await scrollTo(450);
const play = page.getByRole('button', { name: 'Play' });
if (await play.count()) {
  await play.scrollIntoViewIfNeeded();
  await click(page, play, 6000);
}
await type(page, `#is-pledge-${COLLATERAL}`, PLEDGE);
await pause(1500);
const publish = page.getByRole('button', { name: 'Publish and open the book' });
await publish.scrollIntoViewIfNeeded();
await pause(1500);
console.log('publish enabled:', await publish.isEnabled());
if (!DRY) {
  await click(page, publish, 1000);
  try {
    await page.waitForURL(/\/note\//, { timeout: Number(process.env.PUBLISH_WAIT ?? 300_000) });
  } catch (e) {
    await page.screenshot({ path: `${OUT}/publish-failed.png`, fullPage: true });
    console.log(
      'PUBLISH DID NOT FINISH; alerts:',
      await page.locator('[role="alert"], .error, .warn, [data-error]').allInnerTexts(),
    );
    const v = page.video();
    await ctx.close();
    if (v) renameSync(await v.path(), `${OUT}/failed.webm`);
    await browser.close();
    throw e;
  }
  const id = decodeURIComponent(page.url().split('/note/')[1]);
  console.log('NOTE', id);
  writeFileSync(`${OUT}/note.txt`, id);
  await page.locator('h1').first().waitFor();
  await pause(5000);
  await shot('note');
  await scrollTo(500);
  await scrollTo(1100);
  await scrollTo(0);
  await pause(2500);
}
const video = page.video();
await ctx.close();
if (video) renameSync(await video.path(), `${OUT}/${DRY ? 'dry' : 'issue'}.webm`);
await browser.close();
console.log('done', OUT);
