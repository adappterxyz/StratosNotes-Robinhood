/**
 * Where each value of a keeper report came from, carried in the report itself (docs/ORACLE-TRAIL.md).
 *
 * A report is abi.encode(uint256 pid, uint16 step, int256[] values); the engine decodes exactly that and ignores
 * what follows. The keeper appends one record per value after it, so the transaction that fixed a price also says
 * which feed, at which block and which reading. The engine does not read or check the records: they are the
 * keeper's statement, there so anyone can repeat the read (an eth_call of the feed at that block) and compare.
 * That matters most for Atlas, which keeps no past prices on-chain: the block is the only way back to the reading.
 *
 * Layout after the report, in 32-byte words: MAGIC, n, then n records of RECORD_WORDS words:
 *   chainId     the feed's chain (0: not an EVM chain, a Solana mint)
 *   feed        the feed contract, left-padded (a 32-byte reference as it is)
 *   atlasId     Atlas's feed number in its Multi-Feed contract (0: not an Atlas feed)
 *   block       the block the feed was read at (0: the chain's finalized block, its number unknown to the keeper)
 *   roundId     the feed's round; for Atlas, the time it aggregated the price (its only id)
 *   updatedAt   when that reading was written (unix seconds)
 *   second      the second source's price it was checked against, in the feed's decimals (0: none)
 *   flags       1: the value is a fixing over a window of past readings, this reading being the latest of them
 *               2: the value is a token's share multiplier, read from the token
 *
 * Pure: no I/O and no Node APIs (bundled into the CRE workflow's WASM).
 */

/** ASCII "notes.markets/report-sources/1", right-padded with zeros. */
export const SOURCES_MAGIC = '6e6f7465732e6d61726b6574732f7265706f72742d736f75726365732f310000';
export const RECORD_WORDS = 8;
export const SOURCE_WINDOWED = 1n;
export const SOURCE_MULTIPLIER = 2n;

export interface ReportSource {
  chainId: bigint;
  /** 0x + 40 or 64 hex digits. */
  feed: string;
  atlasId: number;
  block: bigint;
  roundId: bigint;
  updatedAt: bigint;
  second: bigint;
  flags: bigint;
}

const word = (n: bigint): string => {
  if (n < 0n || n >= 1n << 256n) throw new Error(`not a 256-bit unsigned value: ${n}`);
  return n.toString(16).padStart(64, '0');
};

/** The records as bytes, to append to a report whose values they describe, in the same order. */
export function encodeReportSources(sources: readonly ReportSource[]): Uint8Array {
  const hex =
    SOURCES_MAGIC +
    word(BigInt(sources.length)) +
    sources
      .map((s) => {
        const feed = s.feed.replace(/^0x/, '').toLowerCase();
        if (!/^([0-9a-f]{40}|[0-9a-f]{64})$/.test(feed)) throw new Error(`not a feed reference: ${s.feed}`);
        return (
          word(s.chainId) +
          feed.padStart(64, '0') +
          word(BigInt(s.atlasId)) +
          word(s.block) +
          word(s.roundId) +
          word(s.updatedAt) +
          word(s.second) +
          word(s.flags)
        );
      })
      .join('');
  return Uint8Array.from(hex.match(/../g)!.map((h) => parseInt(h, 16)));
}

/**
 * The report's values and, when it carries them, their source records (null: a report without records, or records
 * that do not match the values one for one). `report` is the bytes the engine received: 0x-hex.
 */
export function decodeReportSources(report: string): {
  pid: bigint;
  step: number;
  values: bigint[];
  sources: ReportSource[] | null;
} {
  const hex = report.replace(/^0x/, '').toLowerCase();
  const at = (i: number) => {
    const w = hex.slice(64 * i, 64 * i + 64);
    if (w.length !== 64) throw new Error('report too short');
    return w;
  };
  const num = (i: number) => BigInt('0x' + at(i));
  if (num(2) !== 96n) throw new Error('not a keeper report');
  const n = Number(num(3));
  const signed = (v: bigint) => (v >> 255n ? v - (1n << 256n) : v);
  const values = Array.from({ length: n }, (_, i) => signed(num(4 + i)));
  const out = { pid: num(0), step: Number(num(1)), values };
  const t = 4 + n;
  if (hex.length < 64 * (t + 2) || at(t) !== SOURCES_MAGIC || num(t + 1) !== BigInt(n))
    return { ...out, sources: null };
  if (hex.length < 64 * (t + 2 + n * RECORD_WORDS)) return { ...out, sources: null };
  const sources = Array.from({ length: n }, (_, i): ReportSource => {
    const b = t + 2 + i * RECORD_WORDS;
    const feed = at(b + 1);
    return {
      chainId: num(b),
      feed: '0x' + (/^0{24}/.test(feed) ? feed.slice(24) : feed),
      atlasId: Number(num(b + 2)),
      block: num(b + 3),
      roundId: num(b + 4),
      updatedAt: num(b + 5),
      second: num(b + 6),
      flags: num(b + 7),
    };
  });
  return { ...out, sources };
}
