// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.24;

import {Test} from "forge-std/Test.sol";
import {MockERC20, FreezableERC20} from "./mocks/MockERC20.sol";
import {FloatRoute} from "../src/crosschain/v3/FloatRoute.sol";
import {IRouterClient} from "@chainlink/contracts-ccip/contracts/interfaces/IRouterClient.sol";
import {IAny2EVMMessageReceiver} from "@chainlink/contracts-ccip/contracts/interfaces/IAny2EVMMessageReceiver.sol";
import {Client} from "@chainlink/contracts-ccip/contracts/libraries/Client.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";

/// One router for both "chains": a message is delivered to its receiver in the same transaction, as coming from
/// the chain its sender was registered on. `hold` keeps messages for `deliver`/`replay` instead.
contract LoopRouter is IRouterClient {
    uint256 public fee;
    bool public hold;
    mapping(address => uint64) public chainOf;
    Client.Any2EVMMessage[] internal _held;
    address[] internal _heldTo;
    uint256 internal _n;

    constructor(uint256 fee_) {
        fee = fee_;
    }

    function register(address who, uint64 selector) external {
        chainOf[who] = selector;
    }

    function setHold(bool yes) external {
        hold = yes;
    }

    function isChainSupported(uint64) external pure returns (bool) {
        return true;
    }

    function getFee(uint64, Client.EVM2AnyMessage memory) external view returns (uint256) {
        return fee;
    }

    function ccipSend(uint64, Client.EVM2AnyMessage calldata m) external payable returns (bytes32 id) {
        if (msg.value < fee) revert InsufficientFeeTokenAmount();
        id = keccak256(abi.encode(++_n));
        Client.Any2EVMMessage memory out = Client.Any2EVMMessage({
            messageId: id,
            sourceChainSelector: chainOf[msg.sender],
            sender: abi.encode(msg.sender),
            data: m.data,
            destTokenAmounts: new Client.EVMTokenAmount[](0)
        });
        address to = abi.decode(m.receiver, (address));
        if (hold) {
            _held.push(out);
            _heldTo.push(to);
        } else {
            IAny2EVMMessageReceiver(to).ccipReceive(out);
        }
    }

    function deliver(uint256 i) external {
        IAny2EVMMessageReceiver(_heldTo[i]).ccipReceive(_held[i]);
    }

    /// Deliver anything, as from `from` on `selector`.
    function forge(address to, uint64 selector, address from, bytes calldata data) external {
        IAny2EVMMessageReceiver(to)
            .ccipReceive(
                Client.Any2EVMMessage(keccak256(data), selector, abi.encode(from), data, new Client.EVMTokenAmount[](0))
            );
    }
}

