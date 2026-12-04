/**
 * Steps of scripts/e2e-hub.sh, on a fork of the home chain: stand in for the spoke (deliver its messages to the
 * hub's gateway as the CCIP router would) and check what the hub did.
 *   RPC=.. NOTE_JSON=.. npx tsx scripts/e2e/hub.step.ts subscribe     two holders subscribe; float for the first only
 *   RPC=.. NOTE_JSON=.. npx tsx scripts/e2e/hub.step.ts confirmed     both confirmed, both answers sent (exit 1: not yet)
 *   RPC=.. NOTE_JSON=.. npx tsx scripts/e2e/hub.step.ts claim         one claims at home, one on Solana by the route
 *   RPC=.. NOTE_JSON=.. npx tsx scripts/e2e/hub.step.ts proceeds      the sponsor's claim of the spoke's proceeds went out
 * UNITS_A, UNITS_B: what the two subscribe (default 20 and 10).
 */
import { readFileSync } from 'node:fs';
import {
  encodeAbiParameters,
  erc20Abi,
  keccak256,
  parseAbi,
  parseEventLogs,
  toHex,
  type Address,
  type Hex,
} from 'viem';
import { CASH_TOKENS, NOTE_HUB_ABI, solanaAccessOf, solanaToBytes32, type SolanaDeployment } from '@sn/core';
import { acct, clients } from './lib';

const env = (k: string) => {
  const v = process.env[k];
  if (!v) throw new Error(`set ${k}`);
  return v;
};
const rpc = env('RPC');
const note = JSON.parse(readFileSync(env('NOTE_JSON'), 'utf8')) as {
  pid: string;
  engine: Address;
  fromBlock: string;
  investors: Array<{ address: Address; units: number }>;
};
const record = JSON.parse(
  readFileSync(new URL('../../deployments/solana/devnet.json', import.meta.url), 'utf8'),
) as SolanaDeployment;
const access = solanaAccessOf(record)!;
const hub = access.home.hub as Address;
const gateway = access.home.gateway as Address;
const route = access.home.route as Address;
const router = record.home.router as Address;
const selector = BigInt(record.solana.selector);
const usdc = CASH_TOKENS['base-sepolia'] as Address;
const pid = BigInt(note.pid);
const { client } = clients(rpc, 84532);
const hubAbi = parseAbi(NOTE_HUB_ABI);
const gatewayAbi = parseAbi([
  'struct TokenAmount { address token; uint256 amount; }',
  'struct Message { bytes32 messageId; uint64 sourceChainSelector; bytes sender; bytes data; TokenAmount[] destTokenAmounts; }',
  'function ccipReceive(Message message)',
]);
const routeAbi = parseAbi([
  'event Converted(uint64 indexed chainSelector, address indexed token, bytes32 indexed dest, uint256 sent, uint256 fee, bytes32 messageId, uint256 nativeFee)',
]);
const engineAbi = parseAbi(['function balanceOf(uint256 pid, address owner, uint256 asset) view returns (int256)']);
// Two Solana wallets (any 32-byte keys), and a home address one of them names for its claim.
const ALICE = solanaToBytes32('EqefR6GMNddodeUbRhrZ72fAKDDbUcrbR1VJTNQrkCSF');
const BOB = solanaToBytes32('9vctUgYTPtEigVq4ujM2eMvmRE58HhYQE7PwpRV57u91');
const ALICE_HOME = acct(7).address;
const A = BigInt(process.env.UNITS_A ?? 20);
const B = BigInt(process.env.UNITS_B ?? 10);
const id = (what: string) => keccak256(toHex(`${what}:${pid}`));
const rpcCall = (method: string, params: unknown[]) => client.request({ method, params } as never);
const fail = (m: string): never => {
  console.error(`FAILED: ${m}`);
  process.exit(1);
};
const expect = (ok: boolean, m: string) => (ok ? console.log(`  ok  ${m}`) : fail(m));

