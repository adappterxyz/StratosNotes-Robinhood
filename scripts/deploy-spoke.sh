#!/usr/bin/env bash
# Open an EVM chain as a spoke of a home chain (docs/HUB-AND-SPOKES.md): the SpokeDesk on the spoke, wired to the
# home chain's hub and its gateway, and the two chains' floats (FloatRoute, one per chain) wired to each other.
# Investors on the spoke can then buy a note of the home chain in the spoke's stablecoin and be paid there from
# notes.markets' own float. What is missing is deployed first: the home chain's hub (and verified at the engine),
# either chain's float. Writes deployments/spokes/<home>.json and deployments/floats.json as it goes.
#
#   REHEARSAL=1 bash scripts/deploy-spoke.sh     # on anvil forks of both chains; nothing is sent, no record written
#   bash scripts/deploy-spoke.sh                 # Base Sepolia (home) <- BNB Chain testnet (spoke)
#   HOME_CHAIN=base-sepolia SPOKE_CHAIN=robinhood-testnet bash scripts/deploy-spoke.sh
#
# FLOAT (whole tokens, default 15) is put in a float this run deploys, from the deployer's balance; FEE_FLAT
# (home cash base units, default 0.10) and FEE_BPS (default 0) are the fee of a claim paid on the spoke; NATIVE
# (wei, default 0.003) goes to a new float for its CCIP fees and HUB_NATIVE (same default) to a new hub. The deployer key is read from .keys/deployer.json at run
# time, handed to forge in its environment only, never printed. It must own the hub and its gateway.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"
export PATH="$HOME/.foundry/bin:$PATH"
H="${HOME_CHAIN:-base-sepolia}"
S="${SPOKE_CHAIN:-bnb-testnet}"
REHEARSAL="${REHEARSAL:-0}"
RECORD="deployments/spokes/$H.json"
FLOATS="deployments/floats.json"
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

