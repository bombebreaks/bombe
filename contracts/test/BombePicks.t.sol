// SPDX-License-Identifier: AGPL-3.0-only
pragma solidity 0.8.30;

import {BombePicks} from "../src/BombePicks.sol";
import {MockToken} from "./MockToken.sol";
import {Vm, VM_ADDRESS} from "./Vm.sol";

/// Says it moved the tokens, moves nothing.
contract FalseToken is MockToken {
    function transferFrom(address, address, uint256) public pure override returns (bool) {
        return false;
    }
}

contract RevertToken is MockToken {
    function transferFrom(address, address, uint256) public pure override returns (bool) {
        revert("no");
    }
}

/// Returns true but moves nothing.
contract LiarToken is MockToken {
    function transferFrom(address, address, uint256) public pure override returns (bool) {
        return true;
    }
}

/// Delivers 1% less than `amount` to the dead address.
contract ShortToken is MockToken {
    function transferFrom(address from, address to, uint256 amount) public override returns (bool) {
        super.transferFrom(from, to, amount);
        uint256 cut = amount / 100;
        balanceOf[to] -= cut;
        balanceOf[address(1)] += cut;
        return true;
    }
}

/// USDT-style: returns nothing at all, which is still a success.
contract SilentToken {
    mapping(address => uint256) public balanceOf;

    function mint(address to, uint256 amount) external {
        balanceOf[to] += amount;
    }

    function transferFrom(address from, address to, uint256 amount) external {
        balanceOf[from] -= amount;
        balanceOf[to] += amount;
    }
}

