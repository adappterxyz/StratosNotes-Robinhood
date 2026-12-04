/** The Solana side of a note chain's config, and the connected Solana wallet (one for the whole app). */
import { useMemo, useSyncExternalStore } from 'react';
import { isSolanaChain, type ServedSolana } from '@sn/core';
import { useChains } from '../../lib/chains';
import { solanaWallets, type SolanaProvider } from '../../lib/solana';

/** Collateral locked on Solana for notes on `homeKey` (the cluster `assetKey`, or the first one served). */
export function useSolana(homeKey?: string, assetKey?: string): { cfg: ServedSolana; homeKey: string } | null {
  const { config } = useChains();
  return useMemo(() => {
    for (const c of config.chains) {
      if (homeKey && c.key !== homeKey) continue;
      const cfg = (c.solana ?? []).find((s) => !assetKey || s.chain === assetKey);
      if (cfg) return { cfg, homeKey: c.key };
    }
    return null;
  }, [config, homeKey, assetKey]);
}

/** Every Solana vault this deployment serves, with its home chain. */
export function useSolanaAll(): Array<{ cfg: ServedSolana; homeKey: string }> {
  const { config } = useChains();
  return useMemo(
    () => config.chains.flatMap((c) => (c.solana ?? []).map((cfg) => ({ cfg, homeKey: c.key }))),
    [config],
  );
}

/** Whether a collateral chain key is Solana. */
export const isSolanaKey = (k: string | null | undefined) => isSolanaChain(k);

type Snap = { provider: SolanaProvider | null; name: string; address: string | null };
let snap: Snap = { provider: null, name: '', address: null };
const subs = new Set<() => void>();
const set = (next: Snap) => {
  snap = next;
  subs.forEach((f) => f());
};
const subscribe = (f: () => void) => {
  subs.add(f);
  return () => subs.delete(f);
};

async function connect(name?: string) {
  const all = solanaWallets();
  const w = (name ? all.find((x) => x.name === name) : all[0]) ?? null;
  if (!w) throw new Error('No Solana wallet found in this browser. Install Phantom, Solflare or Backpack.');
  await w.provider.connect();
  const address = w.provider.publicKey?.toBase58() ?? null;
  if (!address) throw new Error('The Solana wallet did not share an address.');
  // Follow the wallet when the person switches account in it.
  w.provider.on?.('accountChanged', () =>
    set({ provider: w.provider, name: w.name, address: w.provider.publicKey?.toBase58() ?? null }),
  );
  set({ provider: w.provider, name: w.name, address });
}

async function disconnect() {
  await snap.provider?.disconnect?.().catch(() => {});
  set({ provider: null, name: '', address: null });
}

export function useSolanaWallet() {
  const s = useSyncExternalStore(subscribe, () => snap);
  return { ...s, connect, disconnect, wallets: solanaWallets().map((w) => w.name) };
}