/** Deliver a spoke message to the gateway, as the router's off-ramp does. */
async function deliver(kind: number, mid: Hex, account: Hex, amount: bigint, a: bigint, b: bigint) {
  const data = encodeAbiParameters(
    [
      { type: 'uint8' },
      { type: 'bytes32' },
      { type: 'bytes32' },
      { type: 'uint256' },
      { type: 'uint256' },
      { type: 'uint256' },
      { type: 'uint256' },
    ],
    [kind, mid, account, pid, amount, a, b],
  );
  await rpcCall('anvil_impersonateAccount', [router]);
  await rpcCall('anvil_setBalance', [router, '0x56BC75E2D63100000']);
  const hash = (await rpcCall('eth_sendTransaction', [
    {
      from: router,
      to: gateway,
      gas: toHex(3_000_000n),
      data: (await import('viem')).encodeFunctionData({
        abi: gatewayAbi,
        functionName: 'ccipReceive',
        args: [
          {
            messageId: keccak256(mid),
            sourceChainSelector: selector,
            sender: access.senderBytes32 as Hex,
            data,
            destTokenAmounts: [],
          },
        ],
      }),
    },
  ])) as Hex;
  const r = await client.waitForTransactionReceipt({ hash });
  await rpcCall('anvil_stopImpersonatingAccount', [router]);
  if (r.status !== 'success') fail(`the gateway refused the spoke's message (${hash})`);
  return r;
}
const status = async (mid: Hex) =>
  (await client.readContract({ address: hub, abi: hubAbi, functionName: 'subs', args: [mid] }))[0];
const unitsOf = async (holder: Hex) =>
  client.readContract({
    address: hub,
    abi: hubAbi,
    functionName: 'unitsOf',
    args: [
      await client.readContract({
        address: hub,
        abi: hubAbi,
        functionName: 'holderKey',
        args: [pid, selector, holder],
      }),
    ],
  });

/** Why the engine refuses the hub's subscription, when it does (the hub catches it and answers with a refusal). */
async function whyRefused(units: bigint): Promise<string> {
  const { decodeErrorResult, encodeFunctionData } = await import('viem');
  const { flowEngineAbi } = await import('@sn/sdk');
  const selfAbi = parseAbi(['function subscribeAtEngine(uint256 pid, uint64 units)', 'error SubscriptionMismatch()']);
  try {
    await rpcCall('eth_call', [
      {
        from: hub,
        to: hub,
        data: encodeFunctionData({ abi: selfAbi, functionName: 'subscribeAtEngine', args: [pid, units] }),
      },
      'latest',
    ]);
    return 'the same call succeeds now';
  } catch (err) {
    const e = err as { data?: Hex; cause?: { data?: Hex }; message: string };
    const data = e.data ?? e.cause?.data;
    if (!data) return e.message.split('\n')[0];
    try {
      const d = decodeErrorResult({ abi: [...flowEngineAbi, ...selfAbi], data });
      return `${d.errorName}(${(d.args ?? []).join(', ')})`;
    } catch {
      return `revert data ${data}`;
    }
  }
}

