// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.24;

import {Script, console2} from "forge-std/Script.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {HomeGatewayV3} from "../src/crosschain/v3/HomeGatewayV3.sol";
import {NoteHub} from "../src/crosschain/v3/NoteHub.sol";
import {SpokeDesk} from "../src/crosschain/v3/SpokeDesk.sol";
import {FloatRoute} from "../src/crosschain/v3/FloatRoute.sol";

/// An EVM spoke for a home chain that already has its hub (docs/HUB-AND-SPOKES.md): the desk and the float on the
/// spoke, the float route at home, wired to each other. Three runs by the owner, in this order
/// (scripts/deploy-spoke.sh does them, on forks first, and writes the record):
///
///   STEP=spoke  on the spoke: SpokeDesk and FloatRoute for the spoke's cash; the desk hears HOME_GATEWAY.
///               ROUTER CASH HOME_SELECTOR HOME_GATEWAY OWNER [FLOAT=cash base units to put in the float]
///   STEP=home   at home: FloatRoute for the home cash with its lane to the spoke open; the hub's gateway hears the
///               desk; the hub pays claims for the spoke through the route.
///               ROUTER CASH SPOKE_SELECTOR GATEWAY HUB DESK SPOKE_ROUTE OWNER FEE_FLAT [FEE_BPS] [NATIVE=wei]
///   STEP=peer   on the spoke again: its float pays what the home route orders (its own lane stays closed).
///               SPOKE_ROUTE HOME_SELECTOR HOME_ROUTE
contract DeploySpoke is Script {
    uint32 constant PAYOUT_GAS = 200_000; // a payout from a float
    uint32 constant DESK_GAS = 300_000; // OPEN, CONFIRMED or PROCEEDS at the desk
    uint32 constant HOME_GAS = 1_500_000; // SUBSCRIBED or CLAIM at the hub (test/NoteHub.t.sol: under 1.2M)

    function run() external {
        bytes32 step = keccak256(bytes(vm.envString("STEP")));
        uint256 pk = vm.envOr("DEPLOYER_KEY", uint256(0));
        if (pk != 0) vm.startBroadcast(pk);
        else vm.startBroadcast();
        if (step == keccak256("spoke")) _spoke();
        else if (step == keccak256("home")) _home();
        else if (step == keccak256("peer")) _peer();
        else revert("STEP is spoke, home or peer");
        vm.stopBroadcast();
    }

    function _spoke() internal {
        address router = vm.envAddress("ROUTER");
        address cash = vm.envAddress("CASH");
        address owner = vm.envAddress("OWNER");
        SpokeDesk desk = new SpokeDesk(router, cash, uint64(vm.envUint("HOME_SELECTOR")), owner);
        desk.setHome(vm.envAddress("HOME_GATEWAY"), HOME_GAS);
        FloatRoute route = new FloatRoute(router, cash, owner);
        uint256 float = vm.envOr("FLOAT", uint256(0));
        if (float != 0) require(IERC20(cash).transfer(address(route), float), "funding the float failed");
        console2.log("SpokeDesk", address(desk));
        console2.log("FloatRoute (spoke)", address(route));
        console2.log("CCIP fee of a subscription or a claim (wei)", desk.quoteSend());
        _write(address(desk), address(route));
    }

    function _home() internal {
        address cash = vm.envAddress("CASH");
        uint64 spoke = uint64(vm.envUint("SPOKE_SELECTOR"));
        FloatRoute route = new FloatRoute(vm.envAddress("ROUTER"), cash, vm.envAddress("OWNER"));
        route.setLane(
            spoke,
            vm.envAddress("SPOKE_ROUTE"),
            true,
            PAYOUT_GAS,
            uint16(vm.envOr("FEE_BPS", uint256(0))),
            uint128(vm.envUint("FEE_FLAT"))
        );
        HomeGatewayV3(payable(vm.envAddress("GATEWAY"))).setRemote(spoke, vm.envAddress("DESK"), DESK_GAS);
        NoteHub(payable(vm.envAddress("HUB"))).setRoute(spoke, cash, address(route));
        uint256 native = vm.envOr("NATIVE", uint256(0));
        if (native != 0) {
            (bool ok,) = address(route).call{value: native}("");
            require(ok, "funding the route failed");
        }
        console2.log("FloatRoute (home)", address(route));
        _write(address(0), address(route));
    }

    function _peer() internal {
        FloatRoute(payable(vm.envAddress("SPOKE_ROUTE")))
            .setLane(uint64(vm.envUint("HOME_SELECTOR")), vm.envAddress("HOME_ROUTE"), false, PAYOUT_GAS, 0, 0);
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
