#!/usr/bin/env bash
# End to end on a local fork of Base Sepolia: investing in a note from Solana (docs/SOLANA.md part 2).
#
# The fork carries the live engine and the hub, its gateway and the USDC route (scripts/deploy-hub.sh). The demo
# issuer issues a short cash-settled note, sponsors it at the hub, opens it to Solana and lends a float that covers
# one of two subscriptions. The spoke's messages are delivered to the gateway as the CCIP router would (the Solana
# program itself is tested in solana/tests); everything the home side sends goes through the real router's code:
# the OPEN, the two answers, the claim paid in USDC to a Solana wallet, the sponsor's proceeds.
# The issuer bot lends the float again and sends the answers; the fallback keeper runs the note to its end; then
# one holder claims at home and one on Solana, and both get what a direct investor gets per unit.
# Nothing is sent to a live chain: Circle's test USDC is written into the fork's storage for the demo issuer.
#
#   bash scripts/e2e-hub.sh            # needs anvil, cast; keys in .keys/ (never printed)
#   IN_KIND=1 bash scripts/e2e-hub.sh  # a note backed by TSLAx locked on Solana that defaults: the hub's holders
#                                      # claim their share of the collateral in kind. A fresh hub is deployed on the
#                                      # fork (scripts/deploy-hub.sh), so this also rehearses a hub redeploy.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"
export PATH="$HOME/.foundry/bin:$PATH"
# The book must stay open through issuing, opening the spoke and both subscriptions: about four minutes here.
STRIKE_IN="${STRIKE_IN:-480}"
OBS_EVERY="${OBS_EVERY:-150}"
export LAG="${LAG:-$((OBS_EVERY * 7 / 15))}" GRACE="${GRACE:-$((OBS_EVERY * 7 / 15))}"
WORK="$ROOT/deployments/local/hub-e2e"
rm -rf "$WORK"; mkdir -p "$WORK"
cp deployments/base-sepolia.json "$WORK/base-sepolia.json"

