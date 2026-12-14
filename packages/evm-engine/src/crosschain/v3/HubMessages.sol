// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.24;

/// @title HubMessages
/// @notice The hub's CCIP payloads (docs/HUB-AND-SPOKES.md): what a note's home chain and a spoke's desk say to
///         each other about subscriptions, proceeds and claims. The gateway passes them through untouched
///         (MessagesV3: kinds >= 16). Every payload is seven words, 224 bytes:
///         `abi.encode(uint8 kind, bytes32 id, bytes32 account, uint256 pid, uint256 amount, uint256 a, uint256 b)`
///
///         Home -> spoke:
///         - OPEN      the note `pid` takes subscriptions on the spoke: `amount` = price of one unit in the
///                     spoke's cash (base units), `a` = the most units the spoke may sell, `b` = when its book
///                     closes (unix seconds). Sent again to change the cap or the time. `account` is unused.
///         - CONFIRMED the answer to SUBSCRIBED `id`: `amount` = units issued (0: refused, refund the investor).
///         - PROCEEDS  pay `amount` of the spoke's cash, raised by note `pid`, to `account` on the spoke.
///         Spoke -> home:
///         - SUBSCRIBED `account` (an address of the spoke's chain) paid for `amount` units of note `pid`.
///         - CLAIM      `account` claims everything note `pid` owes it in the note's asset number `a`:
///                      `b` = 0, to itself on the spoke, converted (cash only); otherwise `b` is a home-chain
///                      address (left-padded) that is paid there, unconverted. Collateral locked on another
///                      chain is paid on that chain instead: to `account` itself when `b` = 0, else to `b`,
///                      an address of the collateral's chain.
///         - CANCEL     the spoke has waited too long for the answer to SUBSCRIBED `id` (`account`, `pid` and
///                      `amount` as in that message). Home refuses the subscription if it has not issued its
///                      units (also one it never received: that id is then refused if it arrives later), and
///                      sends the answer, again if it was sent before. The refund is the spoke applying it.
/// @dev Units cross chains as whole units (one unit = 1e10 in the engine's fixed point, 1e6 note-token base
///      units). Ids are made by the sender and applied at most once by the receiver.
library HubMessages {
    uint8 internal constant OPEN = 16;
    uint8 internal constant CONFIRMED = 17;
    uint8 internal constant PROCEEDS = 18;
    uint8 internal constant SUBSCRIBED = 32;
    uint8 internal constant CLAIM = 33;
    uint8 internal constant CANCEL = 34;

    uint256 internal constant LENGTH = 224;

    error BadHubMessage();

    struct Msg {
        uint8 kind;
        bytes32 id;
        bytes32 account;
        uint256 pid;
        uint256 amount;
        uint256 a;
        uint256 b;
    }

    function encode(uint8 kind, bytes32 id, bytes32 account, uint256 pid, uint256 amount, uint256 a, uint256 b)
        internal
        pure
        returns (bytes memory)
    {
        return abi.encode(kind, id, account, pid, amount, a, b);
    }

    function decode(bytes calldata data) internal pure returns (Msg memory m) {
        if (data.length != LENGTH) revert BadHubMessage();
        uint256 kind;
        (kind, m.id, m.account, m.pid, m.amount, m.a, m.b) =
            abi.decode(data, (uint256, bytes32, bytes32, uint256, uint256, uint256, uint256));
        if (kind == 0 || kind > type(uint8).max) revert BadHubMessage();
        // forge-lint: disable-next-line(unsafe-typecast) checked above
        m.kind = uint8(kind);
    }
}
