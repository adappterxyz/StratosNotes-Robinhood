// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.24;

import {Script, console2} from "forge-std/Script.sol";
import {IRouterClient} from "@chainlink/contracts-ccip/contracts/interfaces/IRouterClient.sol";
import {Client} from "@chainlink/contracts-ccip/contracts/libraries/Client.sol";
import {HomeGatewayV3} from "../src/crosschain/v3/HomeGatewayV3.sol";
import {NoteHub} from "../src/crosschain/v3/NoteHub.sol";
import {CcipTokenRoute} from "../src/crosschain/v3/CcipTokenRoute.sol";
import {HubMessages as H} from "../src/crosschain/v3/HubMessages.sol";
import {CreReceiver} from "../src/cre/CreReceiver.sol";

/// Investing from Solana (docs/SOLANA.md part 2, docs/HUB-AND-SPOKES.md): on the note's home chain, the hub, its own
/// gateway (a gateway talks to one program per chain, and the collateral gateway's Solana peer is the vault) and the
/// conversion route for the home cash CCIP itself carries to Solana (USDC from Base). One run, by the owner:
///
///   CHAIN=base-sepolia ENGINE=0x.. OWNER=0x.. SPOKE_SELECTOR=16423721717087811551 \
///   PROGRAM=0x.. SENDER=0x.. STATE=0x.. INBOX=0x.. CASH=0x<home USDC> ROUTE_FEE=100000 \
///   [COMPUTE_UNITS=200000] [HUB_NATIVE=wei] [ROUTE_NATIVE=wei] [OUT=path] \
///     forge script script/DeployHub.s.sol --rpc-url $RPC --broadcast
///
/// PROGRAM, SENDER, STATE and INBOX are notes_access's addresses as 32 bytes (solana/scripts/access.ts addresses).
/// ROUTE_FEE is the route's flat fee per claim in the cash token's base units; HUB_NATIVE funds the answers the hub
/// sends (CONFIRMED), ROUTE_NATIVE the CCIP fee of the claims the route pays out. Before anything is deployed the
/// router is asked for the fee of both kinds of message, so a lane or a token it does not carry stops the run.
/// scripts/deploy-hub.sh runs this, on a fork first, and writes the record.
contract DeployHub is Script {
    function _router(string memory name) internal pure returns (address) {
        bytes32 h = keccak256(bytes(name));
        if (h == keccak256("base-sepolia")) return 0xD3b06cEbF099CE7DA4AcCf578aaebFDBd6e88a93;
        if (h == keccak256("robinhood-testnet")) return 0x30D197C6F5bE050D5525dD94d01760FaCdB67e7C;
        if (h == keccak256("bnb-testnet")) return 0xE1053aE1857476f36A3C62580FF9b016E8EE8F6f;
        revert(string.concat("unknown chain: ", name));
    }

    function run() external {
        address router = _router(vm.envString("CHAIN"));
        address engine = vm.envAddress("ENGINE");
        address owner = vm.envAddress("OWNER");
        uint64 selector = uint64(vm.envUint("SPOKE_SELECTOR"));
        address cash = vm.envAddress("CASH");
        uint128 routeFee = uint128(vm.envUint("ROUTE_FEE"));
        uint256 hubNative = vm.envOr("HUB_NATIVE", uint256(0));
        uint256 routeNative = vm.envOr("ROUTE_NATIVE", uint256(0));
        address forwarder = vm.envOr("FORWARDER", address(0));
        if (forwarder == address(0)) forwarder = CreReceiver(engine).getForwarderAddress();

        // The router must carry the cash token to a wallet on the spoke: a token-only message, as the route sends.
        uint256 tokenFee = _tokenFee(router, selector, cash);
        console2.log("CCIP fee of a claim paid on the spoke (wei)", tokenFee);

        uint256 pk = vm.envOr("DEPLOYER_KEY", uint256(0));
        if (pk != 0) vm.startBroadcast(pk);
        else vm.startBroadcast();

        HomeGatewayV3 gateway = new HomeGatewayV3(router, owner, engine, forwarder);
        NoteHub hub = new NoteHub(engine, address(gateway), owner);
        CcipTokenRoute route = new CcipTokenRoute(router, owner);
        bytes32[] memory accounts = new bytes32[](2);
        accounts[0] = vm.envBytes32("STATE");
        accounts[1] = vm.envBytes32("INBOX");
        gateway.setRemoteSvm(
            selector,
            vm.envBytes32("PROGRAM"),
            vm.envBytes32("SENDER"),
            uint32(vm.envOr("COMPUTE_UNITS", uint256(200_000))),
            accounts,
            2 // the inbox is written
        );
        gateway.setHub(address(hub));
        route.setLane(selector, cash, true, true, routeFee);
        hub.setRoute(selector, cash, address(route));
        if (hubNative != 0) {
            (bool ok,) = address(hub).call{value: hubNative}("");
            require(ok, "funding the hub failed");
        }
        if (routeNative != 0) {
            (bool ok,) = address(route).call{value: routeNative}("");
            require(ok, "funding the route failed");
        }
        vm.stopBroadcast();

        // What a hub message to the spoke costs now (an OPEN, a CONFIRMED, a PROCEEDS: all 224 bytes).
        uint256 messageFee =
            gateway.quoteHubSend(selector, H.encode(H.OPEN, bytes32(uint256(1)), bytes32(0), 1, 1_000_000, 100, 1));
        console2.log("HomeGatewayV3 (hub)", address(gateway));
        console2.log("NoteHub", address(hub));
        console2.log("CcipTokenRoute", address(route));
        console2.log("CCIP fee of a hub message (wei)", messageFee);

        vm.serializeAddress("out", "router", router);
        vm.serializeAddress("out", "engine", engine);
        vm.serializeAddress("out", "forwarder", forwarder);
        vm.serializeAddress("out", "gateway", address(gateway));
        vm.serializeAddress("out", "hub", address(hub));
        vm.serializeAddress("out", "route", address(route));
        vm.serializeAddress("out", "cash", cash);
        vm.serializeUint("out", "routeFee", routeFee);
        vm.serializeUint("out", "hubNativeWei", hubNative);
        vm.serializeUint("out", "routeNativeWei", routeNative);
        vm.serializeUint("out", "messageFeeWei", messageFee);
        vm.serializeUint("out", "claimFeeWei", tokenFee);
        string memory json = vm.serializeUint("out", "block", block.number);
        string memory out = vm.envOr("OUT", string(""));
        if (bytes(out).length != 0) vm.writeJson(json, out);
    }

    function _tokenFee(address router, uint64 selector, address cash) internal view returns (uint256) {
        Client.EVMTokenAmount[] memory tokens = new Client.EVMTokenAmount[](1);
        tokens[0] = Client.EVMTokenAmount({token: cash, amount: 1_000_000});
        return IRouterClient(router).getFee(
            selector,
            Client.EVM2AnyMessage({
                receiver: abi.encode(bytes32(0)),
                data: "",
                tokenAmounts: tokens,
                feeToken: address(0),
                extraArgs: Client._svmArgsToBytes(
                    Client.SVMExtraArgsV1({
                        computeUnits: 0,
                        accountIsWritableBitmap: 0,
                        allowOutOfOrderExecution: true,
                        tokenReceiver: bytes32(uint256(0xA11CE)),
                        accounts: new bytes32[](0)
                    })
                )
            })
        );
    }
}
