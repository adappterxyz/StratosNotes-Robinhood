/**
 * Drive notes_access on devnet against the real CCIP router: investing in a note from Solana
 * (docs/SOLANA.md part 2). The hub is NoteHub.sol on the note's home chain, behind its own HomeGatewayV3.
 *   npx tsx scripts/access.ts addresses                  what the hub gateway's setRemoteSvm needs, as bytes32
 *   npx tsx scripts/access.ts init <gateway 0x..>        initialize (router, home chain, hub gateway, cash mint)
 *   npx tsx scripts/access.ts set-home <gateway 0x..>    owner: change the router, the gas limit or the verifier
 *   npx tsx scripts/access.ts set-gateway <gateway 0x..> owner: serve the home chain HOME_SELECTOR through this gateway
 *                                                        (creates the home's record and inbox), or change it
 *   npx tsx scripts/access.ts homes                      the home chains served, and their gateways
 *   npx tsx scripts/access.ts state                      settings, and every note offered here
 *   npx tsx scripts/access.ts inbox                      hub messages received
 *   npx tsx scripts/access.ts apply [index] [--loop]     apply hub messages waiting in the inbox (all, or one)
 *   npx tsx scripts/access.ts subscribe <pid> <units>    pay units x price and send SUBSCRIBED home
 *   npx tsx scripts/access.ts claim <pid> <asset> [home 0x..]   claim on Solana, or to a home-chain address
 *   npx tsx scripts/access.ts position <pid> [wallet]
 * One program serves several home chains: HOME_SELECTOR picks the one a command is for (`apply` without it goes
 * through every home). The first home's accounts have no home in their addresses (FIRST_HOME_SELECTOR, Base Sepolia).
 * HOME_SELECTOR defaults to Base Sepolia, CASH_MINT to Circle's devnet USDC (the token CCIP carries to and from
 * Base Sepolia), HOME_GAS to 1,500,000 (a SUBSCRIBED costs the gateway about 775,000 on the live engine:
 * scripts/e2e-hub.sh prints it, NoteHub.t.sol bounds it; a claim paid through the CCIP route is printed there too), VERIFIER to nobody (any wallet may subscribe).
 */
import { createHash } from 'node:crypto';
import { ComputeBudgetProgram, PublicKey, SystemProgram, TransactionInstruction } from '@solana/web3.js';
import {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  NATIVE_MINT,
  TOKEN_PROGRAM_ID,
  getAssociatedTokenAddressSync,
} from '@solana/spl-token';
import { ACCESS, conn, payer, pda, send, u64le } from './common';

const ROUTER = new PublicKey(process.env.CCIP_ROUTER ?? 'Ccip842gzYHhvdDkSyi2YVCoAWPbYJoApMFzSxQroE9C');
const HOME_SELECTOR = BigInt(process.env.HOME_SELECTOR ?? '10344971235874465080'); // Base Sepolia
const GAS_LIMIT = BigInt(process.env.HOME_GAS ?? 1_500_000);
const CASH_MINT = new PublicKey(process.env.CASH_MINT ?? '4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU');
const VERIFIER = process.env.VERIFIER ? new PublicKey(process.env.VERIFIER) : PublicKey.default;

const KIND: Record<number, string> = { 16: 'OPEN', 17: 'CONFIRMED', 18: 'PROCEEDS' };
const ENTRY = 122; // kind, id, account, pid, amount, a, b, done
const FIRST_SELECTOR = BigInt(process.env.FIRST_HOME_SELECTOR ?? '10344971235874465080'); // Base Sepolia
/** Every home chain notes.markets runs: Base Sepolia, BNB Chain testnet, Robinhood Chain testnet. */
const KNOWN_HOMES = (process.env.HOME_SELECTORS ?? '10344971235874465080,13264668187771770619,2032988798112970440')
  .split(',')
  .map((x) => BigInt(x.trim()));