j() { python3 -c "import json,sys;d=json.load(open(sys.argv[1]));
for k in sys.argv[2].split('.'): d=d[k]
print(d)" "$1" "$2"; }
ENGINE="$(j deployments/base-sepolia.json engine)"
LENS="$(j deployments/base-sepolia.json lens)"
HUB="$(j deployments/solana/devnet.json access.home.hub)"
HUB_BLOCK="$(j deployments/solana/devnet.json access.home.block)"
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
[ "$HEAD" -ge "$HUB_BLOCK" ] || { echo "the fork is older than the hub"; exit 1; }
IN_KIND="${IN_KIND:-0}"
if [ "$IN_KIND" = "1" ]; then
  echo "== a fresh hub, gateway and route on the fork"
  REHEARSAL=1 ANVIL_RPC="$RPC" bash scripts/deploy-hub.sh | sed 's/^/   /'
  export SOLANA_RECORD="$WORK/solana.json"
  python3 - "$ROOT/deployments/local/hub/rehearsal.json" "$SOLANA_RECORD" <<'PY'
import json, sys
o = json.load(open(sys.argv[1])); r = json.load(open("deployments/solana/devnet.json"))
r["access"]["home"].update(gateway=o["gateway"], hub=o["hub"], route=o["route"], block=o["block"])
json.dump(r, open(sys.argv[2], "w"), indent=2)
PY
  HUB="$(j "$SOLANA_RECORD" access.home.hub)"
fi
echo "== Base Sepolia fork :$PORT at block $HEAD; hub $HUB"

# Circle's USDC keeps balances in mapping slot 9: give the issuer test dollars on the fork only.
slot="$(cast index address "$ISSUER" 9)"
cast rpc anvil_setStorageAt "$USDC" "$slot" "$(cast to-uint256 1000000000000)" --rpc-url "$RPC" >/dev/null
cast rpc anvil_setBalance "$ISSUER" 0x56BC75E2D63100000 --rpc-url "$RPC" >/dev/null
cast rpc anvil_impersonateAccount "$ISSUER" --rpc-url "$RPC" >/dev/null
cast send "$ENGINE" 'setFallbackReporter(address)' "$ADDR9" --from "$ISSUER" --unlocked --rpc-url "$RPC" >/dev/null
cast rpc anvil_stopImpersonatingAccount "$ISSUER" --rpc-url "$RPC" >/dev/null
cast rpc anvil_setBalance "$ADDR9" 0x56BC75E2D63100000 --rpc-url "$RPC" >/dev/null

echo "== issue: 30 and 20 units to direct investors, 50 left for Solana"
if [ "$IN_KIND" = "1" ]; then
  # Backed by the TSLAx.sol receipts the demo issuer holds (a real lock on Solana devnet).
  RPC="$RPC" CHAIN=base-sepolia DEPLOY_DIR="$WORK" NOTE=equity COLLATERAL=TSLAx PLEDGE="${PLEDGE:-1}" SUBS=30,20 \
    UNSOLD=50 STRIKE_IN="$STRIKE_IN" OBS_EVERY="$OBS_EVERY" npx tsx scripts/seed-note.ts | tail -2
else
  RPC="$RPC" CHAIN=base-sepolia DEPLOY_DIR="$WORK" NOTE="${NOTE:-crypto}" SUBS=30,20 UNSOLD=50 \
    STRIKE_IN="$STRIKE_IN" OBS_EVERY="$OBS_EVERY" npx tsx scripts/seed-note.ts | tail -2
fi
NOTE_JSON="$(ls -t "$WORK"/notes/base-sepolia-*.json | head -1)"
PID="$(j "$NOTE_JSON" pid)"

echo "== sponsor, open to Solana, lend a float of 20"
hub() { RPC="$RPC" CHAIN=base-sepolia FROM_BLOCK="$HEAD" npx tsx scripts/hub.ts "$@"; }
hub sponsor "$PID" | sed 's/^/   /'
# The spoke closes at the note's own strike here; live, set it ahead by the time a message takes.
hub open "$PID" 50 "$(j "$NOTE_JSON" strikeAt)" | sed 's/^/   /'
hub float "$PID" 20 | sed 's/^/   /'

echo "== two holders subscribe from Solana"
RPC="$RPC" NOTE_JSON="$NOTE_JSON" npx tsx scripts/e2e/hub.step.ts subscribe

if [ "$IN_KIND" = "1" ]; then
  # As live, with the collateral gateways: the bot leaves the first payment unfunded, and after the default pushes
  # the direct holders' receipts out. It must leave the hub's alone.
  RPC="$RPC" CHAIN_ID=84532 ENGINE="$ENGINE" LENS="$LENS" FROM_BLOCK="$HEAD" GATEWAY_FROM_BLOCK="$HEAD" HUB="$HUB" \
    HUB_FROM_BLOCK="$HEAD" PUSH=0 MISS="$PID:1" ISSUER_KEY_FILE="$ROOT/.keys/deployer.json" PIDS="$PID" INTERVAL=4 \
    npx tsx scripts/issuer-bot.ts >> "$WORK/issuer-bot.log" 2>&1 &
else
  RPC="$RPC" CHAIN_ID=84532 ENGINE="$ENGINE" LENS="$LENS" FROM_BLOCK="$HEAD" GATEWAY= HUB_FROM_BLOCK="$HEAD" PUSH=0 \
    ISSUER_KEY_FILE="$ROOT/.keys/deployer.json" PIDS="$PID" INTERVAL=4 npx tsx scripts/issuer-bot.ts >> "$WORK/issuer-bot.log" 2>&1 &
fi
echo $! > "$WORK/issuer-bot.pid"
for _ in $(seq 1 40); do
  RPC="$RPC" NOTE_JSON="$NOTE_JSON" npx tsx scripts/e2e/hub.step.ts confirmed && break
  sleep 3
done
grep -E "hub" "$WORK/issuer-bot.log" | sed 's/^/   /' | tail -4
RPC="$RPC" NOTE_JSON="$NOTE_JSON" npx tsx scripts/e2e/hub.step.ts confirmed >/dev/null || { echo "FAILED: the bot did not confirm and answer"; tail -5 "$WORK/issuer-bot.log"; exit 1; }

cat > "$WORK/keeper-fallback.json" <<JSON
{ "chain": { "name": "base-sepolia-fork", "chainId": 84532, "rpc": "$RPC", "engine": "$ENGINE", "lens": "$LENS" },
  "blockTag": "latest", "finalityAllowanceSec": 1800, "maxReportsPerRun": 5, "gasLimit": "8000000" }
JSON
echo "$KEY9" > "$WORK/fallback.key"
chmod 600 "$WORK/fallback.key"

echo "== keeper (fallback) until the note completes"
for _ in $(seq 1 90); do
  KEEPER_CONFIG="$WORK/keeper-fallback.json" KEEPER_KEY_FILE="$WORK/fallback.key" \
    npx tsx services/keeper-fallback/src/main.ts --once 2>&1 | grep -E "pid $PID |rror" | tee -a "$WORK/fallback.log" || true
  STATUS="$(RPC="$RPC" NOTE_JSON="$NOTE_JSON" STATUS_ONLY=1 npx tsx scripts/e2e/solana-collateral.verify.ts)"
  [ "$STATUS" != "0" ] && break
  sleep 15
done

if [ "$IN_KIND" = "1" ]; then
  echo "== the default paid the collateral: the bot releases the direct holders' shares"
  for _ in $(seq 1 30); do grep -q "pushed receipt collateral" "$WORK/issuer-bot.log" && break; sleep 4; done
  grep -E "pushed receipt collateral|withdrew" "$WORK/issuer-bot.log" | cut -c1-200 | sed 's/^/   /' || true
  grep -q "pushed receipt collateral" "$WORK/issuer-bot.log" || { echo "FAILED: the bot did not push the receipts"; tail -5 "$WORK/issuer-bot.log"; exit 1; }
  echo "== claims in kind"
  RPC="$RPC" NOTE_JSON="$NOTE_JSON" npx tsx scripts/e2e/hub.step.ts in-kind
else
  echo "== claims"
  RPC="$RPC" NOTE_JSON="$NOTE_JSON" npx tsx scripts/e2e/hub.step.ts claim
fi
echo "== the sponsor claims what Solana raised"
hub proceeds "$PID" "$SOL_WALLET" | sed 's/^/   /'
RPC="$RPC" NOTE_JSON="$NOTE_JSON" npx tsx scripts/e2e/hub.step.ts proceeds
hub status "$PID" | sed 's/^/   /'
echo "== investing from Solana: home side passed on the fork"