j() { python3 -c "import json,sys;d=json.load(open(sys.argv[1]));
for k in sys.argv[2].split('.'): d=d[k]
print(d)" "$1" "$2"; }
has() { [ -f "$1" ] && python3 -c "import json,sys;d=json.load(open(sys.argv[1]))
for k in sys.argv[2].split('|'): d=d.get(k) if isinstance(d,dict) else None
sys.exit(0 if d else 1)" "$1" "$2"; }
DEPLOYER="$(python3 -c "import json;print(json.load(open('.keys/deployer.json'))[0]['address'])")"
deployer_key() { python3 -c "import json;k=json.load(open('$ROOT/.keys/deployer.json'))[0]['private_key'];print(k if k.startswith('0x') else '0x'+k)"; }
OWNER="${OWNER:-$DEPLOYER}"
FEE_FLAT="${FEE_FLAT:-$(python3 -c "print(10**$H_DEC // 10)")}"
FEE_BPS="${FEE_BPS:-0}"
NATIVE="${NATIVE:-3000000000000000}"
HUB_NATIVE="${HUB_NATIVE:-3000000000000000}"

if [ "$REHEARSAL" != "1" ] && has "$RECORD" "spokes|$S" && [ "${REDEPLOY:-0}" != "1" ]; then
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
  # The records the rehearsal writes are copies.
  [ -f "$RECORD" ] && cp "$RECORD" "$WORK/rehearsal-record.json" || rm -f "$WORK/rehearsal-record.json"
  cp "$FLOATS" "$WORK/rehearsal-floats.json" 2>/dev/null || echo '{}' > "$WORK/rehearsal-floats.json"
  RECORD="$WORK/rehearsal-record.json"; FLOATS="$WORK/rehearsal-floats.json"
fi
[ -f "$FLOATS" ] || echo '{}' > "$FLOATS"
[ "$(cast chain-id --rpc-url "$H_RPC")" = "$H_ID" ] || { echo "home RPC is not chain $H_ID"; exit 1; }
[ "$(cast chain-id --rpc-url "$S_RPC")" = "$S_ID" ] || { echo "spoke RPC is not chain $S_ID"; exit 1; }
echo "== spoke $S for notes on $H; deployer $DEPLOYER: $(cast balance "$DEPLOYER" --rpc-url "$H_RPC" --ether) at home, $(cast balance "$DEPLOYER" --rpc-url "$S_RPC" --ether) on the spoke"

lc() { echo "$1" | tr 'A-F' 'a-f'; }
check() { [ "$(lc "$2")" = "$(lc "$3")" ] || { echo "check failed: $1 is $2, expected $3"; exit 1; }; }
run() { # <name> <rpc> <env...>
  local name="$1" rpc="$2" gas=""; shift 2
  # BNB Chain: forge's own estimate can be a price no validator takes, and the transaction then waits for ever.
  [ "$(cast chain-id --rpc-url "$rpc")" = "97" ] && gas="--legacy --with-gas-price ${BNB_GAS_PRICE:-1000000000}"
  (cd packages/evm-engine && export DEPLOYER_KEY="$(deployer_key)" && env "$@" \
    forge script script/DeploySpoke.s.sol --rpc-url "$rpc" --broadcast --slow $gas > "$WORK/$name.log" 2>&1) \
    || { echo "$name failed (see $WORK/$name.log)"; tail -25 "$WORK/$name.log"; exit 1; }
  grep -E "SpokeDesk|FloatRoute|NoteHub|HomeGatewayV3|CCIP fee" "$WORK/$name.log" | sed 's/^ */   /' || true
}
put() { # <file> <python that edits r>
  python3 - "$1" <<PY
import json, os, sys
p = sys.argv[1]
r = json.load(open(p)) if os.path.exists(p) else {}
$2
json.dump(r, open(p, "w"), indent=2); open(p, "a").write("\n")
PY
}

# The hub of the home chain: the record's, else the one that serves Solana (deployments/solana/devnet.json), else new.
SOLANA_RECORD="${HUB_RECORD:-deployments/solana/devnet.json}"
if has "$RECORD" "home|hub"; then
  GATEWAY="$(j "$RECORD" home.gateway)"; HUB="$(j "$RECORD" home.hub)"
elif [ "$(j "$SOLANA_RECORD" home.chain)" = "$H" ] && has "$SOLANA_RECORD" "access|home|hub"; then
  GATEWAY="$(j "$SOLANA_RECORD" access.home.gateway)"; HUB="$(j "$SOLANA_RECORD" access.home.hub)"
else
  ENGINE="$(j "deployments/$H.json" engine)"
  rm -f "$WORK/hub.json"
  run hub "$H_RPC" STEP=hub ROUTER="$H_ROUTER" ENGINE="$ENGINE" OWNER="$OWNER" NATIVE="$HUB_NATIVE" OUT="$WORK/hub.json"
  GATEWAY="$(j "$WORK/hub.json" gateway)"; HUB="$(j "$WORK/hub.json" hub)"
  put "$RECORD" "r['home'] = {'chain': '$H', 'chainId': $H_ID, 'selector': '$H_SEL', 'gateway': '$GATEWAY', 'hub': '$HUB', 'block': $(j "$WORK/hub.json" block), 'cash': '$H_CASH', 'owner': '$OWNER'}; r.setdefault('spokes', {})"
  # The engine checks the hub like any investor: bind it to a verified email (the operator's), signed by the verifier.
  RPC="$H_RPC" ENGINE="$ENGINE" HOLDER="$HUB" LABEL="${HUB_EMAIL:-hub@notes.markets}" CHAIN_ID="$H_ID" \
    npx tsx scripts/attest-address.ts
  echo "   new hub $HUB (gateway $GATEWAY), verified at the engine"
fi
check "hub owner" "$(cast call "$HUB" 'owner()(address)' --rpc-url "$H_RPC")" "$DEPLOYER"
check "gateway owner" "$(cast call "$GATEWAY" 'owner()(address)' --rpc-url "$H_RPC")" "$DEPLOYER"
check "gateway hub" "$(cast call "$GATEWAY" 'hub()(address)' --rpc-url "$H_RPC")" "$HUB"

# One float per chain.
float() { # <chain> <rpc> <router> <cash> <decimals> -> sets ROUTE
  if has "$FLOATS" "$1|route"; then ROUTE="$(j "$FLOATS" "$1.route")"; return; fi
  local wei; wei="$(python3 -c "print(int(float('${FLOAT:-15}') * 10**$5))")"
  local have; have="$(cast call "$4" 'balanceOf(address)(uint256)' "$DEPLOYER" --rpc-url "$2" | awk '{print $1}')"
  python3 -c "import sys; sys.exit(0 if $have >= $wei else 1)" || { echo "the deployer holds $have of the cash on $1, the float needs $wei"; exit 1; }
  rm -f "$WORK/float.json"
  run "float-$1" "$2" STEP=float ROUTER="$3" CASH="$4" OWNER="$OWNER" FLOAT="$wei" NATIVE="$NATIVE" OUT="$WORK/float.json"
  ROUTE="$(j "$WORK/float.json" route)"
  put "$FLOATS" "r['$1'] = {'route': '$ROUTE', 'block': $(j "$WORK/float.json" block), 'cash': '$4'}"
}
float "$H" "$H_RPC" "$H_ROUTER" "$H_CASH" "$H_DEC"; HOME_ROUTE="$ROUTE"
float "$S" "$S_RPC" "$S_ROUTER" "$S_CASH" "$S_DEC"; SPOKE_ROUTE="$ROUTE"
check "home float owner" "$(cast call "$HOME_ROUTE" 'owner()(address)' --rpc-url "$H_RPC")" "$DEPLOYER"
check "spoke float owner" "$(cast call "$SPOKE_ROUTE" 'owner()(address)' --rpc-url "$S_RPC")" "$DEPLOYER"

rm -f "$WORK/desk.json"
run desk "$S_RPC" STEP=desk ROUTER="$S_ROUTER" CASH="$S_CASH" HOME_SELECTOR="$H_SEL" HOME_GATEWAY="$GATEWAY" OWNER="$OWNER" OUT="$WORK/desk.json"
DESK="$(j "$WORK/desk.json" desk)"; SPOKE_BLOCK="$(j "$WORK/desk.json" block)"
run wire "$H_RPC" STEP=wire HOME_ROUTE="$HOME_ROUTE" CASH="$H_CASH" SPOKE_SELECTOR="$S_SEL" GATEWAY="$GATEWAY" HUB="$HUB" DESK="$DESK" SPOKE_ROUTE="$SPOKE_ROUTE" FEE_FLAT="$FEE_FLAT" FEE_BPS="$FEE_BPS"
lane() { cast call "$1" 'lanes(uint64)(bool,address,uint32,uint16,uint128)' "$2" --rpc-url "$3"; }
# The spoke's float hears the home float. If it already does (the spoke is itself a home wired to this chain), its
# lane is left as it is.
if [ "$(lc "$(lane "$SPOKE_ROUTE" "$H_SEL" "$S_RPC" | sed -n 2p)")" != "$(lc "$HOME_ROUTE")" ]; then
  run peer "$S_RPC" STEP=peer SPOKE_ROUTE="$SPOKE_ROUTE" HOME_SELECTOR="$H_SEL" HOME_ROUTE="$HOME_ROUTE"
fi

# What is on the chains is what was asked for.
check "desk home" "$(cast call "$DESK" 'homeGateway()(address)' --rpc-url "$S_RPC")" "$GATEWAY"
check "desk cash" "$(cast call "$DESK" 'cash()(address)' --rpc-url "$S_RPC")" "$S_CASH"
check "desk home selector" "$(cast call "$DESK" 'homeChainSelector()(uint64)' --rpc-url "$S_RPC" | awk '{print $1}')" "$H_SEL"
check "gateway remote" "$(cast call "$GATEWAY" 'remotes(uint64)(bytes32,bytes32,uint32,bool)' "$S_SEL" --rpc-url "$H_RPC" | head -1)" "$(cast to-uint256 "$DESK")"
check "hub route" "$(cast call "$HUB" 'routes(uint64,address)(address)' "$S_SEL" "$H_CASH" --rpc-url "$H_RPC")" "$HOME_ROUTE"
check "home lane peer" "$(lane "$HOME_ROUTE" "$S_SEL" "$H_RPC" | sed -n 2p)" "$SPOKE_ROUTE"
check "home lane open" "$(lane "$HOME_ROUTE" "$S_SEL" "$H_RPC" | sed -n 1p)" "true"
check "spoke lane peer" "$(lane "$SPOKE_ROUTE" "$H_SEL" "$S_RPC" | sed -n 2p)" "$HOME_ROUTE"
check "quote" "$(cast call "$HOME_ROUTE" 'quote(address,uint256,uint64)(uint256)' "$H_CASH" "$(python3 -c "print($FEE_FLAT * 20)")" "$S_SEL" --rpc-url "$H_RPC" | awk '{print $1}')" "$(python3 -c "print($FEE_FLAT + $FEE_FLAT * 20 * $FEE_BPS // 10000)")"
echo "   checks passed: desk $DESK, spoke float $SPOKE_ROUTE ($(cast call "$SPOKE_ROUTE" 'free()(uint256)' --rpc-url "$S_RPC" | awk '{print $1}') free), home float $HOME_ROUTE"
echo "   a hub message from $H costs $(cast call "$GATEWAY" 'quoteHubSend(uint64,bytes)(uint256)' "$S_SEL" "0x$(printf '%062d10' 0)$(printf '%0384d' 0)" --rpc-url "$H_RPC" | awk '{print $1}') wei; the hub holds $(cast balance "$HUB" --rpc-url "$H_RPC"), the home float $(cast balance "$HOME_ROUTE" --rpc-url "$H_RPC")"

put "$RECORD" "
if 'home' not in r: r['home'] = {'chain': '$H', 'chainId': $H_ID, 'selector': '$H_SEL', 'gateway': '$GATEWAY', 'hub': '$HUB', 'cash': '$H_CASH', 'owner': '$OWNER'}
r.setdefault('spokes', {})['$S'] = {
    'chainId': $S_ID, 'selector': '$S_SEL', 'cash': '$S_CASH', 'cashDecimals': $S_DEC,
    'desk': '$DESK', 'route': '$SPOKE_ROUTE', 'block': $SPOKE_BLOCK,
    'homeRoute': '$HOME_ROUTE', 'feeFlat': '$FEE_FLAT', 'feeBps': $FEE_BPS,
}"
if [ "$REHEARSAL" = "1" ]; then
  echo "== rehearsal done on the forks: nothing was sent, the real records are unchanged"
else
  echo "== wrote $RECORD"
fi
