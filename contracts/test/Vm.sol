// SPDX-License-Identifier: AGPL-3.0-only
pragma solidity 0.8.30;

/// The few Foundry cheatcodes the tests and the deploy script use, declared here instead of
/// vendoring a whole test library for them.
interface Vm {
    function prank(address sender) external;
    function startPrank(address sender) external;
    function stopPrank() external;
    function expectRevert(bytes calldata revertData) external;
    function expectEmit(bool checkTopic1, bool checkTopic2, bool checkTopic3, bool checkData) external;
    function expectEmit(bool checkTopic1, bool checkTopic2, bool checkTopic3, bool checkData, address emitter) external;
    function assume(bool condition) external pure;
    function warp(uint256 timestamp) external;
    function envAddress(string calldata name) external view returns (address);
    function envUint(string calldata name, string calldata delim) external view returns (uint256[] memory);
    function startBroadcast() external;
    function stopBroadcast() external;
}

address constant VM_ADDRESS = address(uint160(uint256(keccak256("hevm cheat code"))));
