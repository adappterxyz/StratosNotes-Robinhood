// pm2 processes for the live demo on this server (docs/DEPLOY.md):
//   pm2 start ops/ecosystem.config.cjs
// Secrets come from .env.server at the repo root (gitignored, mode 600): DATABASE_URL, SN_PROXY_SECRET.
// Nothing secret is written here.
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const envFile = path.join(root, '.env.server');
const secrets = {};
if (fs.existsSync(envFile)) {
  for (const line of fs.readFileSync(envFile, 'utf8').split('\n')) {
    const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/.exec(line);
    if (m) secrets[m[1]] = m[2].replace(/^['"]|['"]$/g, '');
  }
}

// The issuer's side of the demo notes (scripts/issuer-bot.ts) on Robinhood Chain testnet: funds each payment as it
// falls due (one bot per note chain: Robinhood Chain testnet and Base Sepolia). MISS (e.g. "5:1") leaves a payment unfunded to show a default. Not started until the deployment file
// names an engine (it is a placeholder before the fresh deploy).
const RPCS = {
  'robinhood-testnet': ['https://rpc.testnet.chain.robinhood.com', 46630],
  'base-sepolia': ['https://base-sepolia-rpc.publicnode.com', 84532],
  'bnb-testnet': ['https://bsc-testnet-rpc.publicnode.com', 97],
};
const issuerBots = Object.entries(RPCS).flatMap(([chain, [rpc, id]]) => {
  const file = path.join(root, 'deployments', `${chain}.json`);
  if (!fs.existsSync(file)) return [];
  const dep = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!dep.engine) return [];
  return [{
    name: `sn-rh-issuer-${chain}`,
    cwd: root,
    script: 'npx',
    args: 'tsx scripts/issuer-bot.ts',
    env: { RPC: rpc, CHAIN_ID: String(id), ENGINE: dep.engine, LENS: dep.lens, FROM_BLOCK: String(dep.block ?? 0), ISSUER_KEY_FILE: '.keys/deployer.json', MINT: '1', INTERVAL: '20', MISS: process.env.MISS ?? '', STATE_API: process.env.STATE_API ?? 'https://notes.markets' },
    restart_delay: 10000,
  }];
});

// Collateral locked on Solana (docs/SOLANA.md): pay out the releases Chainlink CCIP writes to the vault's inbox
// (solana/scripts/settler.ts; permissionless, the key in ~/.config/solana/id.json or SOLANA_KEY pays the fees).
// Started only when a Solana deployment record exists and the paying key is on this machine.
const solanaKey = process.env.SOLANA_KEY ?? path.join(require('node:os').homedir(), '.config/solana/id.json');
const solanaSettler =
  fs.existsSync(path.join(root, 'deployments/solana/devnet.json')) && fs.existsSync(solanaKey)
    ? [{
        name: 'sn-rh-solana-settler',
        cwd: path.join(root, 'solana'),
        script: 'npx',
        args: 'tsx scripts/settler.ts',
        env: { SOLANA_KEY: solanaKey, INTERVAL: '60' },
        restart_delay: 10000,
      }]
    : [];

// Investing from Solana (docs/SOLANA.md part 2): apply the hub's messages the notes_access program has received
// (a note opened there, units confirmed or a refund, proceeds to the sponsor). Permissionless, like the settler;
// the same key pays. Started only when the record has an `access` part.
const hasAccess = (() => {
  try {
    return !!JSON.parse(fs.readFileSync(path.join(root, 'deployments/solana/devnet.json'), 'utf8')).access;
  } catch {
    return false;
  }
})();
const solanaAccess =
  hasAccess && fs.existsSync(solanaKey)
    ? [{
        name: 'sn-rh-solana-access',
        cwd: path.join(root, 'solana'),
        script: 'npx',
        args: 'tsx scripts/access.ts apply --loop',
        env: { SOLANA_KEY: solanaKey, INTERVAL: '60' },
        restart_delay: 10000,
      }]
    : [];

// The devnet faucet for the test copies of xStocks (solana/scripts/faucet.ts): mints to a wallet that asks on-chain.
// The key is the test copies' mint authority; started only when the record names it as the faucet.
const hasFaucet = (() => {
  try {
    return !!JSON.parse(fs.readFileSync(path.join(root, 'deployments/solana/devnet.json'), 'utf8')).solana.faucet;
  } catch {
    return false;
  }
})();
const solanaFaucet =
  hasFaucet && fs.existsSync(solanaKey)
    ? [{
        name: 'sn-rh-solana-faucet',
        cwd: path.join(root, 'solana'),
        script: 'npx',
        args: 'tsx scripts/faucet.ts',
        env: { SOLANA_KEY: solanaKey, INTERVAL: '20' },
        restart_delay: 10000,
      }]
    : [];

// The floats that pay claims across the EVM chains (scripts/floats.ts bot): prints every float's and hub's balance when
// it changes, with a NEEDS YOU line when one runs low, and pays recipients a float owed while it was short. It never
// tops a float up. Started only when a float is deployed.
const floatsBot = fs.existsSync(path.join(root, 'deployments/floats.json'))
  ? [{
      name: 'sn-rh-floats',
      cwd: root,
      script: 'npx',
      args: 'tsx scripts/floats.ts bot',
      env: {
        KEY_FILE: '.keys/deployer.json',
        WATCH_SECONDS: '300',
        ...Object.fromEntries(
          Object.entries(RPCS).map(([chain, [rpc]]) => [`RPC_${chain.toUpperCase().replace(/-/g, '_')}`, rpc]),
        ),
      },
      restart_delay: 10000,
    }]
  : [];

module.exports = {
  apps: [
    ...issuerBots,
    ...floatsBot,
    ...solanaSettler,
    ...solanaAccess,
    ...solanaFaucet,
    // The indexer and the API run in the notes.markets Worker on Cloudflare D1 (services/edge); nothing to run here.
    {
      name: 'sn-rh-keeper',
      cwd: root,
      script: 'scripts/keeper-loop.sh',
      interpreter: 'bash',
      restart_delay: 10000,
    },
  ],
};
