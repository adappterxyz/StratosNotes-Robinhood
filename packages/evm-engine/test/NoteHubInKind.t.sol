// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.24;

import {console2} from "forge-std/Test.sol";
import {NoteHubBase} from "./NoteHub.t.sol";
import {MockERC20} from "./mocks/MockERC20.sol";

/// A receipt's gateway, as far as the hub and a receipt use it (HomeGatewayV3: setReleaseAddress, queueRelease).
contract MockDesk {
    mapping(address account => mapping(uint64 chainSelector => bytes32)) public releaseAddress;
    mapping(address receipt => mapping(bytes32 dest => uint256)) public released;
    mapping(address receipt => mapping(address account => uint256)) public parked;
    bool public evmOnly;

    function setEvmOnly(bool yes) external {
        evmOnly = yes;
    }

    function setReleaseAddress(uint64 chainSelector, bytes32 dest) external {
        require(dest == bytes32(0) || !evmOnly || uint256(dest) >> 160 == 0, "bad address");
        releaseAddress[msg.sender][chainSelector] = dest;
    }

    function queueRelease(address account, uint256 amount) external {
        bytes32 dest = releaseAddress[account][MockReceipt(msg.sender).remoteChainSelector()];
        if (dest == bytes32(0)) parked[msg.sender][account] += amount;
        else released[msg.sender][dest] += amount;
    }
}

/// A collateral receipt as RemoteReceiptV3 behaves: leaving the engine it burns and its gateway queues the release.
contract MockReceipt is MockERC20 {
    address public immutable gateway;
    address public immutable engine;
    uint64 public immutable remoteChainSelector;

    constructor(string memory symbol_, uint8 decimals_, address engine_, address gateway_, uint64 chain_)
        MockERC20(symbol_, decimals_)
    {
        gateway = gateway_;
        engine = engine_;
        remoteChainSelector = chain_;
    }

    function _update(address from, address to, uint256 value) internal override {
        if (from == engine && to != address(0) && to != engine) {
            super._update(from, address(0), value);
            MockDesk(gateway).queueRelease(to, value);
            return;
        }
        super._update(from, to, value);
    }
}

