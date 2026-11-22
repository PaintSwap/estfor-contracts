// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {FullGameStack} from "../utils/FullGameStack.sol";
import {IClans} from "../../contracts/interfaces/IClans.sol";
import {ITerritories} from "../../contracts/interfaces/ITerritories.sol";
import {IPVPBattleground} from "../../contracts/interfaces/IPVPBattleground.sol";
import {VaultClanInfo} from "../../contracts/globals/clans.sol";
import {Skill} from "../../contracts/globals/misc.sol";

interface IBattleSkillReplacement {
  error OwnableUnauthorizedAccount(address account);
  error EmptySkills();
  error InvalidSkill(Skill skill);
  error DuplicateSkill(Skill skill);

  event ReplaceComparableSkills(Skill[] skills);

  function getComparableSkills() external view returns (Skill[] memory);
  function replaceComparableSkills(Skill[] calldata skills) external;
}

interface IPVPBattleSkillReplacement {
  error ZeroSkillsToCompare();

  event ReplaceComparableSkills(Skill[] skills, uint8 numSkillsToCompare);

  function getComparableSkills() external view returns (Skill[] memory);
  function getNumSkillsToCompare() external view returns (uint8);
  function replaceComparableSkills(Skill[] calldata skills, uint8 numSkillsToCompare) external;
}

