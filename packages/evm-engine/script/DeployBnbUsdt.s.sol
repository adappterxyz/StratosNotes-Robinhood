// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.24;

import {Script, console2} from "forge-std/Script.sol";
import {BnbTestFaucet} from "../src/bnb-stocks/BnbTestFaucet.sol";
import {TestUsdt} from "../src/bnb-stocks/TestUsdt.sol";

/// The test USDT of BNB Chain testnet notes (docs/BNB-CHAIN.md), added to the faucet already deployed there.
/// The broadcaster must own FAUCET. Writes {usdt} to OUT.
///
///   FAUCET=0x... [USD_DRIP=10000e18] [USD_CAP=10000000e18] [COOLDOWN=86400] OUT=path \
///   forge script script/DeployBnbUsdt.s.sol --rpc-url <bnb testnet> --broadcast
contract DeployBnbUsdt is Script {
    function run() external {
        require(block.chainid == 97 || block.chainid == 31337, "BNB Chain testnet only");
        BnbTestFaucet faucet = BnbTestFaucet(vm.envAddress("FAUCET"));
        uint128 drip = uint128(vm.envOr("USD_DRIP", uint256(10_000e18)));
        uint128 cap = uint128(vm.envOr("USD_CAP", uint256(10_000_000e18)));
        uint64 cooldown = uint64(vm.envOr("COOLDOWN", uint256(1 days)));
        uint256 pk = vm.envOr("DEPLOYER_KEY", uint256(0));
        if (pk != 0) vm.startBroadcast(pk);
        else vm.startBroadcast();
        address deployer = pk != 0 ? vm.addr(pk) : msg.sender;
        TestUsdt usdt = new TestUsdt(deployer);
        usdt.setMinter(address(faucet), true);
        faucet.setDrip(address(usdt), drip, cooldown, cap);
        vm.stopBroadcast();
        console2.log("USDT", address(usdt));
        string memory out = vm.serializeAddress("out", "usdt", address(usdt));
        string memory path = vm.envOr("OUT", string(""));
        if (bytes(path).length != 0) vm.writeJson(out, path);
    }
}
