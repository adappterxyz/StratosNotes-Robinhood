/** Send test USDC from the demo issuer to an address: npx tsx scripts/demo/fund.ts <to> <amount> [<to> <amount> ...] */
import { createPublicClient, createWalletClient, erc20Abi, http, parseUnits, type Address } from 'viem';
import { baseSepolia } from 'viem/chains';
import { builderSuffixFor, CASH_TOKENS } from '@sn/core';
import { accountOf } from './wallet';
const rpc = process.env.RPC ?? 'https://base-sepolia-rpc.publicnode.com';
const account = accountOf(process.env.KEY_FILE ?? '.keys/deployer.json');
const pub = createPublicClient({ chain: baseSepolia, transport: http(rpc) });
const wallet = createWalletClient({
  account,
  chain: baseSepolia,
  transport: http(rpc),
  dataSuffix: builderSuffixFor(baseSepolia.id, process.env.BUILDER_CODE),
});
const args = process.argv.slice(2);
for (let i = 0; i + 1 < args.length; i += 2) {
  const hash = await wallet.writeContract({
    address: CASH_TOKENS['base-sepolia'] as Address,
    abi: erc20Abi,
    functionName: 'transfer',
    args: [args[i] as Address, parseUnits(args[i + 1], 6)],
  });
  const r = await pub.waitForTransactionReceipt({ hash });
  console.log(`${args[i + 1]} USDC to ${args[i]}: ${r.status} ${hash}`);
}
