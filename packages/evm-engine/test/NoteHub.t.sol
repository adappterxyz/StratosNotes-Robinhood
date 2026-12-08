// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.24;

import {console2} from "forge-std/Test.sol";
import {ProductsBase} from "./Products.t.sol";
import {RawRouter} from "./GatewayV3.t.sol";
import {MockERC20} from "./mocks/MockERC20.sol";
import {HomeGatewayV3} from "../src/crosschain/v3/HomeGatewayV3.sol";
import {NoteHub} from "../src/crosschain/v3/NoteHub.sol";
import {HubMessages as H} from "../src/crosschain/v3/HubMessages.sol";
import {IConversionRoute} from "../src/crosschain/v3/IConversionRoute.sol";
import {CcipTokenRoute} from "../src/crosschain/v3/CcipTokenRoute.sol";
import {IRouterClient} from "@chainlink/contracts-ccip/contracts/interfaces/IRouterClient.sol";
import {Client} from "@chainlink/contracts-ccip/contracts/libraries/Client.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

/// A route that takes the tokens and records who is owed what on the other chain; or refuses.
contract MockRoute is IConversionRoute {
    uint256 public fee;
    bool public broken;
    mapping(bytes32 dest => uint256) public paid;

    constructor(uint256 fee_, bool broken_) {
        fee = fee_;
        broken = broken_;
    }

    function quote(address, uint256, uint64) external view returns (uint256) {
        return fee;
    }

    function convert(address token, uint256 amount, uint64, bytes32 dest) external returns (uint256) {
        require(!broken, "route down");
        require(IERC20(token).transferFrom(msg.sender, address(this), amount), "pull");
        paid[dest] += amount - fee;
        return fee;
    }
}

/// A router that takes a message's tokens, like the real one.
contract TokenRouter is IRouterClient {
    uint256 public fee;
    uint64 public lastDest;
    bytes public lastReceiver;
    bytes public lastData;
    bytes public lastExtraArgs;
    address public lastToken;
    uint256 public lastAmount;

    constructor(uint256 fee_) {
        fee = fee_;
    }

    function isChainSupported(uint64) external pure returns (bool) {
        return true;
    }

    function getFee(uint64, Client.EVM2AnyMessage memory) external view returns (uint256) {
        return fee;
    }

    function ccipSend(uint64 dest, Client.EVM2AnyMessage calldata m) external payable returns (bytes32) {
        if (msg.value < fee) revert InsufficientFeeTokenAmount();
        lastDest = dest;
        lastReceiver = m.receiver;
        lastData = m.data;
        lastExtraArgs = m.extraArgs;
        lastToken = m.tokenAmounts[0].token;
        lastAmount = m.tokenAmounts[0].amount;
        require(IERC20(lastToken).transferFrom(msg.sender, address(this), lastAmount), "pull");
        return keccak256("sent");
    }
}

