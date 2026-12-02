// SPDX-License-Identifier: AGPL-3.0-only
pragma solidity 0.8.30;

/// @title BombeReceipts
/// @notice One receipt per UTC day: the SHA-256 of that day's published log plus its two headline
/// numbers. Anyone can hash the log file and compare it with the receipt. A day, once posted, can
/// never be rewritten, so a log cannot be quietly edited after the fact.
/// @dev Holds no funds (no payable function, no receive) and has no upgrade path: what is deployed
/// is what checks the record.
contract BombeReceipts {
    struct Day {
        bytes32 logHash;
        uint64 keysChecked;
        uint32 shares;
        uint64 postedAt;
    }

    /// @notice Hands the agent role over; it cannot post.
    address public immutable owner;
    /// @notice The only address that can post receipts.
    address public agent;
    /// @notice Proposed next agent; it takes over only by accepting, so a typo cannot lock posting.
    address public pendingAgent;

    mapping(uint32 => Day) private receipts;

    event Receipt(uint32 indexed day, bytes32 logHash, uint64 keysChecked, uint32 shares);
    event AgentProposed(address indexed proposed);
    event AgentChanged(address indexed previous, address indexed current);

    error NotAgent();
    error NotOwner();
    error NotPendingAgent();
    error ZeroAddress();
    error SameAddress();
    error EmptyHash();
    error AlreadyPosted(uint32 day);

    constructor(address owner_, address agent_) {
        if (owner_ == address(0) || agent_ == address(0)) revert ZeroAddress();
        // Separate keys: the hot agent key on a server must not be able to replace itself.
        if (owner_ == agent_) revert SameAddress();
        owner = owner_;
        agent = agent_;
        emit AgentChanged(address(0), agent_);
    }

    /// @notice Posts the receipt for `day` (days since 1970-01-01 UTC). Gaps are allowed: a day
    /// without a log simply has no receipt.
    function post(uint32 day, bytes32 logHash, uint64 keysChecked, uint32 shares) external {
        if (msg.sender != agent) revert NotAgent();
        // Zero marks an unposted day in storage, so it cannot be a real hash here.
        if (logHash == bytes32(0)) revert EmptyHash();
        if (receipts[day].logHash != bytes32(0)) revert AlreadyPosted(day);
        receipts[day] = Day(logHash, keysChecked, shares, uint64(block.timestamp));
        emit Receipt(day, logHash, keysChecked, shares);
    }

    /// @notice The receipt for `day`; logHash is zero when nothing was posted.
    function receipt(uint32 day)
        external
        view
        returns (bytes32 logHash, uint64 keysChecked, uint32 shares, uint64 postedAt)
    {
        Day storage d = receipts[day];
        return (d.logHash, d.keysChecked, d.shares, d.postedAt);
    }

    function proposeAgent(address next) external {
        if (msg.sender != owner) revert NotOwner();
        if (next == address(0)) revert ZeroAddress();
        if (next == owner) revert SameAddress();
        pendingAgent = next;
        emit AgentProposed(next);
    }

    function acceptAgent() external {
        if (msg.sender != pendingAgent) revert NotPendingAgent();
        emit AgentChanged(agent, msg.sender);
        agent = msg.sender;
        pendingAgent = address(0);
    }
}
