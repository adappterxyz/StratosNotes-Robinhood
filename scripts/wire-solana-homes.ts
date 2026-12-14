/**
 * Tie each home chain's hub to the notes_access program on Solana (docs/SOLANA.md part 2): the hub's gateway
 * accepts the program as its Solana peer and names the accounts a hub message is delivered to (the program's state,
 * the home's record, the home's inbox). One program serves every home chain; a home's record and inbox are made on
 * Solana by `solana/scripts/access.ts set-gateway` (HOME_SELECTOR=<selector>).
 *
 *   npx tsx scripts/wire-solana-homes.ts            # every home chain with a hub record (deployments/spokes)
 *   npx tsx scripts/wire-solana-homes.ts bnb-testnet
 *   DRY=1 ...                                       # print what would be sent
 *
 * Writes deployments/solana/<cluster>.json: the record's own home chain under access.home (its earlier hub kept
 * under access.previous), the others under access.homes. A home whose cash CCIP does not carry to Solana gets no
 * route: claims of its notes are paid on the home chain. The deployer key (.keys/deployer.json) is read at run time
 * and never printed.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createPublicClient, createWalletClient, defineChain, http, parseAbi } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { CASH_TOKENS, NOTE_CHAINS, XC_CHAINS, type NoteChain } from '../packages/core/src/index';

const CLUSTER = process.env.CLUSTER ?? 'devnet';
const RECORD = `deployments/solana/${CLUSTER}.json`;
const DRY = process.env.DRY === '1';
const COMPUTE_UNITS = Number(process.env.COMPUTE_UNITS ?? 200_000);
const record = JSON.parse(readFileSync(RECORD, 'utf8'));
const solanaSelector = BigInt(record.solana.selector);
const first: NoteChain = record.home.chain;
const k = JSON.parse(readFileSync('.keys/deployer.json', 'utf8'))[0].private_key as string;
const account = privateKeyToAccount((k.startsWith('0x') ? k : `0x${k}`) as `0x${string}`);

const gatewayAbi = parseAbi([
  'function owner() view returns (address)',
  'function hub() view returns (address)',
  'function remotes(uint64) view returns (bytes32 program, bytes32 sender, uint32 gas, bool svm)',
  'function svmAccounts(uint64) view returns (bytes32[] accounts, uint64 writableBitmap)',
  'function setRemoteSvm(uint64 chainSelector, bytes32 program, bytes32 sender, uint32 computeUnits, bytes32[] accounts, uint64 writableBitmap)',
]);
const hubAbi = parseAbi([
  'function routes(uint64, address) view returns (address)',
  'function setRoute(uint64 chainSelector, address token, address route)',
]);

const wanted = process.argv.slice(2);
for (const chain of NOTE_CHAINS) {
  if (wanted.length && !wanted.includes(chain)) continue;
  const spokes = `deployments/spokes/${chain}.json`;
  if (!existsSync(spokes)) {
    console.log(`${chain}: no hub record (${spokes}), skipped`);
    continue;
  }
  const home = JSON.parse(readFileSync(spokes, 'utf8')).home;
  const x = XC_CHAINS[chain];
  const rpc = process.env[`RPC_${chain.toUpperCase().replace(/-/g, '_')}`] ?? x.rpc;
  const viemChain = defineChain({
    id: x.chainId,
    name: chain,
    nativeCurrency: { name: 'n', symbol: 'N', decimals: 18 },
    rpcUrls: { default: { http: [rpc] } },
  });
  const pub = createPublicClient({ chain: viemChain, transport: http(rpc) });
  const wallet = createWalletClient({ account, chain: viemChain, transport: http(rpc) });
  // BNB Chain: a fixed legacy price; the node's own estimate can be one no validator takes.
  const gas =
    x.chainId === 97 ? { gasPrice: BigInt(process.env.BNB_GAS_PRICE ?? 1_000_000_000), type: 'legacy' as const } : {};
  const a = JSON.parse(
    execFileSync('npx', ['tsx', 'scripts/access.ts', 'addresses'], {
      cwd: 'solana',
      encoding: 'utf8',
      env: { ...process.env, HOME_SELECTOR: x.selector, FIRST_HOME_SELECTOR: XC_CHAINS[first].selector },
    }),
  );
  const gateway = home.gateway as `0x${string}`;
  const hub = home.hub as `0x${string}`;
  if (
    (await pub.readContract({ address: gateway, abi: gatewayAbi, functionName: 'hub' })).toLowerCase() !==
    hub.toLowerCase()
  )
    throw new Error(`${chain}: gateway ${gateway} does not serve hub ${hub}`);
  const send = async (what: string, req: Parameters<typeof wallet.writeContract>[0]) => {
    if (DRY) return console.log(`${chain}: would ${what}`);
    const hash = await wallet.writeContract({ ...req, ...gas } as never);
    const r = await pub.waitForTransactionReceipt({ hash });
    if (r.status !== 'success') throw new Error(`${chain}: ${what} failed (${hash})`);
    console.log(`${chain}: ${what} (${hash})`);
  };
  const [program] = await pub.readContract({
    address: gateway,
    abi: gatewayAbi,
    functionName: 'remotes',
    args: [solanaSelector],
  });
  const [accounts, bitmap] = await pub.readContract({
    address: gateway,
    abi: gatewayAbi,
    functionName: 'svmAccounts',
    args: [solanaSelector],
  });
  const same =
    program === a.programBytes32 && bitmap === BigInt(a.writableBitmap) && accounts.join() === a.accounts.join();
  if (!same)
    await send(`set the Solana peer on gateway ${gateway}`, {
      address: gateway,
      abi: gatewayAbi,
      functionName: 'setRemoteSvm',
      args: [solanaSelector, a.programBytes32, a.senderBytes32, COMPUTE_UNITS, a.accounts, BigInt(a.writableBitmap)],
    } as never);
  else console.log(`${chain}: gateway ${gateway} already has the Solana peer`);

  // The route that pays claims on Solana: only where CCIP carries the home cash there (the first home's USDC).
  const cash = CASH_TOKENS[chain] as `0x${string}`;
  const route: string | undefined =
    chain === first ? (record.access.previous?.home?.route ?? record.access.home.route) : undefined;
  if (route) {
    const has = await pub.readContract({
      address: hub,
      abi: hubAbi,
      functionName: 'routes',
      args: [solanaSelector, cash],
    });
    if (has.toLowerCase() !== route.toLowerCase())
      await send(`set the hub's route to Solana (${route})`, {
        address: hub,
        abi: hubAbi,
        functionName: 'setRoute',
        args: [solanaSelector, cash, route as `0x${string}`],
      } as never);
  }
  if (DRY) continue;
  const entry = {
    gateway,
    hub,
    ...(route ? { route } : {}),
    cash,
    owner: home.owner,
    block: home.block,
    homeRecord: a.home,
    inbox: a.inbox,
    computeUnits: COMPUTE_UNITS,
    receiverAccounts: a.accounts,
    writableBitmap: a.writableBitmap,
  };
  if (chain === first) {
    const old = record.access.home;
    if (old.hub.toLowerCase() !== hub.toLowerCase()) {
      // The earlier hub stays on its chain with the notes sponsored there; the program no longer talks to it.
      record.access.previous = { home: old, note: 'The hub before cancels; the program now serves the hub below.' };
      record.access.home = { ...entry, routeFee: old.routeFee, routeNativeWei: old.routeNativeWei };
    } else Object.assign(record.access.home, { receiverAccounts: a.accounts, writableBitmap: a.writableBitmap });
  } else {
    record.access.homes = { ...(record.access.homes ?? {}), [chain]: entry };
  }
  writeFileSync(RECORD, `${JSON.stringify(record, null, 2)}\n`);
}
