// StratosNotes keeper (EVM): one Chainlink CRE workflow that is the calculation agent for EVERY note on every
// configured EVM chain: Robinhood Chain testnet and Base Sepolia (CRE ethereum-testnet-sepolia-base-1), where notes run.
//
// Each cron run, per chain (in an order that rotates every run, so neither chain starves the other of the run's
// chain reads):
//  1. Reads every running process through the chain's NotesLens at the last FINALIZED block (one call), and
//     each distinct definition's full bytes (the oracle feeds live in its metadata).
//  2. Decides what is due with the shared keeper logic (packages/core/src/keeper.ts): a strike fixing or an
//     observation whose date has come, or a plain timer to advance.
//  3. For each due oracle step, reads the Chainlink price feed of every underlying it captures (one for a
//     single-asset note, several for a worst-of basket), on the chain the feed lives on, at a finalized block,
//     staleness-checked against the feed's allowance. Any feed chain of the underlyings catalogue works: Ethereum
//     mainnet and Arbitrum One through the EVM read capability (an `rpcs` entry per target in ../project.yaml).
//     A feed chain CRE has no EVM read capability for
//     (Robinhood Chain mainnet, the stock tokens' native chain) is read over the HTTP capability instead: one
//     batched JSON-RPC eth_call request per chain per run, every node decoding it to the same readings
//     (httpFeedChains, packages/core/src/feed-rpc.ts).
//  4. Writes a DON-signed report to the chain's FlowEngine through the KeystoneForwarder:
//     abi.encode(uint256 pid, uint16 step, int256[] values). The engine bounds-checks every value, runs the
//     step and everything after it that needs nobody (coupons, autocall, redemption) in that transaction.
//  5. Cross-chain auto-release (HomeGateway v2 on each home chain, docs/CROSS-CHAIN.md; off while `gateways` is empty): reads each home chain's
//     gateway queue (one call) and, when releases wait and the fee pool pays for them, writes a flush report
//     abi.encode(uint8 1, uint256 maxItems) to the gateway, which sends them over CCIP. Counts as a report.
import {
  bytesToHex,
  CronCapability,
  EVMClient,
  encodeCallMsg,
  getNetwork,
  handler,
  LAST_FINALIZED_BLOCK_NUMBER,
  LATEST_BLOCK_NUMBER,
  prepareReportRequest,
  Runner,
  TxStatus,
  type Runtime,
} from '@chainlink/cre-sdk';
import { decodeFunctionResult, encodeFunctionData, zeroAddress, type Address, type Hex } from 'viem';
import { z } from 'zod';
import { decodeEvmDef, encodeEvmReport } from '../../packages/core/src/compile-evm';
import {
  checkRound,
  corporateActionHold,
  dueReports,
  feedToFixed,
  routeFeed,
  stepFixing,
  tokenMultiplier,
  type DueReport,
  type FeedRef,
  type PricePoint,
} from '../../packages/core/src/keeper';
import { isRhMultiplierRef, rhTokenOfFeed } from '../../packages/core/src/products/robinhood-tokens';
import { isSolanaMultiplierRef } from '../../packages/core/src/products/solana-stocks';
import {
  collateralShortfalls,
  describeFlush,
  encodeFlushReport,
  erc20ReadAbi,
  planFlush,
  releaseQueueAbi,
  releaseQueueReading,
  remoteVaultAbi,
  type VaultReading,
} from '../../packages/core/src/crosschain';
import { solanaShortfalls } from '../../packages/core/src/solana-vault';
import type { WorkflowDef } from '../../packages/core/src/def-types';
import { CMC_STEP, secondSourceHold } from '../../packages/core/src/cmc';
import {
  encodeReportSources,
  SOURCE_MULTIPLIER,
  SOURCE_WINDOWED,
  type ReportSource,
} from '../../packages/core/src/report-sources';
import {
  EVM_FEED_CHAINS,
  HTTP_FEED_CHAINS,
  HISTORY_FEED_CHAINS,
  isAtlasFeed,
  parseFeedRef,
  readingToRound,
} from '../../packages/core/src/feed-rpc';
import { ATLAS_DECIMALS, cmcIdOfFeed } from '../../packages/core/src/products/atlas-feeds';
import { feedAbi, lensAbi } from '../../packages/sdk/src/evm/abi';
import { hexToBytes, snapshotToState } from '../../packages/sdk/src/evm/state';
import {
  atlasHolds,
  cmcHistories,
  httpFeedChainsSchema,
  httpFeedReadings,
  roundHistories,
  solanaMintReadings,
  solanaRpcsSchema,
  solanaVaultReads,
  type CmcWanted,
  type HistoryWanted,
} from './http-feeds';

