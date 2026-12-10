#!/usr/bin/env bash
# Open an EVM chain as a spoke of a home chain that already has its hub (docs/HUB-AND-SPOKES.md): the SpokeDesk and
# the float (FloatRoute) on the spoke, the FloatRoute at home, wired to each other, the hub's gateway and the hub.
# Investors on the spoke can then buy a note of the home chain in the spoke's stablecoin and be paid there from
# notes.markets' own float. Writes deployments/spokes/<home>.json.
#
#   REHEARSAL=1 bash scripts/deploy-spoke.sh     # on anvil forks of both chains; nothing is sent, no record written
#   bash scripts/deploy-spoke.sh                 # Base Sepolia (home) <- BNB Chain testnet (spoke)
#   HOME_CHAIN=base-sepolia SPOKE_CHAIN=robinhood-testnet bash scripts/deploy-spoke.sh
#
# FLOAT (spoke cash, whole tokens, default 50) is put in the spoke's float from the deployer's balance; FEE_FLAT
# (home cash base units, default 0.10) and FEE_BPS (default 0) are the fee of a claim paid on the spoke; NATIVE
# (wei, default 0.004) pays the home route's CCIP fees. The deployer key is read from .keys/deployer.json at run
# time, handed to forge in its environment only, never printed. It must own the hub and its gateway.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"
export PATH="$HOME/.foundry/bin:$PATH"
H="${HOME_CHAIN:-base-sepolia}"
S="${SPOKE_CHAIN:-bnb-testnet}"
REHEARSAL="${REHEARSAL:-0}"
RECORD="deployments/spokes/$H.json"
WORK="$ROOT/deployments/local/spoke"
mkdir -p "$WORK" "$(dirname "$RECORD")"

eval "$(npx tsx -e "
import { XC_CHAINS, CASH_TOKENS, CHAIN_CASH } from './packages/core/src/index';
const h = XC_CHAINS['$H'], s = XC_CHAINS['$S'];
if (!h || !s || '$H' === '$S') throw new Error('HOME_CHAIN and SPOKE_CHAIN are two note chains');
const q = (k: string, v: unknown) => console.log(k + '=' + JSON.stringify(String(v)));
q('H_ID', h.chainId); q('H_SEL', h.selector); q('H_ROUTER', h.router); q('H_RPC_DEFAULT', h.rpc); q('H_CASH', CASH_TOKENS['$H']);
q('S_ID', s.chainId); q('S_SEL', s.selector); q('S_ROUTER', s.router); q('S_RPC_DEFAULT', s.rpc); q('S_CASH', CASH_TOKENS['$S']);
q('H_DEC', CHAIN_CASH['$H'].decimals); q('S_DEC', CHAIN_CASH['$S'].decimals);
")"
H_RPC="${HOME_RPC:-$H_RPC_DEFAULT}"
S_RPC="${SPOKE_RPC:-$S_RPC_DEFAULT}"

