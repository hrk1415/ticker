// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import { IPrimusZKTLS, Attestation } from "@primuslabs/zktls-contracts/src/IPrimusZKTLS.sol";

/**
 * @title TickerPriceOracle
 * @notice Verifies Primus zkTLS crypto spot-price attestations on-chain via IPrimusZKTLS.
 */
contract TickerPriceOracle {
    IPrimusZKTLS public immutable primus;

    event PriceVerified(
        address indexed submitter,
        address indexed recipient,
        uint64 timestamp,
        string data
    );

    constructor(address primusAddress) {
        primus = IPrimusZKTLS(primusAddress);
    }

    function submitPriceAttestation(Attestation calldata attestation) external {
        primus.verifyAttestation(attestation);
        emit PriceVerified(msg.sender, attestation.recipient, attestation.timestamp, attestation.data);
    }
}
