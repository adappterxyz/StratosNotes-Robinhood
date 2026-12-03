// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.24;

import {Test, console2} from "forge-std/Test.sol";
import {HomeGatewayV3, ISpokeHub} from "../src/crosschain/v3/HomeGatewayV3.sol";
import {RemoteReceiptV3} from "../src/crosschain/v3/RemoteReceiptV3.sol";
import {MessagesV3} from "../src/crosschain/v3/MessagesV3.sol";
import {RemoteVault} from "../src/crosschain/RemoteVault.sol";
import {MockCCIPRouter} from "./mocks/MockCCIPRouter.sol";
import {MockERC20} from "./mocks/MockERC20.sol";
import {IRouterClient} from "@chainlink/contracts-ccip/contracts/interfaces/IRouterClient.sol";
import {IAny2EVMMessageReceiver} from "@chainlink/contracts-ccip/contracts/interfaces/IAny2EVMMessageReceiver.sol";
import {Client} from "@chainlink/contracts-ccip/contracts/libraries/Client.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";

/// A router that keeps each message as sent (receiver, data and extra args as raw bytes) and delivers inbound
/// messages with any sender bytes: what a Solana lane needs, where a peer is a 32-byte key.
contract RawRouter is IRouterClient {
    struct Sent {
        uint64 dest;
        bytes receiver;
        bytes data;
        bytes extraArgs;
        uint256 value;
    }

    uint256 public fee;
    Sent[] internal _sent;
    uint256 private nonce;

    constructor(uint256 fee_) {
        fee = fee_;
    }

    function isChainSupported(uint64) external pure returns (bool) {
        return true;
    }

    function getFee(uint64, Client.EVM2AnyMessage memory) external view returns (uint256) {
        return fee;
    }

    function ccipSend(uint64 dest, Client.EVM2AnyMessage calldata m) external payable returns (bytes32 id) {
        if (msg.value < fee) revert InsufficientFeeTokenAmount();
        id = keccak256(abi.encode("raw", ++nonce));
        _sent.push(Sent(dest, m.receiver, m.data, m.extraArgs, msg.value));
    }

    function count() external view returns (uint256) {
        return _sent.length;
    }

    function sent(uint256 i) external view returns (Sent memory) {
        return _sent[i];
    }

    function deliver(address receiver, uint64 source, bytes memory sender, bytes memory data, bytes32 id) external {
        IAny2EVMMessageReceiver(receiver).ccipReceive(
            Client.Any2EVMMessage({
                messageId: id,
                sourceChainSelector: source,
                sender: sender,
                data: data,
                destTokenAmounts: new Client.EVMTokenAmount[](0)
            })
        );
    }
}

contract MockHub is ISpokeHub {
    uint64 public lastChain;
    bytes public lastData;
    uint256 public received;

    function onSpokeMessage(uint64 chainSelector, bytes32, bytes calldata data) external {
        lastChain = chainSelector;
        lastData = data;
        received++;
    }

    function send(HomeGatewayV3 g, uint64 chain, bytes calldata data) external payable returns (bytes32) {
        return g.hubSend{value: msg.value}(chain, data);
    }

    receive() external payable {}
}

