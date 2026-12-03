#!/usr/bin/env bash
# End to end on a local fork of Base Sepolia: a note backed by an xStock locked on Solana devnet (docs/SOLANA.md).
#
# The fork carries the live engine, the v3 gateway and the TSLAx.sol receipts the demo issuer already holds (minted
# by a real lock on Solana devnet). The demo issuer pledges them into a short note, two investors subscribe, and the
# fallback keeper drives the note to maturity, valuing the collateral as
#   TSLA feed (Robinhood Chain mainnet) x the TSLAx mint's multiplier (Solana devnet, over JSON-RPC)
#                                       / Robinhood's TSLA token multiplier.
# At the end the receipts leave the engine, burn, and the gateway holds the release for the issuer's Solana address.
# Nothing is sent to a live chain: Circle's test USDC is written into the fork's storage for the demo wallets.
#
#   bash scripts/e2e-solana-collateral.sh            # needs anvil, cast; keys in .keys/ (never printed)
#   PLEDGE=3 STRIKE_IN=150 OBS_EVERY=150 bash scripts/e2e-solana-collateral.sh
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"
export PATH="$HOME/.foundry/bin:$PATH"
STRIKE_IN="${STRIKE_IN:-150}"
OBS_EVERY="${OBS_EVERY:-150}"
export LAG="${LAG:-$((OBS_EVERY * 7 / 15))}" GRACE="${GRACE:-$((OBS_EVERY * 7 / 15))}"
PLEDGE="${PLEDGE:-3}"
WORK="$ROOT/deployments/local/solana"
mkdir -p "$WORK"
cp deployments/base-sepolia.json "$WORK/base-sepolia.json"

