/**
 * Run the monitor on its own: `npm -w services/monitor start`, then open http://localhost:8788/monitor/.
 *
 * Needs COINGECKO_API_KEY (a Demo key is enough). Serves the same page and API as notes.markets and keeps its state
 * in services/monitor/.cache/, so a restart does not spend the day's calls again.
 */
import { createServer } from 'node:http';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CoinGecko } from './coingecko';
import { handle } from './http';
import { load, save, tick, SCHEDULE, type Storage } from './snapshot';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..', '..', '..');

// A .env at the repository root, read without a dependency. Real environment variables win.
const envFile = join(root, '.env');
if (existsSync(envFile))
  for (const line of readFileSync(envFile, 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (m && process.env[m[1]!] === undefined) process.env[m[1]!] = m[2]!.replace(/^["']|["']$/g, '');
  }

const apiKey = process.env.COINGECKO_API_KEY;
if (!apiKey) {
  console.error(
    'Set COINGECKO_API_KEY (copy .env.example to .env). A free Demo key works: https://www.coingecko.com/en/api',
  );
  process.exit(1);
}
const plan = process.env.COINGECKO_PLAN === 'pro' ? 'pro' : 'demo';
const port = Number(process.env.MONITOR_PORT ?? 8788);
const solanaRpc = process.env.SOLANA_RPC ?? 'https://api.mainnet-beta.solana.com';
const schedule = { ...SCHEDULE, dailyCalls: Number(process.env.MONITOR_DAILY_CALLS ?? SCHEDULE.dailyCalls) };

const cacheDir = join(here, '..', '.cache');
const fileOf = (key: string) => join(cacheDir, `${key.replace(/[^A-Za-z0-9_-]/g, '_')}.json`);
const store: Storage = {
  get: (key) => readFile(fileOf(key), 'utf8').catch(() => null),
  put: async (key, value) => {
    await mkdir(cacheDir, { recursive: true });
    await writeFile(fileOf(key), value);
  },
};
const cg = new CoinGecko({ apiKey, plan });

let busy = false;
async function refresh() {
  if (busy) return;
  busy = true;
  try {
    const now = Math.floor(Date.now() / 1000);
    const s = await load(store);
    // A Demo key allows 30 calls a minute; a pass uses at most 20 and runs once a minute.
    const r = await tick(s, cg, now, 25, schedule);
    await save(store, s);
    if (r.calls || r.error)
      console.log(
        `[monitor] ${r.did.join('; ') || 'nothing read'} (${r.calls} calls, ${s.calls}/${schedule.dailyCalls} today)${r.error ? ` error: ${r.error}` : ''}`,
      );
  } catch (e) {
    console.error('[monitor] refresh failed:', e instanceof Error ? e.message : e);
  } finally {
    busy = false;
  }
}

const page = join(root, 'landing', 'public', 'monitor', 'index.html');

createServer(async (req, res) => {
  try {
    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
    const api = await handle(new Request(url, { method: req.method }), { store, cg, solanaRpc, schedule });
    if (api) {
      const headers: Record<string, string> = {};
      api.headers.forEach((v, k) => (headers[k] = v));
      res.writeHead(api.status, headers);
      res.end(await api.text());
      return;
    }
    if (url.pathname === '/' || url.pathname === '/monitor') {
      res.writeHead(302, { location: '/monitor/' });
      res.end();
      return;
    }
    if (url.pathname === '/monitor/') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      res.end(await readFile(page));
      return;
    }
    res.writeHead(404, { 'content-type': 'text/plain' });
    res.end('Not found');
  } catch (e) {
    res.writeHead(500, { 'content-type': 'text/plain' });
    res.end(e instanceof Error ? e.message : 'error');
  }
}).listen(port, () => {
  console.log(
    `[monitor] http://localhost:${port}/monitor/  (CoinGecko ${plan} key, ${schedule.dailyCalls} calls a day)`,
  );
  void refresh();
  setInterval(refresh, 60_000);
});
