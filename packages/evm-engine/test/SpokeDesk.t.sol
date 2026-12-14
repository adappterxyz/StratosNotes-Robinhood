// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.24;

import {console2} from "forge-std/Test.sol";
import {NoteHubBase} from "./NoteHub.t.sol";
import {RawRouter} from "./GatewayV3.t.sol";
import {MockERC20, FreezableERC20} from "./mocks/MockERC20.sol";
import {NoteHub} from "../src/crosschain/v3/NoteHub.sol";
import {SpokeDesk} from "../src/crosschain/v3/SpokeDesk.sol";
import {FloatRoute} from "../src/crosschain/v3/FloatRoute.sol";
import {HubMessages as H} from "../src/crosschain/v3/HubMessages.sol";

/// A note at home (the engine, the real gateway and hub) sold on an EVM spoke through SpokeDesk, and paid there
/// through FloatRoute. One RawRouter stands for CCIP both ways: the test carries each message across.
contract SpokeDeskTest is NoteHubBase {
    uint64 constant HOME = 5_000;
    uint64 constant SPOKE = 6_000;

    MockERC20 usdt; // the spoke's cash, 18 decimals like USDT on BNB Chain
    SpokeDesk desk;
    address alice = makeAddr("alice");
    address bob = makeAddr("bob");
    address treasury = makeAddr("treasury");

    function setUp() public override {
        super.setUp();
        usdt = new MockERC20("USDT", 18);
        desk = new SpokeDesk(address(router), address(usdt), HOME, admin);
        vm.startPrank(admin);
        desk.setHome(address(gateway), 1_500_000);
        gateway.setRemote(SPOKE, address(desk), 300_000);
        vm.stopPrank();
        for (uint256 i = 0; i < 2; i++) {
            address who = i == 0 ? alice : bob;
            usdt.mint(who, 1_000_000e18);
            vm.deal(who, 1 ether);
            vm.prank(who);
            usdt.approve(address(desk), type(uint256).max);
        }
    }

    function _b32(address a) internal pure returns (bytes32) {
        return bytes32(uint256(uint160(a)));
    }

    /// Carry the message the router took last (or at `i`) to its receiver, as sent by `from` on `fromChain`.
    function _carry(uint256 i, uint64 fromChain, address from) internal {
        RawRouter.Sent memory s = router.sent(i);
        router.deliver(
            abi.decode(s.receiver, (address)), fromChain, abi.encode(from), s.data, keccak256(abi.encode("c", ++nonce))
        );
    }

    function _toHome() internal {
        _carry(router.count() - 1, SPOKE, address(desk));
    }

    function _toSpoke() internal {
        _carry(router.count() - 1, HOME, address(gateway));
    }

    function _fromHome(bytes memory data) internal {
        router.deliver(address(desk), HOME, abi.encode(address(gateway)), data, keccak256(abi.encode("f", ++nonce)));
    }

    function _openOnSpoke(Fixture memory f, uint256 idx, uint256 price, uint256 cap)
        internal
        returns (uint256 pid, address issuer, uint256 spokePrice)
    {
        issuer = makeAddr(string.concat("issuer", vm.toString(idx)));
        pid = _issue(f, issuer, makeAddr(string.concat("pa", vm.toString(idx))));
        cashNow = _cash(f);
        // One unit costs the same number of dollars on the spoke, in its own decimals.
        spokePrice = price * 10 ** (18 - cashNow.decimals());
        vm.deal(issuer, 1 ether);
        vm.startPrank(issuer);
        hub.sponsor(pid, 0, f.subscribeStep, NOTE, CASH, uint128(price));
        hub.openSpoke{value: FEE}(pid, SPOKE, uint128(spokePrice), uint64(cap), uint64(block.timestamp + 1 hours));
        cashNow.approve(address(hub), type(uint256).max);
        vm.stopPrank();
        _toSpoke();
    }

    function test_aNoteSoldAndPaidOnAnEvmSpoke() public {
        uint256 ran;
        uint256 paidOnSpoke;
        for (uint256 i = 0; i < fixtures.length; i++) {
            (bool did, bool converted) = _run(i);
            if (did) ran++;
            if (converted) paidOnSpoke++;
        }
        console2.log("fixtures sold on the spoke", ran, "paid there through the float", paidOnSpoke);
        assertGt(ran, 10);
        assertGt(paidOnSpoke, 5);
    }

    function _run(uint256 idx) internal returns (bool, bool converted) {
        Fixture memory f = _fixture(idx);
        (uint256 units, uint256 price) = _terms(f);
        if (units == 0) return (false, false);
        uint256 uA = units * 2 / 3;
        uint256 uB = units - uA;
        (uint256 pid, address issuer, uint256 spokePrice) = _openOnSpoke(f, idx, price, units);
        {
            (uint128 p, uint64 cap, uint64 closesAt, uint64 taken) = desk.offers(pid);
            assertEq(p, spokePrice);
            assertEq(cap, units);
            assertEq(closesAt, block.timestamp + 1 hours);
            assertEq(taken, 0);
        }
        _fund(pid, issuer, units * price, true);

        // Alice and Bob pay USDT on the spoke; the fee excess comes back.
        uint256 aliceUsdt = usdt.balanceOf(alice);
        uint256 aliceEth = alice.balance;
        vm.prank(alice);
        bytes32 idA = desk.subscribe{value: 3 * FEE}(pid, uint64(uA));
        assertEq(alice.balance, aliceEth - FEE);
        assertEq(aliceUsdt - usdt.balanceOf(alice), uA * spokePrice);
        _toHome();
        assertEq(_status(idA), hub.CONFIRMED(), "alice confirmed at home");
        vm.prank(bob);
        vm.expectRevert(SpokeDesk.OverCap.selector);
        desk.subscribe{value: FEE}(pid, uint64(uB + 1));
        vm.prank(bob);
        bytes32 idB = desk.subscribe{value: FEE}(pid, uint64(uB));
        _toHome();
        assertEq(desk.unitsOf(pid, alice), 0, "not hers until home answers");

        // Home answers; the desk records the units.
        uint256 at = router.count();
        assertEq(hub.flush{value: 2 * FEE}(5), 2);
        _carry(at, HOME, address(gateway));
        _carry(at + 1, HOME, address(gateway));
        _carry(at, HOME, address(gateway)); // a replay changes nothing
        assertEq(desk.unitsOf(pid, alice), uA);
        assertEq(desk.unitsOf(pid, bob), uB);
        assertEq(desk.raised(pid), units * spokePrice);
        (uint8 status,,,,,) = desk.subs(idB);
        assertEq(status, desk.CONFIRMED());

        // The issuer claims what the spoke raised, there.
        vm.prank(issuer);
        hub.claimProceeds{value: FEE}(pid, SPOKE, _b32(treasury));
        uint256 had = usdt.balanceOf(treasury);
        _toSpoke();
        assertEq(usdt.balanceOf(treasury) - had, units * spokePrice, "proceeds paid on the spoke");
        assertEq(desk.raised(pid), 0);

        // The rest of the book at home, then the note runs to its end.
        address[] memory holders = _holders(f, idx);
        for (uint256 k = 1; k < f.investorUnits.length; k++) {
            _subscribe(f, pid, holders[k], f.investorUnits[k], f.investorCash[k]);
        }
        vm.prank(issuer);
        engine.withdraw(pid, CASH, _cashBase(f, f.issuerProceeds));
        _play(f, pid, issuer, holders, 0, type(uint256).max);

        // Claims. Bob has his paid at home; Alice on the spoke, in USDT from the float there.
        hub.collect(pid, CASH);
        uint256 owedA = hub.owed(pid, SPOKE, _b32(alice), CASH);
        uint256 owedB = hub.owed(pid, SPOKE, _b32(bob), CASH);
        address bobHome = makeAddr(string.concat("bobHome", vm.toString(idx)));
        had = cashNow.balanceOf(bobHome);
        vm.prank(bob);
        desk.claim{value: FEE}(pid, CASH, _b32(bobHome));
        _toHome();
        assertEq(cashNow.balanceOf(bobHome) - had, owedB, "bob paid at home, unconverted");

        vm.deal(treasury, 1 ether);
        vm.prank(treasury);
        vm.expectRevert(SpokeDesk.NothingHeld.selector);
        desk.claim{value: FEE}(pid, CASH, bytes32(0));

        uint256 scale = 10 ** (18 - cashNow.decimals());
        uint128 flat = uint128(10 ** cashNow.decimals() / 10); // 0.10
        if (owedA > flat) {
            FloatRoute homeRoute = new FloatRoute(address(router), address(cashNow), admin);
            FloatRoute spokeRoute = new FloatRoute(address(router), address(usdt), admin);
            vm.startPrank(admin);
            homeRoute.setLane(SPOKE, address(spokeRoute), true, 200_000, 0, flat);
            spokeRoute.setLane(HOME, address(homeRoute), false, 200_000, 0, 0);
            hub.setRoute(SPOKE, address(cashNow), address(homeRoute));
            vm.stopPrank();
            vm.deal(address(homeRoute), 1 ether);
            usdt.mint(address(spokeRoute), owedA * scale);

            had = usdt.balanceOf(alice);
            vm.prank(alice);
            desk.claim{value: FEE}(pid, CASH, bytes32(0));
            _toHome(); // the hub pays the claim into the home float, which orders the payout
            assertEq(hub.owed(pid, SPOKE, _b32(alice), CASH), 0);
            assertEq(cashNow.balanceOf(address(homeRoute)), owedA, "home cash joined the float");
            _carry(router.count() - 1, HOME, address(homeRoute));
            assertEq(usdt.balanceOf(alice) - had, (owedA - flat) * scale, "alice paid in USDT, less the fee");
            converted = true;
        }
        return (true, converted);
    }

    // -----------------------------------------------------------------------------------------------------
    // The desk alone
    // -----------------------------------------------------------------------------------------------------

    function _offer(uint256 pid, uint256 price, uint256 cap) internal {
        _fromHome(H.encode(H.OPEN, keccak256("o"), bytes32(0), pid, price, cap, block.timestamp + 1 hours));
    }

    function test_aRefusedSubscriptionIsRefundedAndFreesTheCap() public {
        _offer(7, 2e18, 10);
        vm.prank(alice);
        bytes32 id = desk.subscribe{value: FEE}(7, 10);
        uint256 after_ = usdt.balanceOf(alice);
        _fromHome(H.encode(H.CONFIRMED, id, _b32(alice), 7, 0, 0, 0));
        assertEq(usdt.balanceOf(alice) - after_, 20e18);
        assertEq(desk.unitsOf(7, alice), 0);
        assertEq(desk.raised(7), 0);
        (uint8 status,,,,,) = desk.subs(id);
        assertEq(status, desk.REFUSED());
        _fromHome(H.encode(H.CONFIRMED, id, _b32(alice), 7, 10, 0, 0)); // a later answer for the same id is ignored
        assertEq(desk.unitsOf(7, alice), 0);
        vm.prank(bob);
        desk.subscribe{value: FEE}(7, 10); // the cap is free again
    }

    function test_aPartAnswerRefundsTheRest() public {
        _offer(7, 2e18, 10);
        vm.prank(alice);
        bytes32 id = desk.subscribe{value: FEE}(7, 6);
        uint256 after_ = usdt.balanceOf(alice);
        _fromHome(H.encode(H.CONFIRMED, id, _b32(alice), 7, 4, 0, 0));
        assertEq(desk.unitsOf(7, alice), 4);
        assertEq(desk.raised(7), 8e18);
        assertEq(usdt.balanceOf(alice) - after_, 4e18);
        (,,, uint64 taken) = desk.offers(7);
        assertEq(taken, 4);
    }

    // -----------------------------------------------------------------------------------------------------
    // A subscription home does not answer
    // -----------------------------------------------------------------------------------------------------

    /// The first fixture that sells whole units, opened on the spoke; funded with float or not.
    function _opened(bool funded) internal returns (uint256 pid, uint256 units, uint256 spokePrice) {
        for (uint256 i = 0; i < fixtures.length; i++) {
            Fixture memory f = _fixture(i);
            uint256 price;
            (units, price) = _terms(f);
            if (units == 0) continue;
            address issuer;
            (pid, issuer, spokePrice) = _openOnSpoke(f, i, price, units);
            if (funded) _fund(pid, issuer, units * price, true);
            return (pid, units, spokePrice);
        }
        revert("no fixture");
    }

    function _answer() internal {
        uint256 at = router.count();
        assertEq(hub.flush{value: FEE}(5), 1, "one answer queued");
        _carry(at, HOME, address(gateway));
    }

    function test_cancelWaitsAndNeedsAPendingSubscription() public {
        _offer(7, 2e18, 10);
        vm.prank(alice);
        bytes32 id = desk.subscribe{value: FEE}(7, 3);
        vm.expectRevert(abi.encodeWithSelector(SpokeDesk.TooEarly.selector, block.timestamp + 1 hours));
        desk.cancel{value: FEE}(id);
        vm.expectRevert(SpokeDesk.NotPending.selector);
        desk.cancel{value: FEE}(keccak256("never made"));
        skip(1 hours);
        vm.deal(bob, 1 ether);
        vm.prank(bob); // anyone may ask; the fee excess comes back to the caller
        desk.cancel{value: 3 * FEE}(id);
        assertEq(bob.balance, 1 ether - FEE);
        vm.expectRevert(abi.encodeWithSelector(SpokeDesk.TooEarly.selector, block.timestamp + 1 hours));
        desk.cancel{value: FEE}(id); // asked again only after another wait
        _fromHome(H.encode(H.CONFIRMED, id, _b32(alice), 7, 0, 0, 0));
        skip(1 hours);
        vm.expectRevert(SpokeDesk.NotPending.selector);
        desk.cancel{value: FEE}(id);
        vm.prank(alice);
        vm.expectRevert();
        desk.setCancelAfter(1 days);
        vm.startPrank(admin);
        vm.expectRevert(SpokeDesk.BadInputs.selector);
        desk.setCancelAfter(5 minutes);
        desk.setCancelAfter(1 days);
        vm.stopPrank();
        assertEq(desk.cancelAfter(), 1 days);
    }

    function test_aSubscriptionThatNeverArrivedIsRefundedAndRefusedIfItComesLate() public {
        (uint256 pid, uint256 units,) = _opened(true);
        uint256 before = usdt.balanceOf(alice);
        vm.prank(alice);
        bytes32 id = desk.subscribe{value: FEE}(pid, uint64(units));
        assertEq(desk.subsOf(alice).length, 1);
        assertEq(desk.subsOf(alice)[0], id);
        uint256 lost = router.count() - 1; // SUBSCRIBED is not carried home
        skip(1 hours);
        vm.prank(alice);
        desk.cancel{value: FEE}(id);
        _toHome();
        assertEq(_status(id), hub.REFUSED());
        _answer();
        assertEq(usdt.balanceOf(alice), before, "refunded in full");
        assertEq(desk.unitsOf(pid, alice), 0);
        assertEq(desk.raised(pid), 0);
        (,,, uint64 taken) = desk.offers(pid);
        assertEq(taken, 0, "the cap is free again");
        // The lost message turns up after all: home has refused that id, nothing is issued.
        _carry(lost, SPOKE, address(desk));
        assertEq(_status(id), hub.REFUSED());
        assertEq(hub.unitsOf(hub.holderKey(pid, SPOKE, _b32(alice))), 0);
        (uint256 pending,,,,) = hub.replyQueue();
        assertEq(pending, 0, "and nothing more is answered");
    }

    function test_cancelAfterTheUnitsWereIssuedRecordsThemInsteadOfRefunding() public {
        (uint256 pid, uint256 units, uint256 spokePrice) = _opened(true);
        vm.prank(alice);
        bytes32 id = desk.subscribe{value: FEE}(pid, uint64(units));
        _toHome();
        assertEq(_status(id), hub.CONFIRMED());
        assertEq(hub.flush{value: FEE}(5), 1); // the answer is sent and never carried to the spoke
        uint256 paid = usdt.balanceOf(alice);
        skip(1 hours);
        vm.prank(alice);
        desk.cancel{value: FEE}(id);
        _toHome();
        assertEq(_status(id), hub.CONFIRMED(), "issued units stay issued");
        _answer();
        assertEq(desk.unitsOf(pid, alice), units);
        assertEq(desk.raised(pid), units * spokePrice);
        assertEq(usdt.balanceOf(alice), paid, "no refund");
        assertEq(hub.unitsOf(hub.holderKey(pid, SPOKE, _b32(alice))), units);
    }

    function test_cancelRefusesASubscriptionStillWaitingForFloat() public {
        (uint256 pid, uint256 units,) = _opened(false);
        uint256 before = usdt.balanceOf(alice);
        vm.prank(alice);
        bytes32 id = desk.subscribe{value: FEE}(pid, uint64(units));
        _toHome();
        assertEq(_status(id), hub.WAITING());
        skip(1 hours);
        vm.prank(alice);
        desk.cancel{value: FEE}(id);
        _toHome();
        assertEq(_status(id), hub.REFUSED());
        vm.expectRevert(NoteHub.NotWaiting.selector);
        hub.retry(id);
        _answer();
        assertEq(usdt.balanceOf(alice), before);
        assertEq(desk.unitsOf(pid, alice), 0);
    }

    function test_subscribeNeedsAnOpenOffer() public {
        vm.startPrank(alice);
        vm.expectRevert(SpokeDesk.NotOpen.selector);
        desk.subscribe{value: FEE}(7, 1);
        vm.stopPrank();
        _offer(7, 2e18, 10);
        vm.startPrank(alice);
        vm.expectRevert(SpokeDesk.BadInputs.selector);
        desk.subscribe{value: FEE}(7, 0);
        vm.expectRevert(abi.encodeWithSelector(SpokeDesk.FeeTooLow.selector, FEE));
        desk.subscribe{value: FEE - 1}(7, 1);
        vm.stopPrank();
        vm.prank(admin);
        desk.setPaused(true);
        vm.prank(alice);
        vm.expectRevert(SpokeDesk.IsPaused.selector);
        desk.subscribe{value: FEE}(7, 1);
        vm.prank(admin);
        desk.setPaused(false);
        vm.warp(block.timestamp + 2 hours);
        vm.prank(alice);
        vm.expectRevert(SpokeDesk.NotOpen.selector);
        desk.subscribe{value: FEE}(7, 1);
    }

    function test_onlyHomesGatewayIsHeard() public {
        bytes memory open = H.encode(H.OPEN, keccak256("o"), bytes32(0), 7, 1e18, 10, block.timestamp + 1 hours);
        vm.expectRevert(abi.encodeWithSelector(SpokeDesk.UnknownSender.selector, HOME, alice));
        router.deliver(address(desk), HOME, abi.encode(alice), open, bytes32("1"));
        vm.expectRevert(abi.encodeWithSelector(SpokeDesk.UnknownSender.selector, SPOKE, address(gateway)));
        router.deliver(address(desk), SPOKE, abi.encode(address(gateway)), open, bytes32("2"));
        vm.expectRevert(SpokeDesk.WrongKind.selector);
        _fromHome(H.encode(H.CLAIM, keccak256("x"), _b32(alice), 7, 0, 1, 0));
    }

    function test_proceedsNeverExceedWhatWasRaisedAndArePaidOnce() public {
        _offer(7, 2e18, 10);
        vm.prank(alice);
        bytes32 id = desk.subscribe{value: FEE}(7, 5);
        // Paid for, not confirmed yet: nothing is the issuer's.
        bytes memory early = H.encode(H.PROCEEDS, keccak256("p0"), _b32(treasury), 7, 1e18, 0, 0);
        vm.expectRevert(abi.encodeWithSelector(SpokeDesk.OverRaised.selector, 7, 1e18, 0));
        _fromHome(early);
        _fromHome(H.encode(H.CONFIRMED, id, _b32(alice), 7, 5, 0, 0));
        bytes memory p = H.encode(H.PROCEEDS, keccak256("p1"), _b32(treasury), 7, 10e18, 0, 0);
        _fromHome(p);
        _fromHome(p);
        assertEq(usdt.balanceOf(treasury), 10e18);
        assertEq(desk.raised(7), 0);
    }

    function test_aRefusedTransferIsOwedAndCollectedLater() public {
        FreezableERC20 usdg = new FreezableERC20("USDG", 6);
        SpokeDesk d = new SpokeDesk(address(router), address(usdg), HOME, admin);
        vm.prank(admin);
        d.setHome(address(gateway), 1_500_000);
        router.deliver(
            address(d),
            HOME,
            abi.encode(address(gateway)),
            H.encode(H.OPEN, keccak256("o"), bytes32(0), 7, 2e6, 10, block.timestamp + 1 hours),
            bytes32("o")
        );
        usdg.mint(alice, 100e6);
        vm.startPrank(alice);
        usdg.approve(address(d), type(uint256).max);
        bytes32 id = d.subscribe{value: FEE}(7, 5);
        vm.stopPrank();
        usdg.freeze(alice, true);
        router.deliver(
            address(d),
            HOME,
            abi.encode(address(gateway)),
            H.encode(H.CONFIRMED, id, _b32(alice), 7, 0, 0, 0),
            bytes32("c")
        );
        assertEq(d.owed(alice), 10e6);
        usdg.freeze(alice, false);
        vm.prank(alice);
        d.collect();
        assertEq(usdg.balanceOf(alice), 100e6);
        vm.prank(alice);
        vm.expectRevert(SpokeDesk.NothingOwed.selector);
        d.collect();
    }
}
