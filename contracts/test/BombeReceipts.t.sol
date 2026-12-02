// SPDX-License-Identifier: AGPL-3.0-only
pragma solidity 0.8.30;

import {BombeReceipts} from "../src/BombeReceipts.sol";
import {Vm, VM_ADDRESS} from "./Vm.sol";

contract BombeReceiptsTest {
    Vm constant vm = Vm(VM_ADDRESS);
    address constant OWNER = address(0xA11CE);
    address constant AGENT = address(0xB0B);
    BombeReceipts r;

    event Receipt(uint32 indexed day, bytes32 logHash, uint64 keysChecked, uint32 shares);

    function setUp() public {
        r = new BombeReceipts(OWNER, AGENT);
    }

    function check(bool ok, string memory what) internal pure {
        require(ok, what);
    }

    function testPostAndRead() public {
        vm.warp(1_800_000_000);
        vm.expectEmit(true, false, false, true);
        emit Receipt(20786, keccak256("log"), 1 << 40, 16);
        vm.prank(AGENT);
        r.post(20786, keccak256("log"), 1 << 40, 16);
        (bytes32 h, uint64 k, uint32 s, uint64 at) = r.receipt(20786);
        check(h == keccak256("log") && k == 1 << 40 && s == 16 && at == 1_800_000_000, "stored receipt");
        (h,,,) = r.receipt(20787);
        check(h == bytes32(0), "unposted day reads as zero");
    }

    function testConstructorRejectsBadRoles() public {
        vm.expectRevert(abi.encodeWithSelector(BombeReceipts.ZeroAddress.selector));
        new BombeReceipts(address(0), AGENT);
        vm.expectRevert(abi.encodeWithSelector(BombeReceipts.ZeroAddress.selector));
        new BombeReceipts(OWNER, address(0));
        vm.expectRevert(abi.encodeWithSelector(BombeReceipts.SameAddress.selector));
        new BombeReceipts(OWNER, OWNER);
    }

    function testEmptyHashRejected() public {
        vm.prank(AGENT);
        vm.expectRevert(abi.encodeWithSelector(BombeReceipts.EmptyHash.selector));
        r.post(1, bytes32(0), 0, 0);
    }

    function testFuzzOnlyAgentPosts(address caller, uint32 day, bytes32 h) public {
        vm.assume(caller != AGENT && h != bytes32(0));
        vm.prank(caller);
        vm.expectRevert(abi.encodeWithSelector(BombeReceipts.NotAgent.selector));
        r.post(day, h, 1, 1);
        (bytes32 got,,,) = r.receipt(day);
        check(got == bytes32(0), "nothing stored");
    }

    function testFuzzNoRewrite(uint32 day, bytes32 a, bytes32 b, uint64 k, uint32 s) public {
        vm.assume(a != bytes32(0) && b != bytes32(0));
        vm.startPrank(AGENT);
        r.post(day, a, k, s);
        vm.expectRevert(abi.encodeWithSelector(BombeReceipts.AlreadyPosted.selector, day));
        r.post(day, b, k, s);
        vm.stopPrank();
        (bytes32 got, uint64 gk, uint32 gs,) = r.receipt(day);
        check(got == a && gk == k && gs == s, "first receipt kept");
    }

    function testGapsAllowed() public {
        vm.startPrank(AGENT);
        r.post(10, keccak256("a"), 1, 1);
        r.post(12, keccak256("b"), 1, 1);
        r.post(11, keccak256("c"), 1, 1);
        vm.stopPrank();
    }

    function testFuzzHandover(address next, address stranger) public {
        vm.assume(next != address(0) && next != OWNER && next != AGENT);
        vm.assume(stranger != OWNER && stranger != next);

        // Only the owner proposes; the agent cannot hand itself over.
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(BombeReceipts.NotOwner.selector));
        r.proposeAgent(next);

        vm.prank(OWNER);
        r.proposeAgent(next);
        check(r.agent() == AGENT && r.pendingAgent() == next, "proposal alone changes nothing");

        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(BombeReceipts.NotPendingAgent.selector));
        r.acceptAgent();

        vm.prank(next);
        r.acceptAgent();
        check(r.agent() == next && r.pendingAgent() == address(0), "handed over");

        vm.prank(AGENT);
        vm.expectRevert(abi.encodeWithSelector(BombeReceipts.NotAgent.selector));
        r.post(1, keccak256("x"), 1, 1);
        vm.prank(next);
        r.post(1, keccak256("x"), 1, 1);
    }

    function testReproposalReplacesPending() public {
        address first = address(0xC0FFEE);
        address second = address(0xD00D);
        vm.prank(OWNER);
        r.proposeAgent(first);
        vm.prank(OWNER);
        r.proposeAgent(second);
        // The replaced proposal is dead: only the latest one can take over.
        vm.prank(first);
        vm.expectRevert(abi.encodeWithSelector(BombeReceipts.NotPendingAgent.selector));
        r.acceptAgent();
        vm.prank(second);
        r.acceptAgent();
        check(r.agent() == second, "latest proposal took over");
        // A finished handover cannot be replayed.
        vm.prank(second);
        vm.expectRevert(abi.encodeWithSelector(BombeReceipts.NotPendingAgent.selector));
        r.acceptAgent();
    }

    function testOwnerCannotBeAgent() public {
        vm.prank(OWNER);
        vm.expectRevert(abi.encodeWithSelector(BombeReceipts.SameAddress.selector));
        r.proposeAgent(OWNER);
        vm.prank(OWNER);
        vm.expectRevert(abi.encodeWithSelector(BombeReceipts.NotAgent.selector));
        r.post(1, keccak256("x"), 1, 1);
    }

    function testHoldsNoFunds() public {
        (bool ok,) = address(r).call{value: 0}("");
        check(!ok, "no fallback");
    }
}
