#!/usr/bin/env bash
# BNB Chain testnet notes settle in a test USDT in place of nmUSD (docs/BNB-CHAIN.md): deploy notes.markets' TestUsdt
# (symbol USDT, 18 decimals as on BNB Chain mainnet; NOT Tether's token, no value), list it at the faucet already
# there, and replace nmUSD.bnb by USDT.bnb as the dollar collateral locked on BNB Chain for notes on Robinhood Chain
# and Base (the BNB vault allows USDT, each home gateway registers the receipt). nmUSD stays known as the cash of the
# notes issued before (retiredCash); nothing of it is locked cross-chain when this runs (checked).
#
#   REHEARSAL=1 bash scripts/deploy-bnb-usdt.sh   # the same on anvil forks of the three chains; touches nothing live
#   bash scripts/deploy-bnb-usdt.sh               # live (needs .keys/deployer.json: the owner of the faucet, the
#                                                 # vaults and the gateways; gas on all three chains)
#
# A rehearsal impersonates the live owner on the forks and writes only under deployments/local/rehearsal/; core's
# addresses file is applied for the checks and restored on exit. Live: refuses if the record already has a
# retiredCash (USDT is deployed). After a live run: commit the records and bnb-stocks.deployed.ts, redeploy the Worker,
# restart the keeper and the issuer bots.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"
export PATH="$HOME/.foundry/bin:$PATH"
REHEARSAL="${REHEARSAL:-0}"
RPC_BNB="${RPC_BNB_TESTNET:-https://bsc-testnet-rpc.publicnode.com}"
RPC_RH="${RPC_ROBINHOOD_TESTNET:-https://rpc.testnet.chain.robinhood.com}"
RPC_BASE="${RPC_BASE_SEPOLIA:-https://base-sepolia-rpc.publicnode.com}"
CORE_FILE="packages/core/src/products/bnb-stocks.deployed.ts"
LIVE_RECORD="deployments/bnb-stocks/bnb-testnet.json"
[ -f "$LIVE_RECORD" ] || { echo "no $LIVE_RECORD: deploy BNB Chain testnet first (scripts/deploy-bnb.sh)"; exit 1; }
python3 -c "import json,sys;sys.exit(1 if 'retiredCash' in json.load(open('$LIVE_RECORD')) else 0)" \
  || { [ "$REHEARSAL" = "1" ] || { echo "$LIVE_RECORD already has a retiredCash: USDT is deployed"; exit 1; }; }
OWNER="$(python3 -c "import json;print(json.load(open('$LIVE_RECORD'))['owner'])")"
FAUCET="$(python3 -c "import json;print(json.load(open('$LIVE_RECORD'))['faucet'])")"
NMUSD="$(python3 -c "import json;r=json.load(open('$LIVE_RECORD'));print(r.get('retiredCash', r['cash']))")"

OUTBASE="deployments"
[ "$REHEARSAL" = "1" ] && OUTBASE="deployments/local/rehearsal"
RECORD="$OUTBASE/bnb-stocks/bnb-testnet.json"
STEPS="$ROOT/$OUTBASE/bnb-stocks/usdt-steps"
rm -rf "$STEPS"; mkdir -p "$STEPS" "$OUTBASE/crosschain"

PIDS=()
CORE_BACKUP=""
cleanup() {
  for p in "${PIDS[@]:-}"; do [ -n "$p" ] && kill "$p" 2>/dev/null || true; done
  if [ -n "$CORE_BACKUP" ] && [ -f "$CORE_BACKUP" ]; then cp "$CORE_BACKUP" "$ROOT/$CORE_FILE" && rm -f "$CORE_BACKUP"; fi
}
trap cleanup EXIT
fork() { # chain id, upstream rpc, port -> sets FORK_URL
  anvil --fork-url "$2" --chain-id "$1" --port "$3" --silent & PIDS+=($!)
  for _ in $(seq 1 60); do cast chain-id --rpc-url "http://127.0.0.1:$3" >/dev/null 2>&1 && break; sleep 1; done
  FORK_URL="http://127.0.0.1:$3"
}
signer=()
if [ "$REHEARSAL" = "1" ]; then
  fork 97 "$RPC_BNB" 28811; RPC_BNB="$FORK_URL"
  fork 46630 "$RPC_RH" 28812; RPC_RH="$FORK_URL"
  fork 84532 "$RPC_BASE" 28813; RPC_BASE="$FORK_URL"
  for r in "$RPC_BNB" "$RPC_RH" "$RPC_BASE"; do
    cast rpc anvil_impersonateAccount "$OWNER" --rpc-url "$r" >/dev/null
    cast rpc anvil_setBalance "$OWNER" 0xDE0B6B3A7640000 --rpc-url "$r" >/dev/null
  done
  signer=(--unlocked --sender "$OWNER")
  CORE_BACKUP="$(mktemp)"; cp "$CORE_FILE" "$CORE_BACKUP"
  echo "rehearsal: forks of the three chains, acting as the owner $OWNER"
else
  [ -f .keys/deployer.json ] || { echo "missing .keys/deployer.json"; exit 1; }
  DEPLOYER="$(python3 -c "import json;print(json.load(open('.keys/deployer.json'))[0]['address'])")"
  [ "${DEPLOYER,,}" = "${OWNER,,}" ] || { echo "the deployer $DEPLOYER does not own the BNB tokens ($OWNER)"; exit 1; }