contract BombePicksTest {
    Vm constant vm = Vm(VM_ADDRESS);
    address constant OWNER = address(0xA11CE);
    address constant DEAD = 0x000000000000000000000000000000000000dEaD;
    MockToken t;
    BombePicks p;

    event Picked(address indexed burner, uint32 indexed option, uint256 amount, bytes32 ref, uint32 indexed day);
    event OptionAdded(uint32 indexed option, bool takesRef);
    event OptionRetired(uint32 indexed option);

    function setUp() public {
        t = new MockToken();
        p = new BombePicks(address(t), OWNER, ids(1, 2, 3));
    }

    function ids(uint32 a, uint32 b, uint32 c) internal pure returns (uint32[] memory r) {
        r = new uint32[](3);
        (r[0], r[1], r[2]) = (a, b, c);
    }

    function check(bool ok, string memory what) internal pure {
        require(ok, what);
    }

    function fund(address who, uint256 amount) internal {
        t.mint(who, amount);
        vm.prank(who);
        t.approve(address(p), type(uint256).max);
    }

    function testPickBurnsAndEmitsExactly() public {
        address alice = address(0xA1);
        fund(alice, 100e18);
        vm.warp(1_800_000_000); // day 20833
        vm.expectEmit(true, true, true, true, address(p));
        emit Picked(alice, 2, 40e18, bytes32(0), 20833);
        vm.prank(alice);
        p.pick(2, 40e18, bytes32(0));
        check(t.balanceOf(DEAD) == 40e18 && t.balanceOf(alice) == 60e18, "moved to dead");
        check(t.balanceOf(address(p)) == 0, "nothing held");
    }

    function testDayIsUtcDay() public {
        address a = address(0xA1);
        fund(a, 10);
        vm.warp(20833 * 86400 + 86399);
        vm.expectEmit(true, true, true, true, address(p));
        emit Picked(a, 1, 1, bytes32(0), 20833);
        vm.prank(a);
        p.pick(1, 1, bytes32(0));
        vm.warp(20834 * 86400);
        vm.expectEmit(true, true, true, true, address(p));
        emit Picked(a, 1, 1, bytes32(0), 20834);
        vm.prank(a);
        p.pick(1, 1, bytes32(0));
    }

    function testFuzzNoTokensRetained(address burner, uint256 amount, uint256 extra, uint8 option) public {
        vm.assume(burner != DEAD && burner != address(p) && burner != address(0));
        vm.assume(amount > 0 && amount < type(uint128).max && extra < type(uint128).max);
        uint32 opt = uint32(option % 3) + 1;
        fund(burner, amount + extra);
        vm.expectEmit(true, true, true, true, address(p));
        emit Picked(burner, opt, amount, bytes32(0), uint32(block.timestamp / 1 days));
        vm.prank(burner);
        p.pick(opt, amount, bytes32(0));
        check(t.balanceOf(address(p)) == 0, "picks holds nothing");
        check(t.balanceOf(DEAD) == amount, "dead got exactly amount");
        check(t.balanceOf(burner) == extra, "burner lost exactly amount");
    }

    function testFuzzRetiredAndUnknownRefused(uint32 raw, bool small) public {
        // Half the runs land on the menu's own ids 1..3, so the retire path is fuzzed too.
        uint32 option = small ? raw % 5 : raw;
        address a = address(0xA1);
        fund(a, 10);
        if (option < 1 || option > 3) {
            vm.prank(a);
            vm.expectRevert(abi.encodeWithSelector(BombePicks.OptionNotOpen.selector, option));
            p.pick(option, 1, bytes32(0));
            return;
        }
        vm.expectEmit(true, false, false, true, address(p));
        emit OptionRetired(option);
        vm.prank(OWNER);
        p.retireOption(option);
        vm.prank(a);
        vm.expectRevert(abi.encodeWithSelector(BombePicks.OptionNotOpen.selector, option));
        p.pick(option, 1, bytes32(0));
        // Retired is final: the id can be neither reopened nor retired twice.
        vm.startPrank(OWNER);
        vm.expectRevert(abi.encodeWithSelector(BombePicks.OptionExists.selector, option));
        p.addOption(option, false);
        vm.expectRevert(abi.encodeWithSelector(BombePicks.OptionNotOpen.selector, option));
        p.retireOption(option);
        vm.stopPrank();
        check(t.balanceOf(DEAD) == 0, "nothing burned");
    }

    function testFuzzOnlyOwnerEditsMenu(address caller, uint32 option) public {
        vm.assume(caller != OWNER);
        vm.startPrank(caller);
        vm.expectRevert(abi.encodeWithSelector(BombePicks.NotOwner.selector));
        p.addOption(option, false);
        vm.expectRevert(abi.encodeWithSelector(BombePicks.NotOwner.selector));
        p.retireOption(1);
        vm.stopPrank();
    }

    function testAddOptionAndIdNeverReused() public {
        vm.expectEmit(true, false, false, true, address(p));
        emit OptionAdded(7, false);
        vm.prank(OWNER);
        p.addOption(7, false);
        vm.prank(OWNER);
        vm.expectRevert(abi.encodeWithSelector(BombePicks.OptionExists.selector, uint32(7)));
        p.addOption(7, true);
        vm.expectRevert(abi.encodeWithSelector(BombePicks.OptionExists.selector, uint32(1)));
        new BombePicks(address(t), OWNER, ids(1, 2, 1));
    }

    function testRefRules() public {
        address a = address(0xA1);
        fund(a, 10);
        vm.prank(OWNER);
        p.addOption(9, true);
        vm.startPrank(a);
        vm.expectRevert(abi.encodeWithSelector(BombePicks.BadRef.selector));
        p.pick(1, 1, bytes32(uint256(5)));
        vm.expectRevert(abi.encodeWithSelector(BombePicks.BadRef.selector));
        p.pick(9, 1, bytes32(0));
        vm.expectEmit(true, true, true, true, address(p));
        emit Picked(a, 9, 1, keccak256("commitment"), uint32(block.timestamp / 1 days));
        p.pick(9, 1, keccak256("commitment"));
        vm.expectRevert(abi.encodeWithSelector(BombePicks.ZeroAmount.selector));
        p.pick(1, 0, bytes32(0));
        vm.stopPrank();
    }

    function testBadTokensRefused() public {
        address a = address(0xA1);
        MockToken[4] memory bad = [MockToken(new FalseToken()), new RevertToken(), new LiarToken(), new ShortToken()];
        for (uint256 i = 0; i < bad.length; i++) {
            BombePicks q = new BombePicks(address(bad[i]), OWNER, ids(1, 2, 3));
            bad[i].mint(a, 1000);
            vm.prank(a);
            bad[i].approve(address(q), type(uint256).max);
            vm.prank(a);
            vm.expectRevert(abi.encodeWithSelector(BombePicks.BurnFailed.selector));
            q.pick(1, 1000, bytes32(0));
            check(bad[i].balanceOf(address(q)) == 0, "nothing held");
        }
    }

    function testTokenWithoutReturnValueWorks() public {
        SilentToken s = new SilentToken();
        BombePicks q = new BombePicks(address(s), OWNER, ids(1, 2, 3));
        s.mint(address(0xA1), 5);
        vm.prank(address(0xA1));
        q.pick(3, 5, bytes32(0));
        check(s.balanceOf(DEAD) == 5 && s.balanceOf(address(q)) == 0, "silent token burned");
    }

    function testInsufficientAllowanceReverts() public {
        address a = address(0xA1);
        t.mint(a, 10);
        vm.prank(a);
        vm.expectRevert(abi.encodeWithSelector(BombePicks.BurnFailed.selector));
        p.pick(1, 10, bytes32(0));
    }

    function testConstructorRejectsBadArgs() public {
        uint32[] memory none = new uint32[](0);
        vm.expectRevert(abi.encodeWithSelector(BombePicks.ZeroAddress.selector));
        new BombePicks(address(0), OWNER, none);
        vm.expectRevert(abi.encodeWithSelector(BombePicks.ZeroAddress.selector));
        new BombePicks(address(t), address(0), none);
        vm.expectRevert(abi.encodeWithSelector(BombePicks.NotAContract.selector));
        new BombePicks(address(0xBEEF), OWNER, none);
    }
}
