// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.24;

/// @title IConversionRoute
/// @notice Takes a token on this chain and pays its holder on another chain, in that chain's currency
///         (docs/HUB-AND-SPOKES.md, "The conversion route"). The route sets the fee and keeps it; the hub adds
///         nothing. One provider per (chain, token) pair, replaceable.
interface IConversionRoute {
    /// @notice The fee, in `token`, for converting `amount` to `chainSelector`. Reverts when the route does not
    ///         serve the pair or the amount does not cover the fee.
    function quote(address token, uint256 amount, uint64 chainSelector) external view returns (uint256 fee);

    /// @notice Pull `amount` of `token` from the caller and pay `amount - fee`, converted, to `dest` on
    ///         `chainSelector`. Reverts (taking nothing) when it cannot.
    /// @return fee what the route kept, in `token`
    function convert(address token, uint256 amount, uint64 chainSelector, bytes32 dest) external returns (uint256 fee);
}