contract FloatRouteTest is Test {
    uint64 constant RH = 1;
    uint64 constant BNB = 2;
    uint256 constant NATIVE_FEE = 0.001 ether;

    address admin = makeAddr("admin");
    address hub = makeAddr("hub");
    address holder = makeAddr("holder");
    address other = makeAddr("other");

    LoopRouter router;
    FreezableERC20 usdg; // 6 decimals, on "Robinhood Chain"
    MockERC20 usdt; // 18 decimals, on "BNB Chain"
    FloatRoute rh;
    FloatRoute bnb;

    function setUp() public {
        router = new LoopRouter(NATIVE_FEE);
        usdg = new FreezableERC20("USDG", 6);
        usdt = new MockERC20("USDT", 18);
        rh = new FloatRoute(address(router), address(usdg), admin);
        bnb = new FloatRoute(address(router), address(usdt), admin);
        router.register(address(rh), RH);
        router.register(address(bnb), BNB);
        vm.startPrank(admin);
        // Robinhood -> BNB: 0.10 flat + 10 bp. BNB -> Robinhood: 0.10 flat.
        rh.setLane(BNB, address(bnb), true, 200_000, 10, 100_000);
        bnb.setLane(RH, address(rh), true, 200_000, 0, 0.1e18);
        vm.stopPrank();
        vm.deal(address(rh), 1 ether);
        vm.deal(address(bnb), 1 ether);
        usdg.mint(hub, 10_000e6);
        usdt.mint(hub, 10_000e18);
        vm.startPrank(hub);
        usdg.approve(address(rh), type(uint256).max);
        usdt.approve(address(bnb), type(uint256).max);
        vm.stopPrank();
    }

    function _dest(address a) internal pure returns (bytes32) {
        return bytes32(uint256(uint160(a)));
    }

    function test_paysTheOtherChainsStablecoinFromItsFloat() public {
        usdt.mint(address(bnb), 500e18);
        assertEq(rh.quote(address(usdg), 100e6, BNB), 200_000); // 0.10 + 0.10
        vm.prank(hub);
        assertEq(rh.convert(address(usdg), 100e6, BNB, _dest(holder)), 200_000);
        // The whole amount joins the Robinhood float; the holder is paid 99.80 USDT (18 decimals) on BNB.
        assertEq(usdg.balanceOf(address(rh)), 100e6);
        assertEq(usdt.balanceOf(holder), 99.8e18);
        assertEq(usdt.balanceOf(address(bnb)), 500e18 - 99.8e18);
        assertEq(address(rh).balance, 1 ether - NATIVE_FEE);
        assertEq(bnb.owedTotal(), 0);
    }

    function test_theOtherWayScalesDownTo6Decimals() public {
        usdg.mint(address(rh), 500e6);
        vm.prank(hub);
        // 50.123456789 USDT less 0.10 = 50.023456789 -> 50.023456 USDG (rounded down to 6 decimals).
        assertEq(bnb.convert(address(usdt), 50.123456789e18, RH, _dest(holder)), 0.1e18);
        assertEq(usdg.balanceOf(holder), 50_023_456);
    }

    function test_aShortFloatQueuesThePayoutUntilItIsToppedUp() public {
        usdt.mint(address(bnb), 40e18);
        vm.prank(hub);
        rh.convert(address(usdg), 100e6, BNB, _dest(holder));
        assertEq(usdt.balanceOf(holder), 0);
        assertEq(bnb.owed(holder), 99.8e18);
        assertEq(bnb.owedTotal(), 99.8e18);
        assertEq(bnb.free(), 0);

        // What is there is reserved for the queue: a second, smaller payout waits too, and the owner cannot take it.
        vm.prank(hub);
        rh.convert(address(usdg), 10e6, BNB, _dest(other));
        assertEq(bnb.owed(other), 9.89e18);
        vm.prank(admin);
        vm.expectRevert(abi.encodeWithSelector(FloatRoute.FloatShort.selector, 99.8e18 + 9.89e18 + 1e18, 40e18));
        bnb.withdraw(address(usdt), admin, 1e18);

        vm.expectRevert(abi.encodeWithSelector(FloatRoute.FloatShort.selector, 99.8e18, 40e18));
        bnb.settle(holder);
        bnb.settle(other); // covered by what is there
        assertEq(usdt.balanceOf(other), 9.89e18);

        usdt.mint(address(bnb), 100e18);
        vm.prank(other); // anyone may settle
        bnb.settle(holder);
        assertEq(usdt.balanceOf(holder), 99.8e18);
        assertEq(bnb.owedTotal(), 0);
        vm.expectRevert(FloatRoute.NothingOwed.selector);
        bnb.settle(holder);
    }

    function test_aRefusedTransferIsQueuedNotStuck() public {
        usdg.mint(address(rh), 500e6);
        usdg.freeze(holder, true);
        vm.prank(hub);
        bnb.convert(address(usdt), 20e18, RH, _dest(holder));
        assertEq(rh.owed(holder), 19.9e6);
        usdg.freeze(holder, false);
        rh.settle(holder);
        assertEq(usdg.balanceOf(holder), 19.9e6);
    }

    function test_aPayoutIsAppliedOnce() public {
        usdt.mint(address(bnb), 500e18);
        router.setHold(true);
        vm.prank(hub);
        rh.convert(address(usdg), 100e6, BNB, _dest(holder));
        router.deliver(0);
        router.deliver(0);
        assertEq(usdt.balanceOf(holder), 99.8e18);
    }

    function test_onlyThePeerOnItsChainCanOrderAPayout() public {
        usdt.mint(address(bnb), 500e18);
        bytes memory data = abi.encode(bytes32("x"), holder, uint256(100e18));
        vm.expectRevert(abi.encodeWithSelector(FloatRoute.UnknownSender.selector, RH, other));
        router.forge(address(bnb), RH, other, data);
        vm.expectRevert(abi.encodeWithSelector(FloatRoute.UnknownSender.selector, uint64(99), address(rh)));
        router.forge(address(bnb), 99, address(rh), data);
        // Not the router at all.
        vm.expectRevert();
        bnb.ccipReceive(
            Client.Any2EVMMessage(bytes32(0), RH, abi.encode(address(rh)), data, new Client.EVMTokenAmount[](0))
        );
        assertEq(usdt.balanceOf(holder), 0);
    }

    function test_convertRefusesWhatItCannotDo() public {
        vm.startPrank(hub);
        vm.expectRevert(abi.encodeWithSelector(FloatRoute.NoLane.selector, uint64(99), address(usdg)));
        rh.convert(address(usdg), 100e6, 99, _dest(holder));
        vm.expectRevert(abi.encodeWithSelector(FloatRoute.NoLane.selector, BNB, address(usdt)));
        rh.convert(address(usdt), 100e6, BNB, _dest(holder));
        vm.expectRevert(abi.encodeWithSelector(FloatRoute.BelowFee.selector, 100_000, 100_100));
        rh.convert(address(usdg), 100_000, BNB, _dest(holder));
        vm.expectRevert(FloatRoute.BadDest.selector);
        rh.convert(address(usdg), 100e6, BNB, bytes32(0));
        vm.expectRevert(FloatRoute.BadDest.selector);
        rh.convert(address(usdg), 100e6, BNB, bytes32(type(uint256).max));
        vm.stopPrank();

        vm.deal(address(rh), 0);
        vm.prank(hub);
        vm.expectRevert(abi.encodeWithSelector(FloatRoute.NativeShort.selector, NATIVE_FEE, 0));
        rh.convert(address(usdg), 100e6, BNB, _dest(holder));
        assertEq(usdg.balanceOf(hub), 10_000e6); // nothing taken by any of them
    }

    function test_aClosedLaneStopsNewConversionsButStillPaysWhatArrives() public {
        usdt.mint(address(bnb), 500e18);
        router.setHold(true);
        vm.prank(hub);
        rh.convert(address(usdg), 100e6, BNB, _dest(holder));
        vm.startPrank(admin);
        rh.setLane(BNB, address(bnb), false, 200_000, 10, 100_000);
        bnb.setLane(RH, address(rh), false, 200_000, 0, 0.1e18);
        vm.stopPrank();
        vm.prank(hub);
        vm.expectRevert(abi.encodeWithSelector(FloatRoute.NoLane.selector, BNB, address(usdg)));
        rh.convert(address(usdg), 100e6, BNB, _dest(holder));
        router.deliver(0);
        assertEq(usdt.balanceOf(holder), 99.8e18);
    }

    function test_ownerOnly() public {
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, address(this)));
        rh.setLane(BNB, address(bnb), true, 200_000, 0, 0);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, address(this)));
        rh.withdraw(address(usdg), address(this), 1);
        vm.startPrank(admin);
        vm.expectRevert(FloatRoute.BadLane.selector);
        rh.setLane(BNB, address(0), true, 200_000, 0, 0);
        vm.expectRevert(FloatRoute.BadLane.selector);
        rh.setLane(BNB, address(bnb), true, 200_000, 1_001, 0);
        usdg.mint(address(rh), 5e6);
        rh.withdraw(address(usdg), admin, 5e6);
        rh.withdraw(address(0), admin, 0.5 ether);
        vm.stopPrank();
        assertEq(usdg.balanceOf(admin), 5e6);
        assertEq(admin.balance, 0.5 ether);
    }
}
