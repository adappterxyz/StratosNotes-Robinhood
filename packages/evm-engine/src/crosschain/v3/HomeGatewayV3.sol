// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.24;

import {CCIPReceiver} from "@chainlink/contracts-ccip/contracts/applications/CCIPReceiver.sol";
import {IRouterClient} from "@chainlink/contracts-ccip/contracts/interfaces/IRouterClient.sol";
import {Client} from "@chainlink/contracts-ccip/contracts/libraries/Client.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {CreReceiver} from "../../cre/CreReceiver.sol";
import {IReceiver} from "../../cre/IReceiver.sol";
import {IReleaseQueue} from "../RemoteReceipt.sol";
import {MessagesV3 as M} from "./MessagesV3.sol";
import {RemoteReceiptV3} from "./RemoteReceiptV3.sol";

/// @notice What the gateway needs from the hub: take a hub message that arrived from a spoke.
interface ISpokeHub {
    /// @dev Called once per CCIP execution. A message can be executed again (a manual execution, a replay): the
    ///      hub makes each one apply at most once, by the id it carries. A revert leaves the message executable.
    function onSpokeMessage(uint64 chainSelector, bytes32 messageId, bytes calldata data) external;
}

/// @title HomeGatewayV3
/// @notice HomeGateway v2 (collateral locked on another chain, receipts at home, releases queued and flushed) with:
///         - 32-byte peers, tokens and recipients, so the other chain can be Solana as well as an EVM chain;
///         - per-chain send settings: gas for an EVM chain; compute units, the receiver program's accounts and
///           out-of-order execution for a Solana chain (CCIP SVMExtraArgsV1);
///         - a release address per chain. An account's releases to an EVM chain go to its own address unless it
///           set another; a Solana chain has no such default, so a release to an account with no address there
///           is PARKED (one slot, never in the queue) until the account sets one and `unpark` queues it;
///         - a pass-through for the hub (docs/HUB-AND-SPOKES.md): message kinds >= 16 from a spoke go to the hub,
///           and the hub sends its own messages to a spoke through `hubSend`. One CCIP peer per chain.
/// @dev Trust, as v2: a message is accepted only through the CCIP router and only from the sender configured for
///      its source chain. A queue entry is accepted only from a receipt this gateway created. Each lock id is
///      credited once and each release sent once; the vault checks the release id again. Pause stops outbound
///      messages, never inbound locks nor queueing. The owner configures peers and the hub and may withdraw the
///      fee pool; nothing here can move a receipt or a locked asset on anyone's behalf.
///      A Solana program sends as an address it derives, not as its program id, so a remote has a `sender`
///      (accepted inbound) and a `receiver` (addressed outbound); on an EVM chain both are the vault.
contract HomeGatewayV3 is CCIPReceiver, CreReceiver, ReentrancyGuard, Pausable, IReleaseQueue {
    struct Remote {
        bytes32 receiver; // where messages are sent: the vault (EVM, left-padded) or the program id (Solana). 0 = none
        bytes32 sender; // who messages are accepted from: the vault (EVM) or the program's CCIP sender (Solana)
        uint32 limit; // execution budget on that chain: gas (EVM) or compute units (Solana)
        bool svm; // a Solana chain
    }

    /// @notice What `ccip_receive` of a Solana remote reads and writes besides the CCIP accounts.
    struct SvmAccounts {
        uint64 writableBitmap; // bit i: accounts[i] is writable
        bytes32[] accounts;
    }

    struct ReceiptInfo {
        uint64 chainSelector;
        bytes32 remoteToken;
    }

    /// @notice A queued RELEASE. Two storage slots, so queueing stays cheap inside the engine's push gas cap.
    struct Release {
        address receipt;
        bool sent;
        uint88 amount; // base units of the locked token (3e26: 309 million tokens of 18 decimals per release)
        bytes32 to; // recipient on the asset chain
    }

    uint256 public constant VERSION = 3;
    /// @notice CRE report kind: flush up to `maxItems` queued releases from the fee pool.
    uint8 public constant REPORT_FLUSH = 1;
    /// @notice Most releases one flush sends (each is one CCIP message).
    uint256 public constant MAX_FLUSH = 25;
    /// @notice CCIP's cap on the compute units of a message to Solana.
    uint32 public constant MAX_COMPUTE_UNITS = 400_000;
    /// @notice Most accounts a Solana remote may list (each is 32 bytes of CCIP's 1280-byte message limit).
    uint256 public constant MAX_SVM_ACCOUNTS = 16;

    /// @notice The engine the receipts may move into and out of.
    address public immutable engine;
    /// @notice The hub that takes and sends hub messages (0 = none: hub messages revert and stay executable).
    address public hub;
    /// @notice The allow-listed peer per remote chain selector.
    mapping(uint64 chainSelector => Remote) public remotes;
    mapping(uint64 chainSelector => SvmAccounts) internal _svmAccounts;
    /// @notice The receipt for a locked token on a remote chain.
    mapping(uint64 chainSelector => mapping(bytes32 remoteToken => address receipt)) public receiptOf;
    /// @notice What a receipt stands for.
    mapping(address receipt => ReceiptInfo) public receiptInfo;
    /// @notice Lock ids already credited.
    mapping(bytes32 lockId => bool) public credited;
    /// @notice Redemptions sent so far (also the nonce of the next redeem id).
    uint256 public redemptions;

    /// @notice Queued releases, 1-based: index `i` has the id `releaseId(i)`.
    mapping(uint256 index => Release) public releases;
    uint256 public releasesQueued;
    uint256 public releasesSent;
    /// @notice Where `flush` starts: every index below it is sent.
    uint256 public releaseHead = 1;
    /// @notice The unsent release a new one for the same (receipt, recipient) adds to (0 = none).
    mapping(address receipt => mapping(bytes32 to => uint256 index)) public openRelease;
    /// @notice Where an account's releases are paid on a chain (0 = its own address on an EVM chain; none on Solana).
    mapping(address account => mapping(uint64 chainSelector => bytes32 dest)) public releaseAddress;
    /// @notice Receipts burned out of the engine to an account with no address on the receipt's (Solana) chain.
    mapping(address receipt => mapping(address account => uint256 amount)) public parked;

    event RemoteSet(uint64 indexed chainSelector, bytes32 receiver, bytes32 sender, uint32 limit, bool svm, uint256 accounts);
    event HubSet(address hub);
    event ReceiptRegistered(uint64 indexed chainSelector, bytes32 indexed remoteToken, address receipt);
    event LockCredited(
        bytes32 indexed lockId, uint64 indexed chainSelector, address indexed account, address receipt, uint256 amount, bytes32 messageId
    );
    event DuplicateLock(bytes32 indexed lockId, bytes32 messageId);
    event RedeemSent(
        bytes32 indexed redeemId, uint64 indexed chainSelector, address indexed from, bytes32 to, address receipt, uint256 amount, bytes32 messageId, uint256 fee
    );
    event ReleaseQueued(
        uint256 indexed index, bytes32 indexed releaseId, address indexed account, address receipt, bytes32 to, uint256 added, uint256 amount
    );
    /// @notice Receipts left the engine to `account`, which has no address on the receipt's chain yet.
    event ReleaseParked(address indexed receipt, address indexed account, uint256 added, uint256 amount);
    event ReleaseSent(
        uint256 indexed index, bytes32 indexed releaseId, bytes32 indexed to, address receipt, uint256 amount, bytes32 messageId, uint256 fee, bool fromPool
    );
    event FlushStalled(uint256 indexed index, uint256 fee, uint256 pool);
    event FeesFunded(address indexed from, uint256 amount);
    event FeesWithdrawn(address indexed to, uint256 amount);
    event ReleaseAddressSet(address indexed account, uint64 indexed chainSelector, bytes32 dest);
    event HubMessageReceived(uint64 indexed chainSelector, uint8 kind, bytes32 messageId);
    event HubMessageSent(uint64 indexed chainSelector, uint8 kind, bytes32 messageId, uint256 fee);

    error UnknownSender(uint64 chainSelector, bytes32 sender);
    error UnknownRemote(uint64 chainSelector);
    error UnknownReceipt();
    error UnknownToken(uint64 chainSelector, bytes32 remoteToken);
    error AlreadyRegistered();
    error WrongKind();
    error BadInputs();
    error BadAddress();
    error FeeTooLow(uint256 fee);
    error RefundFailed();
    error NotQueued(uint256 index);
    error AmountTooLarge();
    error NothingParked();
    error NoReleaseAddress();
    error NoHub();
    error OnlyHub();

    constructor(address router, address owner_, address engine_, address forwarder)
        CCIPReceiver(router)
        CreReceiver(owner_, forwarder)
    {
        if (engine_ == address(0)) revert BadInputs();
        engine = engine_;
    }

    // ---------------------------------------------------------------------------------------------------------
    // Configuration (owner)
    // ---------------------------------------------------------------------------------------------------------

    /// @notice Allow the vault on an EVM chain (vault = 0 removes the chain's remote).
    function setRemote(uint64 chainSelector, address vault, uint32 gasLimit) external onlyOwner {
        if (chainSelector == 0 || (vault != address(0) && gasLimit < 50_000)) revert BadInputs();
        bytes32 v = M.toBytes32(vault);
        remotes[chainSelector] = Remote(v, v, gasLimit, false);
        delete _svmAccounts[chainSelector];
        emit RemoteSet(chainSelector, v, v, gasLimit, false, 0);
    }

    /// @notice Allow the program on a Solana chain: `program` receives (its `ccip_receive`), `sender` is the address
    ///         its messages arrive from, `accounts` are what `ccip_receive` needs (bit i of `writableBitmap`:
    ///         accounts[i] is writable), `computeUnits` its budget.
    function setRemoteSvm(
        uint64 chainSelector,
        bytes32 program,
        bytes32 sender,
        uint32 computeUnits,
        bytes32[] calldata accounts,
        uint64 writableBitmap
    ) external onlyOwner {
        if (
            chainSelector == 0 || program == bytes32(0) || sender == bytes32(0) || computeUnits == 0
                || computeUnits > MAX_COMPUTE_UNITS || accounts.length > MAX_SVM_ACCOUNTS
                || writableBitmap >> accounts.length != 0
        ) revert BadInputs();
        remotes[chainSelector] = Remote(program, sender, computeUnits, true);
        _svmAccounts[chainSelector] = SvmAccounts(writableBitmap, accounts);
        emit RemoteSet(chainSelector, program, sender, computeUnits, true, accounts.length);
    }

    /// @notice The accounts configured for a Solana remote.
    function svmAccounts(uint64 chainSelector) external view returns (bytes32[] memory accounts, uint64 writableBitmap) {
        SvmAccounts storage a = _svmAccounts[chainSelector];
        return (a.accounts, a.writableBitmap);
    }

    /// @notice Set (or, with 0, remove) the hub.
    function setHub(address hub_) external onlyOwner {
        hub = hub_;
        emit HubSet(hub_);
    }

    /// @notice Create the receipt for `remoteToken` locked on `chainSelector` (same decimals as that token).
    function registerReceipt(uint64 chainSelector, bytes32 remoteToken, uint8 decimals_, string calldata name_, string calldata symbol_)
        external
        onlyOwner
        returns (address receipt)
    {
        if (chainSelector == 0 || remoteToken == bytes32(0) || decimals_ > 18) revert BadInputs();
        if (receiptOf[chainSelector][remoteToken] != address(0)) revert AlreadyRegistered();
        receipt = address(new RemoteReceiptV3(name_, symbol_, decimals_, engine, chainSelector, remoteToken));
        receiptOf[chainSelector][remoteToken] = receipt;
        receiptInfo[receipt] = ReceiptInfo(chainSelector, remoteToken);
        emit ReceiptRegistered(chainSelector, remoteToken, receipt);
    }

    function pause() external onlyOwner {
        _pause();
    }

    function unpause() external onlyOwner {
        _unpause();
    }

    function withdrawFees(address payable to, uint256 amount) external onlyOwner {
        if (to == address(0)) revert BadInputs();
        (bool ok,) = to.call{value: amount}("");
        if (!ok) revert RefundFailed();
        emit FeesWithdrawn(to, amount);
    }

    // ---------------------------------------------------------------------------------------------------------
    // Inbound: LOCKED, and hub messages
    // ---------------------------------------------------------------------------------------------------------

    function _ccipReceive(Client.Any2EVMMessage memory message) internal override nonReentrant {
        uint64 source = message.sourceChainSelector;
        Remote memory r = remotes[source];
        // An EVM sender arrives abi-encoded (32 bytes), a Solana sender as its 32-byte key.
        bytes32 sender = message.sender.length == 32 ? bytes32(message.sender) : bytes32(0);
        if (r.sender == bytes32(0) || sender != r.sender) revert UnknownSender(source, sender);
        uint8 kind = M.kindOf(message.data);
        if (kind >= M.HUB_KINDS) {
            // Reverting leaves the message executable: set the hub, then execute it manually.
            if (hub == address(0)) revert NoHub();
            emit HubMessageReceived(source, kind, message.messageId);
            ISpokeHub(hub).onSpokeMessage(source, message.messageId, message.data);
            return;
        }
        if (kind != M.LOCKED) revert WrongKind();
        (, bytes32 lockId, bytes32 account, bytes32 remoteToken, uint256 amount) = M.decode(message.data);
        if (!M.isEvmAddress(account)) revert BadAddress();
        if (credited[lockId]) {
            emit DuplicateLock(lockId, message.messageId);
            return; // succeed without effect, so a replay is marked done rather than retried
        }
        address receipt = receiptOf[source][remoteToken];
        // Reverting leaves the message executable: register the receipt, then execute it manually.
        if (receipt == address(0)) revert UnknownToken(source, remoteToken);
        credited[lockId] = true;
        address to = address(uint160(uint256(account)));
        RemoteReceiptV3(receipt).mint(to, amount);
        emit LockCredited(lockId, source, to, receipt, amount, message.messageId);
    }

    // ---------------------------------------------------------------------------------------------------------
    // Outbound: hub messages
    // ---------------------------------------------------------------------------------------------------------

    /// @notice The CCIP fee (native) of a hub message to `chainSelector`.
    function quoteHubSend(uint64 chainSelector, bytes calldata data) external view returns (uint256) {
        return IRouterClient(getRouter()).getFee(chainSelector, _message(chainSelector, data));
    }

    /// @notice The hub only: send a hub message (kind >= 16) to the spoke on `chainSelector`. The fee is paid from
    ///         `msg.value`; the excess goes back to the hub.
    function hubSend(uint64 chainSelector, bytes calldata data) external payable nonReentrant whenNotPaused returns (bytes32 messageId) {
        if (msg.sender != hub) revert OnlyHub();
        uint8 kind = M.kindOf(data);
        if (kind < M.HUB_KINDS) revert WrongKind();
        Client.EVM2AnyMessage memory m = _message(chainSelector, data);
        IRouterClient router = IRouterClient(getRouter());
        uint256 fee = router.getFee(chainSelector, m);
        if (msg.value < fee) revert FeeTooLow(fee);
        messageId = router.ccipSend{value: fee}(chainSelector, m);
        emit HubMessageSent(chainSelector, kind, messageId, fee);
        _refund(msg.value - fee);
    }

    // ---------------------------------------------------------------------------------------------------------
    // Outbound: RELEASE of wallet receipts (direct redeem)
    // ---------------------------------------------------------------------------------------------------------

    /// @notice The CCIP fee (native) for redeeming `amount` of `receipt` to `to` on its chain.
    function quoteRedeem(address receipt, uint256 amount, bytes32 to) public view returns (uint256) {
        (uint64 chainSelector, Client.EVM2AnyMessage memory m) = _releaseMessage(receipt, bytes32(0), amount, to);
        return IRouterClient(getRouter()).getFee(chainSelector, m);
    }

    /// @notice Burn `amount` of your receipts and have the vault pay the locked asset to `to` on its chain (an EVM
    ///         address left-padded, or a Solana public key). Pay the CCIP fee in `msg.value`; the excess is refunded.
    function redeem(address receipt, uint256 amount, bytes32 to) external payable nonReentrant whenNotPaused returns (bytes32 messageId) {
        if (amount == 0) revert BadInputs();
        bytes32 redeemId = keccak256(abi.encode(block.chainid, address(this), ++redemptions));
        (uint64 chainSelector, Client.EVM2AnyMessage memory m) = _releaseMessage(receipt, redeemId, amount, to);
        _checkDest(chainSelector, to);
        IRouterClient router = IRouterClient(getRouter());
        uint256 fee = router.getFee(chainSelector, m);
        if (msg.value < fee) revert FeeTooLow(fee);
        RemoteReceiptV3(receipt).burnFrom(msg.sender, amount);
        messageId = router.ccipSend{value: fee}(chainSelector, m);
        emit RedeemSent(redeemId, chainSelector, msg.sender, to, receipt, amount, messageId, fee);
        _refund(msg.value - fee);
    }

    // ---------------------------------------------------------------------------------------------------------
    // Outbound: the auto-release queue
    // ---------------------------------------------------------------------------------------------------------

    /// @notice The vault-side id of queued release `index`.
    function releaseId(uint256 index) public view returns (bytes32) {
        return keccak256(abi.encode(block.chainid, address(this), "release", index));
    }

    /// @notice Pay your releases on `chainSelector` to `dest` (0: your own address again on an EVM chain, none on
    ///         Solana). Applies to releases queued from now on; call `unpark` for what was parked before.
    function setReleaseAddress(uint64 chainSelector, bytes32 dest) external {
        if (dest != bytes32(0)) _checkDest(chainSelector, dest);
        releaseAddress[msg.sender][chainSelector] = dest;
        emit ReleaseAddressSet(msg.sender, chainSelector, dest);
    }

    /// @inheritdoc IReleaseQueue
    /// @dev Called by a receipt in the transaction that burned `amount` leaving the engine to `account`. Cheap and
    ///      revert-free for a registered receipt (it runs inside the engine's capped push transfer): no external
    ///      call; two fresh storage slots, or one updated slot when it joins an open release or is parked.
    function queueRelease(address account, uint256 amount) external {
        uint64 chainSelector = receiptInfo[msg.sender].chainSelector;
        if (chainSelector == 0) revert UnknownReceipt();
        bytes32 dest = releaseAddress[account][chainSelector];
        if (dest == bytes32(0)) {
            if (remotes[chainSelector].svm) {
                uint256 p = parked[msg.sender][account] + amount;
                parked[msg.sender][account] = p;
                emit ReleaseParked(msg.sender, account, amount, p);
                return;
            }
            dest = M.toBytes32(account);
        }
        _enqueue(msg.sender, account, dest, amount);
    }

    /// @notice Anyone: queue what is parked for `account` on `receipt`, now that the account has set its address
    ///         on the receipt's chain.
    function unpark(address receipt, address account) external {
        uint256 amount = parked[receipt][account];
        if (amount == 0) revert NothingParked();
        bytes32 dest = releaseAddress[account][receiptInfo[receipt].chainSelector];
        if (dest == bytes32(0)) revert NoReleaseAddress();
        delete parked[receipt][account];
        // More than one release can carry: queue it in pieces.
        while (amount > type(uint88).max) {
            _enqueue(receipt, account, dest, type(uint88).max);
            amount -= type(uint88).max;
        }
        _enqueue(receipt, account, dest, amount);
    }

    function _enqueue(address receipt, address account, bytes32 dest, uint256 amount) internal {
        uint256 index = openRelease[receipt][dest];
        uint256 total;
        if (index != 0) {
            Release storage q = releases[index];
            total = uint256(q.amount) + amount;
            if (total > type(uint88).max) index = 0; // too large to join: a release of its own
            else q.amount = uint88(total);
        }
        if (index == 0) {
            if (amount > type(uint88).max) revert AmountTooLarge();
            index = ++releasesQueued;
            releases[index] = Release(receipt, false, uint88(amount), dest);
            openRelease[receipt][dest] = index;
            total = amount;
        }
        emit ReleaseQueued(index, releaseId(index), account, receipt, dest, amount, total);
    }

    /// @notice Releases waiting, the queue's window, the fee pool and the fee of the next release to send.
    function releaseQueue() external view returns (uint256 pending, uint256 head, uint256 queued, uint256 pool, uint256 nextFee) {
        pending = releasesQueued - releasesSent;
        queued = releasesQueued;
        pool = address(this).balance;
        head = releaseHead;
        while (head <= queued && releases[head].sent) head++;
        if (head <= queued) {
            Release memory q = releases[head];
            if (remotes[receiptInfo[q.receipt].chainSelector].receiver != bytes32(0)) nextFee = quoteRedeem(q.receipt, q.amount, q.to);
        }
    }

    function fundFees() external payable {
        emit FeesFunded(msg.sender, msg.value);
    }

    receive() external payable {
        emit FeesFunded(msg.sender, msg.value);
    }

    /// @notice Anyone: send up to `maxItems` queued releases, oldest first, paying the CCIP fees from the pool.
    function flush(uint256 maxItems) external nonReentrant whenNotPaused returns (uint256 sent) {
        return _flush(maxItems);
    }

    /// @notice Anyone: send queued release `index` now, paying its CCIP fee in `msg.value` (excess refunded).
    function sendQueued(uint256 index) external payable nonReentrant whenNotPaused returns (bytes32 messageId) {
        Release storage q = releases[index];
        if (q.receipt == address(0) || q.sent) revert NotQueued(index);
        (uint64 chainSelector, Client.EVM2AnyMessage memory m) = _releaseMessage(q.receipt, releaseId(index), q.amount, q.to);
        uint256 fee = IRouterClient(getRouter()).getFee(chainSelector, m);
        if (msg.value < fee) revert FeeTooLow(fee);
        messageId = _send(index, q, chainSelector, m, fee, false);
        _refund(msg.value - fee);
    }

    function _flush(uint256 maxItems) internal returns (uint256 sent) {
        if (maxItems > MAX_FLUSH) maxItems = MAX_FLUSH;
        uint256 i = releaseHead;
        uint256 last = releasesQueued;
        IRouterClient router = IRouterClient(getRouter());
        while (i <= last) {
            Release storage q = releases[i];
            if (q.sent) {
                i++; // sent out of order with sendQueued
                continue;
            }
            if (sent == maxItems) break;
            uint64 chainSelector = receiptInfo[q.receipt].chainSelector;
            if (remotes[chainSelector].receiver == bytes32(0)) {
                emit FlushStalled(i, 0, address(this).balance);
                break;
            }
            (, Client.EVM2AnyMessage memory m) = _releaseMessage(q.receipt, releaseId(i), q.amount, q.to);
            uint256 fee = router.getFee(chainSelector, m);
            if (fee > address(this).balance) {
                emit FlushStalled(i, fee, address(this).balance);
                break;
            }
            _send(i, q, chainSelector, m, fee, true);
            sent++;
            i++;
        }
        releaseHead = i;
    }

    function _send(uint256 index, Release storage q, uint64 chainSelector, Client.EVM2AnyMessage memory m, uint256 fee, bool fromPool)
        internal
        returns (bytes32 messageId)
    {
        q.sent = true;
        releasesSent++;
        if (openRelease[q.receipt][q.to] == index) delete openRelease[q.receipt][q.to];
        messageId = IRouterClient(getRouter()).ccipSend{value: fee}(chainSelector, m);
        emit ReleaseSent(index, releaseId(index), q.to, q.receipt, q.amount, messageId, fee, fromPool);
    }

    // ---------------------------------------------------------------------------------------------------------
    // Chainlink CRE: flush on a DON-signed report
    // ---------------------------------------------------------------------------------------------------------

    /// @dev report = abi.encode(uint8 kind, uint256 maxItems), kind = REPORT_FLUSH. Never reverts on an empty
    ///      queue, an empty pool or a pause.
    function _processReport(bytes calldata report) internal override nonReentrant {
        (uint8 kind, uint256 maxItems) = abi.decode(report, (uint8, uint256));
        if (kind != REPORT_FLUSH) revert WrongKind();
        if (paused()) return;
        _flush(maxItems);
    }

    function supportsInterface(bytes4 interfaceId) public pure override(CCIPReceiver, CreReceiver) returns (bool) {
        return CCIPReceiver.supportsInterface(interfaceId) || interfaceId == type(IReceiver).interfaceId;
    }

    // ---------------------------------------------------------------------------------------------------------
    // Internal
    // ---------------------------------------------------------------------------------------------------------

    function _refund(uint256 amount) internal {
        if (amount == 0) return;
        (bool ok,) = msg.sender.call{value: amount}("");
        if (!ok) revert RefundFailed();
    }

    /// @dev A recipient must fit its chain: a 20-byte address on an EVM chain, any non-zero key on Solana.
    function _checkDest(uint64 chainSelector, bytes32 dest) internal view {
        Remote memory r = remotes[chainSelector];
        if (r.receiver == bytes32(0)) revert UnknownRemote(chainSelector);
        if (dest == bytes32(0) || (!r.svm && !M.isEvmAddress(dest))) revert BadAddress();
    }

    function _releaseMessage(address receipt, bytes32 id, uint256 amount, bytes32 to)
        internal
        view
        returns (uint64 chainSelector, Client.EVM2AnyMessage memory m)
    {
        ReceiptInfo memory info = receiptInfo[receipt];
        if (info.chainSelector == 0) revert UnknownReceipt();
        chainSelector = info.chainSelector;
        m = _message(chainSelector, M.encode(M.RELEASE, id, to, info.remoteToken, amount));
    }

    /// @dev A data-only CCIP message to the chain's remote, paid in the native gas token, out of order (every
    ///      message is independent, and CCIP requires it for Solana).
    function _message(uint64 chainSelector, bytes memory data) internal view returns (Client.EVM2AnyMessage memory) {
        Remote memory r = remotes[chainSelector];
        if (r.receiver == bytes32(0)) revert UnknownRemote(chainSelector);
        bytes memory extraArgs;
        if (r.svm) {
            SvmAccounts storage a = _svmAccounts[chainSelector];
            extraArgs = Client._svmArgsToBytes(
                Client.SVMExtraArgsV1({
                    computeUnits: r.limit,
                    accountIsWritableBitmap: a.writableBitmap,
                    allowOutOfOrderExecution: true,
                    tokenReceiver: bytes32(0), // no token in the message
                    accounts: a.accounts
                })
            );
        } else {
            extraArgs = Client._argsToBytes(Client.GenericExtraArgsV2({gasLimit: r.limit, allowOutOfOrderExecution: true}));
        }
        return Client.EVM2AnyMessage({
            receiver: abi.encode(r.receiver),
            data: data,
            tokenAmounts: new Client.EVMTokenAmount[](0),
            feeToken: address(0),
            extraArgs: extraArgs
        });
    }
}
