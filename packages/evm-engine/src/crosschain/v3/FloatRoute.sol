// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.24;

import {CCIPReceiver} from "@chainlink/contracts-ccip/contracts/applications/CCIPReceiver.sol";
import {IRouterClient} from "@chainlink/contracts-ccip/contracts/interfaces/IRouterClient.sol";
import {Client} from "@chainlink/contracts-ccip/contracts/libraries/Client.sol";
import {Ownable, Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {IConversionRoute} from "./IConversionRoute.sol";

/// @title FloatRoute
/// @notice A conversion route between stablecoins that no bridge carries (USDC on Base, USDG on Robinhood Chain,
///         USDT on BNB Chain), run on notes.markets' own float (docs/HUB-AND-SPOKES.md, "The conversion route").
///         One FloatRoute per chain holds that chain's stablecoin (`cash`). `convert` here takes `cash` into this
///         float and sends a message over Chainlink CCIP to the FloatRoute on the other chain, which pays the
///         recipient from its own float in its own stablecoin. No token crosses a chain.
///         - The rate is 1:1 between the stablecoins, less a fee per lane (flat plus basis points) kept here.
///         - A payout the float cannot cover, or that the token refuses, is recorded as owed and paid by `settle`
///           once the float is topped up: a CCIP message never gets stuck and is never paid twice.
/// @dev Trust: whoever runs the route funds the floats and moves them back between chains off-chain; a recipient
///      relies on the float of their chain being there. The owner cannot withdraw what is owed to recipients.
///      Amounts travel in 18-decimal units so chains with different decimals agree (USDT on BNB Chain has 18).
contract FloatRoute is IConversionRoute, CCIPReceiver, Ownable2Step, ReentrancyGuard {
    using SafeERC20 for IERC20;

    struct Lane {
        bool open; // whether `convert` to this chain is accepted (payouts arriving from it always are)
        address peer; // the FloatRoute on that chain: the receiver of our messages, the only sender of theirs
        uint32 gasLimit; // gas for the payout there
        uint16 feeBps; // of the amount
        uint128 feeFlat; // in `cash` base units
    }

    /// @notice This chain's stablecoin: what `convert` takes and what payouts are made in.
    IERC20 public immutable cash;
    uint256 private immutable _scale; // 10 ** (18 - cash decimals)

    mapping(uint64 chainSelector => Lane) public lanes;
    /// @notice Conversions sent (also the nonce of the next payout id).
    uint256 public sent;
    /// @notice Payout ids already applied here.
    mapping(bytes32 id => bool) public applied;
    /// @notice Payouts recorded and not paid yet, per recipient, and their sum.
    mapping(address account => uint256) public owed;
    uint256 public owedTotal;

    event LaneSet(
        uint64 indexed chainSelector, address peer, bool open, uint32 gasLimit, uint16 feeBps, uint256 feeFlat
    );
    event Converted(
        uint64 indexed chainSelector,
        bytes32 indexed id,
        address indexed dest,
        uint256 net,
        uint256 fee,
        bytes32 messageId,
        uint256 nativeFee
    );
    event Paid(bytes32 indexed id, address indexed to, uint256 amount);
    event Queued(bytes32 indexed id, address indexed to, uint256 amount);
    event Settled(address indexed to, uint256 amount);
    event DuplicatePayout(bytes32 indexed id, bytes32 messageId);

    error NoLane(uint64 chainSelector, address token);
    error BelowFee(uint256 amount, uint256 fee);
    error BadDest();
    error BadLane();
    error NativeShort(uint256 need, uint256 have);
    error UnknownSender(uint64 chainSelector, address sender);
    error FloatShort(uint256 need, uint256 have);
    error NothingOwed();

    constructor(address router_, address cash_, address owner_) CCIPReceiver(router_) Ownable(owner_) {
        cash = IERC20(cash_);
        _scale = 10 ** (18 - IERC20Metadata(cash_).decimals());
    }

    receive() external payable {}

    // ---------------------------------------------------------------------------------------------------------
    // Owner
    // ---------------------------------------------------------------------------------------------------------

    function setLane(uint64 chainSelector, address peer, bool open, uint32 gasLimit, uint16 feeBps, uint128 feeFlat)
        external
        onlyOwner
    {
        if (feeBps > 1_000 || (open && (peer == address(0) || gasLimit == 0))) revert BadLane();
        lanes[chainSelector] = Lane(open, peer, gasLimit, feeBps, feeFlat);
        emit LaneSet(chainSelector, peer, open, gasLimit, feeBps, feeFlat);
    }

    /// @notice Take float or earned fees out (token zero: the native balance). Never what recipients are owed.
    function withdraw(address token, address to, uint256 amount) external onlyOwner nonReentrant {
        if (token == address(0)) {
            (bool ok,) = to.call{value: amount}("");
            require(ok, "native transfer failed");
            return;
        }
        if (token == address(cash)) {
            uint256 have = cash.balanceOf(address(this));
            if (have < owedTotal + amount) revert FloatShort(owedTotal + amount, have);
        }
        IERC20(token).safeTransfer(to, amount);
    }

    // ---------------------------------------------------------------------------------------------------------
    // Out: take cash here, tell the other chain to pay
    // ---------------------------------------------------------------------------------------------------------

    /// @inheritdoc IConversionRoute
    function quote(address token, uint256 amount, uint64 chainSelector) public view returns (uint256 fee) {
        Lane memory l = lanes[chainSelector];
        if (!l.open || token != address(cash)) revert NoLane(chainSelector, token);
        fee = uint256(l.feeFlat) + (amount * l.feeBps) / 10_000;
        if (amount <= fee) revert BelowFee(amount, fee);
    }

    /// @inheritdoc IConversionRoute
    function convert(address token, uint256 amount, uint64 chainSelector, bytes32 dest)
        external
        nonReentrant
        returns (uint256 fee)
    {
        fee = quote(token, amount, chainSelector);
        if (dest == bytes32(0) || uint256(dest) >> 160 != 0) revert BadDest();
        Lane memory l = lanes[chainSelector];
        uint256 net = amount - fee;
        cash.safeTransferFrom(msg.sender, address(this), amount);

        bytes32 id = keccak256(abi.encode(block.chainid, address(this), sent++));
        address to = address(uint160(uint256(dest)));
        Client.EVM2AnyMessage memory m = Client.EVM2AnyMessage({
            receiver: abi.encode(l.peer),
            data: abi.encode(id, to, net * _scale),
            tokenAmounts: new Client.EVMTokenAmount[](0),
            feeToken: address(0),
            extraArgs: Client._argsToBytes(
                Client.GenericExtraArgsV2({gasLimit: l.gasLimit, allowOutOfOrderExecution: true})
            )
        });
        IRouterClient router = IRouterClient(getRouter());
        uint256 nativeFee = router.getFee(chainSelector, m);
        if (address(this).balance < nativeFee) revert NativeShort(nativeFee, address(this).balance);
        bytes32 messageId = router.ccipSend{value: nativeFee}(chainSelector, m);
        emit Converted(chainSelector, id, to, net, fee, messageId, nativeFee);
    }

    // ---------------------------------------------------------------------------------------------------------
    // In: pay from this chain's float
    // ---------------------------------------------------------------------------------------------------------

    function _ccipReceive(Client.Any2EVMMessage memory message) internal override nonReentrant {
        address sender = abi.decode(message.sender, (address));
        if (sender == address(0) || sender != lanes[message.sourceChainSelector].peer) {
            revert UnknownSender(message.sourceChainSelector, sender);
        }
        (bytes32 id, address to, uint256 amount18) = abi.decode(message.data, (bytes32, address, uint256));
        if (applied[id]) {
            emit DuplicatePayout(id, message.messageId);
            return;
        }
        applied[id] = true;
        uint256 amount = amount18 / _scale;
        if (amount <= free() && _tryTransfer(to, amount)) {
            emit Paid(id, to, amount);
        } else {
            owed[to] += amount;
            owedTotal += amount;
            emit Queued(id, to, amount);
        }
    }

    /// @notice Pay what `to` is owed, once the float covers it. Anyone may call.
    function settle(address to) external nonReentrant {
        uint256 amount = owed[to];
        if (amount == 0) revert NothingOwed();
        uint256 have = cash.balanceOf(address(this));
        if (have < amount) revert FloatShort(amount, have);
        owed[to] = 0;
        owedTotal -= amount;
        cash.safeTransfer(to, amount);
        emit Settled(to, amount);
    }

    /// @notice The float that is not already owed to a recipient.
    function free() public view returns (uint256) {
        uint256 have = cash.balanceOf(address(this));
        return have > owedTotal ? have - owedTotal : 0;
    }

    /// @dev A transfer that reverts or returns false does not revert the payout.
    function _tryTransfer(address to, uint256 amount) internal returns (bool) {
        (bool ok, bytes memory ret) = address(cash).call(abi.encodeCall(IERC20.transfer, (to, amount)));
        return ok && (ret.length == 0 || abi.decode(ret, (bool)));
    }
}