const step = process.argv[2];
if (step === 'subscribe') {
  const r1 = await deliver(32, id('a'), ALICE, A, 0n, 0n);
  if ((await status(id('a'))) !== 2) console.error(`the engine refused the hub: ${await whyRefused(A)}`);
  expect((await status(id('a'))) === 2, `the first holder's ${A} units are confirmed (${r1.gasUsed} gas)`);
  expect((await unitsOf(ALICE)) === A, 'and counted for its Solana wallet');
  await deliver(32, id('b'), BOB, B, 0n, 0n);
  expect((await status(id('b'))) === 1, `the second holder's ${B} units wait for float`);
  const again = await deliver(32, id('a'), ALICE, A, 0n, 0n);
  expect((await unitsOf(ALICE)) === A, `a replayed message changes nothing (${again.gasUsed} gas)`);
} else if (step === 'confirmed') {
  const [pending, head] = await client.readContract({ address: hub, abi: hubAbi, functionName: 'replyQueue' });
  if ((await status(id('b'))) !== 2 || pending !== 0n) process.exit(1);
  expect((await unitsOf(BOB)) === B, `the bot lent the float again: the second holder's ${B} units are confirmed`);
  expect(head >= 3n, 'and both answers were sent to the spoke over CCIP');
  const n = await client.readContract({ address: hub, abi: hubAbi, functionName: 'notes', args: [pid] });
  expect(n[8] === A + B, `the hub holds ${A + B} units for the spoke`);
  const s = await client.readContract({ address: hub, abi: hubAbi, functionName: 'spokes', args: [pid, selector] });
  expect(
    s[1] === A + B && s[4] === (A + B) * 1_000_000n,
    `the spoke's proceeds are ${A + B} USDC, for the sponsor to claim`,
  );
} else if (step === 'claim') {
  // A direct investor of the same note is the reference: what it is owed per unit (still on its ledger: 10 decimals).
  const ref = note.investors[0];
  const ledger = await client.readContract({
    address: note.engine,
    abi: engineAbi,
    functionName: 'balanceOf',
    args: [pid, ref.address, 1n],
  });
  const perUnit = ledger / 10_000n / BigInt(ref.units);
  expect(perUnit > 0n, `a direct investor is owed ${Number(perUnit) / 1e6} USDC per unit`);
  const before = await client.readContract({
    address: usdc,
    abi: erc20Abi,
    functionName: 'balanceOf',
    args: [ALICE_HOME],
  });
  const near = (x: bigint, y: bigint) => (x > y ? x - y : y - x) <= 2n;

  const r1 = await deliver(33, id('claim-a'), ALICE, 0n, 1n, BigInt(ALICE_HOME));
  const paidA = parseEventLogs({ abi: hubAbi, logs: r1.logs, eventName: 'ClaimPaid' })[0]?.args;
  expect(
    !!paidA && paidA.atHome && near(paidA.amount, A * perUnit),
    `a claim to a home address pays ${A} x that, unconverted, no fee (${r1.gasUsed} gas)`,
  );
  const after = await client.readContract({
    address: usdc,
    abi: erc20Abi,
    functionName: 'balanceOf',
    args: [ALICE_HOME],
  });
  expect(after - before === paidA!.amount, 'and the USDC is in that address');

  const r2 = await deliver(33, id('claim-b'), BOB, 0n, 1n, 0n);
  const paidB = parseEventLogs({ abi: hubAbi, logs: r2.logs, eventName: 'ClaimPaid' })[0]?.args;
  expect(
    !!paidB && !paidB.atHome && near(paidB.amount, B * perUnit),
    `a claim on Solana pays ${B} x that through the route (${r2.gasUsed} gas)`,
  );
  expect(paidB!.fee === BigInt(access.home.routeFee), `less the route's flat fee (${Number(paidB!.fee) / 1e6} USDC)`);
  const conv = parseEventLogs({ abi: routeAbi, logs: r2.logs, eventName: 'Converted' })[0]?.args;
  expect(
    !!conv && conv.dest === BOB && conv.sent === paidB!.amount - paidB!.fee && conv.chainSelector === selector,
    `the real CCIP router took ${Number(conv?.sent ?? 0n) / 1e6} USDC for the holder's Solana wallet`,
  );
  expect(
    (await client.readContract({ address: usdc, abi: erc20Abi, functionName: 'balanceOf', args: [route] })) ===
      paidB!.fee,
    'and the route kept exactly its fee',
  );
  const again = await deliver(33, id('claim-b2'), BOB, 0n, 1n, 0n);
  expect(
    parseEventLogs({ abi: hubAbi, logs: again.logs, eventName: 'ClaimPaid' }).length === 0,
    'a second claim finds nothing more to pay',
  );
} else if (step === 'proceeds') {
  const logs = await client.getContractEvents({
    address: hub,
    abi: hubAbi,
    eventName: 'ProceedsClaimed',
    fromBlock: BigInt(note.fromBlock),
    args: { pid },
  });
  expect(
    logs.length === 1 && logs[0].args.amount === (A + B) * 1_000_000n,
    `the sponsor's claim of ${A + B} USDC raised on Solana went out over CCIP`,
  );
  const s = await client.readContract({ address: hub, abi: hubAbi, functionName: 'spokes', args: [pid, selector] });
  expect(s[4] === 0n, 'and nothing is left to claim');
} else {
  throw new Error('step: subscribe | confirmed | claim | proceeds');
}
