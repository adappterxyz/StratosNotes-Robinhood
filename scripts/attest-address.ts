/**
 * Bind an address to a verified email at the engine, signed by the verifier key (.keys/verifier.json): for a
 * contract that must pass the engine's check like an investor (the NoteHub, scripts/deploy-hub.sh). Does nothing
 * when the engine does not require emails or the address is verified for 30 more days.
 *   RPC=.. ENGINE=0x.. HOLDER=0x.. LABEL=hub@notes.markets CHAIN_ID=84532 npx tsx scripts/attest-address.ts
 * The deployer key (.keys/deployer.json) pays; anyone may submit an attestation. Keys are never printed.
 */
import { readFileSync } from 'node:fs';
import { createPublicClient, createWalletClient, encodeAbiParameters, http, keccak256, parseAbi, toHex } from 'viem';
import type { Address, Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

const env = (k: string) => {
  const v = process.env[k];
  if (!v) throw new Error(`set ${k}`);
  return v;
};
const key = (file: string) => {
  const k = JSON.parse(readFileSync(new URL(`../.keys/${file}`, import.meta.url), 'utf8'))[0].private_key as string;
  return privateKeyToAccount((k.startsWith('0x') ? k : `0x${k}`) as Hex);
};
const abi = parseAbi([
  'function requireEmail() view returns (bool)',
  'function emailOf(address) view returns (bytes32, uint64, uint64)',
  'function attestEmail(address holder, bytes32 emailHash, uint64 expiry, bytes sig)',
]);
const engine = env('ENGINE') as Address;
const holder = env('HOLDER') as Address;
const chainId = Number(env('CHAIN_ID'));
const transport = http(env('RPC'));
const chain = {
  id: chainId,
  name: 'chain',
  nativeCurrency: { name: 'ETH', symbol: 'ETH', decimals: 18 },
  rpcUrls: { default: { http: [env('RPC')] } },
};
const client = createPublicClient({ chain, transport });

if (!(await client.readContract({ address: engine, abi, functionName: 'requireEmail' }))) {
  console.log('   the engine does not require verified emails');
  process.exit(0);
}
const [, until, nonce] = await client.readContract({ address: engine, abi, functionName: 'emailOf', args: [holder] });
if (Number(until) > Date.now() / 1000 + 30 * 86_400) {
  console.log(`   ${holder} is verified already`);
  process.exit(0);
}
const verifier = key('verifier.json');
const payer = key('deployer.json');
const salt = toHex(crypto.getRandomValues(new Uint8Array(32)));
const emailHash = keccak256(encodeAbiParameters([{ type: 'bytes32' }, { type: 'string' }], [salt, env('LABEL')]));
const expiry = BigInt(Math.floor(Date.now() / 1000) + 365 * 86_400);
const sig = await verifier.signTypedData({
  domain: { name: 'notes.markets', version: '1', chainId, verifyingContract: engine },
  types: {
    EmailAttestation: [
      { name: 'holder', type: 'address' },
      { name: 'emailHash', type: 'bytes32' },
      { name: 'expiry', type: 'uint64' },
      { name: 'nonce', type: 'uint256' },
    ],
  },
  primaryType: 'EmailAttestation',
  message: { holder, emailHash, expiry, nonce },
});
const wallet = createWalletClient({ account: payer, chain, transport });
const hash = await wallet.writeContract({
  address: engine,
  abi,
  functionName: 'attestEmail',
  args: [holder, emailHash, expiry, sig],
});
await client.waitForTransactionReceipt({ hash });
console.log(`   ${holder} verified at the engine: ${hash}`);
