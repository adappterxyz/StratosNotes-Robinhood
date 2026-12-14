/**
 * The sponsor's side of investing from another chain (NoteHub, docs/HUB-AND-SPOKES.md), from the command line:
 *   npx tsx scripts/hub.ts status [pid]                    the hub, its answers waiting, a note's spoke
 *   npx tsx scripts/hub.ts sponsor <pid>                   become the note's sponsor (you hold its Issuer role)
 *   npx tsx scripts/hub.ts open <pid> <cap> <closes>       open it on the spoke: units, and the closing time
 *                                                          (unix seconds, or +<minutes> from now). PRICE: spoke
 *                                                          cash per unit in base units (default: the home price)
 *   npx tsx scripts/hub.ts float <pid> <amount>            lend the hub home cash (amount in cash, e.g. 25)
 *   npx tsx scripts/hub.ts unfloat <pid> <amount>          take float back
 *   npx tsx scripts/hub.ts proceeds <pid> <spoke address>  claim investment: paid to that address on the spoke
 *   npx tsx scripts/hub.ts flush                           send the hub's queued answers
 *   npx tsx scripts/hub.ts owed <pid> <spoke address>      what a holder on the spoke can claim, per asset
 * SPOKE=<chain> (e.g. bnb-testnet) names an EVM spoke from deployments/spokes/<CHAIN>.json, whose hub is used;
 * without it the spoke is Solana. CHAIN (default base-sepolia) names deployments/<chain>.json; the hub, the spoke's selector and the cash come
 * from deployments/solana/<CLUSTER>.json (default devnet), or the file SOLANA_RECORD names (a fork's own hub). RPC overrides the chain's; FROM_BLOCK says where the
 * note's events start (default: the engine's deployment, slow on a public RPC). The key is ISSUER_KEY_FILE
 * (default .keys/deployer.json), never printed.
 */