/// The hub, its gateway and a spoke on Solana, with the helpers the hub's suites share.
/// Investing from a spoke (docs/HUB-AND-SPOKES.md): the hub stands in for the first investor of every product
/// fixture. Two holders on Solana subscribe through it, with the issuer's float used twice; the note then runs
/// as in the reference, and what the two can claim adds up to that investor's reference payoff, split by units.
abstract contract NoteHubBase is ProductsBase {
    uint64 constant SOL = 16423721717087811551;
    uint256 constant FEE = 0.001 ether;
    bytes32 constant PROGRAM = 0xa1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90;
    bytes32 constant SENDER = 0xb1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f91;
    bytes32 constant ALICE = 0xf1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f95; // Solana wallets
    bytes32 constant BOB = 0xf2b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f96;
    bytes32 constant TREASURY = 0xf3b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f97;

    RawRouter router;
    HomeGatewayV3 gateway;
    NoteHub hub;
    MockRoute route;
    MockRoute downRoute;
    uint256 nonce;
    /// The cash token of the note opened last (USDG's mock, or USDT's for a BNB Chain fixture).
    MockERC20 cashNow;

    function setUp() public virtual override {
        super.setUp();
        router = new RawRouter(FEE);
        gateway = new HomeGatewayV3(address(router), admin, address(engine), forwarder);
        hub = new NoteHub(address(engine), address(gateway), admin);
        route = new MockRoute(20_000, false); // 0.02 USDC
        downRoute = new MockRoute(0, true);
        vm.startPrank(admin);
        gateway.setRemoteSvm(SOL, PROGRAM, SENDER, 200_000, new bytes32[](0), 0);
        gateway.setHub(address(hub));
        vm.stopPrank();
    }

    function _deliver(bytes memory data) internal {
        router.deliver(address(gateway), SOL, abi.encodePacked(SENDER), data, keccak256(abi.encode("m", ++nonce)));
    }

    function _subscribed(bytes32 id, bytes32 holder, uint256 pid, uint256 units) internal {
        _deliver(abi.encode(H.SUBSCRIBED, id, holder, pid, units, uint256(0), uint256(0)));
    }

    function _claim(bytes32 id, bytes32 holder, uint256 pid, uint256 asset, address home) internal {
        _deliver(abi.encode(H.CLAIM, id, holder, pid, uint256(0), asset, uint256(uint160(home))));
    }

    function _status(bytes32 id) internal view returns (uint8 status) {
        (status,,,,) = hub.subs(id);
    }

    function _float(uint256 pid) internal view returns (uint256 f) {
        (,,,,,,, f,) = hub.notes(pid);
    }

    /// The first investor's whole units and exact price per unit, or (0, 0) if the fixture does not fit a spoke
    /// (a secondary transfer by that investor, fractional units).
    function _terms(Fixture memory f) internal pure returns (uint256 units, uint256 price) {
        if (f.transferUnits > 0 || f.investorUnits[0] % SCALE != 0) return (0, 0);
        units = uint256(f.investorUnits[0] / SCALE);
        if (units < 3 || f.investorCash[0] % units != 0) return (0, 0);
        price = f.investorCash[0] / units;
    }

    function _firstFit() internal view returns (uint256 idx, Fixture memory f, uint256 units, uint256 price) {
        for (idx = 0; idx < fixtures.length; idx++) {
            f = _fixture(idx);
            (units, price) = _terms(f);
            if (units != 0) return (idx, f, units, price);
        }
        revert("no fixture fits");
    }

    /// Issue, sponsor and open the spoke for `cap` units, closing in an hour.
    function _open(Fixture memory f, uint256 idx, uint256 price, uint256 cap)
        internal
        returns (uint256 pid, address issuer)
    {
        issuer = makeAddr(string.concat("issuer", vm.toString(idx)));
        pid = _issue(f, issuer, makeAddr(string.concat("pa", vm.toString(idx))));
        vm.deal(issuer, 1 ether);
        vm.startPrank(issuer);
        hub.sponsor(pid, 0, f.subscribeStep, NOTE, CASH, uint128(price));
        hub.openSpoke{value: FEE}(pid, SOL, uint128(price), uint64(cap), uint64(block.timestamp + 1 hours));
        cashNow = _cash(f);
        cashNow.approve(address(hub), type(uint256).max);
        vm.stopPrank();
    }

    function _fund(uint256 pid, address issuer, uint256 amount, bool mint) internal {
        if (mint) cashNow.mint(issuer, amount);
        vm.prank(issuer);
        hub.fundFloat(pid, uint128(amount));
    }

    function _toFixed(uint256 base, uint8 token) internal view returns (int256) {
        return int256(base) * SCALE / int256(10 ** decimals[token]);
    }
}

