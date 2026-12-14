// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.24;

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {FlowEngine} from "../../FlowEngine.sol";
import {HubMessages as H} from "./HubMessages.sol";
import {ISpokeHub} from "./HomeGatewayV3.sol";
import {IConversionRoute} from "./IConversionRoute.sol";

/// @notice What the hub needs from its gateway.
interface IHubGateway {
    function quoteHubSend(uint64 chainSelector, bytes calldata data) external view returns (uint256);
    function hubSend(uint64 chainSelector, bytes calldata data) external payable returns (bytes32 messageId);
}

/// @notice What the hub reads from a collateral receipt (RemoteReceiptV3): its gateway and the chain it is locked on.
interface ICollateralReceipt {
    function gateway() external view returns (address);
    function remoteChainSelector() external view returns (uint64);
}

/// @notice What the hub needs from a receipt's gateway: where its own releases are paid.
interface IReleaseDesk {
    function setReleaseAddress(uint64 chainSelector, bytes32 dest) external;
}

/// @title NoteHub
/// @notice The home-chain side of a note opened to other chains (docs/HUB-AND-SPOKES.md). Investors on a spoke pay
///         there, in the spoke's currency; the hub holds their units at home, collects what the note pays on
///         them, and pays each holder's claim: on the holder's own chain through a conversion route, or to a
///         home-chain address the holder names, unconverted.
///
///         The engine is not changed. The hub subscribes like any investor, with home cash its SPONSOR lends it
///         (the FLOAT). A note's subscription pays the issuer at once, so a sponsor that is the issuer gets the
///         float back the moment it is used and can lend it again; what it has really raised waits for it on the
///         spoke, in the spoke's currency, at par (`claimProceeds`). Anyone holding a role in the note may sponsor
///         it: whoever lends the home cash is owed the spoke's.
///
///         - One book: the engine counts every unit. A spoke subscription is confirmed only after the engine
///           issued its units to the hub; one that cannot be issued (book closed or full, no float by the
///           spoke's closing time) is refused and refunded on the spoke.
///         - Payouts (coupons, the redemption, collateral on a default) accrue to the hub like to any holder.
///           `collect` withdraws them; each spoke holder's share is units x the per-unit total since they last
///           claimed, for every asset the note pays.
///         - A claim at home always works: it needs no route and costs no fee.
///         - Collateral locked on another chain (a receipt) is paid in kind, at the claim: a receipt burns when it
///           leaves the engine and the vault pays the real token to whoever it left to, so the hub never withdraws
///           receipts for everyone. It counts them where they are, in the engine, and at each claim withdraws
///           that holder's share with the release addressed to the holder: their own address when the collateral
///           is on their chain, or an address on the collateral's chain they name in the claim.
///         - Answers to a spoke (CONFIRMED) are queued and sent by `flush`, paid from the hub's native balance:
///           the gateway cannot send while it is delivering a message.
/// @dev Trust: messages are accepted only from the gateway, which accepts them only from the spoke's registered
///      peer over CCIP. Every SUBSCRIBED and CLAIM id is applied once. The owner sets conversion routes and may
///      withdraw the native balance; it cannot move a sponsor's float, a holder's units or anything owed to them.
///      A holder is (chain, 32-byte address): the same key on two chains is two holders.
contract NoteHub is ISpokeHub, Ownable, ReentrancyGuard {
    using SafeERC20 for IERC20;

    struct Note {
        address sponsor;
        uint16 subscribeStep;
        uint8 noteAsset;
        uint8 cashAsset;
        address cash; // the note's cash token at home
        address noteToken;
        uint128 unitPrice; // home cash (base units) the engine takes for one unit
        uint128 float; // sponsor's cash waiting to subscribe
        uint64 units; // whole units the hub holds for every spoke
    }

    struct Spoke {
        uint64 cap; // most units this spoke may sell (0: not open)
        uint64 sold;
        uint64 closesAt; // the spoke's book closes; a subscription still without float after it is refused
        uint128 price; // spoke cash (base units) per unit
        uint128 proceeds; // spoke cash raised and not yet claimed by the sponsor
    }

    struct Sub {
        uint8 status; // NONE, WAITING (for float), CONFIRMED, REFUSED
        uint64 chainSelector;
        uint64 units;
        uint256 pid;
        bytes32 holder;
    }

    struct Reply {
        uint64 chainSelector;
        bytes data;
    }

    uint8 public constant WAITING = 1;
    uint8 public constant CONFIRMED = 2;
    uint8 public constant REFUSED = 3;
    /// @notice Engine fixed point of one unit, and note-token base units of one unit.
    int256 internal constant UNIT_FP = 1e10;
    uint256 internal constant UNIT_TOKEN = 1e6;
    uint256 internal constant MAG = 1e30;
    uint16 internal constant NO_CHOICE = 0xFFFF;
    uint256 internal constant MAX_ASSETS = 8;

    FlowEngine public immutable engine;
    IHubGateway public immutable gateway;

    mapping(uint256 pid => Note) public notes;
    mapping(uint256 pid => mapping(uint64 chainSelector => Spoke)) public spokes;
    mapping(bytes32 id => Sub) public subs;
    mapping(bytes32 id => bool) public claimSeen;
    /// @notice Whole units a holder has: `holderKey(pid, chainSelector, holder)`.
    mapping(bytes32 key => uint64) public unitsOf;
    /// @notice What the note has paid per unit so far, per asset, x MAG (in the asset's base units).
    mapping(uint256 pid => mapping(uint256 asset => uint256)) public paidPerUnit;
    mapping(bytes32 key => mapping(uint256 asset => uint256)) internal _seen;
    mapping(bytes32 key => mapping(uint256 asset => uint256)) internal _carried;
    /// @notice Receipts (base units) shared among the units and still in the engine, waiting for their claims.
    mapping(uint256 pid => mapping(uint256 asset => uint256)) public heldInKind;
    /// @notice Who converts a home token for holders on a chain (0: nobody; claims there are paid at home only).
    mapping(uint64 chainSelector => mapping(address token => IConversionRoute)) public routes;

    /// @notice Answers waiting to be sent, 1-based: [replyHead, repliesQueued].
    mapping(uint256 index => Reply) internal _replies;
    uint256 public repliesQueued;
    uint256 public replyHead = 1;
    uint256 internal _nonce;

    event NoteSponsored(
        uint256 indexed pid, address indexed sponsor, uint16 subscribeStep, address cash, uint256 unitPrice
    );
    event SpokeOpened(
        uint256 indexed pid, uint64 indexed chainSelector, uint256 price, uint64 cap, uint64 closesAt, bytes32 messageId
    );
    event FloatChanged(uint256 indexed pid, int256 change, uint256 float);
    event SubscriptionWaiting(
        bytes32 indexed id, uint256 indexed pid, uint64 indexed chainSelector, bytes32 holder, uint64 units
    );
    event SubscriptionConfirmed(
        bytes32 indexed id, uint256 indexed pid, uint64 indexed chainSelector, bytes32 holder, uint64 units
    );
    event SubscriptionRefused(
        bytes32 indexed id, uint256 indexed pid, uint64 indexed chainSelector, bytes32 holder, uint64 units
    );
    event SubscriptionCancelAnswered(
        bytes32 indexed id, uint256 indexed pid, uint64 indexed chainSelector, bytes32 holder, uint64 units
    );
    event ReplyQueued(uint256 indexed index, bytes32 indexed id, uint64 indexed chainSelector);
    event ReplySent(uint256 indexed index, bytes32 messageId, uint256 fee);
    event FlushStalled(uint256 indexed index, uint256 fee, uint256 balance);
    event Collected(uint256 indexed pid, uint256 indexed asset, uint256 amount, uint256 paidPerUnit);
    event ClaimPaid(
        bytes32 indexed id,
        uint256 indexed pid,
        uint64 indexed chainSelector,
        bytes32 holder,
        uint256 asset,
        uint256 amount,
        uint256 fee,
        bytes32 dest,
        bool atHome
    );
    event ClaimNotPaid(
        bytes32 indexed id,
        uint256 indexed pid,
        uint64 indexed chainSelector,
        bytes32 holder,
        uint256 asset,
        uint256 owed
    );
    event ProceedsClaimed(
        uint256 indexed pid, uint64 indexed chainSelector, bytes32 dest, uint256 amount, bytes32 messageId
    );
    event RouteSet(uint64 indexed chainSelector, address indexed token, address route);

    error OnlyGateway();
    error OnlySponsor();
    error OnlySelf();
    error NotARoleHolder();
    error AlreadySponsored();
    error BadInputs();
    error WrongKind();
    error NotWaiting();
    error NothingToClaim();
    error SubscriptionMismatch();

    constructor(address engine_, address gateway_, address owner_) Ownable(owner_) {
        engine = FlowEngine(engine_);
        gateway = IHubGateway(gateway_);
    }

    /// @dev Fee refunds from the gateway, and anyone funding the answers the hub sends.
    receive() external payable {}

    modifier onlySponsor(uint256 pid) {
        if (msg.sender != notes[pid].sponsor) revert OnlySponsor();
        _;
    }

    // ---------------------------------------------------------------------------------------------------------
    // The sponsor: open a note to a spoke, lend the float, claim what the spoke raised
    // ---------------------------------------------------------------------------------------------------------

    /// @notice Become the sponsor of note `pid`: `role` is a role of the note you hold (the issuer's).
    /// @param subscribeStep the note's subscription step, which takes the units as its one input and pulls
    ///        `unitPrice` of the cash asset per unit. A wrong value cannot lose money: every subscription checks
    ///        what the engine took and what it issued, and is refused otherwise.
    function sponsor(
        uint256 pid,
        uint256 role,
        uint16 subscribeStep,
        uint8 noteAsset,
        uint8 cashAsset,
        uint128 unitPrice
    ) external {
        Note storage n = notes[pid];
        if (n.sponsor != address(0)) revert AlreadySponsored();
        if (msg.sender == address(0) || engine.roleOf(pid, role) != msg.sender) revert NotARoleHolder();
        if (unitPrice == 0 || noteAsset == cashAsset) revert BadInputs();
        n.sponsor = msg.sender;
        n.subscribeStep = subscribeStep;
        n.noteAsset = noteAsset;
        n.cashAsset = cashAsset;
        n.cash = engine.assetTokenOf(pid, cashAsset);
        n.noteToken = engine.assetTokenOf(pid, noteAsset);
        n.unitPrice = unitPrice;
        if (n.cash == address(0) || n.noteToken == address(0)) revert BadInputs();
        emit NoteSponsored(pid, msg.sender, subscribeStep, n.cash, unitPrice);
    }

    /// @notice Open the note to the spoke on `chainSelector`, or change its terms there: `price` of one unit in
    ///         the spoke's cash (accepted at par for one unit of home cash), the most units it may sell (not
    ///         fewer than it has sold) and when its book closes (set it ahead of the note's own closing by the
    ///         time a message takes). Pays the CCIP fee of the OPEN message; the excess is returned.
    function openSpoke(uint256 pid, uint64 chainSelector, uint128 price, uint64 cap, uint64 closesAt)
        external
        payable
        nonReentrant
        onlySponsor(pid)
    {
        Spoke storage s = spokes[pid][chainSelector];
        // The price is fixed once units were sold at it: proceeds are counted in it.
        if (price == 0 || cap < s.sold || (s.sold != 0 && price != s.price)) revert BadInputs();
        s.price = price;
        s.cap = cap;
        s.closesAt = closesAt;
        bytes32 messageId =
            _sendPaid(chainSelector, H.encode(H.OPEN, _newId("open"), bytes32(0), pid, price, cap, closesAt));
        emit SpokeOpened(pid, chainSelector, price, cap, closesAt, messageId);
    }

    /// @notice Lend the hub home cash to subscribe with (approve the hub first).
    function fundFloat(uint256 pid, uint128 amount) external nonReentrant onlySponsor(pid) {
        Note storage n = notes[pid];
        n.float += amount;
        IERC20(n.cash).safeTransferFrom(msg.sender, address(this), amount);
        emit FloatChanged(pid, int256(uint256(amount)), n.float);
    }

    function withdrawFloat(uint256 pid, uint128 amount) external nonReentrant onlySponsor(pid) {
        Note storage n = notes[pid];
        n.float -= amount;
        IERC20(n.cash).safeTransfer(msg.sender, amount);
        emit FloatChanged(pid, -int256(uint256(amount)), n.float);
    }

    /// @notice Claim investment: have everything the spoke raised for the note, and not yet claimed, paid to
    ///         `dest` on the spoke (an address of that chain), in its currency. Pays the CCIP fee; the excess is
    ///         returned. Converting it to another chain or currency is the sponsor's own business from there.
    function claimProceeds(uint256 pid, uint64 chainSelector, bytes32 dest)
        external
        payable
        nonReentrant
        onlySponsor(pid)
    {
        Spoke storage s = spokes[pid][chainSelector];
        uint256 amount = s.proceeds;
        if (amount == 0) revert NothingToClaim();
        if (dest == bytes32(0)) revert BadInputs();
        s.proceeds = 0;
        bytes32 messageId = _sendPaid(chainSelector, H.encode(H.PROCEEDS, _newId("proceeds"), dest, pid, amount, 0, 0));
        emit ProceedsClaimed(pid, chainSelector, dest, amount, messageId);
    }

    // ---------------------------------------------------------------------------------------------------------
    // Inbound from a spoke
    // ---------------------------------------------------------------------------------------------------------

    /// @inheritdoc ISpokeHub
    function onSpokeMessage(uint64 chainSelector, bytes32, bytes calldata data) external nonReentrant {
        if (msg.sender != address(gateway)) revert OnlyGateway();
        H.Msg memory m = H.decode(data);
        if (m.kind == H.SUBSCRIBED) {
            if (subs[m.id].status != 0) return; // a replay: succeed without effect
            // forge-lint: disable-next-line(unsafe-typecast) an amount over 64 bits is refused as zero units
            uint64 units = m.amount > type(uint64).max ? 0 : uint64(m.amount);
            subs[m.id] = Sub(WAITING, chainSelector, units, m.pid, m.account);
            _trySubscribe(m.id);
        } else if (m.kind == H.CANCEL) {
            _cancel(chainSelector, m);
        } else if (m.kind == H.CLAIM) {
            if (claimSeen[m.id]) return;
            claimSeen[m.id] = true;
            _claim(m.id, chainSelector, m);
        } else {
            revert WrongKind();
        }
    }

    /// @notice Anyone: try a subscription that waited for float again (after the sponsor added some); after the
    ///         spoke's closing time it is refused instead.
    function retry(bytes32 id) external nonReentrant {
        if (subs[id].status != WAITING) revert NotWaiting();
        _trySubscribe(id);
    }

    /// @dev A spoke gave up waiting for an answer. Units already issued stay issued; anything else is refused,
    ///      including a subscription that never arrived (its id is taken, so it is refused if it comes later).
    ///      The answer is queued either way, so the spoke can refund or record the units.
    function _cancel(uint64 chainSelector, H.Msg memory m) internal {
        Sub storage sub = subs[m.id];
        if (sub.status == 0) {
            subs[m.id] = Sub(REFUSED, chainSelector, 0, m.pid, m.account);
        } else if (sub.chainSelector != chainSelector) {
            return; // not that spoke's subscription
        } else if (sub.status == WAITING) {
            sub.status = REFUSED;
        }
        uint64 units = sub.status == CONFIRMED ? sub.units : 0;
        emit SubscriptionCancelAnswered(m.id, sub.pid, chainSelector, sub.holder, units);
        _queueReply(m.id, chainSelector, H.encode(H.CONFIRMED, m.id, sub.holder, sub.pid, units, 0, 0));
    }

    function _trySubscribe(bytes32 id) internal {
        Sub storage sub = subs[id];
        Note storage n = notes[sub.pid];
        Spoke storage s = spokes[sub.pid][sub.chainSelector];
        uint64 units = sub.units;
        bool issued;
        if (units != 0 && s.cap != 0 && uint256(s.sold) + units <= s.cap && sub.holder != bytes32(0)) {
            uint256 cost = uint256(units) * n.unitPrice;
            if (n.float < cost) {
                if (block.timestamp <= s.closesAt) {
                    emit SubscriptionWaiting(id, sub.pid, sub.chainSelector, sub.holder, units);
                    return;
                }
            } else {
                // The engine decides: book open, units left, the hub verified. Any refusal there refuses here.
                try this.subscribeAtEngine(sub.pid, units) {
                    issued = true;
                    // forge-lint: disable-next-line(unsafe-typecast) cost <= float, a uint128
                    n.float -= uint128(cost);
                    emit FloatChanged(sub.pid, -int256(cost), n.float);
                } catch {}
            }
        }
        if (!issued) {
            sub.status = REFUSED;
            emit SubscriptionRefused(id, sub.pid, sub.chainSelector, sub.holder, units);
            _queueReply(id, sub.chainSelector, H.encode(H.CONFIRMED, id, sub.holder, sub.pid, 0, 0, 0));
            return;
        }
        bytes32 key = holderKey(sub.pid, sub.chainSelector, sub.holder);
        _settleAll(sub.pid, key);
        unitsOf[key] += units;
        n.units += units;
        s.sold += units;
        // forge-lint: disable-next-line(unsafe-typecast) units x price: 64 + 128 bits would overflow only past any supply
        s.proceeds += uint128(uint256(units) * s.price);
        sub.status = CONFIRMED;
        emit SubscriptionConfirmed(id, sub.pid, sub.chainSelector, sub.holder, units);
        _queueReply(id, sub.chainSelector, H.encode(H.CONFIRMED, id, sub.holder, sub.pid, units, 0, 0));
    }

    /// @dev The hub calling itself, so a refusal by the engine is caught instead of failing the message. Checks
    ///      that the engine took exactly the price and issued exactly the units.
    function subscribeAtEngine(uint256 pid, uint64 units) external {
        if (msg.sender != address(this)) revert OnlySelf();
        Note storage n = notes[pid];
        // Payouts so far are shared among the units held until now, before the new ones exist.
        _collectAll(pid);
        uint256 cost = uint256(units) * n.unitPrice;
        IERC20 cash = IERC20(n.cash);
        uint256 cashBefore = cash.balanceOf(address(this));
        uint256 unitsBefore = IERC20(n.noteToken).balanceOf(address(this));
        cash.forceApprove(address(engine), cost);
        FlowEngine.Input[] memory inputs = new FlowEngine.Input[](1);
        // forge-lint: disable-next-line(unsafe-typecast) units < 2^64
        inputs[0] = FlowEngine.Input(1, bytes32(uint256(int256(uint256(units)) * UNIT_FP)));
        engine.executeStep(pid, n.subscribeStep, NO_CHOICE, inputs);
        cash.forceApprove(address(engine), 0);
        if (
            cashBefore - cash.balanceOf(address(this)) != cost
                || IERC20(n.noteToken).balanceOf(address(this)) - unitsBefore != uint256(units) * UNIT_TOKEN
        ) revert SubscriptionMismatch();
    }

    // ---------------------------------------------------------------------------------------------------------
    // Payouts
    // ---------------------------------------------------------------------------------------------------------

    function holderKey(uint256 pid, uint64 chainSelector, bytes32 holder) public pure returns (bytes32) {
        return keccak256(abi.encode(pid, chainSelector, holder));
    }

    /// @notice Anyone: withdraw what the note has paid the hub in `asset` and share it among the units.
    function collect(uint256 pid, uint256 asset) external nonReentrant {
        _collect(pid, asset);
    }

    function _collectAll(uint256 pid) internal {
        uint256 noteAsset = notes[pid].noteAsset;
        for (uint256 a = 0; a < MAX_ASSETS; a++) {
            if (a != noteAsset) _collect(pid, a);
        }
    }

    function _collect(uint256 pid, uint256 asset) internal {
        Note storage n = notes[pid];
        if (n.units == 0 || asset == n.noteAsset || asset >= MAX_ASSETS) return;
        address token = engine.assetTokenOf(pid, asset);
        if (token == address(0)) return;
        int256 bal = engine.balanceOf(pid, address(this), asset);
        if (bal <= 0) return;
        // The engine's ledger has 10 decimals: the largest amount of the token it converts to exactly.
        uint256 decimals = IERC20Metadata(token).decimals();
        // forge-lint: disable-next-line(unsafe-typecast) bal > 0
        uint256 base = decimals >= 10 ? uint256(bal) * 10 ** (decimals - 10) : uint256(bal) / 10 ** (10 - decimals);
        if (base == 0) return;
        (address desk,) = _receiptOf(token);
        if (desk != address(0)) {
            // A receipt stays in the engine until each holder claims: share what is new since the last count.
            uint256 held = heldInKind[pid][asset];
            if (base <= held) return;
            heldInKind[pid][asset] = base;
            uint256 perUnit = paidPerUnit[pid][asset] + (base - held) * MAG / n.units;
            paidPerUnit[pid][asset] = perUnit;
            emit Collected(pid, asset, base - held, perUnit);
            return;
        }
        uint256 before = IERC20(token).balanceOf(address(this));
        // forge-lint: disable-next-line(unsafe-typecast) asset < 8
        engine.withdraw(pid, uint8(asset), base);
        uint256 got = IERC20(token).balanceOf(address(this)) - before;
        uint256 total = paidPerUnit[pid][asset] + got * MAG / n.units;
        paidPerUnit[pid][asset] = total;
        emit Collected(pid, asset, got, total);
    }

    /// @notice What `holder` on `chainSelector` can claim of `asset` now, counting what the hub has collected
    ///         (call `collect` first to include what the note paid since).
    function owed(uint256 pid, uint64 chainSelector, bytes32 holder, uint256 asset) external view returns (uint256) {
        bytes32 key = holderKey(pid, chainSelector, holder);
        return _carried[key][asset] + uint256(unitsOf[key]) * (paidPerUnit[pid][asset] - _seen[key][asset]) / MAG;
    }

    function _settle(uint256 pid, bytes32 key, uint256 asset) internal returns (uint256 total) {
        uint256 now_ = paidPerUnit[pid][asset];
        uint256 seen = _seen[key][asset];
        total = _carried[key][asset];
        if (now_ != seen) {
            total += uint256(unitsOf[key]) * (now_ - seen) / MAG;
            _seen[key][asset] = now_;
            _carried[key][asset] = total;
        }
    }

    function _settleAll(uint256 pid, bytes32 key) internal {
        for (uint256 a = 0; a < MAX_ASSETS; a++) {
            _settle(pid, key, a);
        }
    }

    function _claim(bytes32 id, uint64 chainSelector, H.Msg memory m) internal {
        Note storage n = notes[m.pid];
        uint256 asset = m.a;
        if (asset >= MAX_ASSETS || asset == n.noteAsset) {
            emit ClaimNotPaid(id, m.pid, chainSelector, m.account, asset, 0);
            return;
        }
        _collect(m.pid, asset);
        bytes32 key = holderKey(m.pid, chainSelector, m.account);
        uint256 amount = _settle(m.pid, key, asset);
        address token = engine.assetTokenOf(m.pid, asset);
        bool atHome = m.b != 0;
        bool paid;
        uint256 fee;
        if (amount != 0 && token != address(0)) {
            // Paid first on the books, undone if the payment cannot be made: the claim then stays owed, and a
            // new claim (to a home address, which needs no route) collects it.
            _carried[key][asset] = 0;
            (address desk, uint64 lockedOn) = _receiptOf(token);
            if (desk != address(0)) {
                // In kind: released on the collateral's chain, to the address named or to the holder itself.
                bytes32 dest = atHome ? bytes32(m.b) : m.account;
                uint256 pay = _exact(token, amount);
                if (pay != 0) {
                    try this.releaseInKind(m.pid, asset, desk, lockedOn, dest, pay) {
                        heldInKind[m.pid][asset] -= pay;
                        _carried[key][asset] = amount - pay;
                        emit ClaimPaid(id, m.pid, chainSelector, m.account, asset, pay, 0, dest, false);
                        return;
                    } catch {}
                }
            } else if (atHome) {
                if (m.b >> 160 == 0) {
                    // forge-lint: disable-next-line(unsafe-typecast) checked: 160 bits
                    try this.payAtHome(token, address(uint160(m.b)), amount) {
                        paid = true;
                    } catch {}
                }
            } else {
                IConversionRoute route = routes[chainSelector][token];
                if (address(route) != address(0) && asset == n.cashAsset) {
                    IERC20(token).forceApprove(address(route), amount);
                    try route.convert(token, amount, chainSelector, m.account) returns (uint256 f) {
                        paid = true;
                        fee = f;
                    } catch {}
                    IERC20(token).forceApprove(address(route), 0);
                }
            }
            if (!paid) _carried[key][asset] = amount;
        }
        if (paid) {
            emit ClaimPaid(
                id, m.pid, chainSelector, m.account, asset, amount, fee, atHome ? bytes32(m.b) : m.account, atHome
            );
        } else {
            emit ClaimNotPaid(id, m.pid, chainSelector, m.account, asset, amount);
        }
    }

    /// @dev The hub calling itself, so a token that refuses the recipient does not fail the message.
    /// @dev The hub calling itself: withdraw `amount` of a receipt asset with its release addressed to `dest`.
    ///      The address is the hub's only for this withdrawal (the engine is locked while it runs, so nothing
    ///      else can leave to the hub in between) and is cleared after it.
    function releaseInKind(uint256 pid, uint256 asset, address desk, uint64 lockedOn, bytes32 dest, uint256 amount)
        external
    {
        if (msg.sender != address(this)) revert OnlySelf();
        if (dest == bytes32(0)) revert BadInputs();
        IReleaseDesk(desk).setReleaseAddress(lockedOn, dest);
        // forge-lint: disable-next-line(unsafe-typecast) asset < 8
        engine.withdraw(pid, uint8(asset), amount);
        IReleaseDesk(desk).setReleaseAddress(lockedOn, bytes32(0));
    }

    /// @dev The receipt's gateway and chain, or zero for any other token (it does not answer, or not in a word).
    function _receiptOf(address token) internal view returns (address desk, uint64 lockedOn) {
        (bool ok, bytes memory out) = token.staticcall(abi.encodeCall(ICollateralReceipt.gateway, ()));
        if (!ok || out.length != 32) return (address(0), 0);
        uint256 g = abi.decode(out, (uint256));
        (ok, out) = token.staticcall(abi.encodeCall(ICollateralReceipt.remoteChainSelector, ()));
        if (!ok || out.length != 32) return (address(0), 0);
        uint256 c = abi.decode(out, (uint256));
        if (g == 0 || g >> 160 != 0 || c == 0 || c >> 64 != 0) return (address(0), 0);
        // forge-lint: disable-next-line(unsafe-typecast) checked above
        return (address(uint160(g)), uint64(c));
    }

    /// @dev The most of `amount` the engine's 10-decimal ledger pays exactly (all of it up to 10 decimals).
    function _exact(address token, uint256 amount) internal view returns (uint256) {
        uint256 decimals = IERC20Metadata(token).decimals();
        return decimals > 10 ? amount - amount % 10 ** (decimals - 10) : amount;
    }

    function payAtHome(address token, address to, uint256 amount) external {
        if (msg.sender != address(this)) revert OnlySelf();
        if (to == address(0) || to == address(this)) revert BadInputs();
        IERC20(token).safeTransfer(to, amount);
    }

    // ---------------------------------------------------------------------------------------------------------
    // Outbound
    // ---------------------------------------------------------------------------------------------------------

    function _newId(string memory what) internal returns (bytes32) {
        return keccak256(abi.encode(block.chainid, address(this), what, ++_nonce));
    }

    /// @dev Send now, paid by the caller; what the gateway returns goes back to the caller.
    function _sendPaid(uint64 chainSelector, bytes memory data) internal returns (bytes32 messageId) {
        uint256 before = address(this).balance - msg.value;
        messageId = gateway.hubSend{value: msg.value}(chainSelector, data);
        uint256 excess = address(this).balance - before;
        if (excess != 0) {
            (bool ok,) = msg.sender.call{value: excess}("");
            if (!ok) revert BadInputs();
        }
    }

    function _queueReply(bytes32 id, uint64 chainSelector, bytes memory data) internal {
        uint256 index = ++repliesQueued;
        _replies[index] = Reply(chainSelector, data);
        emit ReplyQueued(index, id, chainSelector);
    }

    /// @notice Answers waiting, where the queue starts, the native balance and the fee of the next answer.
    function replyQueue()
        external
        view
        returns (uint256 pending, uint256 head, uint256 queued, uint256 pool, uint256 nextFee)
    {
        head = replyHead;
        queued = repliesQueued;
        pending = queued + 1 - head;
        pool = address(this).balance;
        if (pending != 0) nextFee = gateway.quoteHubSend(_replies[head].chainSelector, _replies[head].data);
    }

    /// @notice Anyone: send up to `maxItems` queued answers, oldest first, paid from the hub's native balance
    ///         (send some along to fund it). Stops at the first one the balance cannot pay.
    function flush(uint256 maxItems) external payable nonReentrant returns (uint256 sent) {
        uint256 head = replyHead;
        while (sent < maxItems && head <= repliesQueued) {
            Reply memory r = _replies[head];
            uint256 fee = gateway.quoteHubSend(r.chainSelector, r.data);
            if (address(this).balance < fee) {
                emit FlushStalled(head, fee, address(this).balance);
                break;
            }
            delete _replies[head];
            bytes32 messageId = gateway.hubSend{value: fee}(r.chainSelector, r.data);
            emit ReplySent(head, messageId, fee);
            head++;
            sent++;
        }
        replyHead = head;
    }

    // ---------------------------------------------------------------------------------------------------------
    // Owner
    // ---------------------------------------------------------------------------------------------------------

    function setRoute(uint64 chainSelector, address token, address route) external onlyOwner {
        routes[chainSelector][token] = IConversionRoute(route);
        emit RouteSet(chainSelector, token, route);
    }

    function withdrawNative(address payable to, uint256 amount) external onlyOwner {
        (bool ok,) = to.call{value: amount}("");
        if (!ok) revert BadInputs();
    }
}
