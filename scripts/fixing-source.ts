/**
 * The source record of a price report (packages/core/src/report-sources.ts), read back from its transaction and
 * checked against the feed:
 *   npx tsx scripts/fixing-source.ts <note chain> <tx hash>
 * Prints, per value the report wrote, the feed, block and reading the keeper says it used, then repeats that read
 * (an eth_call of the feed at that block) and says whether the feed returns the same reading. Exit code 1 when a
 * record does not match, 2 when one could not be checked. An old block needs an archive node: the public RPCs keep
 * minutes to hours of state. RPC_<CHAIN ID> (e.g. RPC_56) overrides the RPC of a feed chain; RPC that of the note
 * chain. A record is the keeper's statement: the engine does not check it. This script is the check.
 */
import {
  atlasFetchData,
  decodeReportSources,
  EVM_FEED_CHAINS,
  HTTP_FEED_CHAINS,
  SELECTOR_LATEST_ROUND,
  SOURCE_MULTIPLIER,
  SOURCE_WINDOWED,
  SOURCES_MAGIC,
  XC_CHAINS,
  type NoteChain,
} from '@sn/core';

const [chainKey, tx] = process.argv.slice(2);
const note = XC_CHAINS[chainKey as NoteChain];
if (!note || !/^0x[0-9a-fA-F]{64}$/.test(tx ?? '')) {
  console.log('usage: fixing-source.ts <note chain> <tx hash>');
  process.exit(2);
}
const rpcCall = async (rpc: string, method: string, params: unknown[]) => {
  const r = await fetch(rpc, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  const j = (await r.json()) as { result?: unknown; error?: { message?: string } };
  if (j.error) throw new Error(j.error.message ?? 'RPC error');
  return j.result;
};
const t = (await rpcCall(process.env.RPC ?? note.rpc, 'eth_getTransactionByHash', [tx])) as { input?: string } | null;
if (!t?.input) throw new Error(`no such transaction on ${chainKey}`);
// The report sits inside the forwarder's call. Its records start at the magic word; the report itself starts
// 4 + n words before it, n being the number of values (the word after the magic).
const input = t.input.slice(2).toLowerCase();
const at = input.indexOf(SOURCES_MAGIC);
if (at < 0) {
  console.log('This report carries no source records (written before they existed, or not a price report).');
  process.exit(2);
}
const n = Number(BigInt('0x' + input.slice(at + 64, at + 128)));
const { pid, step, values, sources } = decodeReportSources('0x' + input.slice(at - 64 * (4 + n)));
if (!sources) throw new Error('the records do not match the report');
console.log(`note ${pid}, step ${step}, ${values.length} value(s)`);

const chains = Object.values({ ...EVM_FEED_CHAINS, ...HTTP_FEED_CHAINS });
const word = (h: string, i: number) => BigInt('0x' + h.slice(2 + 64 * i, 66 + 64 * i));
const time = (s: bigint) => new Date(Number(s) * 1000).toISOString();
let bad = 0;
let unchecked = 0;
for (const [i, s] of sources.entries()) {
  const what = s.atlasId ? `Atlas feed ${s.atlasId} in ${s.feed}` : `feed ${s.feed}`;
  console.log(`\nvalue ${i}: ${values[i]} (10 decimals)`);
  console.log(`  source: ${what} on chain ${s.chainId || 'Solana'}${s.block ? `, read at block ${s.block}` : ''}`);
  if (s.flags & SOURCE_MULTIPLIER) {
    console.log('  a share multiplier read from the token: no feed reading to compare');
    unchecked++;
    continue;
  }
  console.log(`  reading: ${s.atlasId ? 'aggregated' : `round ${s.roundId}, updated`} ${time(s.updatedAt)}`);
  if (s.second) console.log(`  second source (CoinMarketCap) at the time: ${s.second} in the feed's decimals`);
  if (s.flags & SOURCE_WINDOWED)
    console.log('  the value is a fixing over a window of readings ending with this one, not this reading alone');
  const rpc = process.env[`RPC_${s.chainId}`] ?? chains.find((c) => BigInt(c.chainId) === s.chainId)?.rpc;
  if (!rpc || !s.block) {
    console.log(
      `  not checked: ${rpc ? 'the record names no block (read at the finalized block of its time)' : 'no RPC for that chain'}`,
    );
    unchecked++;
    continue;
  }
  try {
    const data = s.atlasId ? atlasFetchData(s.atlasId) : SELECTOR_LATEST_ROUND;
    const r = (await rpcCall(rpc, 'eth_call', [{ to: s.feed, data }, '0x' + s.block.toString(16)])) as string;
    const [answer, id, updated] = s.atlasId
      ? [word(r, 0), word(r, 1), word(r, 1)]
      : [word(r, 1), word(r, 0), word(r, 3)];
    const same = id === s.roundId && updated === s.updatedAt;
    // Atlas prices have 18 decimals, the report's values 10; a Chainlink feed's decimals are not in the record.
    const fixed = s.atlasId ? answer / 10n ** 8n : null;
    const valueOk = s.flags & SOURCE_WINDOWED || fixed === null ? null : fixed === values[i];
    console.log(`  the feed at block ${s.block}: answer ${answer}, ${time(updated)}`);
    if (!same || valueOk === false) {
      console.log('  DOES NOT MATCH the record');
      bad++;
    } else
      console.log(
        `  matches the record${valueOk ? ' and the value written' : ' (the value is not compared: a window, or a feed whose decimals the record does not carry)'}`,
      );
  } catch (e) {
    console.log(
      `  not checked: ${(e as Error).message.split('\n')[0]} (an old block needs an archive node: RPC_${s.chainId})`,
    );
    unchecked++;
  }
}
process.exitCode = bad ? 1 : unchecked ? 2 : 0;
