/**
 * The floats that pay claims across the EVM chains (FloatRoute, one per chain: deployments/floats.json), and the hubs'
 * balances for the answers they send (deployments/spokes/<home>.json), from the command line:
 *   npx tsx scripts/floats.ts status              every float and hub; exit code 1 when something needs the operator
 *   npx tsx scripts/floats.ts watch               the same every WATCH_SECONDS (default 300), printing when it changes
 *   npx tsx scripts/floats.ts bot                 watch, and pay recipients a float owes as soon as it can (the pm2
 *                                                 app sn-rh-floats). It never tops a float up: that stays a decision
 *                                                 of the operator, printed as NEEDS YOU.
 *   npx tsx scripts/floats.ts topup <chain> <amount>          move cash from the operator's wallet into the float
 *   npx tsx scripts/floats.ts settle <chain> <address>...     pay recipients the float owed while it was short
 * A float needs the operator when it holds less than MIN_FLOAT (cash, default 5), owes recipients, or holds less
 * native than MIN_NATIVE (default 0.001) while it is a home float; a hub when it holds less than MIN_NATIVE.
 * Nothing moves cash between chains: a float that runs low is topped up from the operator's wallet on that chain,
 * and a float that has grown is drawn down by its owner (FloatRoute.withdraw). The key is KEY_FILE (default
 * .keys/deployer.json), never printed. RPC_<CHAIN> (e.g. RPC_BASE_SEPOLIA) overrides a chain's RPC.
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import {
  createPublicClient,
  createWalletClient,
  defineChain,
  erc20Abi,
  formatEther,
  formatUnits,
  http,
  parseAbi,
  parseUnits,
  type Address,
} from 'viem';
import { XC_CHAINS, type NoteChain } from '@sn/core';
import { accountOf } from './demo/wallet';

const read = <T>(f: string) => JSON.parse(readFileSync(new URL(`../${f}`, import.meta.url), 'utf8')) as T;
const floats = read<Record<string, { route: Address; block: number; cash: Address }>>('deployments/floats.json');
const spokesDir = new URL('../deployments/spokes/', import.meta.url);
const homes = (existsSync(spokesDir) ? readdirSync(spokesDir) : [])
  .filter((f) => f.endsWith('.json'))
  .map((f) =>
    read<{ home: { chain: string; hub: Address }; spokes: Record<string, unknown> }>(`deployments/spokes/${f}`),
  );
const routeAbi = parseAbi([
  'function free() view returns (uint256)',
  'function owed(address) view returns (uint256)',
  'function owedTotal() view returns (uint256)',
  'function settle(address to)',
  'event Queued(bytes32 indexed id, address indexed to, uint256 amount)',
]);
const minFloat = process.env.MIN_FLOAT ?? '5';
const minNative = Number(process.env.MIN_NATIVE ?? 0.001);

const clientOf = (key: string) => {
  const x = XC_CHAINS[key as NoteChain];
  if (!x || !floats[key]) throw new Error(`no float on ${key} (deployments/floats.json)`);
  const rpc = process.env[`RPC_${key.toUpperCase().replace(/-/g, '_')}`] ?? x.rpc;
  const chain = defineChain({
    id: x.chainId,
    name: key,
    nativeCurrency: { name: 'Native', symbol: 'NATIVE', decimals: 18 },
    rpcUrls: { default: { http: [rpc] } },
  });
  return { chain, rpc, pub: createPublicClient({ chain, transport: http(rpc) }) };
};

/** One line per float and hub, and what needs the operator. */
async function status(): Promise<{ lines: string[]; problems: string[] }> {
  const lines: string[] = [];
  const problems: string[] = [];
  for (const [key, f] of Object.entries(floats)) {
    const { pub } = clientOf(key);
    const route = { address: f.route, abi: routeAbi } as const;
    const [decimals, symbol, free, owed, native] = await Promise.all([
      pub.readContract({ address: f.cash, abi: erc20Abi, functionName: 'decimals' }),
      pub.readContract({ address: f.cash, abi: erc20Abi, functionName: 'symbol' }),
      pub.readContract({ ...route, functionName: 'free' }),
      pub.readContract({ ...route, functionName: 'owedTotal' }),
      pub.getBalance({ address: f.route }),
    ]);
    const isHome = homes.some((h) => h.home.chain === key && Object.keys(h.spokes).length > 0);
    lines.push(
      `${key}: float ${f.route} holds ${formatUnits(free, decimals)} ${symbol} free, owes ${formatUnits(owed, decimals)}, ${formatEther(native)} native`,
    );
    if (free < parseUnits(minFloat, decimals))
      problems.push(`${key}: the float is under ${minFloat} ${symbol}: top it up (floats.ts topup ${key} <amount>)`);
    if (owed > 0n)
      problems.push(`${key}: the float owes ${formatUnits(owed, decimals)} ${symbol}: top it up, then settle`);
    if (isHome && Number(formatEther(native)) < minNative)
      problems.push(`${key}: the float holds under ${minNative} native for its CCIP fees: send it some`);
    const hub = homes.find((h) => h.home.chain === key)?.home.hub;
    if (hub) {
      const bal = await pub.getBalance({ address: hub });
      lines.push(`${key}: hub ${hub} holds ${formatEther(bal)} native for its answers`);
      if (Number(formatEther(bal)) < minNative)
        problems.push(`${key}: the hub holds under ${minNative} native for its answers: send it some`);
    }
  }
  return { lines, problems };
}

