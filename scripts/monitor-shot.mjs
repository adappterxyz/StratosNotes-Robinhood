// Screenshots of the collateral monitor for the README: `npm run monitor`, then
// `node scripts/monitor-shot.mjs docs/hackathon/long-tail`. Needs Playwright's Chromium.
import { chromium } from 'playwright';
const out = process.argv[2];
const b = await chromium.launch();
const p = await b.newPage({ viewport: { width: 1280, height: 900 } });
const errs = []; p.on('pageerror', (e) => errs.push(e.message)); p.on('console', (m) => m.type() === 'error' && errs.push(m.text()));
await p.goto('http://localhost:8788/monitor/', { waitUntil: 'networkidle' });
await p.waitForSelector('tr.row');
await p.screenshot({ path: `${out}/list.png` });
await p.click('tr.row >> nth=4');
await p.waitForFunction(() => !document.querySelector('tr.detail')?.textContent.includes('Loading pools'), null, { timeout: 30000 });
await p.locator('tr.detail').scrollIntoViewIfNeeded();
await p.evaluate(() => window.scrollBy(0, -140));
await p.screenshot({ path: `${out}/detail.png` });
await p.click('button[data-filter="flagged"]'); await p.click('button[data-size="250000"]'); await p.waitForTimeout(1500);
await p.evaluate(() => window.scrollTo(0, 250));
await p.screenshot({ path: `${out}/flagged.png` });
await p.setViewportSize({ width: 390, height: 800 }); await p.evaluate(() => window.scrollTo(0, 0)); await p.waitForTimeout(500);
await p.screenshot({ path: `${out}/mobile.png` });
console.log('errors', errs);
await b.close();
