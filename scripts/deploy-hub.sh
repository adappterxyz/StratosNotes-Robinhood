#!/usr/bin/env bash
# Deploy the hub for investing from Solana (docs/SOLANA.md part 2): on the note's home chain, a second HomeGatewayV3
# whose Solana peer is notes_access, the NoteHub behind it and the USDC route (CcipTokenRoute), wired and funded.
# Then verifies the hub at the engine (the engine checks it like any investor) and writes the record into
# deployments/solana/<cluster>.json under "access".
#
#   bash scripts/deploy-hub.sh                 # Base Sepolia <-> Solana devnet
#   REHEARSAL=1 bash scripts/deploy-hub.sh     # the same on an anvil fork; nothing is sent, no record is written
#   REHEARSAL=1 ANVIL_RPC=http://127.0.0.1:8545 ...   # onto a fork that is already running
#
# Needs notes_access deployed on the cluster (solana/scripts/deploy-program.ts): its addresses come from
# `solana/scripts/access.ts addresses`. After this: `npx tsx scripts/access.ts init <gateway>` in solana/.
# ROUTE_FEE (cash base units, default 0.10 USDC) is the route's flat fee per claim; HUB_NATIVE and ROUTE_NATIVE
# (wei, default 0.004 ETH each) pay the hub's answers and the route's CCIP fees and can be topped up by anyone.
# The deployer key is read from .keys/deployer.json at run time, handed to forge in its environment only, never
# printed; the verifier key (.keys/verifier.json) signs the hub's attestation the same way.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"
export PATH="$HOME/.foundry/bin:$PATH"
H="${HOME_CHAIN:-base-sepolia}"
CLUSTER="${CLUSTER:-devnet}"
REHEARSAL="${REHEARSAL:-0}"
RPC="${RPC:-https://sepolia.base.org}"
RECORD="deployments/solana/$CLUSTER.json"
WORK="$ROOT/deployments/local/hub"
mkdir -p "$WORK"