const state = pda([Buffer.from('state')], ACCESS);
const vault = pda([Buffer.from('vault')], ACCESS);
const sender = pda([Buffer.from('ccip_sender')], ACCESS);
/** The home's part of an address: nothing for the first home, its selector for the others. */
const tagOf = (sel: bigint) => (sel === FIRST_SELECTOR ? Buffer.alloc(0) : u64le(sel));
const homeOf = (sel: bigint) => pda([Buffer.from('home'), u64le(sel)], ACCESS);
const inboxOf = (sel: bigint) => pda([Buffer.from('inbox'), tagOf(sel)], ACCESS);
const noteOf = (pid: Buffer, sel = HOME_SELECTOR) => pda([Buffer.from('note'), tagOf(sel), pid], ACCESS);
const subOf = (nonce: bigint) => pda([Buffer.from('sub'), u64le(nonce)], ACCESS);
const positionOf = (pid: Buffer, holder: PublicKey, sel = HOME_SELECTOR) =>
  pda([Buffer.from('pos'), tagOf(sel), pid, holder.toBuffer()], ACCESS);
const inbox = inboxOf(HOME_SELECTOR);
/** The home chain a subscription account belongs to (accounts from before several homes: the first). */
const subHome = (d: Buffer) => (d.length >= 137 ? d.readBigUInt64LE(129) : FIRST_SELECTOR);
const disc = (name: string) => createHash('sha256').update(`global:${name}`).digest().subarray(0, 8);
const accountDisc = (name: string) => createHash('sha256').update(`account:${name}`).digest().subarray(0, 8);
const hex = (k: PublicKey) => `0x${k.toBuffer().toString('hex')}`;
const ro = (pubkey: PublicKey) => ({ pubkey, isSigner: false, isWritable: false });
const rw = (pubkey: PublicKey) => ({ pubkey, isSigner: false, isWritable: true });
const evm = (a: string, len: 20 | 32) => {
  const raw = Buffer.from(a.replace(/^0x/, ''), 'hex');
  if (raw.length !== 20) throw new Error(`not an EVM address: ${a}`);
  return len === 20 ? raw : Buffer.concat([Buffer.alloc(12), raw]);
};
/** A note's id as the message carries it: a 32-byte big-endian number. */
const pidBytes = (pid: string) => Buffer.from(BigInt(pid).toString(16).padStart(64, '0'), 'hex');
const pidNumber = (b: Buffer) => BigInt(`0x${b.toString('hex')}`).toString();

/** The router's ccip_send accounts for a message from `authority` to `selector`, fee in native SOL. */
async function routerAccounts(authority: PublicKey, selector: bigint) {
  const sel = u64le(selector);
  const config = pda([Buffer.from('config')], ROUTER);
  const data = (await conn.getAccountInfo(config))!.data;
  const feeQuoter = new PublicKey(data.subarray(82, 114));
  const rmn = new PublicKey(data.subarray(114, 146));
  const link = new PublicKey(data.subarray(146, 178));
  const billingSigner = pda([Buffer.from('fee_billing_signer')], ROUTER);
  return [
    ro(config),
    rw(pda([Buffer.from('dest_chain_state'), sel], ROUTER)),
    rw(pda([Buffer.from('nonce'), sel, authority.toBuffer()], ROUTER)),
    rw(authority),
    ro(SystemProgram.programId),
    ro(TOKEN_PROGRAM_ID),
    ro(NATIVE_MINT),
    ro(PublicKey.default), // no fee token account: the fee is native SOL
    rw(getAssociatedTokenAddressSync(NATIVE_MINT, billingSigner, true, TOKEN_PROGRAM_ID)),
    ro(billingSigner),
    ro(feeQuoter),
    ro(pda([Buffer.from('config')], feeQuoter)),
    ro(pda([Buffer.from('dest_chain'), sel], feeQuoter)),
    ro(pda([Buffer.from('fee_billing_token_config'), NATIVE_MINT.toBuffer()], feeQuoter)),
    ro(pda([Buffer.from('fee_billing_token_config'), link.toBuffer()], feeQuoter)),
    ro(rmn),
    ro(pda([Buffer.from('curses')], rmn)),
    ro(pda([Buffer.from('config')], rmn)),
  ];
}

