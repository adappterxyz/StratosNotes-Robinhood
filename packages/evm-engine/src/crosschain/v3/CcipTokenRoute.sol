// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.24;

import {IRouterClient} from "@chainlink/contracts-ccip/contracts/interfaces/IRouterClient.sol";
import {Client} from "@chainlink/contracts-ccip/contracts/libraries/Client.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {IConversionRoute} from "./IConversionRoute.sol";

/// @title CcipTokenRoute
/// @notice A conversion route for a token Chainlink CCIP itself carries to the other chain (USDC between Base and
///         Solana): the same currency on both sides, so nothing is swapped. The route sends the token over CCIP
///         to the recipient's wallet, pays the CCIP fee in the native gas token from its own balance, and keeps a
///         flat fee in the token for it, set per lane by whoever runs the route.
/// @dev Holds no one's money between calls: `convert` pulls and sends in one transaction. The owner sets lanes,
///      funds the native balance and withdraws what the route earned.
contract CcipTokenRoute is IConversionRoute, Ownable {
    using SafeERC20 for IERC20;

    struct Lane {
        bool open;
        bool svm; // a Solana chain: the recipient is a 32-byte key, sent as the message's token receiver
        uint128 fee; // flat, in the token's base units
    }

    IRouterClient public immutable router;
    mapping(uint64 chainSelector => mapping(address token => Lane)) public lanes;

    event LaneSet(uint64 indexed chainSelector, address indexed token, bool open, bool svm, uint256 fee);
    event Converted(
        uint64 indexed chainSelector,
        address indexed token,
        bytes32 indexed dest,
        uint256 sent,
        uint256 fee,
        bytes32 messageId,
        uint256 nativeFee
    );

    error NoLane(uint64 chainSelector, address token);
    error BelowFee(uint256 amount, uint256 fee);
    error BadDest();
    error NativeShort(uint256 need, uint256 have);

    constructor(address router_, address owner_) Ownable(owner_) {
        router = IRouterClient(router_);
    }

    receive() external payable {}

    function setLane(uint64 chainSelector, address token, bool open, bool svm, uint128 fee) external onlyOwner {
        lanes[chainSelector][token] = Lane(open, svm, fee);
        emit LaneSet(chainSelector, token, open, svm, fee);
    }

    function withdraw(address token, address to, uint256 amount) external onlyOwner {
        if (token == address(0)) {
            (bool ok,) = to.call{value: amount}("");
            require(ok, "native transfer failed");
        } else {
            IERC20(token).safeTransfer(to, amount);
        }
    }

    /// @inheritdoc IConversionRoute
    function quote(address token, uint256 amount, uint64 chainSelector) public view returns (uint256 fee) {
        Lane memory l = lanes[chainSelector][token];
        if (!l.open) revert NoLane(chainSelector, token);
        if (amount <= l.fee) revert BelowFee(amount, l.fee);
        return l.fee;
    }

    /// @inheritdoc IConversionRoute
    function convert(address token, uint256 amount, uint64 chainSelector, bytes32 dest) external returns (uint256 fee) {
        fee = quote(token, amount, chainSelector);
        Lane memory l = lanes[chainSelector][token];
        if (dest == bytes32(0) || (!l.svm && uint256(dest) >> 160 != 0)) revert BadDest();
        uint256 net = amount - fee;
        IERC20(token).safeTransferFrom(msg.sender, address(this), amount);

        Client.EVMTokenAmount[] memory tokens = new Client.EVMTokenAmount[](1);
        tokens[0] = Client.EVMTokenAmount({token: token, amount: net});
        // A token-only message. To Solana no program is called (receiver zero, no compute units) and the pool
        // pays the recipient's own token account; to an EVM chain the receiver is the recipient, with no gas.
        Client.EVM2AnyMessage memory m = Client.EVM2AnyMessage({
            receiver: abi.encode(l.svm ? bytes32(0) : dest),
            data: "",
            tokenAmounts: tokens,
            feeToken: address(0),
            extraArgs: l.svm
                ? Client._svmArgsToBytes(
                    Client.SVMExtraArgsV1({
                        computeUnits: 0,
                        accountIsWritableBitmap: 0,
                        allowOutOfOrderExecution: true,
                        tokenReceiver: dest,
                        accounts: new bytes32[](0)
                    })
                )
                : Client._argsToBytes(Client.GenericExtraArgsV2({gasLimit: 0, allowOutOfOrderExecution: true}))
        });
        uint256 nativeFee = router.getFee(chainSelector, m);
        if (address(this).balance < nativeFee) revert NativeShort(nativeFee, address(this).balance);
        IERC20(token).forceApprove(address(router), net);
        bytes32 messageId = router.ccipSend{value: nativeFee}(chainSelector, m);
        emit Converted(chainSelector, token, dest, net, fee, messageId, nativeFee);
    }
}
