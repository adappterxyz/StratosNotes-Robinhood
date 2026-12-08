/**
 * A browser wallet for recorded demos of the live site: an EIP-1193 provider injected into a Playwright page and
 * announced with EIP-6963 as "Demo Wallet", so RainbowKit lists it like any browser wallet. Signing happens in this
 * process, never in the page: the key is read from a file under .keys at run time and is not printed or exposed.
 * Testnets only.
 */
import { readFileSync } from 'node:fs';
import { createWalletClient, defineChain, http, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import type { BrowserContext, Page } from 'playwright';

const RPCS: Record<number, string> = {
  84532: 'https://base-sepolia-rpc.publicnode.com',
  46630: 'https://rpc.testnet.chain.robinhood.com',
  97: 'https://bsc-testnet-rpc.publicnode.com',
};

export function accountOf(keyFile: string) {
  const k = (JSON.parse(readFileSync(keyFile, 'utf8')) as Array<{ private_key: string }>)[0].private_key;
  return privateKeyToAccount((k.startsWith('0x') ? k : `0x${k}`) as Hex);
}

/** Install the wallet for every page of the context. `log` hears what the page asked the wallet to sign or send. */
export async function installDemoWallet(
  ctx: BrowserContext,
  keyFile: string,
  opts: { chainId?: number; name?: string; log?: (s: string) => void } = {},
) {
  const account = accountOf(keyFile);
  let chainId = opts.chainId ?? 84532;
  const log = opts.log ?? (() => {});
  const rpc = async (method: string, params: unknown[]) => {
    const url = RPCS[chainId];
    if (!url) throw new Error(`the demo wallet has no RPC for chain ${chainId}`);
    const r = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    });
    const j = (await r.json()) as { result?: unknown; error?: { code: number; message: string; data?: unknown } };
    if (j.error) throw Object.assign(new Error(j.error.message), { code: j.error.code, data: j.error.data });
    return j.result;
  };
  const wallet = () =>
    createWalletClient({
      account,
      chain: defineChain({
        id: chainId,
        name: `chain-${chainId}`,
        nativeCurrency: { name: 'ETH', symbol: 'ETH', decimals: 18 },
        rpcUrls: { default: { http: [RPCS[chainId]] } },
      }),
      transport: http(RPCS[chainId]),
    });
  const handle = async (method: string, params: unknown[]): Promise<unknown> => {
    if (process.env.WALLET_DEBUG) log(`> ${method} ${JSON.stringify(params).slice(0, 160)}`);
    switch (method) {
      case 'eth_requestAccounts':
      case 'eth_accounts':
        return [account.address];
      case 'eth_chainId':
        return `0x${chainId.toString(16)}`;
      case 'net_version':
        return String(chainId);
      case 'wallet_switchEthereumChain': {
        const want = Number((params[0] as { chainId: string }).chainId);
        if (!RPCS[want]) throw Object.assign(new Error('Unknown chain'), { code: 4902 });
        chainId = want;
        return null;
      }
      case 'wallet_addEthereumChain':
      case 'wallet_watchAsset':
        return method === 'wallet_watchAsset' ? true : null;
      case 'wallet_requestPermissions':
      case 'wallet_getPermissions':
        return [{ parentCapability: 'eth_accounts' }];
      case 'wallet_revokePermissions':
        return null;
      case 'eth_sendTransaction': {
        const t = params[0] as { to?: Hex; data?: Hex; value?: Hex; gas?: Hex };
        log(`send to ${t.to ?? '(create)'} ${t.data?.slice(0, 10) ?? ''}`);
        const hash = await wallet().sendTransaction({
          to: t.to,
          data: t.data,
          value: t.value ? BigInt(t.value) : undefined,
          gas: t.gas ? (BigInt(t.gas) * 12n) / 10n : undefined,
        });
        log(`sent ${hash}`);
        return hash;
      }
      case 'personal_sign':
        log('sign message');
        return account.signMessage({ message: { raw: params[0] as Hex } });
      case 'eth_signTypedData_v4': {
        log('sign typed data');
        const d = JSON.parse(params[1] as string);
        const { EIP712Domain: _d, ...types } = d.types;
        return account.signTypedData({ domain: d.domain, types, primaryType: d.primaryType, message: d.message });
      }
      default:
        if (method.startsWith('wallet_')) throw Object.assign(new Error(`${method} not supported`), { code: 4200 });
        return rpc(method, params);
    }
  };
  // tsx wraps functions it serializes in a __name() helper the page does not have.
  await ctx.addInitScript('globalThis.__name = (f) => f;');
  await ctx.exposeFunction('__demoWalletCall', async (method: string, params: unknown[]) => {
    try {
      return { ok: await handle(method, params ?? []) };
    } catch (e) {
      const x = e as { message?: string; code?: number; shortMessage?: string };
      log(`${method} failed: ${x.shortMessage ?? x.message}`);
      return { err: { message: x.shortMessage ?? x.message ?? 'failed', code: x.code ?? -32603 } };
    }
  });
  await ctx.addInitScript(
    ({ name }) => {
      const listeners = new Map<string, Set<(...a: unknown[]) => void>>();
      const emit = (ev: string, ...a: unknown[]) => listeners.get(ev)?.forEach((l) => l(...a));
      const provider = {
        isDemoWallet: true,
        async request({ method, params }: { method: string; params?: unknown[] }) {
          const r = await (
            window as never as {
              __demoWalletCall: (
                m: string,
                p: unknown[],
              ) => Promise<{ ok?: unknown; err?: { message: string; code: number } }>;
            }
          ).__demoWalletCall(method, (params as unknown[]) ?? []);
          if (r.err) throw Object.assign(new Error(r.err.message), { code: r.err.code });
          if (method === 'wallet_switchEthereumChain')
            emit('chainChanged', (params as [{ chainId: string }])[0].chainId);
          return r.ok;
        },
        on(ev: string, l: (...a: unknown[]) => void) {
          if (!listeners.has(ev)) listeners.set(ev, new Set());
          listeners.get(ev)!.add(l);
          return provider;
        },
        removeListener(ev: string, l: (...a: unknown[]) => void) {
          listeners.get(ev)?.delete(l);
          return provider;
        },
      };
      const icon =
        'data:image/svg+xml,' +
        encodeURIComponent(
          '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="8" fill="#1f2937"/><path d="M8 12h16v10H8z" fill="none" stroke="#fff" stroke-width="2"/><circle cx="21" cy="17" r="1.6" fill="#fff"/></svg>',
        );
      const detail = Object.freeze({
        info: Object.freeze({ uuid: 'b7a1d8de-0c1f-4f0e-9a43-6d1f6b0a5e11', name, icon, rdns: 'markets.notes.demo' }),
        provider,
      });
      const announce = () => window.dispatchEvent(new CustomEvent('eip6963:announceProvider', { detail }));
      window.addEventListener('eip6963:requestProvider', announce);
      announce();
      (window as never as { ethereum: unknown }).ethereum = provider;
    },
    { name: opts.name ?? 'Demo Wallet' },
  );
  return account.address;
}

