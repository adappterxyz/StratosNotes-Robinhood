/**
 * What a sponsor's bot does at the NoteHub (docs/HUB-AND-SPOKES.md), run from scripts/issuer-bot.ts each pass:
 *   - sends the hub's queued answers to the spoke (CONFIRMED): the gateway cannot send while it delivers, so
 *     someone has to. Paid from the hub's native balance; topped up from this wallet unless HUB_FUND=0.
 *   - for notes this wallet sponsors: lends the float again when subscriptions wait for it. A subscription pays
 *     the issuer at once inside the note, so the bot withdraws that cash, lends it to the hub and retries them
 *     (HUB_FLOAT=0: leave the float to the sponsor).
 * Planning is in packages/core (planHubFlush, planHubFloat: unit-tested); this file reads and sends.
 */
import { erc20Abi, parseAbi, type Address, type Hex, type PublicClient, type WalletClient } from 'viem';
import { HUB_MAX_FLUSH, NOTE_HUB_ABI, planHubFloat, planHubFlush } from '@sn/core';
import { scanLogs, type LogRange } from '@sn/sdk';

export const hubAbi = parseAbi(NOTE_HUB_ABI);
const engineAbi = parseAbi([
  'function balanceOf(uint256 pid, address owner, uint256 asset) view returns (int256)',
  'function withdraw(uint256 pid, uint8 asset, uint256 amount)',
]);

export interface HubDutiesOpts {
  client: PublicClient;
  wallet: WalletClient;
  account: Address;
  engine: Address;
  hub: Address;
  /** Where the hub's events start, and the widest log span the RPC is known to take. */
  fromBlock: bigint;
  logRange?: LogRange;
  log: (s: string) => void;
  fund?: boolean;
  float?: boolean;
}

export function hubDuties(o: HubDutiesOpts) {
  const { client, wallet, hub, engine, account, log } = o;
  const range = o.logRange ?? {};
  let scanFrom = o.fromBlock;
  /** Subscriptions waiting for float, by id, in the order they arrived. */
  const waiting = new Map<string, { pid: bigint; units: bigint }>();
  const send = async (req: Parameters<WalletClient['writeContract']>[0]) => {
    const hash = await wallet.writeContract(req);
    const r = await client.waitForTransactionReceipt({ hash });
    if (r.status !== 'success') throw new Error(`reverted: ${hash}`);
    return hash;
  };
  const base = { chain: wallet.chain, account: wallet.account! };

  async function flush() {
    const [pending, , , pool, nextFee] = await client.readContract({
      address: hub,
      abi: hubAbi,
      functionName: 'replyQueue',
    });
    const plan = planHubFlush({ pending, pool, nextFee }, { fund: o.fund !== false, max: HUB_MAX_FLUSH });
    if (!plan) {
      if (pending)
        log(`hub ${hub}: ${pending} answer(s) waiting, not sent (balance ${pool} wei, next fee ${nextFee} wei)`);
      return;
    }
    const hash = await send({
      ...base,
      address: hub,
      abi: hubAbi,
      functionName: 'flush',
      args: [BigInt(plan.items)],
      value: plan.value,
    } as never);
    log(
      `hub ${hub}: sent ${plan.items} of ${pending} answer(s) to the spoke${plan.value ? ` (added ${plan.value} wei for fees)` : ''}: ${hash}`,
    );
  }

  async function scan() {
    const head = await client.getBlockNumber();
    if (scanFrom > head) return;
    const get = (eventName: 'SubscriptionWaiting' | 'SubscriptionConfirmed' | 'SubscriptionRefused') =>
      scanLogs(
        scanFrom,
        head,
        (fromBlock, toBlock) => client.getContractEvents({ address: hub, abi: hubAbi, eventName, fromBlock, toBlock }),
        range,
      );
    const [w, c, r] = [
      await get('SubscriptionWaiting'),
      await get('SubscriptionConfirmed'),
      await get('SubscriptionRefused'),
    ];
    for (const l of w)
      if (!waiting.has(l.args.id!)) waiting.set(l.args.id!, { pid: l.args.pid!, units: l.args.units! });
    for (const l of [...c, ...r]) waiting.delete(l.args.id!);
    scanFrom = head + 1n;
  }

  async function lend() {
    const pids = [...new Set([...waiting.values()].map((x) => x.pid))];
    for (const pid of pids) {
      const n = await client.readContract({ address: hub, abi: hubAbi, functionName: 'notes', args: [pid] });
      const [sponsor, , , cashAsset, cash, , unitPrice, float] = n;
      if (sponsor.toLowerCase() !== account.toLowerCase()) continue;
      const mine = [...waiting].filter(([, x]) => x.pid === pid).map(([id, x]) => ({ id, units: x.units }));
      const [ledger, decimals, inWallet] = await Promise.all([
        client.readContract({
          address: engine,
          abi: engineAbi,
          functionName: 'balanceOf',
          args: [pid, account, BigInt(cashAsset)],
        }),
        client.readContract({ address: cash, abi: erc20Abi, functionName: 'decimals' }),
        client.readContract({ address: cash, abi: erc20Abi, functionName: 'balanceOf', args: [account] }),
      ]);
      // The engine's ledger has 10 decimals: what it converts to in the token's base units, rounded down.
      const inNote =
        ledger <= 0n
          ? 0n
          : decimals >= 10
            ? ledger * 10n ** BigInt(decimals - 10)
            : ledger / 10n ** BigInt(10 - decimals);
      const plan = planHubFloat({ waiting: mine, unitPrice, float, inNote, inWallet });
      if (!plan.retry.length) {
        log(`hub: note ${pid}: ${mine.length} subscription(s) wait for float; this wallet cannot cover the first yet`);
        continue;
      }
      if (plan.withdraw)
        await send({
          ...base,
          address: engine,
          abi: engineAbi,
          functionName: 'withdraw',
          args: [pid, cashAsset, plan.withdraw],
        });
      if (plan.fund) {
        const allowance = await client.readContract({
          address: cash,
          abi: erc20Abi,
          functionName: 'allowance',
          args: [account, hub],
        });
        if (allowance < plan.fund)
          await send({ ...base, address: cash, abi: erc20Abi, functionName: 'approve', args: [hub, plan.fund] });
        await send({ ...base, address: hub, abi: hubAbi, functionName: 'fundFloat', args: [pid, plan.fund] });
      }
      for (const id of plan.retry) {
        await send({ ...base, address: hub, abi: hubAbi, functionName: 'retry', args: [id as Hex] });
        waiting.delete(id);
      }
      log(
        `hub: note ${pid}: lent ${plan.fund} more float (${plan.withdraw} taken out of the note) and retried ${plan.retry.length} subscription(s)`,
      );
    }
  }

  return async function tick() {
    const step = async (name: string, f: () => Promise<void>) =>
      f().catch((err) => log(`hub ${name}: ${err instanceof Error ? err.message.split('\n')[0] : String(err)}`));
    if (o.float !== false) {
      await step('scan', scan);
      await step('float', lend);
    }
    await step('flush', flush);
  };
}