j() { python3 -c "import json,sys;d=json.load(open(sys.argv[1]));
for k in sys.argv[2].split('.'): d=d[k]
print(d)" "$1" "$2"; }
ENGINE="$(j "deployments/$H.json" engine)"
CHAIN_ID="$(j "deployments/$H.json" chainId)"
SPOKE_SELECTOR="$(j "$RECORD" solana.selector)"
CASH="$(npx tsx -e "import { CASH_TOKENS } from './packages/core/src/index'; console.log(CASH_TOKENS['$H'])")"
DEPLOYER="$(python3 -c "import json;print(json.load(open('.keys/deployer.json'))[0]['address'])")"
deployer_key() { python3 -c "import json;k=json.load(open('$ROOT/.keys/deployer.json'))[0]['private_key'];print(k if k.startswith('0x') else '0x'+k)"; }
OWNER="${OWNER:-$DEPLOYER}"
if [ "$REHEARSAL" != "1" ] && python3 -c "import json,sys;sys.exit(0 if json.load(open('$RECORD')).get('access') else 1)" && [ "${REDEPLOY:-0}" != "1" ]; then
  echo "$RECORD already has a hub (REDEPLOY=1 deploys another; notes sponsored at the old one stay there)"; exit 1
fi

ADDR="$(cd solana && npx tsx scripts/access.ts addresses)"
a() { python3 -c "import json,sys;print(json.loads(sys.argv[1])[sys.argv[2]])" "$ADDR" "$1"; }
PROGRAM="$(a programBytes32)"; SENDER="$(a senderBytes32)"
STATE="$(python3 -c "import json,sys;print(json.loads(sys.argv[1])['accounts'][0])" "$ADDR")"
INBOX="$(python3 -c "import json,sys;print(json.loads(sys.argv[1])['accounts'][1])" "$ADDR")"

PIDS=()
cleanup() { for p in "${PIDS[@]:-}"; do [ -n "$p" ] && kill "$p" 2>/dev/null || true; done; }
trap cleanup EXIT
if [ "$REHEARSAL" = "1" ]; then
  if [ -n "${ANVIL_RPC:-}" ]; then
    RPC="$ANVIL_RPC" # a fork someone else runs (scripts/e2e-hub.sh): deploy onto it
  else
    PORT="$(python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1]); s.close()')"
    anvil --fork-url "$RPC" --chain-id "$CHAIN_ID" --port "$PORT" --silent & PIDS+=($!)
    RPC="http://127.0.0.1:$PORT"
    for _ in $(seq 1 60); do cast chain-id --rpc-url "$RPC" >/dev/null 2>&1 && break; sleep 1; done
  fi
  OUT="$WORK/rehearsal.json"
else
  OUT="$WORK/hub.json"
fi
[ "$(cast chain-id --rpc-url "$RPC")" = "$CHAIN_ID" ] || { echo "RPC $RPC is not chain $CHAIN_ID"; exit 1; }
HUB_NATIVE="${HUB_NATIVE:-4000000000000000}"
ROUTE_NATIVE="${ROUTE_NATIVE:-4000000000000000}"
BAL="$(cast balance "$DEPLOYER" --rpc-url "$RPC" --ether)"
echo "== hub on $H (engine $ENGINE) for notes_access on Solana $CLUSTER; deployer $DEPLOYER has $BAL ETH"
python3 -c "import sys; sys.exit(0 if float('$BAL') >= ($HUB_NATIVE + $ROUTE_NATIVE)/1e18 + 0.005 else 1)" \
  || { echo "fund the deployer first"; exit 1; }

rm -f "$OUT"
(cd packages/evm-engine && export DEPLOYER_KEY="$(deployer_key)" && \
  CHAIN="$H" ENGINE="$ENGINE" OWNER="$OWNER" SPOKE_SELECTOR="$SPOKE_SELECTOR" PROGRAM="$PROGRAM" SENDER="$SENDER" \
  STATE="$STATE" INBOX="$INBOX" CASH="$CASH" ROUTE_FEE="${ROUTE_FEE:-100000}" HUB_NATIVE="$HUB_NATIVE" \
  ROUTE_NATIVE="$ROUTE_NATIVE" OUT="$OUT" \
  forge script script/DeployHub.s.sol --rpc-url "$RPC" --broadcast --slow > "$WORK/deploy.log" 2>&1) \
  || { echo "deploy failed (see $WORK/deploy.log)"; tail -20 "$WORK/deploy.log"; exit 1; }
grep -E "HomeGatewayV3|NoteHub|CcipTokenRoute|CCIP fee" "$WORK/deploy.log" | sed 's/^ */   /'
HUB="$(j "$OUT" hub)"; GATEWAY="$(j "$OUT" gateway)"; ROUTE="$(j "$OUT" route)"

# What was deployed is what was asked for.
check() { [ "$(echo "$2" | tr 'A-F' 'a-f')" = "$(echo "$3" | tr 'A-F' 'a-f')" ] || { echo "check failed: $1 is $2, expected $3"; exit 1; }; }
check "gateway hub" "$(cast call "$GATEWAY" 'hub()(address)' --rpc-url "$RPC")" "$HUB"
check "hub gateway" "$(cast call "$HUB" 'gateway()(address)' --rpc-url "$RPC")" "$GATEWAY"
check "hub engine" "$(cast call "$HUB" 'engine()(address)' --rpc-url "$RPC")" "$ENGINE"
check "hub route" "$(cast call "$HUB" 'routes(uint64,address)(address)' "$SPOKE_SELECTOR" "$CASH" --rpc-url "$RPC")" "$ROUTE"
check "gateway remote" "$(cast call "$GATEWAY" 'remotes(uint64)(bytes32,bytes32,uint32,bool)' "$SPOKE_SELECTOR" --rpc-url "$RPC" | head -1)" "$PROGRAM"
check "hub owner" "$(cast call "$HUB" 'owner()(address)' --rpc-url "$RPC")" "$OWNER"

# The engine checks the hub like any investor: bind it to a verified email (the operator's), signed by the verifier.
RPC="$RPC" ENGINE="$ENGINE" HOLDER="$HUB" LABEL="${HUB_EMAIL:-hub@notes.markets}" CHAIN_ID="$CHAIN_ID" \
  npx tsx scripts/attest-address.ts
echo "   verified at the engine until $(cast call "$ENGINE" 'emailOf(address)(bytes32,uint64,uint64)' "$HUB" --rpc-url "$RPC" | sed -n 2p | awk '{print $1}')"

if [ "$REHEARSAL" = "1" ]; then
  echo "== rehearsal done on the fork: nothing was sent, no record written"
  exit 0
fi
python3 - "$RECORD" "$OUT" "$ADDR" "$OWNER" <<'PY'
import json, sys
record, out, addr, owner = sys.argv[1:5]
r = json.load(open(record)); o = json.load(open(out)); a = json.loads(addr)
r["access"] = {
    "status": "testing",
    "note": "Investing from Solana: notes_access on the cluster, the hub and its own v3 gateway on the home chain.",
    "program": a["program"], "programBytes32": a["programBytes32"],
    "state": a["state"], "inbox": a["inbox"], "vault": a["vault"],
    "sender": a["sender"], "senderBytes32": a["senderBytes32"],
    "cashMint": a["cashMint"], "cashMintBytes32": a["cashMintBytes32"],
    "home": {
        "gateway": o["gateway"], "hub": o["hub"], "route": o["route"], "cash": o["cash"], "owner": owner,
        "block": o["block"], "routeFee": str(o["routeFee"]), "computeUnits": 200000,
        "receiverAccounts": a["accounts"], "writableBitmap": a["writableBitmap"],
        "hubNativeWei": str(o["hubNativeWei"]), "routeNativeWei": str(o["routeNativeWei"]),
    },
}
json.dump(r, open(record, "w"), indent=2); open(record, "a").write("\n")
print(f"== wrote {record}: access.home.gateway {o['gateway']}, hub {o['hub']}, route {o['route']}")
PY
echo "next: (cd solana && npx tsx scripts/access.ts init $GATEWAY)"