j() { python3 -c "import json,sys;d=json.load(open(sys.argv[1]));
for k in sys.argv[2].split('.'): d=d[k]
print(d)" "$1" "$2"; }
ENGINE="$(j deployments/base-sepolia.json engine)"
LENS="$(j deployments/base-sepolia.json lens)"
GATEWAY="$(j deployments/solana/devnet.json home.gateway)"
RECEIPT="$(j deployments/solana/devnet.json tokens.TSLAx.receipt)"
SOL_SELECTOR="$(j deployments/solana/devnet.json solana.selector)"
SOL_WALLET="$(j deployments/solana/devnet.json solana.upgradeAuthority)"
USDC="$(npx tsx -e "import { CASH_TOKENS } from './packages/core/src/index'; console.log(CASH_TOKENS['base-sepolia'])")"
ISSUER="$(python3 -c "import json;print(json.load(open('.keys/deployer.json'))[0]['address'])")"
read -r KEY9 ADDR9 < <(npx tsx -e "import { keyOf, acct } from '$ROOT/scripts/e2e/lib'; console.log(keyOf(9), acct(9).address)")

kill_tree() { local c; for c in $(pgrep -P "$1" 2>/dev/null); do kill_tree "$c"; done; kill "$1" 2>/dev/null || true; }
cleanup() {
  for f in "$WORK"/*.pid; do [ -f "$f" ] && kill_tree "$(cat "$f")"; rm -f "$f"; done
  rm -f "$WORK/fallback.key"
}
trap cleanup EXIT

PORT="$(python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1]); s.close()')"
RPC="http://127.0.0.1:$PORT"
anvil --fork-url "${FORK_URL:-https://base-sepolia-rpc.publicnode.com}" --chain-id 84532 --port "$PORT" --block-time 2 \
  --gas-limit 30000000 > "$WORK/anvil.log" 2>&1 &
echo $! > "$WORK/anvil.pid"
for _ in $(seq 1 60); do cast chain-id --rpc-url "$RPC" >/dev/null 2>&1 && break; sleep 1; done
HEAD="$(cast block-number --rpc-url "$RPC")"
echo "== Base Sepolia fork :$PORT at block $HEAD"

HELD="$(cast call "$RECEIPT" 'balanceOf(address)(uint256)' "$ISSUER" --rpc-url "$RPC" | awk '{print $1}')"
echo "issuer holds $(python3 -c "print($HELD/1e8)") TSLAx.sol (receipt $RECEIPT)"

# Circle's USDC keeps balances in mapping slot 9: give the issuer test dollars on the fork only.
slot="$(cast index address "$ISSUER" 9)"
cast rpc anvil_setStorageAt "$USDC" "$slot" "$(cast to-uint256 1000000000000)" --rpc-url "$RPC" >/dev/null
[ "$(cast call "$USDC" 'balanceOf(address)(uint256)' "$ISSUER" --rpc-url "$RPC" | awk '{print $1}')" = "1000000000000" ] \
  || { echo "could not set the fork's USDC balance" >&2; exit 1; }

# As the owner (impersonated on the fork): let the local fallback keeper report, and register the issuer's Solana
# address so its release is queued, not parked.
as_issuer() { cast send "$@" --from "$ISSUER" --unlocked --rpc-url "$RPC" >/dev/null; }
cast rpc anvil_impersonateAccount "$ISSUER" --rpc-url "$RPC" >/dev/null
as_issuer "$ENGINE" 'setFallbackReporter(address)' "$ADDR9"
TO="$(npx tsx -e "import { solanaToBytes32 } from './packages/core/src/index'; console.log(solanaToBytes32('$SOL_WALLET'))")"
as_issuer "$GATEWAY" 'setReleaseAddress(uint64,bytes32)' "$SOL_SELECTOR" "$TO"
cast rpc anvil_stopImpersonatingAccount "$ISSUER" --rpc-url "$RPC" >/dev/null
cast rpc anvil_setBalance "$ADDR9" 0x56BC75E2D63100000 --rpc-url "$RPC" >/dev/null

echo "== issue"
RPC="$RPC" CHAIN=base-sepolia DEPLOY_DIR="$WORK" NOTE=equity COLLATERAL=TSLAx PLEDGE="$PLEDGE" SUBS="${SUBS:-100,50}" \
  UNSOLD="${UNSOLD:-150}" STRIKE_IN="$STRIKE_IN" OBS_EVERY="$OBS_EVERY" npx tsx scripts/seed-note.ts | tail -3
NOTE_JSON="$(ls -t "$WORK"/notes/base-sepolia-*.json | head -1)"
PID="$(j "$NOTE_JSON" pid)"

RPC="$RPC" CHAIN_ID=84532 ENGINE="$ENGINE" LENS="$LENS" FROM_BLOCK="$HEAD" GATEWAY="$GATEWAY" GATEWAY_FROM_BLOCK="$HEAD" \
  ISSUER_KEY_FILE="$ROOT/.keys/deployer.json" PIDS="$PID" INTERVAL=4 npx tsx scripts/issuer-bot.ts >> "$WORK/issuer-bot.log" 2>&1 &
echo $! > "$WORK/issuer-bot.pid"

cat > "$WORK/keeper-fallback.json" <<JSON
{ "chain": { "name": "base-sepolia-fork", "chainId": 84532, "rpc": "$RPC", "engine": "$ENGINE", "lens": "$LENS" },
  "blockTag": "latest", "finalityAllowanceSec": 1800, "maxReportsPerRun": 5, "gasLimit": "8000000" }
JSON
echo "$KEY9" > "$WORK/fallback.key"
chmod 600 "$WORK/fallback.key"

echo "== keeper (fallback) until the note completes"
: > "$WORK/fallback.log"
for _ in $(seq 1 90); do
  KEEPER_CONFIG="$WORK/keeper-fallback.json" KEEPER_KEY_FILE="$WORK/fallback.key" \
    npx tsx services/keeper-fallback/src/main.ts --once 2>&1 | grep -E "pid $PID |rror" | tee -a "$WORK/fallback.log" || true
  STATUS="$(RPC="$RPC" NOTE_JSON="$NOTE_JSON" STATUS_ONLY=1 npx tsx scripts/e2e/solana-collateral.verify.ts)"
  [ "$STATUS" != "0" ] && break
  sleep 15
done
sleep 20 # the issuer bot withdraws the released receipts once the note has ended

echo "== result"
RPC="$RPC" NOTE_JSON="$NOTE_JSON" GATEWAY="$GATEWAY" RECEIPT="$RECEIPT" HELD="$HELD" EXPECT_REPORTER="$ADDR9" \
  npx tsx scripts/e2e/solana-collateral.verify.ts | tee "$WORK/verify.txt"
