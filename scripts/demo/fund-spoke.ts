/** Fund a demo investor on a spoke: npx tsx scripts/demo/fund-spoke.ts <address> <cash> [native]  (SPOKE, HOME_CHAIN as scripts/desk.ts) */
import { readFileSync } from 'node:fs';
import {
  createPublicClient,
  createWalletClient,
  defineChain,
  erc20Abi,
  http,
  parseEther,
  parseUnits,
  type Address,
} from 'viem';
import { XC_CHAINS, type NoteChain } from '@sn/core';
import { accountOf } from './wallet';
const spokeKey = (process.env.SPOKE ?? 'bnb-testnet') as NoteChain;
const spoke = (
  JSON.parse(
    readFileSync(
      new URL(`../../deployments/spokes/${process.env.HOME_CHAIN ?? 'base-sepolia'}.json`, import.meta.url),
      'utf8',
    ),
  ) as {
    spokes: Record<string, { chainId: number; cash: Address; cashDecimals: number }>;
  }
).spokes[spokeKey];
const rpc = process.env.RPC ?? XC_CHAINS[spokeKey].rpc;
const chain = defineChain({
  id: spoke.chainId,
  name: spokeKey,
  nativeCurrency: { name: 'Native', symbol: 'NATIVE', decimals: 18 },
  rpcUrls: { default: { http: [rpc] } },
});
const pub = createPublicClient({ chain, transport: http(rpc) });
const wallet = createWalletClient({
  account: accountOf(process.env.KEY_FILE ?? '.keys/deployer.json'),
  chain,
  transport: http(rpc),
});
const [to, cash, native] = process.argv.slice(2);
const h1 = await wallet.writeContract({
  address: spoke.cash,
  abi: erc20Abi,
  functionName: 'transfer',
  args: [to as Address, parseUnits(cash, spoke.cashDecimals)],
});
console.log(`${cash} cash to ${to}: ${(await pub.waitForTransactionReceipt({ hash: h1 })).status} ${h1}`);
if (native) {
  const h2 = await wallet.sendTransaction({ to: to as Address, value: parseEther(native) });
  console.log(`${native} native: ${(await pub.waitForTransactionReceipt({ hash: h2 })).status} ${h2}`);
}
