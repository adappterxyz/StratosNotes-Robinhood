// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.24;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {Ownable2Step, Ownable} from "@openzeppelin/contracts/access/Ownable2Step.sol";

/// @title TestUsdt - notes.markets' test USDT on BNB Chain testnet
/// @notice The cash of new BNB Chain testnet notes, in place of nmUSD: symbol USDT and 18 decimals, as USDT has on
///         BNB Chain mainnet, so a testnet note reads and rounds like a live one would. It is NOT Tether's token and
///         has NO value: minted only by its minters (the rate-limited faucet) and the owner. Never deploy to a
///         mainnet: a live BNB Chain note would settle in the real USDT (a change of address).
contract TestUsdt is ERC20, Ownable2Step {
    /// Marks the contract as a notes.markets test token.
    bool public constant TEST_TOKEN = true;
    /// Accounts allowed to mint (the faucet).
    mapping(address => bool) public minter;

    event MinterSet(address indexed account, bool allowed);

    error NotMinter(address caller);

    constructor(address owner_) ERC20("USDT (notes.markets test token, no value)", "USDT") Ownable(owner_) {}

    function setMinter(address account, bool allowed) external onlyOwner {
        minter[account] = allowed;
        emit MinterSet(account, allowed);
    }

    function mint(address to, uint256 amount) external {
        if (!minter[msg.sender] && msg.sender != owner()) revert NotMinter(msg.sender);
        _mint(to, amount);
    }
}
