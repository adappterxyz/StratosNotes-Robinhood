/**
 * Deploy a program with the upgradeable loader's own instructions (create buffer, write, deploy). For when the
 * installed `solana` CLI cannot read the program file (an SBPF v3 build with a 3.x CLI).
 *   npx tsx scripts/deploy-program.ts <program.so> <program-keypair.json>
 * The payer is the upgrade authority. Safe to run again: it resumes a buffer whose keypair it saved.
 * A program that exists already is upgraded (the payer must be its upgrade authority). If the new file is larger
 * than the program's data, make room first: `solana program extend <program id> <bytes>`.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import {
  Keypair,
  PublicKey,
  SystemProgram,
  SYSVAR_CLOCK_PUBKEY,
  SYSVAR_RENT_PUBKEY,
  Transaction,
  TransactionInstruction,
} from '@solana/web3.js';
import { conn, keypair, payer, send, u64le } from './common';

const LOADER = new PublicKey('BPFLoaderUpgradeab1e11111111111111111111111');
const BUFFER_META = 37; // UpgradeableLoaderState::Buffer header
const PROGRAMDATA_META = 45;
const PROGRAM_LEN = 36;
const CHUNK = 900;

const [soPath, programKeyPath] = process.argv.slice(2);
if (!soPath || !programKeyPath) throw new Error('usage: deploy-program.ts <program.so> <program-keypair.json>');
const elf = readFileSync(soPath);
const program = keypair(programKeyPath);
const me = payer();
const u32 = (n: number) => {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(n);
  return b;
};

const upgrade = !!(await conn.getAccountInfo(program.publicKey));
const programData = PublicKey.findProgramAddressSync([program.publicKey.toBuffer()], LOADER)[0];
if (upgrade) {
  const room = (await conn.getAccountInfo(programData))!.data.length - PROGRAMDATA_META;
  if (room < elf.length)
    throw new Error(
      `the program has room for ${room} bytes, the file is ${elf.length}: extend it by ${elf.length - room} first`,
    );
}

// The buffer: its keypair is kept next to the program file until the deploy is done, to resume after a failure.
const bufferKeyPath = `${soPath}.buffer.json`;
const buffer = existsSync(bufferKeyPath) ? keypair(bufferKeyPath) : Keypair.generate();
writeFileSync(bufferKeyPath, JSON.stringify([...buffer.secretKey]), { mode: 0o600 });
const size = BUFFER_META + elf.length;
if (!(await conn.getAccountInfo(buffer.publicKey))) {
  await send(
    [
      SystemProgram.createAccount({
        fromPubkey: me.publicKey,
        newAccountPubkey: buffer.publicKey,
        lamports: await conn.getMinimumBalanceForRentExemption(size),
        space: size,
        programId: LOADER,
      }),
      new TransactionInstruction({
        programId: LOADER,
        keys: [
          { pubkey: buffer.publicKey, isSigner: false, isWritable: true },
          { pubkey: me.publicKey, isSigner: false, isWritable: false },
        ],
        data: u32(0), // InitializeBuffer
      }),
    ],
    [me, buffer],
    'buffer created',
  );
}

const writeIx = (offset: number) => {
  const bytes = elf.subarray(offset, offset + CHUNK);
  return new TransactionInstruction({
    programId: LOADER,
    keys: [
      { pubkey: buffer.publicKey, isSigner: false, isWritable: true },
      { pubkey: me.publicKey, isSigner: true, isWritable: false },
    ],
    data: Buffer.concat([u32(1), u32(offset), u64le(bytes.length), bytes]), // Write
  });
};

// Write what differs from the file, in rounds, until the buffer equals it.
for (let round = 1; round <= 8; round++) {
  const have = (await conn.getAccountInfo(buffer.publicKey, 'confirmed'))!.data.subarray(BUFFER_META);
  const todo: number[] = [];
  for (let o = 0; o < elf.length; o += CHUNK)
    if (!elf.subarray(o, o + CHUNK).equals(have.subarray(o, o + CHUNK))) todo.push(o);
  console.log(`round ${round}: ${todo.length} of ${Math.ceil(elf.length / CHUNK)} chunks to write`);
  if (!todo.length) break;
  if (round === 8) throw new Error('buffer still incomplete');
  const BATCH = Number(process.env.BATCH ?? 8);
  for (let i = 0; i < todo.length; i += BATCH) {
    const { blockhash, lastValidBlockHeight } = await conn.getLatestBlockhash('confirmed');
    let failed = '';
    const sigs: string[] = [];
    for (const o of todo.slice(i, i + BATCH)) {
      const tx = new Transaction({ feePayer: me.publicKey, blockhash, lastValidBlockHeight }).add(writeIx(o));
      tx.sign(me);
      try {
        sigs.push(await conn.sendRawTransaction(tx.serialize(), { skipPreflight: true, maxRetries: 5 }));
      } catch (e) {
        failed = String(e).slice(0, 160);
      }
    }
    // Wait until every write of the batch is confirmed (or its blockhash has expired).
    for (let t = 0; t < 40 && sigs.length; t++) {
      await new Promise((r) => setTimeout(r, 700));
      const st = await conn.getSignatureStatuses(sigs).catch(() => null);
      if (
        st &&
        st.value.every((v) => v && (v.confirmationStatus === 'confirmed' || v.confirmationStatus === 'finalized'))
      )
        break;
    }
    if (failed) console.log(`  batch at chunk ${i}: ${failed}`);
    if (i % (BATCH * 10) === 0) console.log(`  ${i}/${todo.length}`);
  }
  await new Promise((r) => setTimeout(r, 4000));
}

if (upgrade) {
  await send(
    [
      new TransactionInstruction({
        programId: LOADER,
        keys: [
          { pubkey: programData, isSigner: false, isWritable: true },
          { pubkey: program.publicKey, isSigner: false, isWritable: true },
          { pubkey: buffer.publicKey, isSigner: false, isWritable: true },
          { pubkey: me.publicKey, isSigner: false, isWritable: true }, // the buffer's lamports come back here
          { pubkey: SYSVAR_RENT_PUBKEY, isSigner: false, isWritable: false },
          { pubkey: SYSVAR_CLOCK_PUBKEY, isSigner: false, isWritable: false },
          { pubkey: me.publicKey, isSigner: true, isWritable: false },
        ],
        data: u32(3), // Upgrade
      }),
    ],
    [me],
    'upgraded',
  );
  console.log(`program ${program.publicKey.toBase58()} upgraded (${elf.length} bytes)`);
  process.exit(0);
}
await send(
  [
    SystemProgram.createAccount({
      fromPubkey: me.publicKey,
      newAccountPubkey: program.publicKey,
      lamports: await conn.getMinimumBalanceForRentExemption(PROGRAM_LEN),
      space: PROGRAM_LEN,
      programId: LOADER,
    }),
    new TransactionInstruction({
      programId: LOADER,
      keys: [
        { pubkey: me.publicKey, isSigner: true, isWritable: true },
        { pubkey: programData, isSigner: false, isWritable: true },
        { pubkey: program.publicKey, isSigner: false, isWritable: true },
        { pubkey: buffer.publicKey, isSigner: false, isWritable: true },
        { pubkey: SYSVAR_RENT_PUBKEY, isSigner: false, isWritable: false },
        { pubkey: SYSVAR_CLOCK_PUBKEY, isSigner: false, isWritable: false },
        { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
        { pubkey: me.publicKey, isSigner: true, isWritable: false },
      ],
      data: Buffer.concat([u32(2), u64le(elf.length)]), // DeployWithMaxDataLen
    }),
  ],
  [me, program],
  'deployed',
);
console.log(`program ${program.publicKey.toBase58()} (${elf.length} bytes, data ${PROGRAMDATA_META + elf.length})`);
