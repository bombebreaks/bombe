// SPDX-License-Identifier: AGPL-3.0-only
pragma solidity 0.8.30;

import {BombePicks} from "../src/BombePicks.sol";
import {Vm, VM_ADDRESS} from "../test/Vm.sol";

/// Deploys BombePicks for the token in BOMBE_TOKEN, owned by BOMBE_OWNER, with the open menu ids
/// in BOMBE_PICK_OPTIONS (comma separated, from agent/src/picks/menu.json). Only addresses and ids
/// come from the environment; the deployer key is given to forge by a keystore.
contract DeployPicks {
    Vm constant vm = Vm(VM_ADDRESS);

    function run() external returns (BombePicks p) {
        address token = vm.envAddress("BOMBE_TOKEN");
        address owner = vm.envAddress("BOMBE_OWNER");
        uint256[] memory raw = vm.envUint("BOMBE_PICK_OPTIONS", ",");
        uint32[] memory ids = new uint32[](raw.length);
        for (uint256 i = 0; i < raw.length; i++) {
            require(raw[i] <= type(uint32).max, "option id is not a uint32");
            ids[i] = uint32(raw[i]);
        }
        vm.startBroadcast();
        p = new BombePicks(token, owner, ids);
        vm.stopBroadcast();
    }
}