contract BattleSkillReplacementTest is FullGameStack {
  IBattleSkillReplacement private territorySkills;
  IBattleSkillReplacement private vaultSkills;
  IPVPBattleSkillReplacement private pvpSkills;

  function setUp() public {
    deployFullGame();
    territorySkills = IBattleSkillReplacement(address(territories));
    vaultSkills = IBattleSkillReplacement(address(lockedBankVaults));
    pvpSkills = IPVPBattleSkillReplacement(address(pvpBattleground));
    vm.deal(ALICE, 100 ether);
  }

  function testFreshPVPBattleSkillsMatchCanonicalDefaults() public view {
    _assertSkills(pvpSkills.getComparableSkills(), _battleSkills());
    assertEq(pvpSkills.getNumSkillsToCompare(), 8);
  }

  function testBattleSkillReplacementRequiresOwner() public {
    Skill[] memory skills = _replacement();
    bytes memory reason = abi.encodeWithSelector(IBattleSkillReplacement.OwnableUnauthorizedAccount.selector, ALICE);
    vm.startPrank(ALICE);
    _expectRejectedByAll(skills, reason);
    vm.stopPrank();
  }

  function testBattleSkillReplacementClearsStaleEntriesAndPreservesOrder() public {
    Skill[] memory skills = _replacement();
    territories.setComparableSkills(skills);
    lockedBankVaults.setComparableSkills(skills);
    pvpBattleground.setComparableSkills(skills, 2);

    vm.expectEmit(false, false, false, true, address(territories));
    emit IBattleSkillReplacement.ReplaceComparableSkills(skills);
    territorySkills.replaceComparableSkills(skills);
    vm.expectEmit(false, false, false, true, address(lockedBankVaults));
    emit IBattleSkillReplacement.ReplaceComparableSkills(skills);
    vaultSkills.replaceComparableSkills(skills);
    vm.expectEmit(false, false, false, true, address(pvpBattleground));
    emit IPVPBattleSkillReplacement.ReplaceComparableSkills(skills, 1);
    pvpSkills.replaceComparableSkills(skills, 1);

    _assertSkills(territorySkills.getComparableSkills(), skills);
    _assertSkills(vaultSkills.getComparableSkills(), skills);
    _assertSkills(pvpSkills.getComparableSkills(), skills);
    assertEq(pvpSkills.getNumSkillsToCompare(), 1);
  }

  function testBattleSkillReplacementRejectsEmptyDuplicateAndNonPlayableSkills() public {
    _expectRejectedByAll(new Skill[](0), abi.encodeWithSelector(IBattleSkillReplacement.EmptySkills.selector));
    Skill[] memory skills = _replacement();
    skills[1] = skills[0];
    _expectRejectedByAll(skills, abi.encodeWithSelector(IBattleSkillReplacement.DuplicateSkill.selector, skills[0]));
    Skill[5] memory invalid = [Skill.NONE, Skill.COMBAT, Skill.RESERVED_COMBAT, Skill.RESERVED2, Skill.TRAVELING];
    for (uint256 i; i < invalid.length; ++i) {
      skills[1] = invalid[i];
      _expectRejectedByAll(skills, abi.encodeWithSelector(IBattleSkillReplacement.InvalidSkill.selector, invalid[i]));
    }

    Skill[] memory canonical = _battleSkills();
    _assertSkills(territorySkills.getComparableSkills(), canonical);
    _assertSkills(vaultSkills.getComparableSkills(), canonical);
    _assertSkills(pvpSkills.getComparableSkills(), canonical);
    assertEq(pvpSkills.getNumSkillsToCompare(), 8);
  }

  function testPVPBattleSkillReplacementBoundsComparisonCount() public {
    Skill[] memory skills = _replacement();
    vm.expectRevert(IPVPBattleSkillReplacement.ZeroSkillsToCompare.selector);
    pvpSkills.replaceComparableSkills(skills, 0);
    vm.expectRevert(IPVPBattleground.TooManySkillsToCompare.selector);
    pvpSkills.replaceComparableSkills(skills, 3);
    Skill[] memory canonical = _battleSkills();
    vm.expectRevert(IPVPBattleground.TooManySkillsToCompare.selector);
    pvpSkills.replaceComparableSkills(canonical, 17);
    assertEq(pvpSkills.getNumSkillsToCompare(), 8);

    pvpSkills.replaceComparableSkills(canonical, 16);
    assertEq(pvpSkills.getNumSkillsToCompare(), 16);
  }

  function testPVPBattleSkillReplacementPreservesPendingAttackAndCooldown() public {
    uint256 defenderId = _createPlayer(address(this), 1, "Defender", true);
    uint256 attackCost = pvpBattleground.getAttackCost();
    vm.prank(ALICE);
    pvpBattleground.attackPlayer{value: attackCost}(playerId, defenderId);
    IPVPBattleground.PlayerInfo memory playerBefore = pvpBattleground.getPlayerInfo(playerId);
    IPVPBattleground.PendingAttack memory pendingBefore = pvpBattleground.getPendingAttack(1);
    assertTrue(playerBefore.currentlyAttacking);
    assertEq(pendingBefore.defendingPlayerId, defenderId);

    pvpSkills.replaceComparableSkills(_replacement(), 2);
    assertEq(keccak256(abi.encode(pvpBattleground.getPlayerInfo(playerId))), keccak256(abi.encode(playerBefore)));
    assertEq(keccak256(abi.encode(pvpBattleground.getPendingAttack(1))), keccak256(abi.encode(pendingBefore)));
    mockVRF.fulfill(1, address(pvpBattleground));
    IPVPBattleground.PlayerInfo memory playerAfter = pvpBattleground.getPlayerInfo(playerId);
    assertFalse(playerAfter.currentlyAttacking);
    assertEq(playerAfter.attackingCooldownTimestamp, playerBefore.attackingCooldownTimestamp);
  }

  function testBattleSkillReplacementPreservesTerritoryAndVaultRuntime() public {
    _claimFirstTerritory();
    brush.mint(ALICE, 200 ether);
    vm.warp(block.timestamp + territories.HARVESTING_COOLDOWN());
    vm.startPrank(ALICE);
    brush.approve(address(territories), 200 ether);
    territories.addUnclaimedEmissions(100 ether);
    territories.harvest(1, playerId);
    territories.addUnclaimedEmissions(100 ether);
    vm.stopPrank();

    ITerritories.Territory memory territoryBefore = territories.getTerritory(1);
    ITerritories.ClanInfo memory clanBefore = territories.getClanInfo(1);
    VaultClanInfo memory vaultBefore = lockedBankVaults.getClanInfo(1);
    assertEq(territoryBefore.clanIdOccupier, 1);
    assertEq(territoryBefore.lastClaimTimestamp, block.timestamp);
    assertGt(territoryBefore.unclaimedEmissions, 0);
    assertGt(vaultBefore.totalBrushLocked, 0);

    territorySkills.replaceComparableSkills(_replacement());
    vaultSkills.replaceComparableSkills(_replacement());
    assertEq(keccak256(abi.encode(territories.getTerritory(1))), keccak256(abi.encode(territoryBefore)));
    assertEq(keccak256(abi.encode(territories.getClanInfo(1))), keccak256(abi.encode(clanBefore)));
    assertEq(keccak256(abi.encode(lockedBankVaults.getClanInfo(1))), keccak256(abi.encode(vaultBefore)));
    assertEq(brush.balanceOf(address(lockedBankVaults)), vaultBefore.totalBrushLocked);
  }

  function _claimFirstTerritory() private {
    IClans.Tier[] memory tiers = new IClans.Tier[](1);
    tiers[0] = IClans.Tier(1, 3, 3, 16, 0, 0);
    clans.addTiers(tiers);
    uint256 attackCost = territories.getAttackCost();
    uint64[] memory combatants = new uint64[](1);
    combatants[0] = uint64(playerId);
    uint64[] memory empty = new uint64[](0);
    brush.mint(ALICE, 1 ether);
    vm.startPrank(ALICE);
    brush.approve(address(playerNFT), 1 ether);
    playerNFT.editPlayer(playerId, playerNFT.getName(playerId), "", "", "", true);
    clans.createClan(playerId, "Territory Clan", "", "", "", 1, 1);
    combatantsHelper.assignCombatants(1, true, combatants, false, empty, false, empty, playerId);
    territories.attackTerritory{value: attackCost}(1, 1, playerId);
    vm.stopPrank();
    mockVRF.fulfill(1, address(territories));
  }

  function _expectRejectedByAll(Skill[] memory skills, bytes memory reason) private {
    vm.expectRevert(reason);
    territorySkills.replaceComparableSkills(skills);
    vm.expectRevert(reason);
    vaultSkills.replaceComparableSkills(skills);
    vm.expectRevert(reason);
    pvpSkills.replaceComparableSkills(skills, 1);
  }

  function _replacement() private pure returns (Skill[] memory skills) {
    skills = new Skill[](2);
    skills[0] = Skill.FARMING;
    skills[1] = Skill.MELEE;
  }

  function _assertSkills(Skill[] memory actual, Skill[] memory expected) private pure {
    assertEq(keccak256(abi.encode(actual)), keccak256(abi.encode(expected)));
  }
}
