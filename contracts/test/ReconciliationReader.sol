// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

/// @notice Temporary eth_call code for caller-independent configuration getters. Never deployed.
contract ReconciliationReader {
  uint256 private _expectedBlock;

  struct Read {
    address target;
    bytes data;
  }

  struct Result {
    bool success;
    bytes data;
  }

  function read(Read[] calldata calls) external view returns (Result[] memory results) {
    // Reject an RPC that ignores the pinned block or the storage overrides.
    require(block.number == _expectedBlock);
    results = new Result[](calls.length);
    for (uint256 i; i < calls.length; ++i) {
      (results[i].success, results[i].data) = calls[i].target.staticcall(calls[i].data);
    }
  }
}