# The hub of the home chain: the one that serves Solana (deployments/solana/devnet.json, access.home).
HUB_RECORD="${HUB_RECORD:-deployments/solana/devnet.json}"
j() { python3 -c "import json,sys;d=json.load(open(sys.argv[1]));
for k in sys.argv[2].split('.'): d=d[k]
print(d)" "$1" "$2"; }
GATEWAY="$(j "$HUB_RECORD" access.home.gateway)"
HUB="$(j "$HUB_RECORD" access.home.hub)"
DEPLOYER="$(python3 -c "import json;print(json.load(open('.keys/deployer.json'))[0]['address'])")"
deployer_key() { python3 -c "import json;k=json.load(open('$ROOT/.keys/deployer.json'))[0]['private_key'];print(k if k.startswith('0x') else '0x'+k)"; }
OWNER="${OWNER:-$DEPLOYER}"
FLOAT_WEI="$(python3 -c "print(int(float('${FLOAT:-50}') * 10**$S_DEC))")"
FEE_FLAT="${FEE_FLAT:-$(python3 -c "print(10**$H_DEC // 10)")}"
FEE_BPS="${FEE_BPS:-0}"
NATIVE="${NATIVE:-4000000000000000}"

if [ "$REHEARSAL" != "1" ] && [ -f "$RECORD" ] && python3 -c "import json,sys;sys.exit(0 if '$S' in json.load(open('$RECORD')).get('spokes',{}) else 1)" && [ "${REDEPLOY:-0}" != "1" ]; then
  echo "$RECORD already has $S (REDEPLOY=1 deploys another desk; units bought at the old one stay there)"; exit 1
fi

PIDS=()
cleanup() { for p in "${PIDS[@]:-}"; do [ -n "$p" ] && kill "$p" 2>/dev/null || true; done; }
trap cleanup EXIT
fork() { # <rpc> <chain id> -> prints the fork's url
  local port; port="$(python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1]); s.close()')"
  anvil --fork-url "$1" --chain-id "$2" --port "$port" --silent >/dev/null 2>&1 &
  echo "$! http://127.0.0.1:$port"
}
if [ "$REHEARSAL" = "1" ]; then
  read -r P1 H_RPC <<<"$(fork "$H_RPC" "$H_ID")"; PIDS+=("$P1")
  read -r P2 S_RPC <<<"$(fork "$S_RPC" "$S_ID")"; PIDS+=("$P2")
  for r in "$H_RPC" "$S_RPC"; do for _ in $(seq 1 60); do cast chain-id --rpc-url "$r" >/dev/null 2>&1 && break; sleep 1; done; done
fi
[ "$(cast chain-id --rpc-url "$H_RPC")" = "$H_ID" ] || { echo "home RPC is not chain $H_ID"; exit 1; }
[ "$(cast chain-id --rpc-url "$S_RPC")" = "$S_ID" ] || { echo "spoke RPC is not chain $S_ID"; exit 1; }

lc() { echo "$1" | tr 'A-F' 'a-f'; }
check() { [ "$(lc "$2")" = "$(lc "$3")" ] || { echo "check failed: $1 is $2, expected $3"; exit 1; }; }
check "hub owner" "$(cast call "$HUB" 'owner()(address)' --rpc-url "$H_RPC")" "$DEPLOYER"
check "gateway owner" "$(cast call "$GATEWAY" 'owner()(address)' --rpc-url "$H_RPC")" "$DEPLOYER"
check "gateway hub" "$(cast call "$GATEWAY" 'hub()(address)' --rpc-url "$H_RPC")" "$HUB"
HAVE="$(cast call "$S_CASH" 'balanceOf(address)(uint256)' "$DEPLOYER" --rpc-url "$S_RPC" | awk '{print $1}')"
python3 -c "import sys; sys.exit(0 if $HAVE >= $FLOAT_WEI else 1)" || { echo "the deployer holds $HAVE of the spoke cash, the float needs $FLOAT_WEI"; exit 1; }
echo "== spoke $S for the hub $HUB on $H; deployer $DEPLOYER: $(cast balance "$DEPLOYER" --rpc-url "$H_RPC" --ether) at home, $(cast balance "$DEPLOYER" --rpc-url "$S_RPC" --ether) on the spoke"

run() { # <name> <rpc> <env...>
  local name="$1" rpc="$2"; shift 2
  (cd packages/evm-engine && export DEPLOYER_KEY="$(deployer_key)" && env "$@" \
    forge script script/DeploySpoke.s.sol --rpc-url "$rpc" --broadcast --slow > "$WORK/$name.log" 2>&1) \
    || { echo "$name failed (see $WORK/$name.log)"; tail -25 "$WORK/$name.log"; exit 1; }
  grep -E "SpokeDesk|FloatRoute|CCIP fee" "$WORK/$name.log" | sed 's/^ */   /' || true
}
rm -f "$WORK/spoke.json" "$WORK/home.json"
run spoke "$S_RPC" STEP=spoke ROUTER="$S_ROUTER" CASH="$S_CASH" HOME_SELECTOR="$H_SEL" HOME_GATEWAY="$GATEWAY" OWNER="$OWNER" FLOAT="$FLOAT_WEI" OUT="$WORK/spoke.json"
DESK="$(j "$WORK/spoke.json" desk)"; SPOKE_ROUTE="$(j "$WORK/spoke.json" route)"; SPOKE_BLOCK="$(j "$WORK/spoke.json" block)"
run home "$H_RPC" STEP=home ROUTER="$H_ROUTER" CASH="$H_CASH" SPOKE_SELECTOR="$S_SEL" GATEWAY="$GATEWAY" HUB="$HUB" DESK="$DESK" SPOKE_ROUTE="$SPOKE_ROUTE" OWNER="$OWNER" FEE_FLAT="$FEE_FLAT" FEE_BPS="$FEE_BPS" NATIVE="$NATIVE" OUT="$WORK/home.json"
HOME_ROUTE="$(j "$WORK/home.json" route)"; HOME_BLOCK="$(j "$WORK/home.json" block)"
run peer "$S_RPC" STEP=peer SPOKE_ROUTE="$SPOKE_ROUTE" HOME_SELECTOR="$H_SEL" HOME_ROUTE="$HOME_ROUTE"

# What is on the chains is what was asked for.
check "desk home" "$(cast call "$DESK" 'homeGateway()(address)' --rpc-url "$S_RPC")" "$GATEWAY"
check "desk cash" "$(cast call "$DESK" 'cash()(address)' --rpc-url "$S_RPC")" "$S_CASH"
check "desk home selector" "$(cast call "$DESK" 'homeChainSelector()(uint64)' --rpc-url "$S_RPC" | awk '{print $1}')" "$H_SEL"
check "gateway remote" "$(cast call "$GATEWAY" 'remotes(uint64)(bytes32,bytes32,uint32,bool)' "$S_SEL" --rpc-url "$H_RPC" | head -1)" "$(cast to-uint256 "$DESK")"
check "hub route" "$(cast call "$HUB" 'routes(uint64,address)(address)' "$S_SEL" "$H_CASH" --rpc-url "$H_RPC")" "$HOME_ROUTE"
check "home lane peer" "$(cast call "$HOME_ROUTE" 'lanes(uint64)(bool,address,uint32,uint16,uint128)' "$S_SEL" --rpc-url "$H_RPC" | sed -n 2p)" "$SPOKE_ROUTE"
check "home lane open" "$(cast call "$HOME_ROUTE" 'lanes(uint64)(bool,address,uint32,uint16,uint128)' "$S_SEL" --rpc-url "$H_RPC" | sed -n 1p)" "true"
check "spoke lane peer" "$(cast call "$SPOKE_ROUTE" 'lanes(uint64)(bool,address,uint32,uint16,uint128)' "$H_SEL" --rpc-url "$S_RPC" | sed -n 2p)" "$HOME_ROUTE"
check "spoke float" "$(cast call "$SPOKE_ROUTE" 'free()(uint256)' --rpc-url "$S_RPC" | awk '{print $1}')" "$FLOAT_WEI"
check "quote" "$(cast call "$HOME_ROUTE" 'quote(address,uint256,uint64)(uint256)' "$H_CASH" "$((FEE_FLAT * 20))" "$S_SEL" --rpc-url "$H_RPC" | awk '{print $1}')" "$((FEE_FLAT + FEE_FLAT * 20 * FEE_BPS / 10000))"
echo "   checks passed: desk $DESK, spoke float $SPOKE_ROUTE, home route $HOME_ROUTE"

if [ "$REHEARSAL" = "1" ]; then
  echo "== rehearsal done on the forks: nothing was sent, no record written"
  exit 0
fi
python3 - "$RECORD" <<PY
import json, os, sys
p = sys.argv[1]
r = json.load(open(p)) if os.path.exists(p) else {"home": {}, "spokes": {}}
r["home"] = {"chain": "$H", "chainId": $H_ID, "selector": "$H_SEL", "gateway": "$GATEWAY", "hub": "$HUB", "cash": "$H_CASH", "owner": "$OWNER"}
r["spokes"]["$S"] = {
    "chainId": $S_ID, "selector": "$S_SEL", "cash": "$S_CASH", "cashDecimals": $S_DEC,
    "desk": "$DESK", "route": "$SPOKE_ROUTE", "block": $SPOKE_BLOCK,
    "homeRoute": "$HOME_ROUTE", "homeRouteBlock": $HOME_BLOCK,
    "feeFlat": "$FEE_FLAT", "feeBps": $FEE_BPS, "floatWei": "$FLOAT_WEI", "homeRouteNativeWei": "$NATIVE",
}
json.dump(r, open(p, "w"), indent=2); open(p, "a").write("\n")
print(f"== wrote {p}")
PY
