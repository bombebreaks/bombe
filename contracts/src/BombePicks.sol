// SPDX-License-Identifier: AGPL-3.0-only
pragma solidity 0.8.30;

/// @title BombePicks
/// @notice Holders burn $BOMBE to pick what the agent works on next, from a fixed menu. The burn
/// goes straight from the burner to the dead address; this contract never holds a token. The
/// agent reads the Picked events: the option with the most $BOMBE burned during UTC day D sets
/// day D+1. A burn never buys GPU time.
/// @dev No funds, no upgrades, no admin over burns. The owner only adds and retires menu ids, and
/// an id is never reused, so an old event always means what it meant when it was emitted.
contract BombePicks {
    address public constant DEAD = 0x000000000000000000000000000000000000dEaD;

    /// @notice The $BOMBE token, fixed at deploy.
    address public immutable token;
    /// @notice Adds and retires menu ids; it cannot move anyone's tokens.
    address public immutable owner;

    enum Status {
        None,
        Open,
        Retired
    }

    struct Option {
        Status status;
        // A ladder option (not open yet) carries a key's commitment in `ref`; a menu pick does not.
        bool takesRef;
    }

    mapping(uint32 => Option) public options;

    event Picked(address indexed burner, uint32 indexed option, uint256 amount, bytes32 ref, uint32 indexed day);
    event OptionAdded(uint32 indexed option, bool takesRef);
    event OptionRetired(uint32 indexed option);

    error NotOwner();
    error ZeroAddress();
    error NotAContract();
    error OptionExists(uint32 option);
    error OptionNotOpen(uint32 option);
    error ZeroAmount();
    error BadRef();
    error BurnFailed();

    constructor(address token_, address owner_, uint32[] memory initial) {
        if (token_ == address(0) || owner_ == address(0)) revert ZeroAddress();
        // A typo'd token address with no code would make every transferFrom "succeed".
        if (token_.code.length == 0) revert NotAContract();
        token = token_;
        owner = owner_;
        for (uint256 i = 0; i < initial.length; i++) {
            _add(initial[i], false);
        }
    }

    function addOption(uint32 option, bool takesRef) external {
        if (msg.sender != owner) revert NotOwner();
        _add(option, takesRef);
    }

    function retireOption(uint32 option) external {
        if (msg.sender != owner) revert NotOwner();
        if (options[option].status != Status.Open) revert OptionNotOpen(option);
        options[option].status = Status.Retired;
        emit OptionRetired(option);
    }

    /// @notice Burns `amount` of the caller's $BOMBE (approve this contract first) for `option`.
    /// `ref` is zero for a menu pick.
    function pick(uint32 option, uint256 amount, bytes32 ref) external {
        Option memory o = options[option];
        if (o.status != Status.Open) revert OptionNotOpen(option);
        if (amount == 0) revert ZeroAmount();
        if (o.takesRef == (ref == bytes32(0))) revert BadRef();

        // The event is the burner's credit, so it must equal what reached the dead address: a
        // token that returns false, reverts, or moves less than asked is refused.
        uint256 before = _balanceOf(DEAD);
        (bool ok, bytes memory ret) = token.call(abi.encodeWithSelector(0x23b872dd, msg.sender, DEAD, amount));
        if (!ok || (ret.length != 0 && (ret.length != 32 || abi.decode(ret, (uint256)) != 1))) revert BurnFailed();
        if (_balanceOf(DEAD) - before != amount) revert BurnFailed();

        emit Picked(msg.sender, option, amount, ref, uint32(block.timestamp / 1 days));
    }

    function _add(uint32 option, bool takesRef) internal {
        if (options[option].status != Status.None) revert OptionExists(option);
        options[option] = Option(Status.Open, takesRef);
        emit OptionAdded(option, takesRef);
    }

    function _balanceOf(address a) internal view returns (uint256) {
        (bool ok, bytes memory ret) = token.staticcall(abi.encodeWithSelector(0x70a08231, a));
        if (!ok || ret.length != 32) revert BurnFailed();
        return abi.decode(ret, (uint256));
    }
}