/** A visible pointer for the recording (Playwright's video has none), and a short pause that reads well on video. */
export async function showPointer(ctx: BrowserContext) {
  await ctx.addInitScript(() => {
    const make = () => {
      if (document.getElementById('__demo-pointer')) return;
      const d = document.createElement('div');
      d.id = '__demo-pointer';
      d.style.cssText =
        'position:fixed;z-index:2147483647;pointer-events:none;width:22px;height:22px;margin:-11px 0 0 -11px;border-radius:50%;background:rgba(255,196,0,.45);border:2px solid rgba(255,160,0,.95);left:-50px;top:-50px;transition:transform .12s';
      document.documentElement.appendChild(d);
      window.addEventListener(
        'mousemove',
        (e) => ((d.style.left = `${e.clientX}px`), (d.style.top = `${e.clientY}px`)),
        true,
      );
      window.addEventListener('mousedown', () => (d.style.transform = 'scale(.6)'), true);
      window.addEventListener('mouseup', () => (d.style.transform = 'scale(1)'), true);
    };
    if (document.documentElement) make();
    document.addEventListener('DOMContentLoaded', make);
  });
}

/** Move the pointer to an element at a human pace, then click it. */
export async function click(page: Page, target: ReturnType<Page['locator']>, pause = 700) {
  await target.scrollIntoViewIfNeeded();
  const b = await target.boundingBox();
  if (b) await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2, { steps: 18 });
  await page.waitForTimeout(250);
  await target.click();
  await page.waitForTimeout(pause);
}
