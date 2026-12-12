// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

interface ISingleNFTRecovery {
  /// @notice Recover a player or pet from its expected holder without operator approval.
  function adminTransferFrom(address from, address to, uint256 tokenId) external;
}
