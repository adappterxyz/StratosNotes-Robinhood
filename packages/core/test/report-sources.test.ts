import { describe, expect, it } from 'vitest';
import { encodeEvmReport } from '../src/compile-evm';
import { decodeReportSources, encodeReportSources, SOURCE_WINDOWED, type ReportSource } from '../src/report-sources';

const hex = (b: Uint8Array) => '0x' + Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
const atlas: ReportSource = {
  chainId: 56n,
  feed: '0xeace519ebb14fb8404fa6ddd23c3b34abade44aa',
  atlasId: 933,
  block: 71_234_567n,
  roundId: 1_797_250_000n,
  updatedAt: 1_797_250_000n,
  second: 412_330_000_000_000_000_000n,
  flags: 0n,
};
const solana: ReportSource = {
  chainId: 0n,
  feed: '0x' + 'ab'.repeat(32),
  atlasId: 0,
  block: 0n,
  roundId: 0n,
  updatedAt: 0n,
  second: 0n,
  flags: SOURCE_WINDOWED,
};

describe('report sources', () => {
  it('round-trips after the values, which stay where the engine reads them', () => {
    const values = [4_123_300_000_000n, -5n];
    const plain = encodeEvmReport(7n, 3, values);
    const report = encodeEvmReport(7n, 3, values, encodeReportSources([atlas, solana]));
    expect(hex(report).startsWith(hex(plain))).toBe(true);
    expect(report.length).toBe(plain.length + 32 * (2 + 2 * 8));
    expect(decodeReportSources(hex(report))).toEqual({ pid: 7n, step: 3, values, sources: [atlas, solana] });
  });

  it('reads a report without records, and refuses records that do not match the values', () => {
    const plain = encodeEvmReport(7n, 3, [1n]);
    expect(decodeReportSources(hex(plain)).sources).toBeNull();
    const mismatched = encodeEvmReport(7n, 3, [1n], encodeReportSources([atlas, solana]));
    expect(decodeReportSources(hex(mismatched)).sources).toBeNull();
    expect(decodeReportSources(hex(mismatched)).values).toEqual([1n]);
    expect(() => encodeReportSources([{ ...atlas, feed: '0x1234' }])).toThrow('not a feed reference');
    expect(() => decodeReportSources('0x00')).toThrow();
  });
});