import { readFileSync } from 'node:fs';
import { createPublicClient, createWalletClient, defineChain, erc20Abi, http, type Address, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import {
  builderSuffixFor,
  planHubFlush,
  solanaAccessOf,
  solanaToBytes32,
  toBase,
  dec,
  type SolanaDeployment,
} from '@sn/core';
import { CHAINS, EvmAdapter, engineAbi, noteId, type ChainInfo } from '@sn/sdk';
import { hubAbi } from './hub-duties';

const chainKey = process.env.CHAIN ?? 'base-sepolia';
const read = <T>(f: string) => JSON.parse(readFileSync(new URL(`../${f}`, import.meta.url), 'utf8')) as T;
const dep = read<{ engine: Address; lens: Address; chainId: number; block?: number }>(`deployments/${chainKey}.json`);
// SPOKE names an EVM spoke of this chain's hub (deployments/spokes/<chain>.json); without it the spoke is Solana and
// the hub is the Solana record's.
const spokeKey = process.env.SPOKE;
type SpokesRecord = {
  home: { hub: Address; gateway: Address };
  spokes: Record<string, { selector: string; cashDecimals: number; homeRoute: Address }>;
};
const spokes = spokeKey ? read<SpokesRecord>(`deployments/spokes/${chainKey}.json`) : undefined;
const evmSpoke = spokeKey ? spokes!.spokes[spokeKey] : undefined;
if (spokeKey && !evmSpoke) throw new Error(`no spoke ${spokeKey} for ${chainKey} in deployments/spokes`);
const record = evmSpoke
  ? undefined
  : process.env.SOLANA_RECORD
    ? (JSON.parse(readFileSync(process.env.SOLANA_RECORD, 'utf8')) as SolanaDeployment)
    : read<SolanaDeployment>(`deployments/solana/${process.env.CLUSTER ?? 'devnet'}.json`);
const solanaAccess = record ? solanaAccessOf(record) : undefined;
// The program on Solana serves several home chains: the record's own (access.home) and those under access.homes,
// which have no route (claims of their notes are paid on the home chain).
const solanaHome = !solanaAccess
  ? undefined
  : record!.home.chain === chainKey
    ? solanaAccess.home
    : solanaAccess.homes?.[chainKey];
if (record && !solanaHome)
  throw new Error(`no hub for ${chainKey} in the Solana record (SPOKE=<chain> names an EVM spoke)`);
const access = {
  home: evmSpoke
    ? { hub: spokes!.home.hub, gateway: spokes!.home.gateway, route: evmSpoke.homeRoute }
    : { hub: solanaHome!.hub, gateway: solanaHome!.gateway, route: solanaHome!.route as string | undefined },
};
const hub = access.home.hub as Address;
const selector = BigInt(evmSpoke?.selector ?? record!.solana.selector);
const spokeDecimals = evmSpoke?.cashDecimals ?? 6;
const info: ChainInfo = Object.values(CHAINS).find((c) => c.chainId === dep.chainId)!;
const RPCS: Record<string, string> = {
  'base-sepolia': 'https://sepolia.base.org',
  'robinhood-testnet': 'https://rpc.testnet.chain.robinhood.com',
  'bnb-testnet': 'https://bsc-testnet-rpc.publicnode.com',
};
const rpc = process.env.RPC ?? RPCS[chainKey];
if (!rpc) throw new Error(`set RPC for ${chainKey}`);
const chain = defineChain({
  id: dep.chainId,
  name: chainKey,
  nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
  rpcUrls: { default: { http: [rpc] } },
});
const client = createPublicClient({ chain, transport: http(rpc) });
const keyFile = process.env.ISSUER_KEY_FILE ?? new URL('../.keys/deployer.json', import.meta.url).pathname;
const account = () => {
  const raw = readFileSync(keyFile, 'utf8').trim();
  const k = raw.startsWith('[') ? (JSON.parse(raw) as Array<{ private_key: string }>)[0].private_key : raw;
  return privateKeyToAccount((k.startsWith('0x') ? k : `0x${k}`) as Hex);
};
const adapter = new EvmAdapter(info, client as never, {
  engine: dep.engine,
  lens: dep.lens,
  fromBlock: BigInt(process.env.FROM_BLOCK ?? dep.block ?? 0),
});
const send = async (req: Record<string, unknown>, label: string) => {
  const me = account();
  const wallet = createWalletClient({
    chain,
    account: me,
    transport: http(rpc),
    dataSuffix: builderSuffixFor(dep.chainId, process.env.BUILDER_CODE),
  });
  const hash = await wallet.writeContract(req as never);
  const r = await client.waitForTransactionReceipt({ hash });
  if (r.status !== 'success') throw new Error(`${label}: reverted (${hash})`);
  console.log(`${label}: ${hash}`);
  return r;
};
const noteOf = (pid: bigint) => client.readContract({ address: hub, abi: hubAbi, functionName: 'notes', args: [pid] });
const cashOf = async (pid: bigint) => {
  const n = await noteOf(pid);
  if (BigInt(n[0]) === 0n) throw new Error(`note ${pid} has no sponsor at the hub: run "sponsor ${pid}" first`);
  const decimals = await client.readContract({ address: n[4], abi: erc20Abi, functionName: 'decimals' });
  return { token: n[4], decimals, unitPrice: n[6], float: n[7], units: n[8], sponsor: n[0] };
};
const fmt = (n: bigint, d: number) => (Number(n) / 10 ** d).toString();
/** A Solana wallet (base58) or 32 bytes of hex, as the hub names a spoke address. */
const spokeAddress = (a: string): Hex =>
  /^0x[0-9a-fA-F]{64}$/.test(a)
    ? (a as Hex)
    : /^0x[0-9a-fA-F]{40}$/.test(a)
      ? (`0x${'00'.repeat(12)}${a.slice(2)}` as Hex)
      : solanaToBytes32(a);

/** The CCIP fee of one hub message to the spoke now (every hub message is 224 bytes); the excess sent comes back. */
const messageFee = () =>
  client.readContract({
    address: access.home.gateway as Address,
    abi: [
      {
        type: 'function',
        name: 'quoteHubSend',
        stateMutability: 'view',
        inputs: [{ type: 'uint64' }, { type: 'bytes' }],
        outputs: [{ type: 'uint256' }],
      },
    ] as const,
    functionName: 'quoteHubSend',
    args: [selector, `0x${'00'.repeat(31)}10${'00'.repeat(192)}` as Hex],
  });

const [cmd, ...args] = process.argv.slice(2);
const pid = args[0] !== undefined && /^\d+$/.test(args[0]) ? BigInt(args[0]) : undefined;

if (cmd === 'status') {
  const [pending, head, queued, pool, nextFee] = await client.readContract({
    address: hub,
    abi: hubAbi,
    functionName: 'replyQueue',
  });
  console.log({
    hub,
    gateway: access.home.gateway,
    route: access.home.route,
    answersWaiting: pending.toString(),
    head: head.toString(),
    queued: queued.toString(),
    balanceWei: pool.toString(),
    nextFeeWei: nextFee.toString(),
  });
  if (pid !== undefined) {
    const n = await noteOf(pid);
    if (BigInt(n[0]) === 0n) console.log(`note ${pid}: not sponsored at the hub`);
    else {
      const c = await cashOf(pid);
      const [cap, sold, closesAt, price, proceeds] = await client.readContract({
        address: hub,
        abi: hubAbi,
        functionName: 'spokes',
        args: [pid, selector],
      });
      console.log(`note ${pid}`, {
        sponsor: c.sponsor,
        subscribeStep: n[1],
        unitPrice: fmt(c.unitPrice, c.decimals),
        float: fmt(c.float, c.decimals),
        unitsHeldForSpokes: c.units.toString(),
        spoke: cap
          ? {
              cap: cap.toString(),
              sold: sold.toString(),
              closesAt: new Date(Number(closesAt) * 1000).toISOString(),
              price: fmt(price, spokeDecimals),
              proceedsUnclaimed: fmt(proceeds, spokeDecimals),
            }
          : 'not open',
      });
    }
  }
} else if (cmd === 'sponsor' && pid !== undefined) {
  const me = account();
  const s = await adapter.getNote(noteId(info.key, dep.engine, pid));
  if (!s) throw new Error(`no note ${pid} on ${chainKey}`);
  const def = (await adapter.getDefinition(s.definition))!;
  const role = def.roles.indexOf('Issuer');
  if (role < 0 || s.roles[role] !== me.address.toLowerCase())
    throw new Error(`this key does not hold the Issuer role of note ${pid}`);
  const step = EvmAdapter.subscribeStep(def, s);
  const cashToken = s.assetTokens[1] as Address;
  const decimals = await client.readContract({ address: cashToken, abi: erc20Abi, functionName: 'decimals' });
  // One unit costs one unit of cash at an issue price of 100%: UNIT_PRICE (base units) says otherwise. A wrong
  // value cannot lose money: the hub checks what the engine took and refuses the subscription.
  const unitPrice = BigInt(process.env.UNIT_PRICE ?? 10n ** BigInt(decimals));
  await send(
    { address: hub, abi: hubAbi, functionName: 'sponsor', args: [pid, BigInt(role), step, 0, 1, unitPrice] },
    `sponsoring note ${pid} (subscription step ${step}, ${fmt(unitPrice, decimals)} per unit)`,
  );
} else if (cmd === 'open' && pid !== undefined) {
  const c = await cashOf(pid);
  const cap = BigInt(args[1]);
  const closesAt = args[2].startsWith('+')
    ? BigInt(Math.floor(Date.now() / 1000) + Number(args[2].slice(1)) * 60)
    : BigInt(args[2]);
  // The same number of dollars per unit, in the spoke cash's own decimals.
  const price = BigInt(process.env.PRICE ?? (c.unitPrice * 10n ** BigInt(spokeDecimals)) / 10n ** BigInt(c.decimals));
  const fee = await messageFee();
  const r = await send(
    {
      address: hub,
      abi: hubAbi,
      functionName: 'openSpoke',
      args: [pid, selector, price, cap, closesAt],
      value: (fee * 12n) / 10n,
    },
    `note ${pid} opened on the spoke: ${cap} unit(s) at ${fmt(price, spokeDecimals)}, closing ${new Date(Number(closesAt) * 1000).toISOString()}`,
  );
  console.log(`CCIP: https://ccip.chain.link/tx/${r.transactionHash}`);
} else if ((cmd === 'float' || cmd === 'unfloat') && pid !== undefined) {
  const c = await cashOf(pid);
  const amount = toBase(dec(args[1]), c.decimals);
  if (cmd === 'float') {
    const me = account();
    const allowance = await client.readContract({
      address: c.token,
      abi: erc20Abi,
      functionName: 'allowance',
      args: [me.address, hub],
    });
    if (allowance < amount)
      await send({ address: c.token, abi: erc20Abi, functionName: 'approve', args: [hub, amount] }, 'approved the hub');
    await send(
      { address: hub, abi: hubAbi, functionName: 'fundFloat', args: [pid, amount] },
      `lent ${args[1]} to the hub for note ${pid}`,
    );
  } else
    await send(
      { address: hub, abi: hubAbi, functionName: 'withdrawFloat', args: [pid, amount] },
      `took ${args[1]} of float back`,
    );
} else if (cmd === 'proceeds' && pid !== undefined) {
  const [, , , , proceeds] = await client.readContract({
    address: hub,
    abi: hubAbi,
    functionName: 'spokes',
    args: [pid, selector],
  });
  if (!proceeds) throw new Error(`note ${pid} has no unclaimed proceeds on the spoke`);
  const r = await send(
    {
      address: hub,
      abi: hubAbi,
      functionName: 'claimProceeds',
      args: [pid, selector, spokeAddress(args[1])],
      value: ((await messageFee()) * 12n) / 10n,
    },
    `claiming ${fmt(proceeds, spokeDecimals)} raised on the spoke to ${args[1]}`,
  );
  console.log(`CCIP: https://ccip.chain.link/tx/${r.transactionHash}`);
} else if (cmd === 'flush') {
  const [pending, , , pool, nextFee] = await client.readContract({
    address: hub,
    abi: hubAbi,
    functionName: 'replyQueue',
  });
  const plan = planHubFlush({ pending, pool, nextFee }, { fund: process.env.HUB_FUND !== '0' });
  if (!plan)
    console.log(
      pending
        ? `${pending} answer(s) waiting; the hub's balance (${pool} wei) does not pay the fee (${nextFee} wei)`
        : 'no answer waiting',
    );
  else
    await send(
      { address: hub, abi: hubAbi, functionName: 'flush', args: [BigInt(plan.items)], value: plan.value },
      `sent ${plan.items} answer(s)`,
    );
} else if (cmd === 'owed' && pid !== undefined) {
  const holder = spokeAddress(args[1]);
  const key = await client.readContract({
    address: hub,
    abi: hubAbi,
    functionName: 'holderKey',
    args: [pid, selector, holder],
  });
  const units = await client.readContract({ address: hub, abi: hubAbi, functionName: 'unitsOf', args: [key] });
  console.log(`${args[1]} holds ${units} unit(s) of note ${pid} through the hub`);
  for (let asset = 1n; asset < 8n; asset++) {
    const token = await client
      .readContract({ address: dep.engine, abi: engineAbi, functionName: 'assetTokenOf', args: [pid, asset] })
      .catch(() => null);
    if (!token || BigInt(token) === 0n) continue;
    const owed = await client.readContract({
      address: hub,
      abi: hubAbi,
      functionName: 'owed',
      args: [pid, selector, holder, asset],
    });
    console.log(
      `  asset ${asset} (${token}): ${owed} base units collected and owed (run "collect" at the hub to include what the note paid since)`,
    );
  }
} else {
  console.log(
    'commands: status [pid] | sponsor <pid> | open <pid> <cap> <closes|+minutes> | float <pid> <amount> | unfloat <pid> <amount> | proceeds <pid> <spoke address> | flush | owed <pid> <spoke address>',
  );
}
