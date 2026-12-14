// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.24;

import {CCIPReceiver} from "@chainlink/contracts-ccip/contracts/applications/CCIPReceiver.sol";
import {IRouterClient} from "@chainlink/contracts-ccip/contracts/interfaces/IRouterClient.sol";
import {Client} from "@chainlink/contracts-ccip/contracts/libraries/Client.sol";
import {Ownable, Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {HubMessages as H} from "./HubMessages.sol";

/// @title SpokeDesk
/// @notice The subscription and claim desk of an EVM spoke (docs/HUB-AND-SPOKES.md): where investors on this chain
///         buy a note that lives on another chain, in this chain's stablecoin (`cash`), and ask for what it pays
///         them. The same job as the `notes_access` program on Solana; it talks to the same hub at home.
///         - OPEN from home offers a note here: a price per unit in `cash`, a cap and a closing time.
///         - `subscribe` takes the price and tells home (SUBSCRIBED). CONFIRMED records the units, or refunds
///           what was not issued. The money for issued units waits here for the note's sponsor (PROCEEDS).
///         - `cancel` is for a subscription home has not answered after `cancelAfter`: it asks home to refuse
///           it (CANCEL). Home answers with what it issued, zero unless the units already exist, and that
///           answer refunds the investor here. The desk never refunds without it: only home knows whether the
///           units were issued, and a refund for issued units would be paid by the note's sponsor.
///         - `claim` asks home to pay everything the note owes the caller in one asset: on this chain through
///           home's conversion route (which pays the caller's wallet directly), or to a home-chain address.
/// @dev Trust: messages are accepted only from the home gateway over CCIP, and each id is applied once. The owner
///      sets the home gateway and the gas limit and can pause new subscriptions; it has no way to move anyone's
///      cash. A payment the token refuses is kept as `owed` and collected later, so a message never gets stuck.
contract SpokeDesk is CCIPReceiver, Ownable2Step, ReentrancyGuard {
    using SafeERC20 for IERC20;

    uint8 public constant PENDING = 1;
    uint8 public constant CONFIRMED = 2;
    uint8 public constant REFUSED = 3;

    struct Offer {
        uint128 price; // `cash` base units for one unit
        uint64 cap; // the most units this desk may sell
        uint64 closesAt;
        uint64 taken; // units confirmed or waiting for an answer
    }

    struct Sub {
        uint8 status;
        uint64 units;
        uint128 price;
        address investor;
        uint64 askedAt; // when it was sent, or when home was last asked to cancel it
        uint256 pid;
    }

    /// @notice This chain's stablecoin: what a unit is paid in.
    IERC20 public immutable cash;
    /// @notice The CCIP chain selector of the home chain.
    uint64 public immutable homeChainSelector;
    /// @notice The gateway there: the only sender of our messages and the receiver of ours.
    address public homeGateway;
    /// @notice Gas for a SUBSCRIBED or CLAIM execution at home (the hub subscribes at the engine, or pays a claim).
    uint32 public homeGasLimit = 1_500_000;
    bool public paused;
    /// @notice How long a subscription waits for home's answer before `cancel` may ask for it (and again).
    uint32 public cancelAfter = 1 hours;

    mapping(uint256 pid => Offer) public offers;
    mapping(bytes32 id => Sub) public subs;
    mapping(address investor => bytes32[]) internal _subsOf;
    mapping(uint256 pid => mapping(address holder => uint64)) public unitsOf;
    /// @notice Paid for issued units and not yet claimed by the note's sponsor.
    mapping(uint256 pid => uint256) public raised;
    /// @notice Home ids (PROCEEDS) already applied.
    mapping(bytes32 id => bool) public applied;
    /// @notice Refunds and proceeds the token refused to pay at the time.
    mapping(address account => uint256) public owed;
    uint256 public sent;

    event HomeSet(address gateway, uint32 gasLimit);
    event Paused(bool paused);
    event NoteOpened(uint256 indexed pid, uint256 price, uint64 cap, uint64 closesAt);
    event Subscribed(
        bytes32 indexed id, uint256 indexed pid, address indexed investor, uint64 units, uint256 paid, bytes32 messageId
    );
    event SubscriptionConfirmed(
        bytes32 indexed id, uint256 indexed pid, address indexed investor, uint64 units, uint256 refunded
    );
    event CancelSent(bytes32 indexed id, uint256 indexed pid, address indexed investor, bytes32 messageId);
    event CancelAfterSet(uint32 cancelAfter);
    event ProceedsPaid(bytes32 indexed id, uint256 indexed pid, address indexed to, uint256 amount);
    event ClaimSent(
        bytes32 indexed id,
        uint256 indexed pid,
        address indexed holder,
        uint256 asset,
        bytes32 homeDest,
        bytes32 messageId
    );
    event PaymentOwed(address indexed to, uint256 amount);
    event Collected(address indexed to, uint256 amount);
    event Ignored(uint8 kind, bytes32 indexed id, bytes32 messageId);

    error NotOpen();
    error OverCap();
    error BadInputs();
    error IsPaused();
    error NoHome();
    error NothingHeld();
    error NothingOwed();
    error NotPending();
    error TooEarly(uint256 from);
    error FeeTooLow(uint256 fee);
    error UnknownSender(uint64 chainSelector, address sender);
    error WrongKind();
    error OverRaised(uint256 pid, uint256 amount, uint256 raised);

    constructor(address router_, address cash_, uint64 homeChainSelector_, address owner_)
        CCIPReceiver(router_)
        Ownable(owner_)
    {
        cash = IERC20(cash_);
        homeChainSelector = homeChainSelector_;
    }

    // ---------------------------------------------------------------------------------------------------------
    // Owner
    // ---------------------------------------------------------------------------------------------------------

    function setHome(address gateway, uint32 gasLimit) external onlyOwner {
        if (gateway == address(0) || gasLimit == 0) revert BadInputs();
        homeGateway = gateway;
        homeGasLimit = gasLimit;
        emit HomeSet(gateway, gasLimit);
    }

    /// @notice How long a subscription must have waited before `cancel` (at least 10 minutes: an answer needs a
    ///         round trip over CCIP).
    function setCancelAfter(uint32 cancelAfter_) external onlyOwner {
        if (cancelAfter_ < 10 minutes) revert BadInputs();
        cancelAfter = cancelAfter_;
        emit CancelAfterSet(cancelAfter_);
    }

    /// @notice Stop or resume new subscriptions. Answers, refunds, proceeds and claims are never paused.
    function setPaused(bool paused_) external onlyOwner {
        paused = paused_;
        emit Paused(paused_);
    }

    // ---------------------------------------------------------------------------------------------------------
    // Investors
    // ---------------------------------------------------------------------------------------------------------

    /// @notice The CCIP fee (native) of a subscription or a claim.
    function quoteSend() external view returns (uint256) {
        return IRouterClient(getRouter())
            .getFee(homeChainSelector, _message(H.encode(H.SUBSCRIBED, bytes32(0), bytes32(0), 0, 0, 0, 0)));
    }

    /// @notice Pay for `units` of note `pid` (approve `cash` first) and tell home. The units are yours once home
    ///         confirms; what it does not issue is refunded here. `msg.value` pays the CCIP fee; the excess is
    ///         returned.
    function subscribe(uint256 pid, uint64 units) external payable nonReentrant returns (bytes32 id) {
        if (paused) revert IsPaused();
        Offer storage o = offers[pid];
        if (units == 0) revert BadInputs();
        if (o.price == 0 || block.timestamp > o.closesAt) revert NotOpen();
        if (uint256(o.taken) + units > o.cap) revert OverCap();
        o.taken += units;
        uint256 cost = uint256(units) * o.price;
        id = keccak256(abi.encode(block.chainid, address(this), "sub", sent++));
        subs[id] = Sub(PENDING, units, o.price, msg.sender, uint64(block.timestamp), pid);
        _subsOf[msg.sender].push(id);
        cash.safeTransferFrom(msg.sender, address(this), cost);
        bytes32 messageId = _send(H.encode(H.SUBSCRIBED, id, _b32(msg.sender), pid, units, 0, 0));
        emit Subscribed(id, pid, msg.sender, units, cost, messageId);
    }

    /// @notice Ask home to pay everything note `pid` owes you in its asset number `asset`. With `homeDest` zero
    ///         it is paid to you on this chain, converted, less the route's fee (cash only); otherwise to
    ///         `homeDest`, an address of the home chain, unconverted and with no fee. `msg.value` pays the CCIP
    ///         fee; the excess is returned.
    function claim(uint256 pid, uint256 asset, bytes32 homeDest) external payable nonReentrant returns (bytes32 id) {
        if (unitsOf[pid][msg.sender] == 0) revert NothingHeld();
        id = keccak256(abi.encode(block.chainid, address(this), "claim", sent++));
        bytes32 messageId = _send(H.encode(H.CLAIM, id, _b32(msg.sender), pid, 0, asset, uint256(homeDest)));
        emit ClaimSent(id, pid, msg.sender, asset, homeDest, messageId);
    }

    /// @notice Anyone, for a subscription home has not answered for `cancelAfter`: ask home to refuse it. Home's
    ///         answer refunds the investor, or records the units if they were issued after all. May be asked
    ///         again after another `cancelAfter`. `msg.value` pays the CCIP fee; the excess is returned.
    function cancel(bytes32 id) external payable nonReentrant returns (bytes32 messageId) {
        Sub storage s = subs[id];
        if (s.status != PENDING) revert NotPending();
        uint256 from = uint256(s.askedAt) + cancelAfter;
        if (block.timestamp < from) revert TooEarly(from);
        s.askedAt = uint64(block.timestamp);
        messageId = _send(H.encode(H.CANCEL, id, _b32(s.investor), s.pid, s.units, 0, 0));
        emit CancelSent(id, s.pid, s.investor, messageId);
    }

    /// @notice Every subscription id `investor` has made here, oldest first (read each with `subs`).
    function subsOf(address investor) external view returns (bytes32[] memory) {
        return _subsOf[investor];
    }

    /// @notice Collect a refund or proceeds the token refused to pay at the time.
    function collect() external nonReentrant {
        uint256 amount = owed[msg.sender];
        if (amount == 0) revert NothingOwed();
        owed[msg.sender] = 0;
        cash.safeTransfer(msg.sender, amount);
        emit Collected(msg.sender, amount);
    }

    // ---------------------------------------------------------------------------------------------------------
    // From home
    // ---------------------------------------------------------------------------------------------------------

    function _ccipReceive(Client.Any2EVMMessage memory message) internal override nonReentrant {
        address sender = abi.decode(message.sender, (address));
        if (message.sourceChainSelector != homeChainSelector || sender == address(0) || sender != homeGateway) {
            revert UnknownSender(message.sourceChainSelector, sender);
        }
        if (message.data.length != H.LENGTH) revert H.BadHubMessage();
        (uint256 kind, bytes32 id, bytes32 account, uint256 pid, uint256 amount, uint256 a, uint256 b) =
            abi.decode(message.data, (uint256, bytes32, bytes32, uint256, uint256, uint256, uint256));
        if (kind == H.OPEN) {
            if (amount == 0 || amount > type(uint128).max || a > type(uint64).max || b > type(uint64).max) {
                revert BadInputs();
            }
            Offer storage o = offers[pid];
            // forge-lint: disable-next-line(unsafe-typecast) checked above
            (o.price, o.cap, o.closesAt) = (uint128(amount), uint64(a), uint64(b));
            emit NoteOpened(pid, amount, o.cap, o.closesAt);
        } else if (kind == H.CONFIRMED) {
            Sub storage s = subs[id];
            if (s.status != PENDING) {
                emit Ignored(H.CONFIRMED, id, message.messageId); // a replay, or an id this desk never made
                return;
            }
            // forge-lint: disable-next-line(unsafe-typecast) capped at the units asked for
            uint64 issued = amount >= s.units ? s.units : uint64(amount);
            uint64 back = s.units - issued;
            s.status = issued == 0 ? REFUSED : CONFIRMED;
            offers[s.pid].taken -= back;
            unitsOf[s.pid][s.investor] += issued;
            raised[s.pid] += uint256(issued) * s.price;
            uint256 refund = uint256(back) * s.price;
            if (refund != 0) _pay(s.investor, refund);
            emit SubscriptionConfirmed(id, s.pid, s.investor, issued, refund);
        } else if (kind == H.PROCEEDS) {
            if (applied[id]) {
                emit Ignored(H.PROCEEDS, id, message.messageId);
                return;
            }
            // Cannot happen while home counts proceeds from what it confirmed; reverting keeps the message.
            if (amount > raised[pid]) revert OverRaised(pid, amount, raised[pid]);
            if (account == bytes32(0) || uint256(account) >> 160 != 0) revert BadInputs();
            applied[id] = true;
            raised[pid] -= amount;
            address to = address(uint160(uint256(account)));
            _pay(to, amount);
            emit ProceedsPaid(id, pid, to, amount);
        } else {
            revert WrongKind();
        }
    }

    // ---------------------------------------------------------------------------------------------------------
    // Internals
    // ---------------------------------------------------------------------------------------------------------

    function _b32(address a) private pure returns (bytes32) {
        return bytes32(uint256(uint160(a)));
    }

    function _message(bytes memory data) internal view returns (Client.EVM2AnyMessage memory) {
        return Client.EVM2AnyMessage({
            receiver: abi.encode(homeGateway),
            data: data,
            tokenAmounts: new Client.EVMTokenAmount[](0),
            feeToken: address(0),
            extraArgs: Client._argsToBytes(
                Client.GenericExtraArgsV2({gasLimit: homeGasLimit, allowOutOfOrderExecution: true})
            )
        });
    }

    function _send(bytes memory data) internal returns (bytes32 messageId) {
        if (homeGateway == address(0)) revert NoHome();
        Client.EVM2AnyMessage memory m = _message(data);
        IRouterClient router = IRouterClient(getRouter());
        uint256 fee = router.getFee(homeChainSelector, m);
        if (msg.value < fee) revert FeeTooLow(fee);
        messageId = router.ccipSend{value: fee}(homeChainSelector, m);
        if (msg.value > fee) {
            (bool ok,) = msg.sender.call{value: msg.value - fee}("");
            require(ok, "refund failed");
        }
    }

    /// @dev A transfer that reverts or returns false is kept as owed instead of failing the message.
    function _pay(address to, uint256 amount) internal {
        (bool ok, bytes memory ret) = address(cash).call(abi.encodeCall(IERC20.transfer, (to, amount)));
        if (!(ok && (ret.length == 0 || abi.decode(ret, (bool))))) {
            owed[to] += amount;
            emit PaymentOwed(to, amount);
        }
    }
}