async function readState() {
  const acc = await conn.getAccountInfo(state);
  if (!acc) throw new Error(`no state account ${state.toBase58()}: is notes_access initialized on this cluster?`);
  const d = acc.data;
  const extraLen = d.readUInt32LE(144);
  let o = 148 + extraLen;
  const cashMint = new PublicKey(d.subarray(o, o + 32));
  const verifier = new PublicKey(d.subarray(o + 32, o + 64));
  o += 64;
  return {
    owner: new PublicKey(d.subarray(8, 40)),
    router: new PublicKey(d.subarray(72, 104)),
    homeSelector: d.readBigUInt64LE(104),
    homeGateway: `0x${d.subarray(124, 144).toString('hex')}`,
    extraArgs: `0x${d.subarray(148, 148 + extraLen).toString('hex')}`,
    cashMint,
    verifier,
    paused: d[o] === 1,
    nonce: d.readBigUInt64LE(o + 1),
  };
}

async function tokenProgramOf(mint: PublicKey) {
  const acc = await conn.getAccountInfo(mint);
  if (!acc) throw new Error(`no mint account ${mint.toBase58()}`);
  return acc.owner;
}

type Entry = {
  index: number;
  kind: number;
  id: Buffer;
  account: Buffer;
  pid: Buffer;
  amount: bigint;
  a: bigint;
  b: bigint;
  done: boolean;
};
async function readInbox(sel = HOME_SELECTOR, missingOk = false): Promise<Entry[]> {
  const acc = await conn.getAccountInfo(inboxOf(sel));
  if (!acc && missingOk) return [];
  if (!acc) throw new Error(`no inbox account ${inboxOf(sel).toBase58()}: is home ${sel} set (set-gateway)?`);
  const d = acc.data;
  const n = d.readUInt32LE(17);
  return Array.from({ length: n }, (_, i) => {
    const e = d.subarray(21 + i * ENTRY, 21 + (i + 1) * ENTRY);
    return {
      index: i,
      kind: e[0],
      id: Buffer.from(e.subarray(1, 33)),
      account: Buffer.from(e.subarray(33, 65)),
      pid: Buffer.from(e.subarray(65, 97)),
      amount: e.readBigUInt64LE(97),
      a: e.readBigUInt64LE(105),
      b: e.readBigUInt64LE(113),
      done: e[121] === 1,
    };
  });
}

const extraArgs = () => {
  // EVM extra args: tag 0x181dcf10, then gas limit (u128 LE) and out-of-order execution on.
  const gas = Buffer.alloc(16);
  gas.writeBigUInt64LE(GAS_LIMIT);
  const extra = Buffer.concat([Buffer.from('181dcf10', 'hex'), gas, Buffer.from([1])]);
  const len = Buffer.alloc(4);
  len.writeUInt32LE(extra.length);
  return Buffer.concat([len, extra]);
};

/** Apply one hub message: an OPEN to its note, a CONFIRMED to its subscription, a PROCEEDS to its recipient. */
async function apply(e: Entry, sel = HOME_SELECTOR, me = payer()) {
  const inbox = inboxOf(sel);
  const s = await readState();
  const program = await tokenProgramOf(s.cashMint);
  const vaultToken = getAssociatedTokenAddressSync(s.cashMint, vault, true, program);
  const signer = { pubkey: me.publicKey, isSigner: true, isWritable: true };
  const label = `${KIND[e.kind]} for note ${pidNumber(e.pid)} applied (inbox ${e.index})`;
  if (e.kind === 16) {
    return send(
      [
        new TransactionInstruction({
          programId: ACCESS,
          keys: [ro(state), rw(inbox), rw(noteOf(e.pid, sel)), signer, ro(SystemProgram.programId)],
          data: Buffer.concat([disc('apply_open'), Buffer.from([e.index]), u64le(sel), e.pid]),
        }),
      ],
      [me],
      label,
    );
  }
  if (e.kind === 17) {
    // The subscription's account is named by the nonce its id ends with.
    const sub = subOf(e.id.readBigUInt64BE(24));
    const subAcc = await conn.getAccountInfo(sub);
    if (!subAcc) throw new Error(`no subscription account for id 0x${e.id.toString('hex')}`);
    const holder = new PublicKey(subAcc.data.subarray(72, 104));
    return send(
      [
        new TransactionInstruction({
          programId: ACCESS,
          keys: [
            ro(state),
            rw(sub),
            rw(inbox),
            rw(noteOf(e.pid, sel)),
            rw(positionOf(e.pid, holder, sel)),
            ro(holder),
            rw(getAssociatedTokenAddressSync(s.cashMint, holder, true, program)),
            ro(s.cashMint),
            ro(vault),
            rw(vaultToken),
            signer,
            ro(program),
            ro(ASSOCIATED_TOKEN_PROGRAM_ID),
            ro(SystemProgram.programId),
          ],
          data: Buffer.concat([disc('apply_confirmed'), Buffer.from([e.index])]),
        }),
      ],
      [me],
      `${label}: ${e.amount ? `${e.amount} unit(s) to` : 'refused, refund to'} ${holder.toBase58()}`,
    );
  }
  if (e.kind === 18) {
    const recipient = new PublicKey(e.account);
    return send(
      [
        new TransactionInstruction({
          programId: ACCESS,
          keys: [
            ro(state),
            rw(inbox),
            rw(noteOf(e.pid, sel)),
            ro(recipient),
            rw(getAssociatedTokenAddressSync(s.cashMint, recipient, true, program)),
            ro(s.cashMint),
            ro(vault),
            rw(vaultToken),
            signer,
            ro(program),
            ro(ASSOCIATED_TOKEN_PROGRAM_ID),
            ro(SystemProgram.programId),
          ],
          data: Buffer.concat([disc('apply_proceeds'), Buffer.from([e.index]), u64le(sel)]),
        }),
      ],
      [me],
      `${label}: ${e.amount} to ${recipient.toBase58()}`,
    );
  }
  throw new Error(`inbox ${e.index}: unknown kind ${e.kind}`);
}

