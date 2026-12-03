// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.24;

/// @title MessagesV3
/// @notice The CCIP payloads between a note's home chain and a spoke (a chain that holds collateral, takes
///         subscriptions or pays claims; docs/HUB-AND-SPOKES.md). Every payload starts with one word, its kind.
///         Collateral kinds (handled by the gateway), 160 bytes, the same bytes as v2 with 32-byte fields:
///         `abi.encode(uint8 kind, bytes32 id, bytes32 account, bytes32 remoteToken, uint256 amount)`
///         - LOCKED  (spoke -> home): `account` (a home-chain address, left-padded) locked `amount` of
///           `remoteToken` in the vault; mint the receipt.
///         - RELEASE (home -> spoke): a receipt was burned at home; pay `amount` of `remoteToken` to `account`
///           (an address of the spoke's chain: 20 bytes left-padded on an EVM chain, a public key on Solana).
///         Hub kinds (>= HUB_KINDS: subscriptions, confirmations, claims) are passed through to the hub
///         untouched; their layout after the first word is the hub's.
/// @dev An EVM address abi-encodes as its 32-byte left-padded word, so a v2 RemoteVault reads and writes these
///      bytes unchanged. Sizes stay under CCIP's Solana limits (400 bytes Solana -> EVM, 1280 EVM -> Solana).
library MessagesV3 {
    uint8 internal constant LOCKED = 1;
    uint8 internal constant RELEASE = 2;
    /// @notice First kind that belongs to the hub.
    uint8 internal constant HUB_KINDS = 16;

    error BadMessage();

    function encode(uint8 kind, bytes32 id, bytes32 account, bytes32 remoteToken, uint256 amount)
        internal
        pure
        returns (bytes memory)
    {
        return abi.encode(kind, id, account, remoteToken, amount);
    }

    /// @notice The kind of any payload (its first word); reverts on a payload shorter than a word or a kind
    ///         above 255.
    function kindOf(bytes memory data) internal pure returns (uint8) {
        if (data.length < 32) revert BadMessage();
        uint256 k;
        assembly {
            k := mload(add(data, 32))
        }
        if (k == 0 || k > type(uint8).max) revert BadMessage();
        return uint8(k);
    }

    function decode(bytes memory data)
        internal
        pure
        returns (uint8 kind, bytes32 id, bytes32 account, bytes32 remoteToken, uint256 amount)
    {
        if (data.length != 160) revert BadMessage();
        kind = kindOf(data);
        (, id, account, remoteToken, amount) = abi.decode(data, (uint256, bytes32, bytes32, bytes32, uint256));
        if (account == bytes32(0) || remoteToken == bytes32(0) || amount == 0) revert BadMessage();
    }

    /// @notice Whether a 32-byte value is a left-padded 20-byte EVM address (and not zero).
    function isEvmAddress(bytes32 v) internal pure returns (bool) {
        return v != bytes32(0) && uint256(v) >> 160 == 0;
    }

    function toBytes32(address a) internal pure returns (bytes32) {
        return bytes32(uint256(uint160(a)));
    }
}