/**
 * The bot's own step: who each float owes (Queued events, read forward from where the last pass stopped), and a
 * `settle` for each one the float can now pay. Settling is open to anyone and pays only the recipient, so the bot
 * needs no right over the float; its key pays the gas. A chain that fails is reported and tried again next pass.
 */
const known: Record<string, { next: bigint; to: Set<Address> }> = {};
async function settleOwed(): Promise<string[]> {
  const out: string[] = [];
  const lookback = BigInt(process.env.LOOKBACK_BLOCKS ?? 200_000);
  const chunk = BigInt(process.env.LOG_CHUNK ?? 5_000);
  for (const [key, f] of Object.entries(floats)) {
    try {
      const { chain, rpc, pub } = clientOf(key);
      const route = { address: f.route, abi: routeAbi } as const;
      if ((await pub.readContract({ ...route, functionName: 'owedTotal' })) === 0n) continue;
      const head = await pub.getBlockNumber();
      const k = (known[key] ??= {
        next: head > lookback && head - lookback > BigInt(f.block) ? head - lookback : BigInt(f.block),
        to: new Set<Address>(),
      });
      while (k.next <= head) {
        const toBlock = k.next + chunk - 1n < head ? k.next + chunk - 1n : head;
        const logs = await pub.getContractEvents({ ...route, eventName: 'Queued', fromBlock: k.next, toBlock });
        for (const l of logs) if (l.args.to) k.to.add(l.args.to);
        k.next = toBlock + 1n;
      }
      for (const to of k.to) {
        const owed = await pub.readContract({ ...route, functionName: 'owed', args: [to] });
        if (owed === 0n) {
          k.to.delete(to);
          continue;
        }
        if ((await pub.readContract({ ...route, functionName: 'free' })) < owed) continue; // still short
        const account = accountOf(process.env.KEY_FILE ?? '.keys/deployer.json');
        const wallet = createWalletClient({ account, chain, transport: http(rpc) });
        const hash = await wallet.writeContract({ ...route, functionName: 'settle', args: [to] });
        const r = await pub.waitForTransactionReceipt({ hash });
        out.push(`${key}: ${r.status === 'success' ? 'paid' : 'FAILED to pay'} ${to} what the float owed (${hash})`);
        if (r.status === 'success') k.to.delete(to);
      }
    } catch (e) {
      out.push(`${key}: could not settle this pass: ${(e as Error).message.split('\n')[0]}`);
    }
  }
  return out;
}

const [cmd, ...args] = process.argv.slice(2);
if (cmd === 'bot') {
  let last = '';
  for (;;) {
    try {
      for (const line of await settleOwed()) console.log(`${new Date().toISOString()} ${line}`);
      const s = await status();
      const text = [...s.lines, ...s.problems.map((p) => `NEEDS YOU: ${p}`)].join('\n');
      if (text !== last) console.log(`${new Date().toISOString()}\n${text}`);
      last = text;
    } catch (e) {
      console.log(`${new Date().toISOString()} pass failed: ${(e as Error).message.split('\n')[0]}`);
    }
    await new Promise((r) => setTimeout(r, Number(process.env.WATCH_SECONDS ?? 300) * 1000));
  }
} else if (cmd === 'status' || cmd === 'watch') {
  let last = '';
  for (;;) {
    const s = await status();
    const text = [...s.lines, ...s.problems.map((p) => `NEEDS YOU: ${p}`)].join('\n');
    if (text !== last) console.log(`${cmd === 'watch' ? `${new Date().toISOString()}\n` : ''}${text}`);
    last = text;
    if (cmd === 'status') {
      if (s.problems.length) process.exitCode = 1;
      break;
    }
    await new Promise((r) => setTimeout(r, Number(process.env.WATCH_SECONDS ?? 300) * 1000));
  }
} else if ((cmd === 'topup' || cmd === 'settle') && args.length >= 2) {
  const key = args[0];
  const { chain, rpc, pub } = clientOf(key);
  const f = floats[key];
  const account = accountOf(process.env.KEY_FILE ?? '.keys/deployer.json');
  const wallet = createWalletClient({ account, chain, transport: http(rpc) });
  const send = async (req: Record<string, unknown>, label: string) => {
    const hash = await wallet.writeContract(req as never);
    const r = await pub.waitForTransactionReceipt({ hash });
    if (r.status !== 'success') throw new Error(`${label}: reverted (${hash})`);
    console.log(`${label}: ${hash}`);
  };
  if (cmd === 'topup') {
    const decimals = await pub.readContract({ address: f.cash, abi: erc20Abi, functionName: 'decimals' });
    await send(
      { address: f.cash, abi: erc20Abi, functionName: 'transfer', args: [f.route, parseUnits(args[1], decimals)] },
      `${args[1]} into the float on ${key}`,
    );
  } else {
    for (const to of args.slice(1) as Address[]) {
      const owed = await pub.readContract({ address: f.route, abi: routeAbi, functionName: 'owed', args: [to] });
      if (!owed) console.log(`${to}: nothing owed`);
      else await send({ address: f.route, abi: routeAbi, functionName: 'settle', args: [to] }, `settled ${to}`);
    }
  }
} else {
  console.log('commands: status | watch | bot | topup <chain> <amount> | settle <chain> <address>...');
}