/// Collateral and deliveries that are receipts of tokens locked on another chain: a spoke holder's share is
/// released at their claim, to them or to the address they name, and never to the hub.
contract NoteHubInKindTest is NoteHubBase {
    MockDesk desk;

    function setUp() public override {
        super.setUp();
        desk = new MockDesk();
        // Every mock but the cash ones (1 USDG, 7 USDT).
        for (uint256 t = 2; t < 7; t++) {
            tokens[t] = new MockReceipt(tokens[t].symbol(), tokens[t].decimals(), address(engine), address(desk), SOL);
        }
    }

    function _claimTo(bytes32 id, bytes32 holder, uint256 pid, uint256 asset, bytes32 dest) internal {
        _deliver(abi.encode(H_CLAIM, id, holder, pid, uint256(0), asset, uint256(dest)));
    }

    uint8 constant H_CLAIM = 33;
    bytes32 constant BOB_OTHER = 0xf4b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f98;

    /// Issue fixture `idx` with the hub holding the first investor's units for Alice (2/3) and Bob, and run it.
    function _runToTheEnd(uint256 idx) internal returns (bool ok, uint256 pid, Fixture memory f, uint256 units) {
        f = _fixture(idx);
        uint256 price;
        (units, price) = _terms(f);
        if (units == 0) return (false, 0, f, 0);
        bool inKind;
        for (uint256 a = CASH + 1; a < f.tokenOf.length; a++) {
            if (f.tokenOf[a] > 1 && f.expected[0][a] > 0) inKind = true;
        }
        if (!inKind) return (false, 0, f, 0);
        uint256 uA = units * 2 / 3;
        address issuer;
        (pid, issuer) = _open(f, idx, price, units);
        _fund(pid, issuer, units * price, true);
        _subscribed(keccak256(abi.encode("a", idx)), ALICE, pid, uA);
        _subscribed(keccak256(abi.encode("b", idx)), BOB, pid, units - uA);
        address[] memory holders = _holders(f, idx);
        for (uint256 k = 1; k < f.investorUnits.length; k++) {
            _subscribe(f, pid, holders[k], f.investorUnits[k], f.investorCash[k]);
        }
        _play(f, pid, issuer, holders, 0, type(uint256).max);
        ok = true;
    }

    function test_receiptsAreReleasedAtTheClaimToTheHolder() public {
        uint256 ran;
        for (uint256 idx = 0; idx < fixtures.length; idx++) {
            (bool ok, uint256 pid, Fixture memory f, uint256 units) = _runToTheEnd(idx);
            if (!ok) continue;
            ran++;
            for (uint8 a = CASH + 1; a < f.tokenOf.length; a++) {
                if (f.tokenOf[a] <= 1 || f.expected[0][a] <= 0) continue;
                MockReceipt t = MockReceipt(address(tokens[f.tokenOf[a]]));
                string memory what = string.concat(f.name, ": asset ", vm.toString(a));
                uint256 burnedBefore = t.totalSupply();
                hub.collect(pid, a);
                assertEq(t.totalSupply(), burnedBefore, "collecting moves nothing");
                assertEq(desk.parked(address(t), address(hub)), 0, "nothing parked for the hub");
                uint256 owedA = hub.owed(pid, SOL, ALICE, a);
                uint256 owedB = hub.owed(pid, SOL, BOB, a);
                assertApproxEqAbs(
                    _toFixed(owedA + owedB, f.tokenOf[a]), f.expected[0][a], uint256(TOLERANCE) + 4e4, what
                );
                assertApproxEqAbs(owedA * units, (owedA + owedB) * (units * 2 / 3), units, "split by units");
                assertGe(hub.heldInKind(pid, a), owedA + owedB, "held in the engine for the claims");
                // What the ledger cannot pay exactly (a token with more than 10 decimals) stays owed.
                uint256 q = t.decimals() > 10 ? 10 ** (t.decimals() - 10) : 1;

                // Alice: to her own wallet on the collateral's chain.
                uint256 had = desk.released(address(t), ALICE);
                _claimTo(keccak256(abi.encode("ka", idx, a)), ALICE, pid, a, bytes32(0));
                assertEq(desk.released(address(t), ALICE) - had, owedA - owedA % q, string.concat(what, " alice"));
                assertEq(hub.owed(pid, SOL, ALICE, a), owedA % q, "alice: the rest stays owed");

                // Bob: to another address he names there.
                had = desk.released(address(t), BOB_OTHER);
                _claimTo(keccak256(abi.encode("kb", idx, a)), BOB, pid, a, BOB_OTHER);
                assertEq(desk.released(address(t), BOB_OTHER) - had, owedB - owedB % q, string.concat(what, " bob"));
                assertEq(hub.owed(pid, SOL, BOB, a), owedB % q, "bob: the rest stays owed");

                assertEq(desk.releaseAddress(address(hub), SOL), bytes32(0), "the hub keeps no release address");
                assertEq(desk.parked(address(t), address(hub)), 0, "nothing parked for the hub");
                assertEq(t.balanceOf(address(hub)), 0, "the hub never holds a receipt");
            }
        }
        console2.log("fixtures paying a spoke in kind", ran);
        assertGt(ran, 2);
    }

    /// An address the collateral's chain cannot pay, or receipts someone pushed out of the engine to the hub:
    /// the claim is not paid and stays owed, nothing reverts.
    function test_aClaimThatCannotBeReleasedStaysOwed() public {
        for (uint256 idx = 0; idx < fixtures.length; idx++) {
            (bool ok, uint256 pid, Fixture memory f,) = _runToTheEnd(idx);
            if (!ok) continue;
            for (uint8 a = CASH + 1; a < f.tokenOf.length; a++) {
                if (f.tokenOf[a] <= 1 || f.expected[0][a] <= 0) continue;
                MockReceipt t = MockReceipt(address(tokens[f.tokenOf[a]]));
                hub.collect(pid, a);
                uint256 owedA = hub.owed(pid, SOL, ALICE, a);
                uint256 q = t.decimals() > 10 ? 10 ** (t.decimals() - 10) : 1;
                if (owedA < q) continue;

                desk.setEvmOnly(true); // the collateral is on an EVM chain: a Solana wallet cannot be paid there
                _claimTo(keccak256(abi.encode("x1", idx, a)), ALICE, pid, a, bytes32(0));
                assertEq(hub.owed(pid, SOL, ALICE, a), owedA, "not paid, still owed");
                address aliceThere = makeAddr("aliceThere");
                _claimTo(keccak256(abi.encode("x2", idx, a)), ALICE, pid, a, bytes32(uint256(uint160(aliceThere))));
                assertEq(desk.released(address(t), bytes32(uint256(uint160(aliceThere)))), owedA - owedA % q);
                desk.setEvmOnly(false);

                // Someone pushes the hub's remaining receipts out of the engine: parked, and Bob's claim finds
                // nothing to withdraw.
                uint256 owedB = hub.owed(pid, SOL, BOB, a);
                address[] memory who = new address[](1);
                who[0] = address(hub);
                engine.pushTo(pid, a, who);
                if (desk.parked(address(t), address(hub)) == 0 || owedB < q) return;
                _claimTo(keccak256(abi.encode("x3", idx, a)), BOB, pid, a, bytes32(0));
                assertEq(hub.owed(pid, SOL, BOB, a), owedB, "bob: not paid, still owed");
                assertEq(desk.released(address(t), BOB), 0);
                return;
            }
        }
        revert("no fixture pays a spoke in kind");
    }
}