contract GatewayV3Test is Test {
    uint64 constant HOME = 2032988798112970440; // Robinhood Chain testnet
    uint64 constant BASE = 10344971235874465080; // Base Sepolia
    uint64 constant SOL = 16423721717087811551; // Solana devnet
    uint256 constant FEE = 0.001 ether;

    // Solana keys (any 32 bytes with high bits set: none is an EVM address).
    bytes32 constant PROGRAM = 0xa1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90;
    bytes32 constant SENDER = 0xb1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f91;
    bytes32 constant STATE = 0xc1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f92;
    bytes32 constant INBOX = 0xd1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f93;
    bytes32 constant MINT = 0xe1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f94; // TSLAx stand-in
    bytes32 constant WALLET = 0xf1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f95;

    address admin = makeAddr("admin");
    address engine = makeAddr("engine");
    address forwarder = makeAddr("forwarder");
    address alice = makeAddr("alice");
    address holder = makeAddr("holder");

    RawRouter router;
    HomeGatewayV3 gateway;
    RemoteReceiptV3 rSol;

    function setUp() public {
        router = new RawRouter(FEE);
        gateway = new HomeGatewayV3(address(router), admin, engine, forwarder);
        bytes32[] memory accounts = new bytes32[](2);
        accounts[0] = STATE;
        accounts[1] = INBOX;
        vm.startPrank(admin);
        gateway.setRemoteSvm(SOL, PROGRAM, SENDER, 200_000, accounts, 2); // the inbox is writable
        rSol = RemoteReceiptV3(gateway.registerReceipt(SOL, MINT, 8, "TSLAx locked on Solana", "TSLAx.sol"));
        vm.stopPrank();
        vm.deal(address(this), 10 ether);
        vm.deal(alice, 10 ether);
        vm.deal(holder, 10 ether);
    }

    function _locked(bytes32 id, address account, uint256 amount) internal pure returns (bytes memory) {
        return abi.encode(MessagesV3.LOCKED, id, bytes32(uint256(uint160(account))), MINT, amount);
    }

    function _lockFromSolana(bytes32 id, address account, uint256 amount) internal {
        router.deliver(address(gateway), SOL, abi.encodePacked(SENDER), _locked(id, account, amount), id);
    }

    /// Alice's receipts are pledged, then leave the engine to `to`.
    function _payOut(address to, uint256 amount) internal {
        vm.prank(alice);
        rSol.transfer(engine, amount);
        vm.prank(engine);
        rSol.transfer(to, amount);
    }

    // -----------------------------------------------------------------------------------------------------
    // Solana: locks
    // -----------------------------------------------------------------------------------------------------

    function test_solanaLock_mintsOnce() public {
        _lockFromSolana(bytes32("lock-1"), alice, 5e8);
        assertEq(rSol.balanceOf(alice), 5e8);
        assertEq(rSol.remoteToken(), MINT);
        assertEq(rSol.decimals(), 8);
        // A replay (CCIP retry, manual execution) succeeds without effect.
        _lockFromSolana(bytes32("lock-1"), alice, 5e8);
        assertEq(rSol.balanceOf(alice), 5e8);
        assertEq(rSol.totalSupply(), 5e8);
    }

    function test_solanaLock_onlyFromTheConfiguredSender() public {
        bytes memory data = _locked(bytes32("lock-1"), alice, 5e8);
        // The program id is where messages go, not who they come from.
        vm.expectRevert(abi.encodeWithSelector(HomeGatewayV3.UnknownSender.selector, SOL, PROGRAM));
        router.deliver(address(gateway), SOL, abi.encodePacked(PROGRAM), data, bytes32("m"));
        // The right key on another chain.
        vm.expectRevert(abi.encodeWithSelector(HomeGatewayV3.UnknownSender.selector, BASE, SENDER));
        router.deliver(address(gateway), BASE, abi.encodePacked(SENDER), data, bytes32("m"));
        // A sender that is not 32 bytes.
        vm.expectRevert(abi.encodeWithSelector(HomeGatewayV3.UnknownSender.selector, SOL, bytes32(0)));
        router.deliver(address(gateway), SOL, abi.encodePacked(SENDER, uint8(1)), data, bytes32("m"));
        // Not through the router.
        vm.expectRevert();
        gateway.ccipReceive(
            Client.Any2EVMMessage(bytes32("m"), SOL, abi.encodePacked(SENDER), data, new Client.EVMTokenAmount[](0))
        );
        assertEq(rSol.totalSupply(), 0);
    }

    function test_solanaLock_refusesBadPayloads() public {
        // The account to credit must be a home-chain address.
        bytes memory dirty = abi.encode(MessagesV3.LOCKED, bytes32("l"), WALLET, MINT, uint256(1e8));
        vm.expectRevert(HomeGatewayV3.BadAddress.selector);
        router.deliver(address(gateway), SOL, abi.encodePacked(SENDER), dirty, bytes32("m"));
        // A token with no receipt stays executable (revert), to run again once registered.
        bytes memory unknown = abi.encode(MessagesV3.LOCKED, bytes32("l"), bytes32(uint256(uint160(alice))), WALLET, uint256(1e8));
        vm.expectRevert(abi.encodeWithSelector(HomeGatewayV3.UnknownToken.selector, SOL, WALLET));
        router.deliver(address(gateway), SOL, abi.encodePacked(SENDER), unknown, bytes32("m"));
        // A RELEASE is never accepted inbound; nor a short or zero-amount payload.
        bytes memory release = abi.encode(MessagesV3.RELEASE, bytes32("l"), bytes32(uint256(uint160(alice))), MINT, uint256(1e8));
        vm.expectRevert(HomeGatewayV3.WrongKind.selector);
        router.deliver(address(gateway), SOL, abi.encodePacked(SENDER), release, bytes32("m"));
        vm.expectRevert(MessagesV3.BadMessage.selector);
        router.deliver(address(gateway), SOL, abi.encodePacked(SENDER), abi.encode(MessagesV3.LOCKED, bytes32("l")), bytes32("m"));
        vm.expectRevert(MessagesV3.BadMessage.selector);
        router.deliver(address(gateway), SOL, abi.encodePacked(SENDER), _locked(bytes32("l"), alice, 0), bytes32("m"));
    }

    // -----------------------------------------------------------------------------------------------------
    // Solana: releases
    // -----------------------------------------------------------------------------------------------------

    function _assertSolanaRelease(uint256 i, bytes32 id, bytes32 to, uint256 amount) internal view {
        RawRouter.Sent memory s = router.sent(i);
        assertEq(s.dest, SOL);
        assertEq(s.receiver, abi.encode(PROGRAM), "addressed to the program");
        (uint256 kind, bytes32 gotId, bytes32 gotTo, bytes32 token, uint256 gotAmount) =
            abi.decode(s.data, (uint256, bytes32, bytes32, bytes32, uint256));
        assertEq(kind, MessagesV3.RELEASE);
        assertEq(gotId, id);
        assertEq(gotTo, to);
        assertEq(token, MINT);
        assertEq(gotAmount, amount);
        // Extra args: the Solana tag, then the struct.
        assertEq(bytes4(s.extraArgs), Client.SVM_EXTRA_ARGS_V1_TAG);
        bytes memory body = new bytes(s.extraArgs.length - 4);
        for (uint256 k = 0; k < body.length; k++) body[k] = s.extraArgs[k + 4];
        Client.SVMExtraArgsV1 memory a = abi.decode(body, (Client.SVMExtraArgsV1));
        assertEq(a.computeUnits, 200_000);
        assertEq(a.accountIsWritableBitmap, 2);
        assertTrue(a.allowOutOfOrderExecution, "CCIP requires out-of-order execution for Solana");
        assertEq(a.tokenReceiver, bytes32(0));
        assertEq(a.accounts.length, 2);
        assertEq(a.accounts[0], STATE);
        assertEq(a.accounts[1], INBOX);
    }

    /// A holder with no Solana address: the release is parked, never queued, and nothing blocks the queue. Once the
    /// holder names an address, anyone queues it and a flush sends it.
    function test_solanaRelease_parkedUntilAnAddressIsSet() public {
        _lockFromSolana(bytes32("lock-1"), alice, 5e8);
        _payOut(holder, 2e8);
        assertEq(rSol.totalSupply(), 3e8, "burned on leaving the engine");
        assertEq(gateway.parked(address(rSol), holder), 2e8);
        assertEq(gateway.releasesQueued(), 0);
        _payOut(holder, 1e8);
        assertEq(gateway.parked(address(rSol), holder), 3e8, "adds up in one slot");

        vm.expectRevert(HomeGatewayV3.NoReleaseAddress.selector);
        gateway.unpark(address(rSol), holder);
        vm.prank(holder);
        gateway.setReleaseAddress(SOL, WALLET);
        gateway.unpark(address(rSol), holder); // anyone
        assertEq(gateway.parked(address(rSol), holder), 0);
        assertEq(gateway.releasesQueued(), 1);
        vm.expectRevert(HomeGatewayV3.NothingParked.selector);
        gateway.unpark(address(rSol), holder);

        gateway.fundFees{value: 1 ether}();
        assertEq(gateway.flush(10), 1);
        assertEq(router.count(), 1);
        _assertSolanaRelease(0, gateway.releaseId(1), WALLET, 3e8);
        assertEq(gateway.flush(10), 0, "sent once");
    }

    function test_solanaRelease_queuedDirectlyWithAnAddress_andJoins() public {
        _lockFromSolana(bytes32("lock-1"), alice, 5e8);
        vm.prank(holder);
        gateway.setReleaseAddress(SOL, WALLET);
        _payOut(holder, 2e8);
        _payOut(holder, 1e8);
        assertEq(gateway.parked(address(rSol), holder), 0);
        assertEq(gateway.releasesQueued(), 1, "the second joins the open release");
        // The holder pays the fee themselves: no pool needed.
        vm.prank(holder);
        gateway.sendQueued{value: 1 ether}(1);
        assertEq(holder.balance, 10 ether - FEE, "excess refunded");
        _assertSolanaRelease(0, gateway.releaseId(1), WALLET, 3e8);
        vm.expectRevert(abi.encodeWithSelector(HomeGatewayV3.NotQueued.selector, 1));
        gateway.sendQueued{value: FEE}(1);
        // After it is sent, the next payout opens a new release.
        _payOut(holder, 1e8);
        assertEq(gateway.releasesQueued(), 2);
    }

    function test_solanaRedeem_fromTheWallet() public {
        _lockFromSolana(bytes32("lock-1"), alice, 5e8);
        vm.startPrank(alice);
        vm.expectRevert(HomeGatewayV3.BadAddress.selector);
        gateway.redeem{value: FEE}(address(rSol), 1e8, bytes32(0));
        vm.expectRevert(abi.encodeWithSelector(HomeGatewayV3.FeeTooLow.selector, FEE));
        gateway.redeem{value: FEE - 1}(address(rSol), 1e8, WALLET);
        gateway.redeem{value: FEE}(address(rSol), 1e8, WALLET);
        vm.stopPrank();
        assertEq(rSol.balanceOf(alice), 4e8);
        bytes32 id = keccak256(abi.encode(block.chainid, address(gateway), uint256(1)));
        _assertSolanaRelease(0, id, WALLET, 1e8);
    }

    function test_pause_stopsSendingNotQueueing() public {
        _lockFromSolana(bytes32("lock-1"), alice, 5e8);
        vm.prank(holder);
        gateway.setReleaseAddress(SOL, WALLET);
        vm.prank(admin);
        gateway.pause();
        _lockFromSolana(bytes32("lock-2"), alice, 1e8); // inbound still works
        _payOut(holder, 2e8); // queueing still works
        assertEq(gateway.releasesQueued(), 1);
        vm.expectRevert(Pausable.EnforcedPause.selector);
        gateway.flush(1);
        // A CRE report while paused is a no-op, not a revert.
        vm.prank(forwarder);
        gateway.onReport("", abi.encode(uint8(1), uint256(5)));
        assertEq(router.count(), 0);
        vm.prank(admin);
        gateway.unpause();
        gateway.fundFees{value: 1 ether}();
        vm.prank(forwarder);
        gateway.onReport("", abi.encode(uint8(1), uint256(5)));
        assertEq(router.count(), 1);
    }

    /// Queueing runs inside the engine's capped push (150k gas per transfer).
    function test_release_gasFitsThePushCap() public {
        _lockFromSolana(bytes32("lock-1"), alice, 9e8);
        vm.prank(alice);
        rSol.transfer(engine, 9e8);
        vm.prank(holder);
        gateway.setReleaseAddress(SOL, WALLET);
        vm.prank(engine);
        uint256 g = gasleft();
        rSol.transfer(holder, 1e8);
        uint256 fresh = g - gasleft();
        console2.log("v3: receipt out of the engine, new release queued (gas):", fresh);
        assertLt(fresh, 125_000);
        address other = makeAddr("other");
        vm.prank(engine);
        (bool ok,) = address(rSol).call{gas: 150_000}(abi.encodeCall(rSol.transfer, (other, 1e8)));
        assertTrue(ok, "parking fits the cap, all cold");
        vm.prank(other);
        gateway.setReleaseAddress(SOL, bytes32(uint256(WALLET) + 1));
        vm.prank(engine);
        (ok,) = address(rSol).call{gas: 150_000}(abi.encodeCall(rSol.transfer, (other, 1e8)));
        assertTrue(ok, "a new release fits the cap");
    }

    function test_amounts_beyondOneRelease() public {
        uint256 big = uint256(type(uint88).max) + 5;
        _lockFromSolana(bytes32("lock-1"), alice, big);
        _payOut(holder, big); // parked: any size
        vm.prank(holder);
        gateway.setReleaseAddress(SOL, WALLET);
        gateway.unpark(address(rSol), holder);
        assertEq(gateway.releasesQueued(), 2, "split over two releases");
        (,, uint88 a1,) = gateway.releases(1);
        (,, uint88 a2,) = gateway.releases(2);
        assertEq(uint256(a1) + a2, big);
    }

    // -----------------------------------------------------------------------------------------------------
    // Configuration
    // -----------------------------------------------------------------------------------------------------

    function test_config_checks() public {
        bytes32[] memory none = new bytes32[](0);
        bytes32[] memory many = new bytes32[](17);
        bytes32[] memory two = new bytes32[](2);
        vm.startPrank(admin);
        vm.expectRevert(HomeGatewayV3.BadInputs.selector);
        gateway.setRemoteSvm(SOL, PROGRAM, SENDER, 400_001, none, 0); // over CCIP's compute cap
        vm.expectRevert(HomeGatewayV3.BadInputs.selector);
        gateway.setRemoteSvm(SOL, PROGRAM, SENDER, 200_000, many, 0);
        vm.expectRevert(HomeGatewayV3.BadInputs.selector);
        gateway.setRemoteSvm(SOL, PROGRAM, SENDER, 200_000, two, 4); // a writable bit with no account
        vm.expectRevert(HomeGatewayV3.BadInputs.selector);
        gateway.setRemoteSvm(SOL, PROGRAM, bytes32(0), 200_000, two, 0);
        vm.expectRevert(HomeGatewayV3.AlreadyRegistered.selector);
        gateway.registerReceipt(SOL, MINT, 8, "x", "x");
        vm.stopPrank();
        vm.expectRevert();
        gateway.setRemoteSvm(SOL, PROGRAM, SENDER, 200_000, none, 0); // not the owner
        (bytes32[] memory accounts, uint64 bitmap) = gateway.svmAccounts(SOL);
        assertEq(accounts.length, 2);
        assertEq(bitmap, 2);
        // A release address must fit its chain, and the chain must be known.
        vm.expectRevert(abi.encodeWithSelector(HomeGatewayV3.UnknownRemote.selector, BASE));
        gateway.setReleaseAddress(BASE, WALLET);
        vm.prank(admin);
        gateway.setRemote(BASE, makeAddr("vault"), 300_000);
        vm.expectRevert(HomeGatewayV3.BadAddress.selector);
        gateway.setReleaseAddress(BASE, WALLET); // 32 bytes: not an EVM address
        gateway.setReleaseAddress(BASE, bytes32(uint256(uint160(holder))));
        gateway.setReleaseAddress(BASE, bytes32(0)); // back to the default
    }

    // -----------------------------------------------------------------------------------------------------
    // The hub pass-through
    // -----------------------------------------------------------------------------------------------------

    function test_hub_messagesPassThrough() public {
        MockHub hub = new MockHub();
        bytes memory claim = abi.encode(uint256(16), bytes32("claim-1"), uint256(42));
        // No hub yet: the message reverts and stays executable.
        vm.expectRevert(HomeGatewayV3.NoHub.selector);
        router.deliver(address(gateway), SOL, abi.encodePacked(SENDER), claim, bytes32("m"));
        vm.prank(admin);
        gateway.setHub(address(hub));
        router.deliver(address(gateway), SOL, abi.encodePacked(SENDER), claim, bytes32("m"));
        assertEq(hub.received(), 1);
        assertEq(hub.lastChain(), SOL);
        assertEq(hub.lastData(), claim);
        // Still only from the configured sender.
        vm.expectRevert(abi.encodeWithSelector(HomeGatewayV3.UnknownSender.selector, SOL, PROGRAM));
        router.deliver(address(gateway), SOL, abi.encodePacked(PROGRAM), claim, bytes32("m"));

        // Outbound: the hub only, hub kinds only, fee from the hub with the excess refunded.
        vm.expectRevert(HomeGatewayV3.OnlyHub.selector);
        gateway.hubSend{value: FEE}(SOL, claim);
        vm.expectRevert(HomeGatewayV3.WrongKind.selector);
        hub.send{value: FEE}(gateway, SOL, abi.encode(uint256(2), bytes32("x"), WALLET, MINT, uint256(1)));
        vm.expectRevert(abi.encodeWithSelector(HomeGatewayV3.UnknownRemote.selector, BASE));
        hub.send{value: FEE}(gateway, BASE, claim);
        hub.send{value: 1 ether}(gateway, SOL, claim);
        assertEq(address(hub).balance, 1 ether - FEE);
        RawRouter.Sent memory s = router.sent(0);
        assertEq(s.data, claim);
        assertEq(s.receiver, abi.encode(PROGRAM));
        assertEq(bytes4(s.extraArgs), Client.SVM_EXTRA_ARGS_V1_TAG);
        assertEq(gateway.quoteHubSend(SOL, claim), FEE);
    }
}