fi
deployer_key() { python3 -c "import json;k=json.load(open('$ROOT/.keys/deployer.json'))[0]['private_key'];print(k if k.startswith('0x') else '0x'+k)"; }
[ "$(cast chain-id --rpc-url "$RPC_BNB")" = "97" ] || { echo "RPC $RPC_BNB is not BNB Chain testnet"; exit 1; }
[ "$(cast chain-id --rpc-url "$RPC_RH")" = "46630" ] || { echo "RPC $RPC_RH is not Robinhood Chain testnet"; exit 1; }
[ "$(cast chain-id --rpc-url "$RPC_BASE")" = "84532" ] || { echo "RPC $RPC_BASE is not Base Sepolia"; exit 1; }
rpc_of() { case "$1" in robinhood-testnet) echo "$RPC_RH";; base-sepolia) echo "$RPC_BASE";; esac; }
script() { # rpc, script, log name, env assignments run in a subshell
  (cd packages/evm-engine && { [ "$REHEARSAL" = "1" ] || export DEPLOYER_KEY="$(deployer_key)"; } && \
    forge script "script/$2" --rpc-url "$1" --broadcast --slow "${signer[@]}" > "$STEPS/$3.log" 2>&1) \
    || { echo "$3 failed (see $STEPS/$3.log)"; exit 1; }
}

echo "== 0/3 nothing of nmUSD is locked cross-chain"
for home in robinhood-testnet base-sepolia; do
  XC="deployments/crosschain/$home.json"
  VAULT="$(python3 -c "import json;x=json.load(open('$XC'));print([r for r in x['remotes'] if r['chain']=='bnb-testnet'][0]['vault'])")"
  held="$(cast call "$NMUSD" 'balanceOf(address)(uint256)' "$VAULT" --rpc-url "$RPC_BNB" | cut -d' ' -f1)"
  [ "$held" = "0" ] || { echo "the BNB vault $VAULT behind $home still holds $held nmUSD: release it first"; exit 1; }
done

echo "== 1/3 USDT on BNB Chain testnet, listed at the faucet $FAUCET"
export FAUCET OUT="$STEPS/usdt.json"
script "$RPC_BNB" DeployBnbUsdt.s.sol usdt
npx tsx scripts/bnb-stocks.ts set-usdt "$LIVE_RECORD" "$STEPS/usdt.json" "$RECORD"
npx tsx scripts/bnb-stocks.ts apply "$RECORD"
USDT="$(python3 -c "import json;print(json.load(open('$RECORD'))['cash'])")"
[ "$(cast call "$USDT" 'symbol()(string)' --rpc-url "$RPC_BNB" | tr -d '"')" = "USDT" ] || { echo "symbol mismatch"; exit 1; }
[ "$(cast call "$USDT" 'decimals()(uint8)' --rpc-url "$RPC_BNB")" = "18" ] || { echo "decimals mismatch"; exit 1; }
[ "$(cast call "$USDT" 'minter(address)(bool)' "$FAUCET" --rpc-url "$RPC_BNB")" = "true" ] || { echo "the faucet is not a minter"; exit 1; }
echo "   USDT $USDT (18 decimals)"
if [ "$REHEARSAL" = "1" ]; then
  ANVIL_KEY2=0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a
  A2="$(cast wallet address "$ANVIL_KEY2")"
  cast rpc anvil_setBalance "$A2" 0xDE0B6B3A7640000 --rpc-url "$RPC_BNB" >/dev/null
  cast send "$FAUCET" 'claim(address)' "$USDT" --private-key "$ANVIL_KEY2" --rpc-url "$RPC_BNB" >/dev/null
  echo "   faucet claim: $(cast call "$USDT" 'balanceOf(address)(uint256)' "$A2" --rpc-url "$RPC_BNB" | cut -d' ' -f1) base units (10,000 USDT)"
fi

n=2
for home in robinhood-testnet base-sepolia; do
  XC="deployments/crosschain/$home.json"
  VAULT="$(python3 -c "import json;x=json.load(open('$XC'));print([r for r in x['remotes'] if r['chain']=='bnb-testnet'][0]['vault'])")"
  GATEWAY="$(python3 -c "import json;print(json.load(open('$XC'))['home']['gateway'])")"
  echo "== $n/3 $home notes: the BNB vault $VAULT allows USDT, the gateway $GATEWAY registers USDT.bnb"
  ( export ROLE=allow CHAIN=bnb-testnet VAULT TOKENS="$USDT" OUT=""; script "$RPC_BNB" DeployCrossChain.s.sol "allow-$home" )
  ( export ROLE=receipts CHAIN="$home" GATEWAY REMOTE=bnb-testnet TOKENS="$USDT" DECIMALS=18 SYMBOLS=USDT.bnb OUT="$STEPS/receipts-$home.json"
    script "$(rpc_of "$home")" DeployCrossChain.s.sol "receipts-$home" )
  [ "$(cast call "$VAULT" 'allowedToken(address)(bool)' "$USDT" --rpc-url "$RPC_BNB")" = "true" ] || { echo "the vault does not allow USDT"; exit 1; }
  npx tsx scripts/bnb-stocks.ts usdt-assemble "$XC" "$STEPS/receipts-$home.json" "$OUTBASE/crosschain/$home.json"
  n=$((n+1))
done

if [ "$REHEARSAL" != "1" ]; then
  npx tsx scripts/cre-config.ts staging
  npx tsx scripts/server-config.ts
fi
echo "done: $RECORD"
