import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  faucetMemo,
  faucetRequestOf,
  SOLANA_MEMO_PROGRAM,
  SOLANA_SYSTEM_PROGRAM,
  base64Bytes,
  checkSolanaDeployment,
  CRE_CHAIN_NAMES,
  decodeSolanaInbox,
  decodeSolanaVault,
  pickSolana,
  servedSolana,
  solanaAccountsBody,
  solanaChainOf,
  solanaReceiptsOn,
  solanaShortfalls,
  solanaVaultAccounts,
  XSTOCKS,
  type SolanaDeployment,
} from '../src';
import { creGateways, creSolanaVaults } from '../src/served-config';

const read = <T>(rel: string): T => JSON.parse(readFileSync(new URL(rel, import.meta.url), 'utf8')) as T;
const devnet = () => read<SolanaDeployment>('../../../deployments/solana/devnet.json');
const fixture = read<{ vault: unknown; inbox: { result: { value: Array<{ data: [string, string] }> } } }>(
  './fixtures/solana-vault.json',
);

describe('the Solana deployment record', () => {
  it('the devnet record is valid and names the catalogue mint', () => {
    const d = devnet();
    expect(checkSolanaDeployment(d)).toEqual([]);
    expect(solanaChainOf(d)).toBe('solana-devnet');
    expect(d.tokens.TSLAx.mint).toBe(XSTOCKS.TSLAx.mint);
  });

  it('refuses a wrong home, an old gateway, a foreign mint and a wrong receipt symbol', () => {
    const wrongHome = devnet();
    wrongHome.home.chain = 'robinhood-testnet';
    expect(checkSolanaDeployment(wrongHome).join()).toMatch(/not open to notes on robinhood-testnet/);

    const v2 = devnet();
    v2.home.version = 2;
    expect(checkSolanaDeployment(v2).join()).toMatch(/needs HomeGatewayV3/);

    const mint = devnet();
    mint.tokens.TSLAx.mint = XSTOCKS.TSLAx.mainnetMint;
    expect(checkSolanaDeployment(mint).join()).toMatch(/not the catalogue's/);

    const sym = devnet();
    sym.tokens.TSLAx.receiptSymbol = 'TSLA.sol';
    expect(checkSolanaDeployment(sym).join()).toMatch(/receipt symbol TSLA.sol != TSLAx.sol/);

    const unknown = devnet();
    unknown.tokens.NVDAx = { ...unknown.tokens.TSLAx };
    expect(checkSolanaDeployment(unknown).join()).toMatch(/NVDAx is not a token/);

    const cluster = devnet();
    cluster.solana.cluster = 'testnet';
    expect(checkSolanaDeployment(cluster)).toEqual(['solana-testnet is not a Solana asset chain']);

    const pda = devnet();
    pda.solana.inbox = '0xabc';
    expect(checkSolanaDeployment(pda)).toContain('Solana inbox is not an address');
  });

  it('picks one record per cluster and skips an invalid one with a warning', () => {
    const bad = devnet();
    bad.home.gateway = 'nope';
    const { sols, warnings } = pickSolana([
      { file: 'a.json', data: bad },
      { file: 'b.json', data: devnet() },
      { file: 'c.json', data: devnet() },
    ]);
    expect(sols).toHaveLength(1);
    expect(warnings).toHaveLength(2);
    expect(warnings[0]).toMatch(/^a.json: skipped \(home gateway is not an address\)/);
    expect(warnings[1]).toMatch(/^c.json: skipped \(another record already serves solana-devnet\)/);
  });
});

describe('what is served and what the keeper is given', () => {
  const d = devnet();

  it('serves the receipt and the vault on the home chain only', () => {
    expect(solanaReceiptsOn([d], 'base-sepolia')).toEqual({ 'TSLAx.sol': d.tokens.TSLAx.receipt });
    expect(solanaReceiptsOn([d], 'robinhood-testnet')).toEqual({});
    expect(servedSolana([d], 'robinhood-testnet')).toEqual([]);
    const [s] = servedSolana([d], 'base-sepolia');
    expect(s).toMatchObject({
      chain: 'solana-devnet',
      rpc: 'https://api.devnet.solana.com',
      program: d.solana.program,
      gateway: d.home.gateway,
      homeSelector: d.home.selector,
      selector: d.solana.selector,
    });
    expect(s.tokens.TSLAx).toEqual({
      mint: d.tokens.TSLAx.mint,
      decimals: 8,
      tokenConfig: d.tokens.TSLAx.tokenConfig,
      vaultToken: d.tokens.TSLAx.vaultToken,
      receipt: d.tokens.TSLAx.receipt,
      receiptSymbol: 'TSLAx.sol',
      testCopy: true,
    });
    // Devnet: the faucet for the test copy is served; a record without one serves none.
    expect(s.faucet).toBe(d.solana.faucet);
    const { faucet: _f, ...noFaucet } = d.solana;
    expect(servedSolana([{ ...d, solana: noFaucet }], 'base-sepolia')[0]).not.toHaveProperty('faucet');
  });

  it("adds the Solana gateway to the keeper's flush list and one vault check per receipt", () => {
    expect(creGateways([], [d])).toEqual([
      {
        chainSelectorName: CRE_CHAIN_NAMES['base-sepolia'],
        gateway: d.home.gateway,
        maxItems: 10,
        baseGas: '250000',
        gasPerItem: '300000',
        stateBlock: 'latest',
      },
    ]);
    expect(creGateways([])).toEqual([]);
    expect(creSolanaVaults([d])).toEqual([
      {
        homeChain: CRE_CHAIN_NAMES['base-sepolia'],
        receipt: d.tokens.TSLAx.receipt,
        chain: 'solana-devnet',
        program: d.solana.program,
        mint: d.tokens.TSLAx.mint,
        tokenConfig: d.tokens.TSLAx.tokenConfig,
        vaultToken: d.tokens.TSLAx.vaultToken,
        label: 'TSLAx.sol',
        stateBlock: 'latest',
      },
    ]);
  });
});

describe('reading the vault over Solana JSON-RPC', () => {
  const ws = creSolanaVaults([devnet()]);
  const body = JSON.stringify(fixture.vault);

  it('asks for each watch’s token config and token account, finalized', () => {
    expect(JSON.parse(solanaAccountsBody(solanaVaultAccounts(ws))).params).toEqual([
      [ws[0].tokenConfig, ws[0].vaultToken],
      { encoding: 'base64', commitment: 'finalized' },
    ]);
  });

  it('decodes what is locked and what the vault holds (real devnet accounts)', () => {
    expect(decodeSolanaVault(body, ws)).toEqual([{ locked: '300000000', vaultBalance: '300000000' }]);
  });

  it('fails a watch whose accounts are missing, foreign or for another mint', () => {
    const reply = () => JSON.parse(body) as { result: { value: Array<{ owner: string; data: unknown } | null> } };
    const one = (f: (r: ReturnType<typeof reply>) => void) => {
      const r = reply();
      f(r);
      return decodeSolanaVault(JSON.stringify(r), ws)[0];
    };
    expect(one((r) => (r.result.value[0] = null))).toEqual({ error: 'Solana vault: token config no such account' });
    expect(one((r) => (r.result.value[0]!.owner = '11111111111111111111111111111111'))).toEqual({
      error: 'Solana vault: token config wrong owner',
    });
    expect(one((r) => (r.result.value[1]!.owner = ws[0].program))).toEqual({
      error: 'Solana vault: token account wrong owner',
    });
    expect(one((r) => r.result.value.reverse())).toHaveProperty('error');
    expect(decodeSolanaVault(body, [{ ...ws[0], mint: XSTOCKS.TSLAx.mainnetMint }])).toEqual([
      { error: 'Solana vault: token config is for another mint' },
    ]);
    expect(decodeSolanaVault('<html>', ws)).toEqual([{ error: 'Solana RPC: reply is not JSON' }]);
    expect(decodeSolanaVault('{"error":{"code":429}}', ws)).toEqual([
      { error: 'Solana RPC: request refused (code 429)' },
    ]);
  });

  it('reports a vault that holds less than it says, and receipts beyond what is locked', () => {
    const watch = ws[0];
    const row = (locked: string, vaultBalance: string, receiptsOutstanding: bigint) => ({
      watch,
      read: { locked, vaultBalance },
      receiptsOutstanding,
    });
    expect(solanaShortfalls([row('300', '300', 300n)])).toEqual([]);
    // In flight: locked on Solana before the receipts mint, or burned at home before the vault pays out.
    expect(solanaShortfalls([row('300', '300', 100n)])).toEqual([]);
    expect(solanaShortfalls([row('300', '250', 300n)]).map((s) => [s.kind, s.missing])).toEqual([
      ['vault-backing', 50n],
    ]);
    expect(solanaShortfalls([row('300', '300', 320n)]).map((s) => [s.kind, s.missing])).toEqual([
      ['receipts-exceed-locked', 20n],
    ]);
    expect(solanaShortfalls([{ watch, read: { error: 'x' }, receiptsOutstanding: 1n }])).toEqual([]);
  });

  it('decodes the inbox (real devnet account: one release, paid out)', () => {
    const d = devnet();
    const entries = decodeSolanaInbox(base64Bytes(fixture.inbox.result.value[0].data[0]));
    expect(entries).toEqual([
      {
        index: 0,
        id: '0xa59b63277c727cc9c1198ceb1fd152f0a1e3445c60f5964c2890442620e68229',
        to: d.solana.upgradeAuthority,
        mint: d.tokens.TSLAx.mint,
        amount: 200000000n,
        settled: true,
      },
    ]);
    expect(decodeSolanaInbox(new Uint8Array(4))).toEqual([]);
  });
});

describe('the devnet faucet request', () => {
  const faucet = 'EqefR6GMNddodeUbRhrZ72fAKDDbUcrbR1VJTNQrkCSF';
  const wallet = '9vctUgYTPtEigVq4ujM2eMvmRE58HhYQE7PwpRV57u91';
  const pay = (source: string, destination: string) => ({
    program: SOLANA_SYSTEM_PROGRAM,
    parsed: { type: 'transfer', info: { source, destination, lamports: 1 } },
  });
  const memo = (text: string) => ({ program: SOLANA_MEMO_PROGRAM, parsed: text });
  it('is a transfer to the faucet by the paying wallet, with the memo naming the token', () => {
    expect(faucetMemo('TSLAx')).toBe('notes.markets faucet TSLAx');
    const tx = { feePayer: wallet, faucet, instructions: [pay(wallet, faucet), memo(faucetMemo('TSLAx'))] };
    expect(faucetRequestOf(tx)).toEqual({ wallet, symbol: 'TSLAx' });
    // Order does not matter; other instructions (a compute budget) are ignored.
    expect(
      faucetRequestOf({
        ...tx,
        instructions: [{ program: 'ComputeBudget111111111111111111111111111111' }, ...tx.instructions.reverse()],
      }),
    ).toEqual({ wallet, symbol: 'TSLAx' });
  });
  it('is nothing else', () => {
    const ask = memo(faucetMemo('TSLAx'));
    expect(faucetRequestOf({ feePayer: wallet, faucet, instructions: [ask] })).toBeNull(); // no transfer
    expect(faucetRequestOf({ feePayer: wallet, faucet, instructions: [pay(wallet, faucet)] })).toBeNull(); // no memo
    expect(faucetRequestOf({ feePayer: wallet, faucet, instructions: [pay(wallet, wallet), ask] })).toBeNull();
    // Someone else's transfer in a transaction this wallet only pays for names nobody.
    expect(faucetRequestOf({ feePayer: wallet, faucet, instructions: [pay(faucet, faucet), ask] })).toBeNull();
    expect(faucetRequestOf({ feePayer: faucet, faucet, instructions: [pay(faucet, faucet), ask] })).toBeNull();
    for (const text of [
      'notes.markets faucet',
      'notes.markets faucet TSLAx now',
      'faucet TSLAx',
      'notes.markets faucet T$',
    ])
      expect(faucetRequestOf({ feePayer: wallet, faucet, instructions: [pay(wallet, faucet), memo(text)] })).toBeNull();
  });
});
