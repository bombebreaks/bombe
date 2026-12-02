// SPDX-License-Identifier: AGPL-3.0-only
pragma solidity 0.8.30;

import {BombeReceipts} from "../src/BombeReceipts.sol";
import {Vm, VM_ADDRESS} from "../test/Vm.sol";

/// Deploys BombeReceipts with the owner and agent addresses from BOMBE_OWNER and BOMBE_AGENT.
/// Only addresses come from the environment; the deployer key is given to forge by a Foundry
/// keystore (--account), never on the command line or in a file here.
contract Deploy {
    Vm constant vm = Vm(VM_ADDRESS);

    function run() external returns (BombeReceipts r) {
        address owner = vm.envAddress("BOMBE_OWNER");
        address agent = vm.envAddress("BOMBE_AGENT");
        vm.startBroadcast();
        r = new BombeReceipts(owner, agent);
        vm.stopBroadcast();
    }
}