contract NoteHubTest is NoteHubBase {
    /// What a spoke message costs the gateway to deliver, per fixture: the spoke sets its CCIP gas limit from
    /// the largest (solana/scripts/access.ts: HOME_GAS).
    function test_gasOfASubscriptionFromASpoke() public {
        uint256 most;
        for (uint256 i = 0; i < fixtures.length; i++) {
            Fixture memory f = _fixture(i);
            (uint256 units, uint256 price) = _terms(f);
            if (units == 0) continue;
            (uint256 pid, address issuer) = _open(f, i, price, units);
            _fund(pid, issuer, units * price, true);
            // The second subscription also collects for the units already held.
            uint256 g = gasleft();
            _subscribed(keccak256(abi.encode("g1", i)), ALICE, pid, 1);
            uint256 first = g - gasleft();
            g = gasleft();
            _subscribed(keccak256(abi.encode("g2", i)), BOB, pid, units - 1);
            uint256 second = g - gasleft();
            if (first > most) most = first;
            if (second > most) most = second;
        }
        console2.log("most gas for a SUBSCRIBED delivery", most);
        assertLt(most, 1_200_000, "raise HOME_GAS in solana/scripts/access.ts");
    }

    function test_spokeHoldersGetTheReferencePayoff() public {
        uint256 ran;
        for (uint256 i = 0; i < fixtures.length; i++) {
            if (_runSpoke(i)) ran++;
        }
        console2.log("fixtures run through the hub", ran, "of", fixtures.length);
        assertGt(ran, 10);
    }

    function _runSpoke(uint256 idx) internal returns (bool) {
        Fixture memory f = _fixture(idx);
        (uint256 units, uint256 price) = _terms(f);
        if (units == 0) return false;
        uint256 uA = units * 2 / 3;
        uint256 uB = units - uA;
        (uint256 pid, address issuer) = _open(f, idx, price, units);
        bytes32 idA = keccak256(abi.encode("a", idx));
        bytes32 idB = keccak256(abi.encode("b", idx));

        // The issuer lends enough for Alice only. Bob waits; the issuer takes Alice's money out of the note
        // (its own, at once) and lends it again.
        _fund(pid, issuer, uA * price, true);
        _subscribed(idA, ALICE, pid, uA);
        assertEq(_status(idA), hub.CONFIRMED(), "alice confirmed");
        _subscribed(idB, BOB, pid, uB);
        assertEq(_status(idB), hub.WAITING(), "bob waits for float");
        vm.prank(issuer);
        engine.withdraw(pid, CASH, uA * price);
        _fund(pid, issuer, uB * price, false);
        hub.retry(idB);
        assertEq(_status(idB), hub.CONFIRMED(), "bob confirmed");
        _subscribed(idB, BOB, pid, uB); // a replay changes nothing
        assertEq(_float(pid), 0, "float all used");
        assertEq(_note(pid).balanceOf(address(hub)), units * 1e6, "the hub holds the units");
        assertEq(hub.unitsOf(hub.holderKey(pid, SOL, ALICE)), uA);
        assertEq(hub.unitsOf(hub.holderKey(pid, SOL, BOB)), uB);

        address[] memory holders = _holders(f, idx);
        for (uint256 k = 1; k < f.investorUnits.length; k++) {
            _subscribe(f, pid, holders[k], f.investorUnits[k], f.investorCash[k]);
        }
        // The issuer has the whole raise at home, having lent the float out of its own pocket once.
        assertApproxEqAbs(
            engine.balanceOf(pid, issuer, CASH) + _toFixed(uA * price, f.tokenOf[CASH]),
            f.issuerProceeds,
            uint256(TOLERANCE),
            string.concat(f.name, ": proceeds")
        );
        uint256 rest = _cashBase(f, f.issuerProceeds) - uA * price;
        vm.prank(issuer);
        engine.withdraw(pid, CASH, rest);

        _play(f, pid, issuer, holders, 0, type(uint256).max);
        assertEq(engine.processOf(pid).status, engine.COMPLETED(), string.concat(f.name, ": completed"));
        for (uint256 k = 1; k < holders.length; k++) {
            _checkHolder(f, pid, holders[k], k, uint256(TOLERANCE));
        }

        vm.prank(admin);
        hub.setRoute(SOL, address(cashNow), address(downRoute));
        address bobHome = makeAddr(string.concat("bobHome", vm.toString(idx)));
        address aliceHome = makeAddr(string.concat("aliceHome", vm.toString(idx)));
        for (uint8 a = CASH; a < f.tokenOf.length; a++) {
            MockERC20 t = tokens[f.tokenOf[a]];
            hub.collect(pid, a);
            uint256 owedA = hub.owed(pid, SOL, ALICE, a);
            uint256 owedB = hub.owed(pid, SOL, BOB, a);
            string memory what = string.concat(f.name, ": asset ", vm.toString(a));
            // Together the first investor's reference payoff (each collection and share rounds down a base unit).
            assertApproxEqAbs(_toFixed(owedA + owedB, f.tokenOf[a]), f.expected[0][a], uint256(TOLERANCE) + 4e4, what);
            assertApproxEqAbs(owedA * units, (owedA + owedB) * uA, units, string.concat(what, " split by units"));
            assertLe(owedA + owedB, t.balanceOf(address(hub)), "the hub holds what it owes");

            // Bob claims at home: no route, no fee.
            uint256 had = t.balanceOf(bobHome); // two assets of a note may be the same token
            _claim(keccak256(abi.encode("claim-b", idx, a)), BOB, pid, a, bobHome);
            assertEq(t.balanceOf(bobHome) - had, owedB, string.concat(what, " bob paid at home"));
            assertEq(hub.owed(pid, SOL, BOB, a), 0);

            // Alice claims on Solana. A route that is down, or an asset with none, leaves it owed.
            bytes32 claimId = keccak256(abi.encode("claim-a", idx, a));
            _claim(claimId, ALICE, pid, a, address(0));
            assertEq(hub.owed(pid, SOL, ALICE, a), owedA, "still owed");
            if (a == CASH && owedA > route.fee()) {
                vm.prank(admin);
                hub.setRoute(SOL, address(t), address(route));
                _claim(claimId, ALICE, pid, a, address(0)); // the same message again is ignored
                assertEq(hub.owed(pid, SOL, ALICE, a), owedA, "a replayed claim does nothing");
                uint256 before = route.paid(ALICE);
                _claim(keccak256(abi.encode("claim-a2", idx, a)), ALICE, pid, a, address(0));
                assertEq(
                    route.paid(ALICE) - before,
                    owedA - route.fee(),
                    string.concat(what, " alice paid on her chain, less the fee")
                );
                vm.prank(admin);
                hub.setRoute(SOL, address(t), address(downRoute));
            } else {
                had = t.balanceOf(aliceHome);
                _claim(keccak256(abi.encode("claim-a3", idx, a)), ALICE, pid, a, aliceHome);
                assertEq(t.balanceOf(aliceHome) - had, owedA, string.concat(what, " alice paid at home"));
            }
            assertEq(hub.owed(pid, SOL, ALICE, a), 0);
        }

        // The answers go out when someone pays for them.
        (uint256 pending,,,, uint256 nextFee) = hub.replyQueue();
        assertEq(pending, 2);
        assertEq(nextFee, FEE);
        uint256 sentBefore = router.count();
        assertEq(hub.flush(5), 0, "no native balance: nothing sent");
        assertEq(hub.flush{value: 2 * FEE}(5), 2);
        _checkConfirmed(sentBefore, idA, ALICE, pid, uA);
        _checkConfirmed(sentBefore + 1, idB, BOB, pid, uB);

        // Claim investment: what the spoke raised, paid there.
        vm.prank(issuer);
        hub.claimProceeds{value: FEE}(pid, SOL, TREASURY);
        H.Msg memory m = this.decode(router.sent(router.count() - 1).data);
        assertEq(m.kind, H.PROCEEDS);
        assertEq(m.account, TREASURY);
        assertEq(m.amount, units * price);
        vm.prank(issuer);
        vm.expectRevert(NoteHub.NothingToClaim.selector);
        hub.claimProceeds{value: FEE}(pid, SOL, TREASURY);
        return true;
    }

    function decode(bytes calldata data) external pure returns (H.Msg memory) {
        return H.decode(data);
    }

    function _checkConfirmed(uint256 i, bytes32 id, bytes32 holder, uint256 pid, uint256 units) internal view {
        H.Msg memory m = this.decode(router.sent(i).data);
        assertEq(m.kind, H.CONFIRMED);
        assertEq(m.id, id);
        assertEq(m.account, holder);
        assertEq(m.pid, pid);
        assertEq(m.amount, units);
    }

    /// The same bytes the Solana program writes and reads (solana/programs/notes_access: the same vector).
    function test_messageBytesMatchTheSolanaProgram() public pure {
        bytes memory d = H.encode(
            H.CLAIM,
            bytes32(uint256(0x11) * (type(uint256).max / 0xff)),
            bytes32(uint256(0x22) * (type(uint256).max / 0xff)),
            42,
            60,
            3,
            uint256(uint160(0xABaBaBaBABabABabAbAbABAbABabababaBaBABaB))
        );
        assertEq(d.length, H.LENGTH);
        assertEq(keccak256(d), 0x67f9155f948e012959f7e23ff30d118e4b84a6855d389bda58e412d9602d9d42);
    }

    function test_openSendsTheTermsAndReturnsTheExcess() public {
        (uint256 idx, Fixture memory f, uint256 units, uint256 price) = _firstFit();
        (uint256 pid, address issuer) = _open(f, idx, price, units);
        H.Msg memory m = this.decode(router.sent(0).data);
        assertEq(m.kind, H.OPEN);
        assertEq(m.pid, pid);
        assertEq(m.amount, price);
        assertEq(m.a, units);
        assertEq(m.b, block.timestamp + 1 hours);
        assertEq(issuer.balance, 1 ether - FEE);
        // Changing the terms: more than the fee comes back.
        vm.prank(issuer);
        hub.openSpoke{value: 0.5 ether}(pid, SOL, uint128(price), uint64(units + 5), uint64(block.timestamp + 2 hours));
        assertEq(issuer.balance, 1 ether - 2 * FEE);
        assertEq(address(hub).balance, 0);
    }

    function test_refusals() public {
        (uint256 idx, Fixture memory f, uint256 units, uint256 price) = _firstFit();
        (uint256 pid, address issuer) = _open(f, idx, price, units - 1);
        _fund(pid, issuer, units * price, true);

        // Over the spoke's cap, no units, no holder: refused at once, the float untouched.
        _subscribed("over", ALICE, pid, units);
        _subscribed("zero", ALICE, pid, 0);
        _subscribed("nobody", bytes32(0), pid, 1);
        _subscribed("huge", ALICE, pid, uint256(type(uint64).max) + 2);
        assertEq(_status("over"), hub.REFUSED());
        assertEq(_status("zero"), hub.REFUSED());
        assertEq(_status("nobody"), hub.REFUSED());
        assertEq(_status("huge"), hub.REFUSED());
        // A note the hub was never opened for.
        _subscribed("unknown", ALICE, pid + 77, 1);
        assertEq(_status("unknown"), hub.REFUSED());
        assertEq(_float(pid), units * price);
        assertEq(hub.repliesQueued(), 5);
        vm.deal(address(this), 1 ether);
        hub.flush{value: 5 * FEE}(5);
        H.Msg memory m = this.decode(router.sent(router.count() - 5).data);
        assertEq(m.kind, H.CONFIRMED);
        assertEq(m.id, bytes32("over"));
        assertEq(m.amount, 0, "refused: zero units, the spoke refunds");

        // Only the gateway delivers; only hub kinds from a spoke.
        vm.expectRevert(NoteHub.OnlyGateway.selector);
        hub.onSpokeMessage(
            SOL, bytes32(0), abi.encode(H.SUBSCRIBED, bytes32("x"), ALICE, pid, uint256(1), uint256(0), uint256(0))
        );
        vm.expectRevert(NoteHub.WrongKind.selector);
        _deliver(abi.encode(H.CONFIRMED, bytes32("x"), ALICE, pid, uint256(1), uint256(0), uint256(0)));

        // Only the sponsor moves the float, opens a spoke or claims its proceeds; one sponsor per note.
        vm.expectRevert(NoteHub.OnlySponsor.selector);
        hub.withdrawFloat(pid, 1);
        vm.expectRevert(NoteHub.OnlySponsor.selector);
        hub.openSpoke(pid, SOL, uint128(price), 1, 0);
        vm.expectRevert(NoteHub.OnlySponsor.selector);
        hub.claimProceeds(pid, SOL, TREASURY);
        vm.expectRevert(NoteHub.AlreadySponsored.selector);
        vm.prank(issuer);
        hub.sponsor(pid, 0, f.subscribeStep, NOTE, CASH, uint128(price));
        vm.expectRevert(NoteHub.NotARoleHolder.selector);
        hub.sponsor(pid + 1, 0, f.subscribeStep, NOTE, CASH, uint128(price));

        // The sponsor takes the unused float back.
        vm.prank(issuer);
        hub.withdrawFloat(pid, uint128(units * price));
        assertEq(cashNow.balanceOf(address(hub)), 0);

        // Without float a subscription waits until the spoke's book closes, then is refused.
        _subscribed("late", BOB, pid, 1);
        assertEq(_status("late"), hub.WAITING());
        hub.retry("late");
        assertEq(_status("late"), hub.WAITING());
        vm.warp(block.timestamp + 1 hours + 1);
        hub.retry("late");
        assertEq(_status("late"), hub.REFUSED());
        vm.expectRevert(NoteHub.NotWaiting.selector);
        hub.retry("late");
    }

    function test_engineRefusalRefusesAndKeepsTheFloat() public {
        (uint256 idx, Fixture memory f, uint256 units, uint256 price) = _firstFit();
        address issuer = makeAddr("issuerX");
        uint256 pid = _issue(f, issuer, makeAddr("paX"));
        vm.deal(issuer, 1 ether);
        // A wrong price per unit: the engine takes another amount than the hub counts, so nothing is issued.
        vm.startPrank(issuer);
        hub.sponsor(pid, 0, f.subscribeStep, NOTE, CASH, uint128(price + 1));
        hub.openSpoke{value: FEE}(pid, SOL, uint128(price), uint64(units), uint64(block.timestamp + 1 hours));
        cashNow = _cash(f);
        cashNow.approve(address(hub), type(uint256).max);
        vm.stopPrank();
        _fund(pid, issuer, units * (price + 1), true);
        _subscribed("s", ALICE, pid, units);
        assertEq(_status("s"), hub.REFUSED());
        assertEq(_float(pid), units * (price + 1));
        assertEq(cashNow.balanceOf(address(hub)), units * (price + 1));
        assertEq(_note(pid).balanceOf(address(hub)), 0);
        idx;
    }

    function test_engineRefusalAfterTheBookCloses() public {
        (uint256 idx, Fixture memory f, uint256 units, uint256 price) = _firstFit();
        (uint256 pid, address issuer) = _open(f, idx, price, units);
        _fund(pid, issuer, units * price, true);
        // The note's own book has closed (the strike was fixed): the engine refuses, so does the hub.
        address[] memory holders = _holders(f, idx);
        for (uint256 k = 0; k < f.investorUnits.length; k++) {
            _subscribe(f, pid, holders[k], f.investorUnits[k], f.investorCash[k]);
        }
        _play(f, pid, issuer, holders, 0, 1);
        vm.warp(f.strikeAt + 1);
        _report(pid, NO, new int256[](0));
        _subscribed("s", ALICE, pid, 1);
        if (_status("s") == hub.CONFIRMED()) return; // a product whose book stays open this long
        assertEq(_status("s"), hub.REFUSED());
        assertEq(_float(pid), units * price);
    }
}