const address = z.string().regex(/^0x[0-9a-fA-F]{40}$/);
/** An engine or lens: the zero address means "not deployed yet" and fails the config, closed. */
const deployed = address.refine(
  (a) => !/^0x0{40}$/.test(a),
  'not deployed yet (zero address): run scripts/cre-config.ts after deploying',
);

const configSchema = z.object({
  /** 6-field cron, e.g. "0 * * * * *" = every minute. */
  schedule: z.string(),
  chains: z
    .array(
      z.object({
        /** CRE chain-selector name, e.g. robinhood-testnet, ethereum-testnet-sepolia-base-1. */
        chainSelectorName: z.string(),
        engine: deployed,
        lens: deployed,
        /** Gas for one report: a coupon to a full book (62 holders) needs ~2.3M of execution, plus L1 data gas (Orbit chain). */
        gasLimit: z.string().regex(/^\d+$/),
        /** First pid to scan (skip finished history) and how many pids one lens call scans / returns. */
        fromPid: z.number().int().positive(),
        scan: z.number().int().positive(),
        maxProcesses: z.number().int().positive(),
        /**
         * Block to read the engine at. 'finalized' (default) needs an RPC that serves recent historical state; public
         * testnet RPCs (Robinhood Chain testnet) refuse it, so they read 'latest'. Safe either way: the engine re-checks
         * on-chain that a step is due before it applies a report. Feeds are always read at a finalized block.
         */
        stateBlock: z.enum(['finalized', 'latest']).optional(),
      }),
    )
    .min(1),
  /** Reports written per run across all chains (each is one transaction). */
  maxReportsPerRun: z.number().int().positive(),
  /** Feeds are read at a finalized block, which lags the head: allowed on top of each feed's heartbeat. */
  finalityAllowanceSec: z.number().int().nonnegative(),
  /** Optional: send a recorded feed (lowercase address) to another source, e.g. a chain's own feeds. */
  feedRoutes: z
    .record(z.object({ feed: address, feedChain: z.string(), staleness: z.number().int().positive().optional() }))
    .optional(),
  /**
   * Optional: feed chains read over the HTTP capability (JSON-RPC eth_call) because CRE has no EVM read capability
   * for them, by chain-selector name, e.g. { "robinhood-mainnet": { "rpc": "https://rpc.mainnet.chain.robinhood.com",
   * "blockTag": "safe" } }. One batched request per chain per run. blockTag defaults to 'finalized'; use 'safe' where
   * the RPC does not keep the finalized block's state.
   */
  httpFeedChains: httpFeedChainsSchema.optional(),
  /**
   * Optional: Solana JSON-RPC endpoints by chain key, e.g. { "solana-devnet": { "rpc": "https://..." } }, for the
   * multiplier of an xStock locked on Solana (read from its mint). Default: the public endpoint (SOLANA_RPC).
   */
  solanaRpcs: solanaRpcsSchema.optional(),
  /**
   * Optional: the JSON-RPC a fixing window reads past rounds from, per EVM feed chain (HISTORY_FEED_CHAINS:
   * Ethereum, Arbitrum), e.g. { "ethereum-mainnet": "https://..." }. Default: the chain's public RPC
   * (EVM_FEED_CHAINS). One batched request per chain, only in a run where a windowed fixing is due.
   */
  historyRpcs: z.record(z.string().regex(/^https:\/\/[^\s/?#]+[^\s]*$/, 'an https:// URL')).optional(),
  /**
   * Optional: cross-chain collateral, both directions (Robinhood Chain <-> Base Sepolia). For each vault on an asset
   * chain and its receipt on the home chain, check that the vault still backs the receipts (packages/core/src/crosschain.ts);
   * a rotating few per run, with the chain reads the run has left.
   */
  /**
   * Optional: auto-release gateways (HomeGateway v2), one per home chain. Each run reads the release queue (one
   * call; 'latest' by default, the gateway re-checks everything) and, when planFlush says so, writes a flush report
   * to the gateway. A flush counts against maxReportsPerRun. Gas: baseGas + gasPerItem x releases; maxItems caps
   * one report (the gateway sends at most 25).
   */
  gateways: z
    .array(
      z.object({
        chainSelectorName: z.string(),
        gateway: deployed,
        maxItems: z.number().int().min(1).max(25).optional(),
        baseGas: z.string().regex(/^\d+$/).optional(),
        gasPerItem: z.string().regex(/^\d+$/).optional(),
        stateBlock: z.enum(['finalized', 'latest']).optional(),
      }),
    )
    .optional(),
  vaults: z
    .array(
      z.object({
        homeChain: z.string(),
        receipt: address,
        assetChain: z.string(),
        vault: address,
        token: address,
        label: z.string().optional(),
        stateBlock: z.enum(['finalized', 'latest']).optional(),
      }),
    )
    .optional(),
  /**
   * Optional: receipts backed by tokens locked in the vault on Solana (docs/SOLANA.md). Every SOLANA_VAULT_EVERY
   * minutes: one HTTP call per Solana chain for the vault's accounts, one chain read per receipt for its supply
   * at home; the vault must hold what it says is locked, and the receipts must not exceed it.
   */
  solanaVaults: z
    .array(
      z.object({
        homeChain: z.string(),
        receipt: address,
        chain: z.string(),
        program: z.string(),
        mint: z.string(),
        tokenConfig: z.string(),
        vaultToken: z.string(),
        label: z.string().optional(),
        stateBlock: z.enum(['finalized', 'latest']).optional(),
      }),
    )
    .optional(),
});
type Config = z.infer<typeof configSchema>;
type ChainConfig = Config['chains'][number];

function client(name: string): EVMClient {
  const network = getNetwork({ chainFamily: 'evm', chainSelectorName: name });
  if (!network) throw new Error(`unknown chain-selector name: ${name}`);
  return new EVMClient(network.chainSelector.selector);
}

/**
 * Chain reads this run. CRE caps EVM reads per workflow run (PerWorkflow.ChainRead.CallLimit, 15 in the
 * simulator). With two note chains the budget is shared: one read per configured gateway is reserved up front (the
 * flush must not starve), lens pages, definitions and feeds stop when the rest is spent (what is left waits for the
 * next run, ~30 s later), and optional checks (vault backing) only spend what is left after that.
 */
const READ_LIMIT = 15;
/** Minutes between checks of the vault on Solana (solanaVaults). */
const SOLANA_VAULT_EVERY = 5;
let readsThisRun = 0;
let readsReserved = 0;
/** Whether `n` more reads fit this run, leaving the reserved ones. */
const canRead = (n = 1) => readsThisRun + n <= READ_LIMIT - readsReserved;
/** One view call, at the last finalized block unless `at` is 'latest'; returns the raw result. */
function view(
  runtime: Runtime<Config>,
  evm: EVMClient,
  to: string,
  data: Hex,
  at: 'finalized' | 'latest' = 'finalized',
): Hex {
  readsThisRun++;
  const reply = evm
    .callContract(runtime, {
      call: encodeCallMsg({ from: zeroAddress, to: to as Address, data }),
      blockNumber: at === 'latest' ? LATEST_BLOCK_NUMBER : LAST_FINALIZED_BLOCK_NUMBER,
    })
    .result();
  return bytesToHex(reply.data);
}

/** What is due on one chain: running processes from the lens, their definitions, the shared keeper logic. */
function dueOn(runtime: Runtime<Config>, chain: ChainConfig, nowSec: number): DueReport[] {
  const evm = client(chain.chainSelectorName);
  const out: DueReport[] = [];
  const defs = new Map<string, WorkflowDef | null>();
  let from = BigInt(chain.fromPid);
  for (let page = 0; page < 4; page++) {
    if (!canRead()) {
      runtime.log(`${chain.chainSelectorName}: chain reads spent this run; the rest of the book next run`);
      break;
    }
    const raw = view(
      runtime,
      evm,
      chain.lens,
      encodeFunctionData({
        abi: lensAbi,
        functionName: 'running',
        args: [from, BigInt(chain.scan), BigInt(chain.maxProcesses)],
      }),
      chain.stateBlock ?? 'finalized',
    );
    const [snaps, next] = decodeFunctionResult({ abi: lensAbi, functionName: 'running', data: raw });
    for (const s of snaps) {
      const p = snapshotToState({ ...s, tokens: s.tokens, values: s.values, balances: s.balances });
      if (!defs.has(p.definition)) {
        if (!canRead()) {
          runtime.log(`${chain.chainSelectorName} pid ${p.id}: chain reads spent this run; next run`);
          continue;
        }
        const bytes = decodeFunctionResult({
          abi: lensAbi,
          functionName: 'definitionBytes',
          data: view(
            runtime,
            evm,
            chain.lens,
            encodeFunctionData({ abi: lensAbi, functionName: 'definitionBytes', args: [p.definition as Hex] }),
            chain.stateBlock ?? 'finalized',
          ),
        });
        defs.set(p.definition, bytes === '0x' ? null : decodeEvmDef(hexToBytes(bytes)));
      }
      const def = defs.get(p.definition);
      if (!def) {
        runtime.log(
          `${chain.chainSelectorName} pid ${p.id}: definition ${p.definition} not published on the lens; skipped`,
        );
        continue;
      }
      out.push(...dueReports(p, def, nowSec));
    }
    if (next === 0n) break;
    from = next;
  }
  return out;
}

type Round = { roundId: bigint; answer: bigint; updatedAt: bigint; answeredInRound: bigint };
/** A Chainlink feed's latest round and decimals on an EVM feed chain, at the last finalized block (2 chain reads). */
function readFeedRound(runtime: Runtime<Config>, f: FeedRef): { round: Round; decimals: number } {
  if (!canRead(2)) throw new Error('chain reads spent this run (the report waits for the next run)');
  const evm = client(f.feedChain);
  const [roundId, answer, , updatedAt, answeredInRound] = decodeFunctionResult({
    abi: feedAbi,
    functionName: 'latestRoundData',
    data: view(runtime, evm, f.feed, encodeFunctionData({ abi: feedAbi, functionName: 'latestRoundData' })),
  });
  const decimals = decodeFunctionResult({
    abi: feedAbi,
    functionName: 'decimals',
    data: view(runtime, evm, f.feed, encodeFunctionData({ abi: feedAbi, functionName: 'decimals' })),
  });
  return { round: { roundId, answer, updatedAt, answeredInRound }, decimals };
}

export const onCron = (runtime: Runtime<Config>): string => {
  const cfg = runtime.config;
  const nowSec = Math.floor(runtime.now().getTime() / 1000);
  readsThisRun = 0;
  readsReserved = cfg.gateways?.length ?? 0;
  const written: string[] = [];
  const failed: string[] = [];
  let due = 0;
  let budget = cfg.maxReportsPerRun;
  // What is due everywhere first, so feeds on the HTTP feed chains can be read in one request per chain.
  const work: Array<{ chain: ChainConfig; d: DueReport; feeds: FeedRef[] }> = [];
  // Rotate which chain reads first (the schedule is every 30 s), so a long book on one chain never starves the other.
  const shift = cfg.chains.length ? Math.floor(nowSec / 30) % cfg.chains.length : 0;
  const order = [...cfg.chains.slice(shift), ...cfg.chains.slice(0, shift)];
  for (const chain of order) {
    const reports = dueOn(runtime, chain, nowSec);
    due += reports.length;
    runtime.log(`${chain.chainSelectorName}: ${reports.length} report(s) due`);
    for (const d of reports) {
      if (budget <= 0) break;
      budget--;
      work.push({ chain, d, feeds: d.feeds.map((f) => routeFeed(f, cfg.feedRoutes)) });
    }
  }
  const httpReadings = httpFeedReadings(
    runtime,
    work.flatMap((w) => w.feeds),
  );
  // Multipliers of stock tokens on Solana: read from their mints, kept with the other stock-token readings.
  for (const [k, t] of solanaMintReadings(
    runtime,
    work.flatMap((w) => w.feeds),
    nowSec,
  ))
    httpReadings.tokens.set(k, t);
  // The latest round of every feed on an EVM feed chain, read at most once per run, whatever needs it.
  const evmRounds = new Map<string, { round: Round; decimals: number } | { error: string }>();
  const evmRound = (f: FeedRef) => {
    const k = `${f.feedChain}:${f.feed.toLowerCase()}`;
    if (!evmRounds.has(k)) {
      try {
        evmRounds.set(k, readFeedRound(runtime, f));
      } catch (e) {
        evmRounds.set(k, { error: (e as Error).message });
      }
    }
    const r = evmRounds.get(k)!;
    if ('error' in r) throw new Error(r.error);
    return r;
  };
  // Notes with a fixing window: the past rounds of each such feed, back from its latest round. One request per
  // chain: at the block the latest was read at (HTTP feed chains), or at 'latest' (EVM feed chains: CRE read the
  // latest round, the history comes over JSON-RPC; past rounds never change).
  const wantedHistory: HistoryWanted[] = [];
  for (const f of work.flatMap((w) => w.feeds)) {
    // An Atlas feed keeps no past rounds: its history is CoinMarketCap's (below).
    if (!f.window || isRhMultiplierRef(f) || isSolanaMultiplierRef(f) || isAtlasFeed(f.feed)) continue;
    const feed = f.feed.toLowerCase();
    const http = cfg.httpFeedChains?.[f.feedChain];
    if (http) {
      const latest = httpReadings.feeds.get(`${f.feedChain}:${feed}`);
      const block = httpReadings.blocks.get(f.feedChain);
      if (latest && !('error' in latest) && block)
        wantedHistory.push({ feedChain: f.feedChain, feed, fromRound: latest.roundId, rpc: http.rpc, block });
    } else if (HISTORY_FEED_CHAINS.includes(f.feedChain)) {
      const rpc = cfg.historyRpcs?.[f.feedChain] ?? EVM_FEED_CHAINS[f.feedChain]?.rpc;
      if (!rpc) continue;
      try {
        const fromRound = evmRound(f).round.roundId.toString();
        wantedHistory.push({ feedChain: f.feedChain, feed, fromRound, rpc, block: 'latest' });
      } catch {
        // the price read fails on its own account below
      }
    }
  }
  const histories = roundHistories(runtime, wantedHistory);
  // Atlas-priced stock tokens (BNB Chain): CoinMarketCap's five-minute history of each token, in one request. It is
  // the second source every Atlas price is checked against (secondSourceHold), and the history of a fixing window.
  const cmcWanted: CmcWanted[] = [];
  let cmcFrom = nowSec - 2 * CMC_STEP;
  for (const w of work) {
    for (const f of w.feeds) {
      if (!isAtlasFeed(f.feed)) continue;
      const cmcId = cmcIdOfFeed(f);
      if (cmcId === undefined) continue; // fails on its own account below: no second source
      const key = `${f.feedChain}:${f.feed.toLowerCase()}`;
      const reading = httpReadings.feeds.get(key);
      const decimals = reading && !('error' in reading) ? reading.decimals : ATLAS_DECIMALS;
      if (!cmcWanted.some((x) => x.key === key)) cmcWanted.push({ key, cmcId, decimals });
      if (f.window) cmcFrom = Math.min(cmcFrom, (w.d.at ?? nowSec) - f.window - CMC_STEP);
    }
  }
  let cmcKey: string | undefined;
  if (cmcWanted.length) {
    try {
      cmcKey = runtime.getSecret({ id: 'CMC_API_KEY' }).result().value || undefined;
    } catch {
      cmcKey = undefined; // every Atlas price then waits: cmcHistories says why
    }
  }
  const cmc = cmcHistories(runtime, cmcKey, cmcWanted, cmcFrom, nowSec);
  // Atlas's own quality reading of the same feeds (its sources split, or too little agreement): a hold, never a price.
  let atlasKey: string | undefined;
  const atlasIds = [
    ...new Set(
      work.flatMap((w) => w.feeds).flatMap((f) => (isAtlasFeed(f.feed) ? [parseFeedRef(f.feed).atlasId!] : [])),
    ),
  ];
  if (atlasIds.length) {
    try {
      atlasKey = runtime.getSecret({ id: 'ATLAS_API_KEY' }).result().value || undefined;
    } catch {
      atlasKey = undefined;
    }
  }
  const atlasHold = atlasHolds(runtime, atlasKey, atlasIds);
  for (const [k, h] of cmc) histories.set(k, h);
  // A basket reads one feed per underlying; read each feed at most once per run, whatever needs it.
  const prices = new Map<string, bigint>();
  // Where each price came from, by the same key: appended to the report (report-sources.ts).
  const sources = new Map<string, ReportSource>();
  const sourceOf = (f: FeedRef, fix?: bigint) =>
    sources.get(`${f.feedChain}:${f.feed.toLowerCase()}:${f.staleness}:${fix ?? ''}`)!;
  const sourceBase = (f: FeedRef): ReportSource => {
    const pinned = httpReadings.blocks.get(f.feedChain);
    return {
      chainId: BigInt((HTTP_FEED_CHAINS[f.feedChain] ?? EVM_FEED_CHAINS[f.feedChain])?.chainId ?? 0),
      feed: parseFeedRef(f.feed).address,
      atlasId: parseFeedRef(f.feed).atlasId ?? 0,
      block: pinned && /^0x[0-9a-f]+$/i.test(pinned) ? BigInt(pinned) : 0n,
      roundId: 0n,
      updatedAt: 0n,
      second: 0n,
      flags: 0n,
    };
  };
  /** `fix`: the step's windowed fixing of this feed (feed decimals), in place of its latest round. */
  const price = (f: FeedRef, fix?: bigint) => {
    const k = `${f.feedChain}:${f.feed.toLowerCase()}:${f.staleness}:${fix ?? ''}`;
    if (!prices.has(k)) {
      // A Robinhood stock token's multiplier (the reference of a delivery or of a bStock price): its uiMultiplier(),
      // never while the issuer is processing a corporate action on it.
      if (isRhMultiplierRef(f) || isSolanaMultiplierRef(f)) {
        const t = httpReadings.tokens.get(`${f.feedChain}:${f.feed.toLowerCase()}`);
        if (!t) throw new Error(`no token reading for ${f.feed} (is ${f.feedChain} an HTTP feed chain?)`);
        prices.set(k, tokenMultiplier(t, nowSec));
        sources.set(k, { ...sourceBase(f), flags: SOURCE_MULTIPLIER });
        return prices.get(k)!;
      }
      // A Robinhood stock price waits the same way: the feed is price x multiplier, wrong while they switch.
      const token = rhTokenOfFeed(f);
      if (token) {
        const t = httpReadings.tokens.get(`${f.feedChain}:${token}`);
        const hold = t ? corporateActionHold(t, nowSec) : 'no token reading (corporate-action check)';
        if (hold) throw new Error(`${f.field}: ${hold}`);
      }
      const reading = httpReadings.feeds.get(`${f.feedChain}:${f.feed.toLowerCase()}`);
      const { round, decimals } = reading ? readingToRound(reading) : evmRound(f);
      // The latest round is checked as ever (answered, positive, fresh); with a window, the fixing replaces it.
      const latest = checkRound(round, decimals, nowSec, f.staleness, cfg.finalityAllowanceSec);
      const source: ReportSource = {
        ...sourceBase(f),
        roundId: round.roundId,
        updatedAt: round.updatedAt,
        flags: fix === undefined ? 0n : SOURCE_WINDOWED,
      };
      // An Atlas price is written only when CoinMarketCap confirms it: two publishers, or the check waits.
      if (isAtlasFeed(f.feed)) {
        const h = cmc.get(`${f.feedChain}:${f.feed.toLowerCase()}`);
        if (!h) throw new Error(`${f.field}: no second source for this Atlas feed`);
        if ('error' in h) throw new Error(`${f.field}: ${h.error}`);
        const hold = secondSourceHold(round.answer, h, nowSec);
        if (hold) throw new Error(`${f.field}: ${hold}`);
        source.second = h.reduce((a, p) => (p.at > a.at ? p : a)).answer;
        const quality = atlasHold.get(parseFeedRef(f.feed).atlasId!);
        if (quality) throw new Error(`${f.field}: ${quality}`);
      }
      if (f.window && fix === undefined) throw new Error(`${f.field}: no fixing for its window`);
      prices.set(k, fix === undefined ? latest : feedToFixed(fix, decimals));
      sources.set(k, source);
    }
    return prices.get(k)!;
  };
  const postponed: string[] = [];
  for (const { chain, d, feeds } of work) {
    const evm = client(chain.chainSelectorName);
    const tag = `${chain.chainSelectorName} pid ${d.process} ${d.stepId}`;
    let values: bigint[];
    let trail: Uint8Array;
    try {
      // The step's windowed feeds are fixed over one window: ending at the step's date, postponed together when the
      // disruption rule says so (stepFixing).
      const windowed = feeds.filter((f) => f.window && !isRhMultiplierRef(f) && !isSolanaMultiplierRef(f));
      const fixes = new Map<FeedRef, bigint>();
      if (windowed.length) {
        const hs = windowed.map((f): PricePoint[] => {
          const h = histories.get(`${f.feedChain}:${f.feed.toLowerCase()}`);
          if (!h) throw new Error(`${f.field}: no price history for its fixing window (${f.feedChain})`);
          if ('error' in h) throw new Error(`${f.field}: ${h.error}`);
          return h;
        });
        const fx = stepFixing(hs, {
          window: Math.max(...windowed.map((f) => f.window!)),
          nowSec,
          dueAt: d.at,
          disruptionBps: windowed.find((f) => f.disruption)?.disruption,
        });
        if ('wait' in fx) {
          runtime.log(`${tag} -> waits: ${fx.wait}`);
          postponed.push(tag);
          continue;
        }
        windowed.forEach((f, i) => fixes.set(f, fx.answers[i]));
        runtime.log(
          `${tag}: fixing over the ${Math.max(...windowed.map((f) => f.window!))}s ending at ${fx.at}${fx.anchored ? '' : ' (the reading: the history does not reach the scheduled time)'}${fx.postponed ? `, postponed ${fx.postponed} time(s)` : ''}${fx.disrupted ? ', still disrupted: taken regardless' : ''}`,
        );
      }
      values = feeds.map((f) => price(f, fixes.get(f)));
      trail = encodeReportSources(feeds.map((f) => sourceOf(f, fixes.get(f))));
    } catch (e) {
      runtime.log(`${tag} -> skipped: ${(e as Error).message}`);
      failed.push(tag);
      continue;
    }
    const report = runtime
      .report(prepareReportRequest(bytesToHex(encodeEvmReport(BigInt(d.process), d.step, values, trail))))
      .result();
    const resp = evm
      .writeReport(runtime, { receiver: chain.engine, report, gasConfig: { gasLimit: chain.gasLimit } })
      .result();
    const done = resp.txStatus === TxStatus.SUCCESS && !!resp.txHash && resp.txHash.length > 0;
    runtime.log(
      `${tag} [${values.join(',')}] -> ${done ? `written ${bytesToHex(resp.txHash!)}` : `failed: ${resp.errorMessage || resp.txStatus}`}`,
    );
    (done ? written : failed).push(tag);
  }
  // Auto-release: flush each home chain's gateway queue when releases wait and the fee pool can pay for them.
  // One read per gateway; the write counts as a report. Engine reports go first: they are due at a date.
  const flushed: string[] = [];
  for (const g of cfg.gateways ?? []) {
    // A home chain can have two gateways (the EVM pairs' and the one for Solana): name which in the log.
    const shared = (cfg.gateways ?? []).filter((x) => x.chainSelectorName === g.chainSelectorName).length > 1;
    const tag = shared ? `${g.chainSelectorName} ${g.gateway.slice(0, 8)}` : g.chainSelectorName;
    readsReserved = Math.max(0, readsReserved - 1); // this gateway's reserved read
    if (!canRead()) {
      runtime.log(`${tag} gateway flush: skipped (no chain reads left this run)`);
      continue;
    }
    const evm = client(g.chainSelectorName);
    let reading;
    try {
      reading = releaseQueueReading(
        decodeFunctionResult({
          abi: releaseQueueAbi,
          functionName: 'releaseQueue',
          data: view(
            runtime,
            evm,
            g.gateway,
            encodeFunctionData({ abi: releaseQueueAbi, functionName: 'releaseQueue' }),
            g.stateBlock ?? 'latest',
          ),
        }),
      );
    } catch (e) {
      runtime.log(`${tag} gateway flush: queue read failed: ${(e as Error).message}`);
      failed.push(`${tag} gateway flush`);
      continue;
    }
    const plan = planFlush(reading, {
      maxItems: g.maxItems,
      baseGas: g.baseGas !== undefined ? BigInt(g.baseGas) : undefined,
      gasPerItem: g.gasPerItem !== undefined ? BigInt(g.gasPerItem) : undefined,
    });
    if (plan.flush && budget <= 0) {
      runtime.log(`${describeFlush(tag, reading, plan)}: deferred (maxReportsPerRun reached)`);
      continue;
    }
    runtime.log(describeFlush(tag, reading, plan));
    if (!plan.flush) continue;
    budget--;
    const report = runtime.report(prepareReportRequest(encodeFlushReport(plan.maxItems))).result();
    const resp = evm
      .writeReport(runtime, { receiver: g.gateway, report, gasConfig: { gasLimit: plan.gasLimit.toString() } })
      .result();
    const done = resp.txStatus === TxStatus.SUCCESS && !!resp.txHash && resp.txHash.length > 0;
    const ftag = `${tag} gateway flush ${plan.maxItems}`;
    runtime.log(
      `${ftag} -> ${done ? `written ${bytesToHex(resp.txHash!)}` : `failed: ${resp.errorMessage || resp.txStatus}`}`,
    );
    (done ? flushed : failed).push(ftag);
  }
  // Cross-chain collateral: does every vault still back the receipts outstanding at home?
  // Four reads per vault, within what this run has left; a rotating start so every vault is checked in turn.
  const readings: VaultReading[] = [];
  const all = cfg.vaults ?? [];
  const fit = Math.max(0, Math.floor((READ_LIMIT - readsThisRun) / 4));
  const start = all.length ? Math.floor(nowSec / 60) % all.length : 0;
  const turn = Array.from({ length: Math.min(fit, all.length) }, (_, i) => all[(start + i) % all.length]);
  for (const w of turn) {
    const at = w.stateBlock ?? 'finalized';
    const asset = client(w.assetChain);
    const home = client(w.homeChain);
    const num = (
      evm: EVMClient,
      to: string,
      abi: typeof remoteVaultAbi | typeof erc20ReadAbi,
      functionName: string,
      args: unknown[],
    ) =>
      decodeFunctionResult({
        abi,
        functionName,
        data: view(runtime, evm, to, encodeFunctionData({ abi, functionName, args } as never), at),
      } as never) as unknown as bigint;
    readings.push({
      watch: w,
      locked: num(asset, w.vault, remoteVaultAbi, 'locked', [w.token]),
      unclaimedTotal: num(asset, w.vault, remoteVaultAbi, 'unclaimedTotal', [w.token]),
      vaultBalance: num(asset, w.token, erc20ReadAbi, 'balanceOf', [w.vault]),
      receiptsOutstanding: num(home, w.receipt, erc20ReadAbi, 'totalSupply', []),
    });
  }
  const shortfalls = collateralShortfalls(readings).map(
    (s) => `${s.watch.label ?? s.watch.token} ${s.kind} missing ${s.missing}`,
  );
  // The same question for receipts backed on Solana, in one minute of every SOLANA_VAULT_EVERY (the loop runs about once a minute): an HTTP
  // call (CRE allows few per run, and due reports come first) and one chain read per receipt.
  const sol = cfg.solanaVaults ?? [];
  let solanaChecked = 0;
  if (sol.length && Math.floor(nowSec / 60) % SOLANA_VAULT_EVERY === 0) {
    const rows: Parameters<typeof solanaShortfalls>[0][number][] = [];
    for (const chain of [...new Set(sol.map((w) => w.chain))]) {
      const ws = sol.filter((w) => w.chain === chain).slice(0, Math.max(0, READ_LIMIT - readsThisRun));
      if (!ws.length) continue;
      const reads = solanaVaultReads(runtime, chain, ws);
      ws.forEach((watch, i) => {
        const read = reads[i] ?? { error: 'Solana RPC: no reading' };
        if ('error' in read) {
          runtime.log(`${watch.label ?? watch.mint} Solana vault check: ${read.error}`);
          return;
        }
        try {
          const receiptsOutstanding = decodeFunctionResult({
            abi: erc20ReadAbi,
            functionName: 'totalSupply',
            data: view(
              runtime,
              client(watch.homeChain),
              watch.receipt,
              encodeFunctionData({ abi: erc20ReadAbi, functionName: 'totalSupply' }),
              watch.stateBlock ?? 'finalized',
            ),
          });
          rows.push({ watch, read, receiptsOutstanding });
          runtime.log(
            `${watch.label ?? watch.mint} on ${chain}: locked ${read.locked}, vault holds ${read.vaultBalance}, receipts ${receiptsOutstanding}`,
          );
        } catch (e) {
          runtime.log(`${watch.label ?? watch.mint} Solana vault check: receipt read failed: ${(e as Error).message}`);
        }
      });
    }
    solanaChecked = rows.length;
    for (const s of solanaShortfalls(rows))
      shortfalls.push(`${s.watch.label ?? s.watch.token} ${s.kind} missing ${s.missing}`);
  }
  for (const s of shortfalls) runtime.log(`[collateral shortfall] ${s}`);
  return JSON.stringify({
    due,
    written,
    failed,
    ...(postponed.length ? { postponed } : {}),
    ...(cfg.gateways?.length ? { flushed } : {}),
    ...(cfg.vaults?.length || solanaChecked ? { vaults: readings.length + solanaChecked, shortfalls } : {}),
  });
};

export const initWorkflow = (config: Config) => [
  handler(new CronCapability().trigger({ schedule: config.schedule }), onCron),
];

export async function main() {
  const runner = await Runner.newRunner<Config>({ configSchema });
  await runner.run(initWorkflow);
}

main();
