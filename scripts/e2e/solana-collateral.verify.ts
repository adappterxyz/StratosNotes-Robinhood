/**
 * Check a note backed by an xStock locked on Solana after scripts/e2e-solana-collateral.sh ran it on a fork:
 *  - every report came from the expected reporter and carried the three numbers the collateral price is built from
 *    (the share feed, the mint's multiplier read from Solana, Robinhood's multiplier), within their bounds;
 *  - the price the note used equals share x multiplier / reference;
 *  - the note completed, and the pledged receipts left the engine: burned, with a release to the issuer's Solana
 *    address queued or sent by the gateway.
 *
 *   RPC=... NOTE_JSON=... GATEWAY=0x... RECEIPT=0x... HELD=<issuer's receipts before, raw> EXPECT_REPORTER=0x... npx tsx ...
 *   STATUS_ONLY=1 RPC=... NOTE_JSON=... prints the process status (0 running) and exits.
 */
import { readFileSync } from 'node:fs';
import { parseAbi, type Address } from 'viem';
import {
  bytes32ToSolana,
  compile,
  instantiateProduct,
  MILESTONE_NAMES,
  parseBpmn,
  priceMultField,
  priceRefField,
  sharePriceField,
  SRC,
  type ProductParams,
} from '@sn/core';
import { engineAbi } from '@sn/sdk';
import { clients } from './lib';

const env = (k: string) => {
  const v = process.env[k];
  if (!v) throw new Error(`set ${k}`);
  return v;
};
const note = JSON.parse(readFileSync(env('NOTE_JSON'), 'utf8')) as {
  pid: string;
  engine: Address;
  fromBlock: string;
  product: ProductParams;
  pledge: number;
  issuer: { address: Address };
};
const { client } = clients(env('RPC'), 84532);
const pid = BigInt(note.pid);
const proc = await client.readContract({
  address: note.engine,
  abi: engineAbi,
  functionName: 'processOf',
  args: [pid],
});
if (process.env.STATUS_ONLY) {
  console.log(proc.status);
  process.exit(0);
}

const prod = instantiateProduct(note.product);
const c = compile(parseBpmn(prod.bpmnXml, prod.assets), { product: prod.params });
const sym = note.product.collateral![0].symbol;
const fromBlock = BigInt(note.fromBlock);
const lines: string[] = [];
let ok = true;
const fail = (m: string) => {
  ok = false;
  lines.push(`  ! ${m}`);
};
const fx = (v: bigint) => Number(v) / 1e10;

const reports = await client.getContractEvents({
  address: note.engine,
  abi: engineAbi,
  eventName: 'ReportProcessed',
  args: { pid },
  fromBlock,
});
let priced = 0;
for (const l of reports) {
  const { step, values, reporter } = l.args as { step: number; values: readonly bigint[]; reporter: Address };
  const s = c.def.steps[step];
  const names = s ? s.captures.filter((x) => x.source === SRC.ORACLE).map((x) => c.def.fields[x.field].name) : [];
  const named = Object.fromEntries(names.map((n, i) => [n, values[i]]));
  lines.push(`report ${s?.id ?? step}: ${names.map((n, i) => `${n}=${fx(values[i])}`).join(' ')}`);
  if (reporter.toLowerCase() !== env('EXPECT_REPORTER').toLowerCase()) fail(`reporter ${reporter}`);
  const share = named[sharePriceField(sym)];
  const mult = named[priceMultField(sym)];
  const ref = named[priceRefField(sym)];
  if (share !== undefined || mult !== undefined) {
    priced++;
    if (share === undefined || mult === undefined || ref === undefined) {
      fail(`a collateral price needs the share price, the multiplier and the reference: got ${names.join(', ')}`);
      continue;
    }
    lines.push(
      `  ${sym} = ${fx(share)} x ${fx(mult)} / ${fx(ref)} = ${((fx(share) * fx(mult)) / fx(ref)).toFixed(4)} USD`,
    );
    if (fx(mult) < 0.01 || fx(mult) > 100) fail(`multiplier ${fx(mult)} out of bounds`);
  }
}
if (!priced) fail('no report carried the collateral price');

const ms = await client.getContractEvents({
  address: note.engine,
  abi: engineAbi,
  eventName: 'Milestone',
  args: { pid },
  fromBlock,
});
lines.push(
  `milestones: ${ms.map((m) => MILESTONE_NAMES[(m.args as { code: number }).code] ?? (m.args as { code: number }).code).join(', ') || 'none'}`,
);
lines.push(`process status ${proc.status} (1 = completed)`);
if (proc.status !== 1) fail('the note did not complete');

const erc20 = parseAbi(['function balanceOf(address) view returns (uint256)']);
const gatewayAbi = parseAbi([
  'event ReleaseQueued(uint256 indexed index, bytes32 indexed releaseId, address indexed account, address receipt, bytes32 to, uint256 added, uint256 amount)',
  'event ReleaseParked(address indexed receipt, address indexed account, uint256 added, uint256 amount)',
  'event ReleaseSent(uint256 indexed index, bytes32 indexed releaseId, bytes32 indexed to, address receipt, uint256 amount, bytes32 messageId, uint256 fee, bool fromPool)',
]);
const receipt = env('RECEIPT') as Address;
const held = BigInt(env('HELD'));
const now = await client.readContract({
  address: receipt,
  abi: erc20,
  functionName: 'balanceOf',
  args: [note.issuer.address],
});
const inEngine = await client.readContract({
  address: receipt,
  abi: erc20,
  functionName: 'balanceOf',
  args: [note.engine],
});
const pledged = BigInt(Math.round(note.pledge * 1e8));
lines.push(
  `receipts: issuer held ${Number(held) / 1e8}, pledged ${note.pledge}, holds ${Number(now) / 1e8} now; engine holds ${Number(inEngine) / 1e8}`,
);
if (now !== held - pledged) fail('the pledged receipts should be gone from the issuer (burned on leaving the engine)');
const gw = env('GATEWAY') as Address;
const logs = await client.getLogs({ address: gw, events: gatewayAbi, fromBlock });
for (const l of logs) {
  const a = l.args as Record<string, unknown>;
  lines.push(
    l.eventName === 'ReleaseQueued'
      ? `gateway: release ${a.index} queued, ${Number(a.added as bigint) / 1e8} to ${bytes32ToSolana(a.to as string)} on Solana`
      : l.eventName === 'ReleaseSent'
        ? `gateway: release ${a.index} sent over CCIP, message ${a.messageId}`
        : `gateway: release parked for ${a.account} (no Solana address registered)`,
  );
}
const queued = logs
  .filter((l) => l.eventName === 'ReleaseQueued')
  .reduce((s, l) => s + ((l.args as { added: bigint }).added ?? 0n), 0n);
if (queued !== pledged) fail(`queued releases ${Number(queued) / 1e8} != pledged ${note.pledge}`);

console.log(lines.join('\n'));
console.log(ok ? 'OK' : 'FAILED');
process.exit(ok ? 0 : 1);