/** Apply everything waiting; a message that fails is logged and left for the next pass. */
export async function applyWaiting(homes: bigint[] = process.env.HOME_SELECTOR ? [HOME_SELECTOR] : KNOWN_HOMES) {
  let done = 0;
  for (const sel of homes) {
    for (const e of (await readInbox(sel, true)).filter((x) => !x.done)) {
      try {
        await apply(e, sel);
        done++;
      } catch (err) {
        console.log(
          `home ${sel} inbox ${e.index} (${KIND[e.kind] ?? e.kind}) not applied: ${(err as Error).message.split('\n')[0]}`,
        );
      }
    }
  }
  return done;
}

const [cmd, ...args] = process.argv.slice(2);

if (cmd === 'addresses') {
  console.log(
    JSON.stringify(
      {
        program: ACCESS.toBase58(),
        programBytes32: hex(ACCESS),
        sender: sender.toBase58(),
        senderBytes32: hex(sender),
        state: state.toBase58(),
        homeSelector: HOME_SELECTOR.toString(),
        home: homeOf(HOME_SELECTOR).toBase58(),
        inbox: inbox.toBase58(),
        vault: vault.toBase58(),
        // What a hub message's delivery names, in the program's order: state, the home's record, its inbox (writable).
        accounts: [hex(state), hex(homeOf(HOME_SELECTOR)), hex(inbox)],
        writableBitmap: 4,
        cashMint: CASH_MINT.toBase58(),
        cashMintBytes32: hex(CASH_MINT),
      },
      null,
      2,
    ),
  );
} else if (cmd === 'init' || cmd === 'set-home') {
  const me = payer();
  const settings = Buffer.concat([
    ROUTER.toBuffer(),
    u64le(FIRST_SELECTOR),
    evm(args[0], 32),
    extraArgs(),
    VERIFIER.toBuffer(),
  ]);
  if (cmd === 'init') {
    const program = await tokenProgramOf(CASH_MINT);
    await send(
      [
        new TransactionInstruction({
          programId: ACCESS,
          keys: [
            rw(state),
            rw(inbox),
            rw(sender),
            ro(vault),
            ro(CASH_MINT),
            rw(getAssociatedTokenAddressSync(CASH_MINT, vault, true, program)),
            { pubkey: me.publicKey, isSigner: true, isWritable: true },
            ro(program),
            ro(ASSOCIATED_TOKEN_PROGRAM_ID),
            ro(SystemProgram.programId),
          ],
          data: Buffer.concat([disc('initialize'), settings]),
        }),
      ],
      [me],
      'initialized',
    );
  } else {
    await send(
      [
        new TransactionInstruction({
          programId: ACCESS,
          keys: [rw(state), { pubkey: me.publicKey, isSigner: true, isWritable: false }],
          data: Buffer.concat([disc('set_home'), settings]),
        }),
      ],
      [me],
      'home set',
    );
  }
} else if (cmd === 'set-gateway') {
  const me = payer();
  await send(
    [
      new TransactionInstruction({
        programId: ACCESS,
        keys: [
          ro(state),
          rw(homeOf(HOME_SELECTOR)),
          rw(inbox),
          { pubkey: me.publicKey, isSigner: true, isWritable: true },
          ro(SystemProgram.programId),
        ],
        data: Buffer.concat([disc('set_gateway'), u64le(HOME_SELECTOR), evm(args[0], 32), extraArgs()]),
      }),
    ],
    [me],
    `home ${HOME_SELECTOR} is served through ${args[0]}`,
  );
} else if (cmd === 'homes') {
  for (const sel of KNOWN_HOMES) {
    const acc = await conn.getAccountInfo(homeOf(sel));
    console.log(
      sel.toString(),
      acc ? `gateway 0x${acc.data.subarray(28, 48).toString('hex')}, inbox ${inboxOf(sel).toBase58()}` : 'not served',
    );
  }
} else if (cmd === 'state') {
  const s = await readState();
  console.log({
    ...s,
    owner: s.owner.toBase58(),
    router: s.router.toBase58(),
    homeSelector: s.homeSelector.toString(),
    cashMint: s.cashMint.toBase58(),
    verifier: s.verifier.equals(PublicKey.default) ? 'none (any wallet may subscribe)' : s.verifier.toBase58(),
    nonce: s.nonce.toString(),
  });
  const notes = await conn.getProgramAccounts(ACCESS, {
    filters: [{ memcmp: { offset: 0, bytes: accountDisc('Note').toString('base64'), encoding: 'base64' } }],
  });
  for (const { account } of notes) {
    const d = account.data;
    console.log('note', pidNumber(Buffer.from(d.subarray(8, 40))), {
      price: d.readBigUInt64LE(40).toString(),
      cap: d.readBigUInt64LE(48).toString(),
      closesAt: new Date(Number(d.readBigInt64LE(56)) * 1000).toISOString(),
      sold: d.readBigUInt64LE(64).toString(),
      pending: d.readBigUInt64LE(72).toString(),
      proceeds: d.readBigUInt64LE(80).toString(),
    });
  }
  if (!notes.length) console.log('no note offered here yet');
} else if (cmd === 'inbox') {
  const entries = await readInbox();
  for (const e of entries)
    console.log(e.index, {
      kind: KIND[e.kind] ?? e.kind,
      id: `0x${e.id.toString('hex')}`,
      account: e.account.every((x) => x === 0) ? '' : new PublicKey(e.account).toBase58(),
      pid: pidNumber(e.pid),
      amount: e.amount.toString(),
      a: e.a.toString(),
      b: e.b.toString(),
      done: e.done,
    });
  if (!entries.length) console.log('inbox empty');
} else if (cmd === 'apply') {
  const loop = args.includes('--loop');
  const index = args.find((a) => /^\d+$/.test(a));
  if (index !== undefined) {
    const e = (await readInbox())[Number(index)];
    if (!e || e.done) throw new Error(`nothing waiting at inbox ${index} of home ${HOME_SELECTOR}`);
    await apply(e);
  } else {
    for (;;) {
      const n = await applyWaiting().catch((err) => (console.log((err as Error).message), 0));
      if (!loop) {
        if (!n) console.log('nothing applied');
        break;
      }
      await new Promise((r) => setTimeout(r, Number(process.env.INTERVAL ?? 60) * 1000));
    }
  }
} else if (cmd === 'subscribe') {
  const me = payer();
  const s = await readState();
  const pid = pidBytes(args[0]);
  const units = BigInt(args[1]);
  const maxFee = BigInt(process.env.MAX_FEE ?? 100_000_000); // 0.1 SOL
  const program = await tokenProgramOf(s.cashMint);
  const attestation = pda([Buffer.from('attest'), me.publicKey.toBuffer()], ACCESS);
  const attested = !s.verifier.equals(PublicKey.default) && (await conn.getAccountInfo(attestation));
  const keys = [
    rw(state),
    ro(homeOf(HOME_SELECTOR)),
    rw(noteOf(pid)),
    rw(subOf(s.nonce + 1n)),
    ro(attested ? attestation : ACCESS), // the program id stands for "no attestation account"
    ro(s.cashMint),
    rw(getAssociatedTokenAddressSync(s.cashMint, me.publicKey, false, program)),
    rw(getAssociatedTokenAddressSync(s.cashMint, vault, true, program)),
    ro(vault),
    rw(sender),
    { pubkey: me.publicKey, isSigner: true, isWritable: true },
    ro(s.router),
    ro(program),
    ro(SystemProgram.programId),
    ...(await routerAccounts(sender, HOME_SELECTOR)),
  ];
  await send(
    [
      ComputeBudgetProgram.setComputeUnitLimit({ units: 400_000 }),
      new TransactionInstruction({
        programId: ACCESS,
        keys,
        data: Buffer.concat([disc('subscribe'), u64le(HOME_SELECTOR), pid, u64le(units), u64le(maxFee)]),
      }),
    ],
    [me],
    `subscribed to ${units} unit(s) of note ${args[0]} (subscription ${s.nonce + 1n})`,
  );
} else if (cmd === 'claim') {
  const me = payer();
  const s = await readState();
  const pid = pidBytes(args[0]);
  const maxFee = BigInt(process.env.MAX_FEE ?? 100_000_000);
  const home = args[2] ? evm(args[2], 20) : Buffer.alloc(20);
  await send(
    [
      ComputeBudgetProgram.setComputeUnitLimit({ units: 400_000 }),
      new TransactionInstruction({
        programId: ACCESS,
        keys: [
          rw(state),
          ro(homeOf(HOME_SELECTOR)),
          ro(positionOf(pid, me.publicKey)),
          rw(sender),
          { pubkey: me.publicKey, isSigner: true, isWritable: true },
          ro(s.router),
          ro(SystemProgram.programId),
          ...(await routerAccounts(sender, HOME_SELECTOR)),
        ],
        data: Buffer.concat([
          disc('claim'),
          u64le(HOME_SELECTOR),
          pid,
          Buffer.from([Number(args[1])]),
          home,
          u64le(maxFee),
        ]),
      }),
    ],
    [me],
    `claim sent for note ${args[0]}, asset ${args[1]}${args[2] ? `, to ${args[2]} at home` : ', paid on Solana'}`,
  );
} else if (cmd === 'cancel') {
  // cancel <nonce>: the subscription's number (printed by `subscribe`). The hub's answer refunds it, or gives the units.
  const me = payer();
  const s = await readState();
  const maxFee = BigInt(process.env.MAX_FEE ?? 100_000_000);
  const subAcc = await conn.getAccountInfo(subOf(BigInt(args[0])));
  if (!subAcc) throw new Error(`no subscription ${args[0]}`);
  const sel = subHome(subAcc.data);
  await send(
    [
      ComputeBudgetProgram.setComputeUnitLimit({ units: 400_000 }),
      new TransactionInstruction({
        programId: ACCESS,
        keys: [
          ro(state),
          rw(subOf(BigInt(args[0]))),
          ro(homeOf(sel)),
          rw(sender),
          { pubkey: me.publicKey, isSigner: true, isWritable: true },
          ro(s.router),
          ro(SystemProgram.programId),
          ...(await routerAccounts(sender, sel)),
        ],
        data: Buffer.concat([disc('cancel'), u64le(maxFee)]),
      }),
    ],
    [me],
    `asked the hub to cancel subscription ${args[0]}`,
  );
} else if (cmd === 'position') {
  const pid = pidBytes(args[0]);
  const holder = args[1] ? new PublicKey(args[1]) : payer().publicKey;
  const acc = await conn.getAccountInfo(positionOf(pid, holder));
  console.log(`${holder.toBase58()} holds ${acc ? acc.data.readBigUInt64LE(72) : 0n} unit(s) of note ${args[0]}`);
} else {
  console.log(
    'commands: addresses | init <gateway> | set-home <gateway> | set-gateway <gateway> | homes | state | inbox | apply [index] [--loop] | subscribe <pid> <units> | claim <pid> <asset> [home] | cancel <subscription number> | position <pid> [wallet]',
  );
}
