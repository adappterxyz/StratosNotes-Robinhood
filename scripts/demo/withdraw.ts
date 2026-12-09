/** Take the demo issuer's cash out of ended notes: npx tsx scripts/demo/withdraw.ts <pid> <amount> [<pid> <amount> ...] */
import { createPublicClient, createWalletClient, http, parseAbi, parseUnits } from 'viem';
import { baseSepolia } from 'viem/chains';
import { builderSuffixFor } from '@sn/core';
import { accountOf } from './wallet';
const rpc = process.env.RPC ?? 'https://base-sepolia-rpc.publicnode.com';
const engine = (process.env.ENGINE ?? '0x37184A9D436B9e8F2225cAFd5474E60A5d18FDEb') as `0x${string}`;
const account = accountOf(process.env.KEY_FILE ?? '.keys/deployer.json');
const pub = createPublicClient({ chain: baseSepolia, transport: http(rpc) });
const wallet = createWalletClient({
  account,
  chain: baseSepolia,
  transport: http(rpc),
  dataSuffix: builderSuffixFor(baseSepolia.id, process.env.BUILDER_CODE),
});
const abi = parseAbi(['function withdraw(uint256 pid, uint8 asset, uint256 base)']);
const args = process.argv.slice(2);
for (let i = 0; i + 1 < args.length; i += 2) {
  const hash = await wallet.writeContract({
    address: engine,
    abi,
    functionName: 'withdraw',
    args: [BigInt(args[i]), 1, parseUnits(args[i + 1], 6)],
  });
  const r = await pub.waitForTransactionReceipt({ hash });
  console.log(`${args[i + 1]} USDC out of note ${args[i]}: ${r.status} ${hash}`);
}