/// The same gateway with an EVM chain: the v2 RemoteVault, unchanged, locks and pays out. The message bytes are
/// the same in v2 and v3.
contract GatewayV3EvmTest is Test {
    uint64 constant HOME = 2032988798112970440;
    uint64 constant BASE = 10344971235874465080;
    uint256 constant FEE = 0.001 ether;

    address admin = makeAddr("admin");
    address engine = makeAddr("engine");
    address alice = makeAddr("alice");
    address holder = makeAddr("holder");

    MockCCIPRouter homeRouter;
    MockCCIPRouter baseRouter;
    HomeGatewayV3 gateway;
    RemoteVault vault;
    MockERC20 usdc;
    RemoteReceiptV3 receipt;

    function setUp() public {
        homeRouter = new MockCCIPRouter(HOME, FEE);
        baseRouter = new MockCCIPRouter(BASE, FEE);
        homeRouter.connect(baseRouter);
        baseRouter.connect(homeRouter);
        gateway = new HomeGatewayV3(address(homeRouter), admin, engine, makeAddr("forwarder"));
        vault = new RemoteVault(address(baseRouter), admin, HOME);
        usdc = new MockERC20("USDC", 6);
        vm.startPrank(admin);
        vault.setHomeGateway(address(gateway));
        vault.setToken(address(usdc), true);
        gateway.setRemote(BASE, address(vault), 300_000);
        receipt = RemoteReceiptV3(gateway.registerReceipt(BASE, bytes32(uint256(uint160(address(usdc)))), 6, "USDC on Base", "USDC.base"));
        vm.stopPrank();
        usdc.mint(alice, 1000e6);
        vm.deal(alice, 1 ether);
        vm.deal(address(this), 1 ether);
    }

    function test_evmVault_lockPayOutAndRedeem() public {
        vm.startPrank(alice);
        usdc.approve(address(vault), 1000e6);
        vault.lock{value: FEE}(address(usdc), 1000e6, alice);
        vm.stopPrank();
        baseRouter.deliverAll();
        assertEq(receipt.balanceOf(alice), 1000e6, "a v2 vault's LOCKED is read by v3");

        // Pledged, then paid out to a holder: released to the holder's own address on Base (the EVM default).
        vm.prank(alice);
        receipt.transfer(engine, 600e6);
        vm.prank(engine);
        receipt.transfer(holder, 600e6);
        assertEq(gateway.releasesQueued(), 1);
        assertEq(gateway.parked(address(receipt), holder), 0, "an EVM chain never parks");
        gateway.fundFees{value: 0.1 ether}();
        assertEq(gateway.flush(5), 1);
        homeRouter.deliverAll();
        assertEq(usdc.balanceOf(holder), 600e6, "the v2 vault reads v3's RELEASE");

        // Direct redeem of unpledged receipts, to another address.
        address other = makeAddr("other");
        vm.prank(alice);
        gateway.redeem{value: FEE}(address(receipt), 400e6, bytes32(uint256(uint160(other))));
        homeRouter.deliverAll();
        assertEq(usdc.balanceOf(other), 400e6);
        assertEq(usdc.balanceOf(address(vault)), 0);
        assertEq(receipt.totalSupply(), 0);

        // A replayed release pays nothing more.
        homeRouter.deliver(0);
        assertEq(usdc.balanceOf(holder), 600e6);
    }

    function test_evmRedeem_refusesANonEvmRecipient() public {
        vm.startPrank(alice);
        usdc.approve(address(vault), 10e6);
        vault.lock{value: FEE}(address(usdc), 10e6, alice);
        vm.stopPrank();
        baseRouter.deliverAll();
        vm.prank(alice);
        vm.expectRevert(HomeGatewayV3.BadAddress.selector);
        gateway.redeem{value: FEE}(address(receipt), 1e6, bytes32(type(uint256).max));
    }
}
