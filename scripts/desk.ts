/**
 * An investor's side of buying a note from another EVM chain (SpokeDesk, docs/HUB-AND-SPOKES.md), from the command
 * line. The note lives on HOME (default base-sepolia); the investor is on SPOKE (default bnb-testnet).
 *   npx tsx scripts/desk.ts status [pid]              the desk, the float, a note's offer and your position
 *   npx tsx scripts/desk.ts subscribe <pid> <units>   pay for units in the spoke's stablecoin; home confirms later
 *   npx tsx scripts/desk.ts claim <pid> [asset] [home address]
 *                                                     ask home for what the note owes you in an asset (default 1,
 *                                                     the cash): paid here from the float, less the route's fee,
 *                                                     or unconverted to a home-chain address
 *   npx tsx scripts/desk.ts pending                   your subscriptions home has not answered yet
 *   npx tsx scripts/desk.ts cancel <id>               ask home to refuse one it has not answered for an hour: its
 *                                                     answer refunds you, or records the units if they exist
 *   npx tsx scripts/desk.ts collect                   a refund the token refused at the time
 *   npx tsx scripts/desk.ts settle [address]          a payout the float could not cover at the time
 * KEY_FILE (default .keys/investor1.json) is the investor's key, never printed. RPC overrides the spoke's.
 */
import { readFileSync } from 'node:fs';
import {
  createPublicClient,
  createWalletClient,
  defineChain,
  erc20Abi,
  formatUnits,
  http,
  parseAbi,
  type Address,
  type Hex,
} from 'viem';
import { XC_CHAINS, type NoteChain } from '@sn/core';
import { accountOf } from './demo/wallet';

const home = process.env.HOME_CHAIN ?? 'base-sepolia';
const spokeKey = (process.env.SPOKE ?? 'bnb-testnet') as NoteChain;
const record = JSON.parse(readFileSync(new URL(`../deployments/spokes/${home}.json`, import.meta.url), 'utf8')) as {
  spokes: Record<string, { chainId: number; cash: Address; cashDecimals: number; desk: Address; route: Address }>;
};
const spoke = record.spokes[spokeKey];
if (!spoke) throw new Error(`no spoke ${spokeKey} for ${home} in deployments/spokes`);
const rpc = process.env.RPC ?? XC_CHAINS[spokeKey].rpc;
const chain = defineChain({
  id: spoke.chainId,
  name: spokeKey,
  nativeCurrency: { name: 'Native', symbol: 'NATIVE', decimals: 18 },
  rpcUrls: { default: { http: [rpc] } },
});
const pub = createPublicClient({ chain, transport: http(rpc) });
const account = accountOf(process.env.KEY_FILE ?? '.keys/investor1.json');
const wallet = createWalletClient({ account, chain, transport: http(rpc) });
const deskAbi = parseAbi([
  'function offers(uint256) view returns (uint128 price, uint64 cap, uint64 closesAt, uint64 taken)',
  'function unitsOf(uint256, address) view returns (uint64)',
  'function raised(uint256) view returns (uint256)',
  'function owed(address) view returns (uint256)',
  'function quoteSend() view returns (uint256)',
  'function subscribe(uint256 pid, uint64 units) payable returns (bytes32)',
  'function claim(uint256 pid, uint256 asset, bytes32 homeDest) payable returns (bytes32)',
  'function collect()',
  'function subsOf(address investor) view returns (bytes32[])',
  'function subs(bytes32 id) view returns (uint8 status, uint64 units, uint128 price, address investor, uint64 askedAt, uint256 pid)',
  'function cancelAfter() view returns (uint32)',
  'function cancel(bytes32 id) payable returns (bytes32)',
]);
const routeAbi = parseAbi([
  'function free() view returns (uint256)',
  'function owed(address) view returns (uint256)',
  'function owedTotal() view returns (uint256)',
  'function settle(address to)',
]);
const d = spoke.cashDecimals;
const cash = (n: bigint) => formatUnits(n, d);
const send = async (req: Record<string, unknown>, label: string) => {
  const hash = await wallet.writeContract(req as never);
  const r = await pub.waitForTransactionReceipt({ hash });
  if (r.status !== 'success') throw new Error(`${label}: reverted (${hash})`);
  console.log(`${label}: ${hash}`);
  return hash;
};
const desk = { address: spoke.desk, abi: deskAbi } as const;
const route = { address: spoke.route, abi: routeAbi } as const;
const [cmd, ...args] = process.argv.slice(2);
const pid = args[0] !== undefined && /^\d+$/.test(args[0]) ? BigInt(args[0]) : undefined;