contract CcipTokenRouteTest is ProductsBase {
    uint64 constant SOL = 16423721717087811551;
    uint64 constant ARB = 3478487238524512106;
    uint256 constant FEE = 0.002 ether;
    bytes32 constant WALLET = 0xf1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f95;

    TokenRouter router;
    CcipTokenRoute route;
    MockERC20 usdc;
    address payer = makeAddr("payer");

    function setUp() public override {
        router = new TokenRouter(FEE);
        route = new CcipTokenRoute(address(router), admin);
        usdc = new MockERC20("USDC", 6);
        usdc.mint(payer, 1_000e6);
        vm.prank(payer);
        usdc.approve(address(route), type(uint256).max);
        vm.startPrank(admin);
        route.setLane(SOL, address(usdc), true, true, 50_000);
        route.setLane(ARB, address(usdc), true, false, 10_000);
        vm.stopPrank();
    }

    function test_toSolanaIsATokenOnlyMessageToTheWallet() public {
        vm.prank(payer);
        vm.expectRevert(abi.encodeWithSelector(CcipTokenRoute.NativeShort.selector, FEE, 0));
        route.convert(address(usdc), 100e6, SOL, WALLET);
        vm.deal(address(route), 1 ether);
        assertEq(route.quote(address(usdc), 100e6, SOL), 50_000);
        vm.prank(payer);
        assertEq(route.convert(address(usdc), 100e6, SOL, WALLET), 50_000);
        assertEq(router.lastDest(), SOL);
        assertEq(router.lastReceiver(), abi.encode(bytes32(0)));
        assertEq(router.lastData(), "");
        assertEq(router.lastAmount(), 100e6 - 50_000);
        assertEq(
            router.lastExtraArgs(),
            Client._svmArgsToBytes(
                Client.SVMExtraArgsV1({
                    computeUnits: 0,
                    accountIsWritableBitmap: 0,
                    allowOutOfOrderExecution: true,
                    tokenReceiver: WALLET,
                    accounts: new bytes32[](0)
                })
            )
        );
        assertEq(usdc.balanceOf(address(router)), 100e6 - 50_000);
        assertEq(usdc.balanceOf(address(route)), 50_000, "the fee stays with the route");
        assertEq(address(route).balance, 1 ether - FEE);
        vm.prank(admin);
        route.withdraw(address(usdc), admin, 50_000);
        assertEq(usdc.balanceOf(admin), 50_000);
    }

    function test_toAnEvmChainTheReceiverIsTheWallet() public {
        vm.deal(address(route), 1 ether);
        address to = makeAddr("to");
        vm.startPrank(payer);
        route.convert(address(usdc), 5e6, ARB, bytes32(uint256(uint160(to))));
        assertEq(router.lastReceiver(), abi.encode(to));
        assertEq(router.lastAmount(), 5e6 - 10_000);
        vm.expectRevert(CcipTokenRoute.BadDest.selector);
        route.convert(address(usdc), 5e6, ARB, WALLET);
        vm.expectRevert(CcipTokenRoute.BadDest.selector);
        route.convert(address(usdc), 5e6, SOL, bytes32(0));
        vm.expectRevert(abi.encodeWithSelector(CcipTokenRoute.BelowFee.selector, 10_000, 10_000));
        route.convert(address(usdc), 10_000, ARB, bytes32(uint256(uint160(to))));
        vm.expectRevert(abi.encodeWithSelector(CcipTokenRoute.NoLane.selector, uint64(1), address(usdc)));
        route.convert(address(usdc), 5e6, 1, WALLET);
        vm.stopPrank();
        vm.expectRevert();
        route.setLane(ARB, address(usdc), false, false, 0);
    }
}
