// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.24;

import {Script, console2} from "forge-std/Script.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {HomeGatewayV3} from "../src/crosschain/v3/HomeGatewayV3.sol";
import {NoteHub} from "../src/crosschain/v3/NoteHub.sol";
import {SpokeDesk} from "../src/crosschain/v3/SpokeDesk.sol";
import {FloatRoute} from "../src/crosschain/v3/FloatRoute.sol";
import {CreReceiver} from "../src/cre/CreReceiver.sol";

/// Hubs, desks and floats between EVM chains (docs/HUB-AND-SPOKES.md). Each chain has one FloatRoute for its cash:
/// it takes cash for claims paid on another chain and pays the claims other chains order here. Runs by the owner,
/// in this order (scripts/deploy-spoke.sh does them, on forks first, and writes the records):
///
///   STEP=hub    at home, once per chain: the hub's own HomeGatewayV3 and the NoteHub behind it.
///               ROUTER ENGINE OWNER [NATIVE=wei for the hub's answers]
///   STEP=float  on a chain, once: its FloatRoute. ROUTER CASH OWNER [FLOAT=cash base units] [NATIVE=wei]
///   STEP=desk   on the spoke: the SpokeDesk for one home chain; it hears HOME_GATEWAY.
///               ROUTER CASH HOME_SELECTOR HOME_GATEWAY OWNER
///   STEP=wire   at home: the home float's lane to the spoke is open, the hub's gateway hears the desk, the hub
///               pays claims for the spoke through the float.
///               HOME_ROUTE CASH SPOKE_SELECTOR GATEWAY HUB DESK SPOKE_ROUTE FEE_FLAT [FEE_BPS]
///   STEP=peer   on the spoke: its float pays what the home float orders (the lane stays closed for sending until
///               the spoke is itself a home wired to this chain). SPOKE_ROUTE HOME_SELECTOR HOME_ROUTE
contract DeploySpoke is Script {
    uint32 constant PAYOUT_GAS = 200_000; // a payout from a float
    uint32 constant DESK_GAS = 300_000; // OPEN, CONFIRMED or PROCEEDS at the desk
    uint32 constant HOME_GAS = 1_500_000; // SUBSCRIBED or CLAIM at the hub (test/NoteHub.t.sol: under 1.2M)

    function run() external {
        bytes32 step = keccak256(bytes(vm.envString("STEP")));
        uint256 pk = vm.envOr("DEPLOYER_KEY", uint256(0));
        if (pk != 0) vm.startBroadcast(pk);
        else vm.startBroadcast();
        if (step == keccak256("hub")) _hub();
        else if (step == keccak256("float")) _float();
        else if (step == keccak256("desk")) _desk();
        else if (step == keccak256("wire")) _wire();
        else if (step == keccak256("peer")) _peer();
        else revert("STEP is hub, float, desk, wire or peer");
        vm.stopBroadcast();
    }

    function _hub() internal {
        address engine = vm.envAddress("ENGINE");
        address owner = vm.envAddress("OWNER");
        address forwarder = CreReceiver(engine).getForwarderAddress();
        HomeGatewayV3 gateway = new HomeGatewayV3(vm.envAddress("ROUTER"), owner, engine, forwarder);
        NoteHub hub = new NoteHub(engine, address(gateway), owner);
        gateway.setHub(address(hub));
        _fund(address(hub));
        console2.log("HomeGatewayV3 (hub)", address(gateway));
        console2.log("NoteHub", address(hub));
        string memory out = vm.envOr("OUT", string(""));
        if (bytes(out).length == 0) return;
        string memory o = "h";
        vm.serializeAddress(o, "gateway", address(gateway));
        vm.serializeUint(o, "block", block.number);
        vm.writeJson(vm.serializeAddress(o, "hub", address(hub)), out);
    }

    function _float() internal {
        address cash = vm.envAddress("CASH");
        FloatRoute route = new FloatRoute(vm.envAddress("ROUTER"), cash, vm.envAddress("OWNER"));
        uint256 float = vm.envOr("FLOAT", uint256(0));
        if (float != 0) require(IERC20(cash).transfer(address(route), float), "funding the float failed");
        _fund(address(route));
        console2.log("FloatRoute", address(route));
        _write(address(0), address(route));
    }

    function _desk() internal {
        SpokeDesk desk = new SpokeDesk(
            vm.envAddress("ROUTER"), vm.envAddress("CASH"), uint64(vm.envUint("HOME_SELECTOR")), vm.envAddress("OWNER")
        );
        desk.setHome(vm.envAddress("HOME_GATEWAY"), HOME_GAS);
        console2.log("SpokeDesk", address(desk));
        console2.log("CCIP fee of a subscription or a claim (wei)", desk.quoteSend());
        _write(address(desk), address(0));
    }

    function _wire() internal {
        address cash = vm.envAddress("CASH");
        uint64 spoke = uint64(vm.envUint("SPOKE_SELECTOR"));
        address route = vm.envAddress("HOME_ROUTE");
        FloatRoute(payable(route))
            .setLane(
                spoke,
                vm.envAddress("SPOKE_ROUTE"),
                true,
                PAYOUT_GAS,
                uint16(vm.envOr("FEE_BPS", uint256(0))),
                uint128(vm.envUint("FEE_FLAT"))
            );
        HomeGatewayV3(payable(vm.envAddress("GATEWAY"))).setRemote(spoke, vm.envAddress("DESK"), DESK_GAS);
        NoteHub(payable(vm.envAddress("HUB"))).setRoute(spoke, cash, route);
    }

    function _peer() internal {
        FloatRoute(payable(vm.envAddress("SPOKE_ROUTE")))
            .setLane(uint64(vm.envUint("HOME_SELECTOR")), vm.envAddress("HOME_ROUTE"), false, PAYOUT_GAS, 0, 0);
    }

    function _fund(address to) internal {
        uint256 native = vm.envOr("NATIVE", uint256(0));
        if (native == 0) return;
        (bool ok,) = to.call{value: native}("");
        require(ok, "funding failed");
    }

    function _write(address desk, address route) internal {
        string memory out = vm.envOr("OUT", string(""));
        if (bytes(out).length == 0) return;
        string memory o = "o";
        vm.serializeAddress(o, "desk", desk);
        vm.serializeUint(o, "block", block.number);
        vm.writeJson(vm.serializeAddress(o, "route", route), out);
    }
}