if (cmd === 'status') {
  const [free, owedTotal, balance, native] = await Promise.all([
    pub.readContract({ ...route, functionName: 'free' }),
    pub.readContract({ ...route, functionName: 'owedTotal' }),
    pub.readContract({ address: spoke.cash, abi: erc20Abi, functionName: 'balanceOf', args: [account.address] }),
    pub.getBalance({ address: account.address }),
  ]);
  console.log(`desk ${spoke.desk} on ${spokeKey}; float ${cash(free)} free, ${cash(owedTotal)} owed and waiting`);
  console.log(`${account.address}: ${cash(balance)} cash, ${formatUnits(native, 18)} native`);
  const mine = await pub.readContract({ ...route, functionName: 'owed', args: [account.address] });
  if (mine) console.log(`  the float owes you ${cash(mine)}: run "settle" once it is topped up`);
  if (pid !== undefined) {
    const [price, cap, closesAt, taken] = await pub.readContract({ ...desk, functionName: 'offers', args: [pid] });
    const units = await pub.readContract({ ...desk, functionName: 'unitsOf', args: [pid, account.address] });
    const raised = await pub.readContract({ ...desk, functionName: 'raised', args: [pid] });
    console.log(
      price
        ? `note ${pid}: ${cash(price)} per unit, ${taken} of ${cap} taken, closes ${new Date(Number(closesAt) * 1000).toISOString()}`
        : `note ${pid}: not offered here (yet)`,
    );
    console.log(`  you hold ${units} unit(s); ${cash(raised)} raised here waits for the issuer`);
  }
} else if (cmd === 'subscribe' && pid !== undefined) {
  const units = BigInt(args[1]);
  const [price] = await pub.readContract({ ...desk, functionName: 'offers', args: [pid] });
  if (!price) throw new Error(`note ${pid} is not offered on ${spokeKey}`);
  const cost = price * units;
  const allowance = await pub.readContract({
    address: spoke.cash,
    abi: erc20Abi,
    functionName: 'allowance',
    args: [account.address, spoke.desk],
  });
  if (allowance < cost)
    await send(
      { address: spoke.cash, abi: erc20Abi, functionName: 'approve', args: [spoke.desk, cost] },
      'approved the desk',
    );
  const fee = await pub.readContract({ ...desk, functionName: 'quoteSend' });
  const hash = await send(
    { ...desk, functionName: 'subscribe', args: [pid, units], value: (fee * 12n) / 10n },
    `paid ${cash(cost)} for ${units} unit(s) of note ${pid}`,
  );
  console.log(`CCIP: https://ccip.chain.link/tx/${hash}`);
} else if (cmd === 'claim' && pid !== undefined) {
  const asset = BigInt(args[1] ?? 1);
  const dest = args[2] ? (`0x${'00'.repeat(12)}${args[2].slice(2)}` as Hex) : (`0x${'00'.repeat(32)}` as Hex);
  const fee = await pub.readContract({ ...desk, functionName: 'quoteSend' });
  const hash = await send(
    { ...desk, functionName: 'claim', args: [pid, asset, dest], value: (fee * 12n) / 10n },
    `claimed asset ${asset} of note ${pid}${args[2] ? ` to ${args[2]} at home` : ' here'}`,
  );
  console.log(`CCIP: https://ccip.chain.link/tx/${hash}`);
} else if (cmd === 'pending') {
  const [ids, wait] = await Promise.all([
    pub.readContract({ ...desk, functionName: 'subsOf', args: [account.address] }),
    pub.readContract({ ...desk, functionName: 'cancelAfter' }),
  ]);
  let any = false;
  for (const id of ids) {
    const [status, units, price, , askedAt, p] = await pub.readContract({ ...desk, functionName: 'subs', args: [id] });
    if (status !== 1) continue;
    any = true;
    const from = new Date((Number(askedAt) + wait) * 1000).toISOString();
    console.log(
      `${id}: ${units} unit(s) of note ${p}, ${cash(BigInt(units) * price)} paid; can be cancelled from ${from}`,
    );
  }
  if (!any) console.log('nothing waiting for an answer');
} else if (cmd === 'cancel' && /^0x[0-9a-fA-F]{64}$/.test(args[0] ?? '')) {
  const fee = await pub.readContract({ ...desk, functionName: 'quoteSend' });
  const hash = await send(
    { ...desk, functionName: 'cancel', args: [args[0] as Hex], value: (fee * 12n) / 10n },
    `asked home to cancel ${args[0]}`,
  );
  console.log(`CCIP: https://ccip.chain.link/tx/${hash}`);
} else if (cmd === 'collect') {
  await send({ ...desk, functionName: 'collect' }, 'collected');
} else if (cmd === 'settle') {
  await send({ ...route, functionName: 'settle', args: [(args[0] ?? account.address) as Address] }, 'settled');
} else {
  console.log(
    'commands: status [pid] | subscribe <pid> <units> | claim <pid> [asset] [home address] | pending | cancel <id> | collect | settle [address]',
  );
}
