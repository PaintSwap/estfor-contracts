// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {IERC1155} from "@openzeppelin/contracts/token/ERC1155/IERC1155.sol";
import {IERC1155Errors} from "@openzeppelin/contracts/interfaces/draft-IERC6093.sol";
import {ItemNFT} from "../contracts/ItemNFT.sol";
import {Marketplace} from "../contracts/Marketplace.sol";
import {Skill} from "../contracts/globals/misc.sol";
import {IOwnable} from "../contracts/interfaces/IOwnable.sol";
import {IPetNFT} from "../contracts/interfaces/IPetNFT.sol";
import {ISingleNFTRecovery} from "../contracts/interfaces/ISingleNFTRecovery.sol";
import {FullGameStack} from "./utils/FullGameStack.sol";

contract NFTRecoveryTest is FullGameStack {
  uint96 private constant PRICE = 1 ether;

  function setUp() public {
    deployFullGame();
    brush.mint(CHARLIE, PRICE);
    vm.prank(CHARLIE);
    brush.approve(address(marketplace), PRICE);
  }

  function testOnlyOwnerCanRecoverEvenWhenOperatorIsApproved() public {
    vm.startPrank(ALICE);
    playerNFT.setApprovalForAll(BOB, true);
    petNFT.setApprovalForAll(BOB, true);
    itemNFT.setApprovalForAll(BOB, true);
    vm.stopPrank();

    bytes memory unauthorized = abi.encodeWithSelector(IOwnable.OwnableUnauthorizedAccount.selector, BOB);
    vm.startPrank(BOB);
    vm.expectRevert(unauthorized);
    ISingleNFTRecovery(address(playerNFT)).adminTransferFrom(ALICE, BOB, playerId);
    vm.expectRevert(unauthorized);
    ISingleNFTRecovery(address(petNFT)).adminTransferFrom(ALICE, BOB, 1);
    vm.expectRevert(unauthorized);
    itemNFT.adminBatchTransferFrom(ALICE, BOB, _uints(ORDERBOOK_TOKEN_ID), _uints(1));
    vm.stopPrank();
  }

  function testPlayerRecoveryClearsActivePlayerAndRequiresRelisting() public {
    uint256 listing = _list(playerNFT, playerId, 1, ALICE);
    assertEq(players.getActivePlayer(ALICE), playerId);
    ISingleNFTRecovery(address(playerNFT)).adminTransferFrom(ALICE, BOB, playerId);
    assertEq(players.getActivePlayer(ALICE), 0);
    assertEq(playerNFT.ownerOf(playerId), BOB);
    vm.expectRevert(Marketplace.ListingDoesNotExist.selector);
    vm.prank(CHARLIE);
    marketplace.buy(listing, PRICE, CHARLIE);
    _checkResale(playerNFT, playerId, 1);
  }

  function testPetRecoveryResetsAssignmentAndRequiresRelisting() public {
    IPetNFT.BasePetInput[] memory inputs = new IPetNFT.BasePetInput[](1);
    inputs[0].baseId = 3;
    inputs[0].isTransferable = true;
    inputs[0].skillEnhancements[0] = Skill.MELEE;
    inputs[0].skillFixedMaxs[0] = 5;
    inputs[0].skillFixedIncrements[0] = 1;
    petNFT.addBasePets(inputs);
    vm.prank(ALICE);
    uint256 petId = petNFT.mintBatch(ALICE, _uints(3), 1)[0];
    uint256 listing = _list(petNFT, petId, 1, ALICE);
    skip(1 days);
    ISingleNFTRecovery(address(petNFT)).adminTransferFrom(ALICE, BOB, petId);
    assertEq(petNFT.ownerOf(petId), BOB);
    assertEq(petNFT.getPet(petId).lastAssignmentTimestamp, block.timestamp);
    vm.expectRevert(Marketplace.ListingDoesNotExist.selector);
    vm.prank(CHARLIE);
    marketplace.buy(listing, PRICE, CHARLIE);
    _checkResale(petNFT, petId, 1);
  }

  function testOldItemListingCannotSellRecoveredBalances() public {
    uint256 id = ORDERBOOK_TOKEN_ID;
    itemNFT.mint(ALICE, id, 3);
    itemNFT.mint(ALICE, id + 1, 7);
    uint256 listing = _list(itemNFT, id, 3, ALICE);
    itemNFT.adminBatchTransferFrom(ALICE, BOB, _uints(id, id + 1), _uints(3, 5));
    assertEq(itemNFT.balanceOf(BOB, id + 1), 5);
    assertEq(itemNFT.balanceOf(ALICE, id + 1), 2);
    assertEq(itemNFT.totalSupply(id + 1), 7);
    vm.expectRevert(abi.encodeWithSelector(IERC1155Errors.ERC1155InsufficientBalance.selector, ALICE, 0, 3, id));
    vm.prank(CHARLIE);
    marketplace.buy(listing, PRICE, CHARLIE);
    _checkResale(itemNFT, id, 3);
  }

  function testItemRecoveryRejectsEmptyAmountsBurnsAndUnsafeReceivers() public {
    uint256[] memory ids = _uints(ORDERBOOK_TOKEN_ID);
    itemNFT.mint(ALICE, ids[0], 2);
    vm.expectRevert(ItemNFT.LengthMismatch.selector);
    itemNFT.adminBatchTransferFrom(ALICE, BOB, ids, new uint256[](0));
    vm.expectRevert(ItemNFT.InvalidRecoveryAmount.selector);
    itemNFT.adminBatchTransferFrom(ALICE, BOB, ids, _uints(0));
    vm.expectRevert(abi.encodeWithSelector(IERC1155Errors.ERC1155InvalidReceiver.selector, address(0xdEaD)));
    itemNFT.adminBatchTransferFrom(ALICE, address(0xdEaD), ids, _uints(1));
    vm.expectRevert(abi.encodeWithSelector(IERC1155Errors.ERC1155InvalidReceiver.selector, address(brush)));
    itemNFT.adminBatchTransferFrom(ALICE, address(brush), ids, _uints(2));
    assertEq(itemNFT.balanceOf(ALICE, ids[0]), 2);
  }

  function _list(IERC1155 nft, uint256 id, uint96 amount, address seller) private returns (uint256 listing) {
    vm.startPrank(seller);
    nft.setApprovalForAll(address(marketplace), true);
    listing = marketplace.list(address(nft), id, PRICE, amount);
    vm.stopPrank();
  }

  function _checkResale(IERC1155 nft, uint256 id, uint96 amount) private {
    assertFalse(nft.isApprovedForAll(BOB, address(marketplace)));
    uint256 listing = _list(nft, id, amount, BOB);
    vm.prank(CHARLIE);
    marketplace.buy(listing, PRICE, CHARLIE);
    assertEq(nft.balanceOf(CHARLIE, id), amount);
    assertEq(brush.balanceOf(ALICE), 0);
    assertEq(brush.balanceOf(BOB), 0.97 ether);
    assertEq(brush.balanceOf(address(royaltyReceiver)), 0.03 ether);
  }
}
