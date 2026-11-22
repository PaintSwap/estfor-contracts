// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {UUPSUpgradeable} from "@openzeppelin/contracts-upgradeable/proxy/utils/UUPSUpgradeable.sol";
import {OwnableUpgradeable} from "@openzeppelin/contracts-upgradeable/access/OwnableUpgradeable.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";

import {PaintswapVRFConsumerUpgradeable} from "@paintswap/vrf/contracts/PaintswapVRFConsumerUpgradeable.sol";

import {ItemNFT} from "../ItemNFT.sol";

import {IRaids} from "../interfaces/IRaids.sol";
import {IPlayers} from "../interfaces/IPlayers.sol";
import {IWorldActions} from "../interfaces/IWorldActions.sol";
import {RandomnessBeacon} from "../RandomnessBeacon.sol";
import {IClans} from "../interfaces/IClans.sol";
import {IBankFactory} from "../interfaces/IBankFactory.sol";
import {IBrushToken} from "../interfaces/external/IBrushToken.sol";

import {SkillLibrary} from "../libraries/SkillLibrary.sol";
import {EstforLibrary} from "../EstforLibrary.sol";
import {PlayersLibrary} from "../Players/PlayersLibrary.sol";

// solhint-disable-next-line no-global-import
import "../globals/all.sol";

// Randomly spawn raid monsters and bosses
// Colonel can decide to fight in raids
// Spawning needs calling manually (every 8 hours or w.e it is set to)
// 1-3 Random spawn with different stats, you can pick one to kill. Loot is given based on total rolls of the monster?
/// @custom:oz-upgrades-from RaidsV3
contract Raids is UUPSUpgradeable, OwnableUpgradeable, PaintswapVRFConsumerUpgradeable, IRaids {
  using SkillLibrary for uint8;
  using SkillLibrary for Skill;

  uint256 public constant MAX_STATE_READ_LENGTH = 1024;

  error InvalidStateReadRange();
  error InvalidBaseRaidId(uint256 id);
  error InvalidBaseRaidCount();
  error RetainedBaseRaidMismatch(uint256 id);

  event ConfigureBaseRaids(uint16 maxBaseRaidId);
  event RetireBaseRaids(uint16 previousMaxBaseRaidId, uint16 maxBaseRaidId);

  struct ClanInfo {
    IBank bank;
    uint40 attackingCooldownTimestamp;
    uint40 assignCombatantsCooldownTimestamp;
    bool currentlyAttacking;
    uint64[] playerIds;
    uint96 totalBrushClaimable; // TODO Needed?
  }

  struct PendingRaidAttack {
    uint40 clanId;
    uint40 raidId;
    uint16 regenerateId; // Food from the bank to use for the current combat
  }

  uint256 private constant NUM_WORDS = 3;
  uint256 private constant CALLBACK_GAS_LIMIT_SPAWN = 500_000;
  address private constant DAO_MULTISIG_ADDRESS = 0xC7073F6317813C3EDB09FA2d19A6cA259A9d4aD9;

  uint40 private _nextRaidId;
  uint40 private _currentRaidExpireTime;
  uint256 private _raidSpawnRequestId;
  IPlayers private _players;
  IClans private _clans;
  bool private _preventRaids;
  address private _unused; // Unused, previously was vrfRequestInfo
  address private unused1; // Unused, previously was oracle
  ItemNFT private _itemNFT;
  address private _unused2; // Unused, previously was samwitchVRF
  uint24 private _expectedGasLimitFulfill;
  uint16 private _maxBaseRaidId;
  address private _combatantsHelper;
  uint24 private _combatantChangeCooldown;
  uint8 private _maxClanCombatants;
  uint24 private _spawnRaidCooldown;
  IBankFactory private _bankFactory;
  IBrushToken private _brush;
  IWorldActions private _worldActions;
  RandomnessBeacon private _randomnessBeacon;

  uint16[] private _combatActionIds; // Small monsters that might spawn
  mapping(uint256 clanId => ClanInfo clanInfo) private _clanInfos;
  mapping(uint256 baseRaidId => BaseRaid baseRaid) private _baseRaids;
  mapping(uint256 raidId => RaidInfo) private _raidInfos;
  mapping(uint256 requestId => PendingRaidAttack pendingRaidAttack) private _requestIdToPendingRaidAttack;

  mapping(uint256 baseRaidId => bool inactive) private _inactiveBaseRaids;
  uint16[] private _baseRaidSpawnIds;
  mapping(uint256 baseRaidId => bool included) private _inBaseRaidSpawnPool;
  bool private _baseRaidSpawnPoolConfigured;
  bool private _baseRaidDiscoveryComplete;
  uint256[] private _trackedBaseRaidIds;
  mapping(uint256 baseRaidId => bool tracked) private _baseRaidTracked;
  // Previously dense IDs above _maxBaseRaidId stay retired until configured again.
  uint16 private _retiredBaseRaidHighWatermark;

  event SetBaseRaidActive(uint256 indexed baseRaidId, bool active);
  event SetBaseRaidSpawnIds(uint16[] baseRaidIds);
  event TrackBaseRaid(uint256 indexed baseRaidId);
  error InvalidBaseRaidSpawnPool();
  error BaseRaidStillInSpawnPool();

  modifier isOwnerOfPlayerAndActive(uint256 playerId) {
    require(_players.isOwnerOfPlayerAndActive(_msgSender(), playerId), NotOwnerOfPlayerAndActive());
    _;
  }

  modifier isMinimumRank(uint256 clanId, uint256 playerId, ClanRank clanRank) {
    require(_clans.getRank(clanId, playerId) >= clanRank, RankNotHighEnough());
    _;
  }

  modifier onlyCombatantsHelper() {
    require(_msgSender() == _combatantsHelper, OnlyCombatantsHelper());
    _;
  }

  modifier onlyClans() {
    require(_msgSender() == address(_clans), OnlyClans());
    _;
  }

  modifier noPendingSpawn() {
    require(_raidSpawnRequestId == 0, PreviousRaidNotSpawnedYet());
    _;
  }

  /// @custom:oz-upgrades-unsafe-allow constructor
  constructor() {
    _disableInitializers();
  }

  function initialize(
    IPlayers players,
    ItemNFT itemNFT,
    IClans clans,
    address paintswapVRFConsumer,
    uint24 spawnRaidCooldown,
    IBrushToken brush,
    IWorldActions worldActions,
    RandomnessBeacon randomnessBeacon,
    uint8 maxClanCombatants,
    uint16[] calldata combatActionIds,
    bool isBeta
  ) external override initializer {
    __Ownable_init(_msgSender());
    __UUPSUpgradeable_init();
    __PaintswapVRFConsumerUpgradeable_init(paintswapVRFConsumer);

    _players = players;
    _itemNFT = itemNFT;
    _clans = clans;
    _brush = brush;
    _combatantChangeCooldown = isBeta ? 5 minutes : 3 days;
    _worldActions = worldActions;
    _randomnessBeacon = randomnessBeacon;
    _nextRaidId = 1;
    _baseRaidDiscoveryComplete = true;
    setMaxClanCombatants(maxClanCombatants);
    setSpawnRaidCooldown(spawnRaidCooldown);
    setExpectedGasLimitFulfill(2_000_000);
    setCombatActions(combatActionIds);
  }

  function initializeV3(address paintswapVRFConsumer) external override reinitializer(3) {
    __PaintswapVRFConsumerUpgradeable_init(paintswapVRFConsumer);
  }

  function requestSpawnRaid(uint64 playerId) external payable override isOwnerOfPlayerAndActive(playerId) {
    require(_raidSpawnRequestId == 0, PreviousRaidNotSpawnedYet());
    require(
      (_baseRaidSpawnPoolConfigured ? _baseRaidSpawnIds.length != 0 : _maxBaseRaidId != 0) &&
        _combatActionIds.length != 0,
      InvalidBaseRaidSpawnPool()
    );
    require(_currentRaidExpireTime <= block.timestamp, RaidInProgress());
    require(!_preventRaids, RaidsPrevented());

    _raidSpawnRequestId = _requestRandomnessPayInNative(
      CALLBACK_GAS_LIMIT_SPAWN,
      NUM_WORDS,
      DAO_MULTISIG_ADDRESS,
      _calculateRequestPriceNative(CALLBACK_GAS_LIMIT_SPAWN)
    );
    _currentRaidExpireTime = uint40(block.timestamp + _spawnRaidCooldown);

    emit RequestSpawnRaid(playerId, _raidSpawnRequestId);
  }

  function requestFightRaid(
    uint64 playerId,
    uint40 clanId,
    uint40 raidId,
    uint16 regenerateId
  ) external payable override isOwnerOfPlayerAndActive(playerId) isMinimumRank(clanId, playerId, ClanRank.COLONEL) {
    require(!_preventRaids, RaidsPrevented());
    uint256 playerLength = _clanInfos[clanId].playerIds.length;
    require(playerLength != 0, NoCombatants());
    address bankAddress = address(_clanInfos[clanId].bank);
    if (bankAddress == address(0)) {
      bankAddress = _bankFactory.getBankAddress(clanId);
      _clanInfos[clanId].bank = IBank(bankAddress);
    }

    // Requires raid passes taken from the bank
    _itemNFT.burn(bankAddress, RAID_PASS, playerLength);

    uint40 currentRaid = _nextRaidId;
    require(raidId < currentRaid && raidId >= currentRaid - NUM_WORDS, RaidDoesNotExist());

    uint256 requestId = _requestRandomnessPayInNative(
      _expectedGasLimitFulfill,
      NUM_WORDS,
      DAO_MULTISIG_ADDRESS,
      msg.value
    );

    _requestIdToPendingRaidAttack[requestId].raidId = raidId;
    _requestIdToPendingRaidAttack[requestId].clanId = clanId;
    _requestIdToPendingRaidAttack[requestId].regenerateId = regenerateId;
    emit RequestFightRaid(playerId, clanId, raidId, requestId);
  }

  function _spawnRaid(uint256 requestId, uint256[] calldata randomWords) private {
    uint40 currentRaidId = _nextRaidId;

    // Spawn A few raid monsters
    RaidInfo[] memory raidInfos = new RaidInfo[](NUM_WORDS);
    uint16 maxBaseRaidId = _maxBaseRaidId;
    for (uint256 i; i < NUM_WORDS; ++i) {
      // Spawn a raid monster (first 2 bytes for the base raid id)
      uint256 randomWord = randomWords[i];
      uint16 baseRaidId = _baseRaidSpawnPoolConfigured
        ? _baseRaidSpawnIds[randomWord % _baseRaidSpawnIds.length]
        : uint16(randomWord % maxBaseRaidId) + 1;
      BaseRaid storage baseRaid = _baseRaids[baseRaidId];

      uint256 combatActionIdsLength = _combatActionIds.length;
      uint16[5] memory combatActionIds = [
        EstforLibrary._getRandomFromArray16(randomWord, 128, _combatActionIds, combatActionIdsLength),
        EstforLibrary._getRandomFromArray16(randomWord, 144, _combatActionIds, combatActionIdsLength),
        EstforLibrary._getRandomFromArray16(randomWord, 160, _combatActionIds, combatActionIdsLength),
        EstforLibrary._getRandomFromArray16(randomWord, 176, _combatActionIds, combatActionIdsLength),
        EstforLibrary._getRandomFromArray16(randomWord, 192, _combatActionIds, combatActionIdsLength)
      ];

      RaidInfo memory raidInfo = RaidInfo({
        baseRaidId: baseRaidId,
        health: EstforLibrary._getRandomInRange16(randomWord, 16, baseRaid.minHealth, baseRaid.maxHealth),
        meleeAttack: EstforLibrary._getRandomInRange16(
          randomWord,
          32,
          baseRaid.minMeleeAttack,
          baseRaid.maxMeleeAttack
        ),
        magicAttack: EstforLibrary._getRandomInRange16(
          randomWord,
          48,
          baseRaid.minMagicAttack,
          baseRaid.maxMagicAttack
        ),
        rangedAttack: EstforLibrary._getRandomInRange16(
          randomWord,
          64,
          baseRaid.minRangedAttack,
          baseRaid.maxRangedAttack
        ),
        meleeDefence: EstforLibrary._getRandomInRange16(
          randomWord,
          80,
          baseRaid.minMeleeDefence,
          baseRaid.maxMeleeDefence
        ),
        magicDefence: EstforLibrary._getRandomInRange16(
          randomWord,
          96,
          baseRaid.minMagicDefence,
          baseRaid.maxMagicDefence
        ),
        rangedDefence: EstforLibrary._getRandomInRange16(
          randomWord,
          112,
          baseRaid.minRangedDefence,
          baseRaid.maxRangedDefence
        ),
        combatActionIds: combatActionIds,
        tier: baseRaid.tier
      });

      _raidInfos[uint40(currentRaidId + i)] = raidInfo;
      raidInfos[i] = raidInfo;
    }

    _nextRaidId = uint40(currentRaidId + NUM_WORDS);

    delete _raidSpawnRequestId;
    emit NewRaidsSpawned(currentRaidId, raidInfos, requestId); // These raids are spawned for everyone
  }

  function _fightRaid(uint256 requestId, uint256[] calldata randomWords) private {
    // Actually doing the raid
    uint256 clanId = _requestIdToPendingRaidAttack[requestId].clanId;
    require(clanId != 0, RequestDoesNotExist());

    uint256 raidId = _requestIdToPendingRaidAttack[requestId].raidId;

    uint256 randomWord = randomWords[0];

    // Food to use
    uint16 regenerateId = _requestIdToPendingRaidAttack[requestId].regenerateId;

    uint256 lootLength;
    bool defeatedRaid = true;

    address bank = address(_clanInfos[clanId].bank);
    uint256 elapsedTime = 7 hours; // of combat with the small monsters

    CombatStats memory combatStats; // All combatants
    ClanInfo storage clanInfo = _clanInfos[clanId];
    uint64[] memory playerIds = clanInfo.playerIds;
    for (uint256 i; i < playerIds.length; ++i) {
      uint64 playerId = playerIds[i];
      // TODO Make a getLevels function
      combatStats.health += int16(int256(_players.getLevel(playerId, Skill.HEALTH)));
      combatStats.meleeAttack += int16(int256(_players.getLevel(playerId, Skill.MELEE)));
      combatStats.magicAttack += int16(int256(_players.getLevel(playerId, Skill.MAGIC)));
      combatStats.rangedAttack += int16(int256(_players.getLevel(playerId, Skill.RANGED)));
      int16 defence = int16(int256(_players.getLevel(playerId, Skill.DEFENCE)));
      combatStats.meleeDefence += defence;
      combatStats.magicDefence += defence;
      combatStats.rangedDefence += defence;
    }

    PendingQueuedActionEquipmentState[] memory pendingQueuedActionEquipmentStates;

    (uint8 alphaCombat, uint8 betaCombat, uint8 alphaCombatHealing) = _players.getAlphaCombatParams();

    // Pick a random actionChoice, if you aren't high enough you don't count
    // Pick a random one of these
    uint16[3] memory actionChoiceIds = [
      ACTIONCHOICE_MELEE_BASIC_SWORD,
      ACTIONCHOICE_RANGED_BASIC_BOW,
      ACTIONCHOICE_MAGIC_SHADOW_BLAST
    ];

    RaidInfo storage raidInfo = _raidInfos[raidId];
    uint16[5] memory combatActionIds = raidInfo.combatActionIds;
    uint256 numRaidBossRolls = 32;
    uint256 maxLootLength = MAX_GUARANTEED_REWARDS_PER_ACTION * combatActionIds.length + numRaidBossRolls;

    uint256[] memory lootTokenIds = new uint256[](maxLootLength);
    uint256[] memory lootTokenAmounts = new uint256[](maxLootLength);

    uint256 totalFoodConsumed;
    uint256 choiceIdsLength = combatActionIds.length;
    uint16[] memory choiceIds = new uint16[](choiceIdsLength);
    uint16 bossChoiceId;
    for (uint256 i = 0; i < choiceIdsLength; ++i) {
      // Random actionChoiceIds
      uint16 actionId = combatActionIds[i];
      uint16 choiceId = EstforLibrary._getRandomFrom3ElementArray16(randomWord, i * 16, actionChoiceIds);
      choiceIds[i] = choiceId;

      CombatStats memory enemyCombatStats = _worldActions.getCombatStats(actionId);
      ActionChoice memory actionChoice = _worldActions.getActionChoice(NONE, choiceId);

      (ActionRewards memory actionRewards, Skill actionSkill, uint256 numSpawnedPerHour) = _worldActions
        .getRewardsHelper(actionId);

      numSpawnedPerHour *= 5 ** raidInfo.tier; // 5, 25, 125

      // Fight the smaller monsters
      (
        uint256 xpElapsedTime,
        uint256 combatElapsedTime,
        uint16 baseInputItemsConsumedNum,
        uint16 foodConsumed,
        bool died
      ) = PlayersLibrary.determineBattleOutcome(
          bank,
          address(_itemNFT),
          elapsedTime,
          actionChoice,
          regenerateId,
          numSpawnedPerHour,
          combatStats,
          enemyCombatStats,
          alphaCombat,
          betaCombat,
          alphaCombatHealing,
          pendingQueuedActionEquipmentStates
        );

      totalFoodConsumed += foodConsumed;

      if (died) {
        defeatedRaid = false;
        break;
      }

      bool isCombat = true; //
      uint16 monstersKilled = uint16((numSpawnedPerHour * xpElapsedTime) / (SPAWN_MUL * 3600));
      uint8 successPercent = 100;
      (uint256[] memory newIds, uint256[] memory newAmounts) = _getGuaranteedRewards(
        xpElapsedTime,
        actionRewards,
        monstersKilled,
        isCombat,
        successPercent
      );

      for (uint256 j = 0; j < newIds.length; ++j) {
        lootTokenIds[lootLength] = newIds[j];
        lootTokenAmounts[lootLength++] = newAmounts[j];
      }
    }

    if (defeatedRaid) {
      // Now do raid boss battle
      uint256 numSpawnedPerHour = 1 * SPAWN_MUL; // 1 per hour
      bossChoiceId = EstforLibrary._getRandomFrom3ElementArray16(randomWord, 0, actionChoiceIds);

      CombatStats memory enemyCombatStats = CombatStats({
        health: raidInfo.health,
        meleeAttack: raidInfo.meleeAttack,
        magicAttack: raidInfo.magicAttack,
        rangedAttack: raidInfo.rangedAttack,
        meleeDefence: raidInfo.meleeDefence,
        magicDefence: raidInfo.magicDefence,
        rangedDefence: raidInfo.rangedDefence
      });

      uint256 elapsedTimeBoss = 1 hours; // of combat
      ActionChoice memory actionChoice = _worldActions.getActionChoice(NONE, bossChoiceId);
      // Fight the raid boss (must kill within 1 hour)
      (
        uint256 xpElapsedTime,
        uint256 combatElapsedTime,
        uint16 baseInputItemsConsumedNum,
        uint16 foodConsumed,
        bool died
      ) = PlayersLibrary.determineBattleOutcome(
          bank,
          address(_itemNFT),
          elapsedTimeBoss,
          actionChoice,
          regenerateId,
          numSpawnedPerHour,
          combatStats,
          enemyCombatStats,
          alphaCombat,
          betaCombat,
          alphaCombatHealing,
          pendingQueuedActionEquipmentStates
        );

      totalFoodConsumed += foodConsumed;
      defeatedRaid = !died;
      if (defeatedRaid) {
        uint16 raidBossesKilled = uint16((numSpawnedPerHour * xpElapsedTime) / (SPAWN_MUL * 3600));
        defeatedRaid = !died && raidBossesKilled == 1;
        if (defeatedRaid) {
          // Give 32 rolls for the raid boss and get the random rewards
          BaseRaid storage baseRaid = _baseRaids[raidInfo.baseRaidId];
          uint256 numWords = numRaidBossRolls / 16; // 16 per word
          uint256 length = baseRaid.randomLootTokenIds.length;
          bytes memory randomBytes = abi.encodePacked(randomWords[1:1 + numWords]); // we use randomWords[0] above already
          for (uint256 i; i < numRaidBossRolls; ++i) {
            uint16 rand = _getSlice(randomBytes, i);
            uint16 itemTokenId;
            uint32 amount;
            uint16[16] memory randomLootTokenIds = baseRaid.randomLootTokenIds;
            uint32[16] memory randomLootTokenAmounts = baseRaid.randomLootTokenAmounts;
            uint16[16] memory randomChances = baseRaid.randomChances;
            for (uint256 j; j < length; ++j) {
              if (rand > randomChances[j]) {
                break;
              }
              itemTokenId = randomLootTokenIds[j];
              amount = randomLootTokenAmounts[j];
            }

            lootTokenIds[lootLength] = itemTokenId;
            lootTokenAmounts[lootLength++] = amount;
          }
        }
      }
    }

    defeatedRaid = defeatedRaid && _itemNFT.balanceOf(bank, regenerateId) >= totalFoodConsumed;

    if (!defeatedRaid) {
      lootLength = 0;
    } else {
      // If they don't have enough in the bank then use the maximum possible
      totalFoodConsumed = Math.min(totalFoodConsumed, _itemNFT.balanceOf(bank, regenerateId));
    }

    assembly ("memory-safe") {
      mstore(lootTokenIds, lootLength)
      mstore(lootTokenAmounts, lootLength)
    }

    if (totalFoodConsumed != 0) {
      _itemNFT.burn(bank, regenerateId, totalFoodConsumed);
    }

    // Mint to the bank
    if (lootTokenIds.length != 0) {
      IBank(bank).setAllowBreachedCapacity(true);
      _itemNFT.mintBatch(bank, lootTokenIds, lootTokenAmounts);
      IBank(bank).setAllowBreachedCapacity(false);
    }

    emit RaidBattleOutcome(
      clanId,
      _requestIdToPendingRaidAttack[requestId].raidId,
      uint256(requestId),
      regenerateId,
      totalFoodConsumed,
      choiceIds,
      bossChoiceId,
      defeatedRaid,
      lootTokenIds,
      lootTokenAmounts
    );
  }

  /// @notice Called by the SamWitchVRF contract to fulfill the request
  function _fulfillRandomWords(uint256 requestId, uint256[] calldata randomWords) internal override {
    require(randomWords.length == NUM_WORDS, LengthMismatch());

    if (_raidSpawnRequestId == requestId) {
      _spawnRaid(requestId, randomWords);
    } else {
      _fightRaid(requestId, randomWords);
    }
  }

  function _getSlice(bytes memory b, uint256 index) private pure returns (uint16) {
    uint256 key = index * 2;
    return uint16(b[key] | (bytes2(b[key + 1]) >> 8));
  }

  function _getGuaranteedRewards(
    uint256 xpElapsedTime,
    ActionRewards memory actionRewards,
    uint16 monstersKilled,
    bool isCombat,
    uint8 successPercent
  ) private pure returns (uint256[] memory ids, uint256[] memory amounts) {
    ids = new uint256[](MAX_GUARANTEED_REWARDS_PER_ACTION);
    amounts = new uint256[](MAX_GUARANTEED_REWARDS_PER_ACTION);

    uint256 length = PlayersLibrary._appendGuaranteedRewards(
      ids,
      amounts,
      xpElapsedTime,
      actionRewards,
      monstersKilled,
      isCombat,
      successPercent
    );

    assembly ("memory-safe") {
      mstore(ids, length)
      mstore(amounts, length)
    }
  }

  function assignCombatants(
    uint256 clanId,
    uint64[] calldata playerIds,
    uint256 combatantCooldownTimestamp,
    uint256 leaderPlayerId
  ) external override onlyCombatantsHelper {
    _checkCanAssignCombatants(clanId, playerIds);

    _clanInfos[clanId].playerIds = playerIds;
    _clanInfos[clanId].assignCombatantsCooldownTimestamp = uint40(block.timestamp + _combatantChangeCooldown);
    emit AssignCombatants(clanId, playerIds, _msgSender(), leaderPlayerId, combatantCooldownTimestamp);
  }

  function _checkCanAssignCombatants(uint256 clanId, uint64[] calldata playerIds) private view {
    require(playerIds.length <= _maxClanCombatants, TooManyCombatants());
    // Can only change combatants every so often
    require(_clanInfos[clanId].assignCombatantsCooldownTimestamp <= block.timestamp, ClanCombatantsChangeCooldown());
  }

  function clanMemberLeft(uint256 clanId, uint256 playerId) external override onlyClans {
    // Remove a player combatant if they are currently assigned in this clan
    ClanInfo storage clanInfo = _clanInfos[clanId];
    if (clanInfo.playerIds.length != 0) {
      uint256 searchIndex = EstforLibrary._binarySearch(clanInfo.playerIds, playerId);
      if (searchIndex != type(uint256).max) {
        // Shift the whole array to delete the element
        for (uint256 i = searchIndex; i < clanInfo.playerIds.length - 1; ++i) {
          clanInfo.playerIds[i] = clanInfo.playerIds[i + 1];
        }
        clanInfo.playerIds.pop();
        emit RemoveCombatant(playerId, clanId);
      }
    }
  }

  function _setRaid(BaseRaid calldata baseRaid, uint256 baseId) private {
    require(
      baseRaid.randomLootTokenIds.length == baseRaid.randomLootTokenAmounts.length &&
        baseRaid.randomLootTokenIds.length == baseRaid.randomChances.length,
      LengthMismatch()
    );
    require(baseRaid.minHealth > 0 && baseRaid.minHealth <= baseRaid.maxHealth, NotInRange());
    require(baseRaid.minMeleeAttack <= baseRaid.maxMeleeAttack, NotInRange());
    require(baseRaid.minMagicAttack <= baseRaid.maxMagicAttack, NotInRange());
    require(baseRaid.minRangedAttack <= baseRaid.maxRangedAttack, NotInRange());
    require(baseRaid.minMeleeDefence <= baseRaid.maxMeleeDefence, NotInRange());
    require(baseRaid.minMagicDefence <= baseRaid.maxMagicDefence, NotInRange());
    require(baseRaid.minRangedDefence <= baseRaid.maxRangedDefence, NotInRange());
    _baseRaids[baseId] = baseRaid;
    _trackBaseRaid(baseId);
  }

  function _baseRaidExists(uint256 baseId) private view returns (bool) {
    return _baseRaids[baseId].minHealth != 0;
  }

  function isCombatant(uint256 clanId, uint256 playerId) external view override returns (bool) {
    uint64[] storage playerIds = _clanInfos[clanId].playerIds;
    if (playerIds.length == 0) {
      return false;
    }

    uint256 searchIndex = EstforLibrary._binarySearch(playerIds, playerId);
    return searchIndex != type(uint256).max;
  }

  function getRaidInfo(uint256 raidId) external view override returns (RaidInfo memory) {
    return _raidInfos[raidId];
  }

  function getBaseRaid(uint256 baseRaidId) external view returns (BaseRaid memory) {
    return _baseRaids[baseRaidId];
  }

  function getBaseRaidIds(
    uint256 startBaseRaidId,
    uint256 endBaseRaidId
  ) external view returns (uint16[] memory baseRaidIds) {
    if (
      startBaseRaidId >= endBaseRaidId ||
      endBaseRaidId > uint256(type(uint16).max) + 1 ||
      endBaseRaidId - startBaseRaidId > MAX_STATE_READ_LENGTH
    ) revert InvalidStateReadRange();

    uint256 count;
    for (uint256 baseRaidId = startBaseRaidId; baseRaidId < endBaseRaidId; ++baseRaidId) {
      if (_baseRaidExists(baseRaidId)) ++count;
    }

    baseRaidIds = new uint16[](count);
    uint256 index;
    for (uint256 baseRaidId = startBaseRaidId; baseRaidId < endBaseRaidId; ++baseRaidId) {
      if (_baseRaidExists(baseRaidId)) baseRaidIds[index++] = uint16(baseRaidId);
    }
  }

  /// @notice Returns the dense spawn range cap, not the largest ID in an explicit pool.
  function getMaxBaseRaidId() external view returns (uint16) {
    return _maxBaseRaidId;
  }

  function getCombatActionIds() external view returns (uint16[] memory) {
    return _combatActionIds;
  }

  /// @notice Retains loot definitions used by already spawned raids and pending fights.
  function setBaseRaidActive(uint256 baseRaidId, bool active) external onlyOwner {
    require(_baseRaidExists(baseRaidId), RaidDoesNotExist());
    if (active) {
      require(!_isBaseRaidRetired(baseRaidId), InvalidBaseRaidId(baseRaidId));
    } else {
      require(_baseRaidSpawnPoolConfigured, InvalidBaseRaidSpawnPool());
      require(!_inBaseRaidSpawnPool[baseRaidId], BaseRaidStillInSpawnPool());
    }
    _inactiveBaseRaids[baseRaidId] = !active;
    _trackBaseRaid(baseRaidId);
    emit SetBaseRaidActive(baseRaidId, active);
  }

  function isBaseRaidActive(uint256 baseRaidId) public view returns (bool) {
    return _baseRaidExists(baseRaidId) && !_inactiveBaseRaids[baseRaidId] && !_isBaseRaidRetired(baseRaidId);
  }

  function _isBaseRaidRetired(uint256 baseRaidId) private view returns (bool) {
    return baseRaidId > _maxBaseRaidId && baseRaidId <= _retiredBaseRaidHighWatermark;
  }

  /// @notice Replaces the gameplay pool. An empty pool disables new spawn requests.
  /// @dev Configure this before deactivation. Pending spawn requests must first finish.
  function setBaseRaidSpawnIds(uint16[] calldata baseRaidIds) external onlyOwner noPendingSpawn {
    for (uint256 i; i < _baseRaidSpawnIds.length; ++i) {
      delete _inBaseRaidSpawnPool[_baseRaidSpawnIds[i]];
    }
    delete _baseRaidSpawnIds;
    for (uint256 i; i < baseRaidIds.length; ++i) {
      uint16 id = baseRaidIds[i];
      require(id != 0 && isBaseRaidActive(id) && !_inBaseRaidSpawnPool[id], InvalidBaseRaidSpawnPool());
      _inBaseRaidSpawnPool[id] = true;
      _baseRaidSpawnIds.push(id);
      _trackBaseRaid(id);
    }
    _baseRaidSpawnPoolConfigured = true;
    emit SetBaseRaidSpawnIds(baseRaidIds);
  }

  /// @return ids The explicit gameplay pool.
  /// @return configured False means the legacy dense 1..max selection is still in use.
  function getBaseRaidSpawnIds() external view returns (uint16[] memory ids, bool configured) {
    return (_baseRaidSpawnIds, _baseRaidSpawnPoolConfigured);
  }

  /// @notice Registers known historical keys without changing their definitions or activity.
  function registerBaseRaidIds(uint256[] calldata baseRaidIds) external onlyOwner {
    for (uint256 i; i < baseRaidIds.length; ++i) {
      require(_baseRaidExists(baseRaidIds[i]), RaidDoesNotExist());
      _trackBaseRaid(baseRaidIds[i]);
    }
  }

  function _trackBaseRaid(uint256 baseRaidId) private {
    if (!_baseRaidTracked[baseRaidId]) {
      _baseRaidTracked[baseRaidId] = true;
      _trackedBaseRaidIds.push(baseRaidId);
      emit TrackBaseRaid(baseRaidId);
    }
  }

  /// @notice Complete only for fresh proxies. Registration cannot prove legacy completeness.
  function getBaseRaidDiscoveryState() external view returns (uint256 count, bool complete) {
    return (_trackedBaseRaidIds.length, _baseRaidDiscoveryComplete);
  }

  /// @notice Pages tracked uint256 keys, including inactive and non-gameplay IDs.
  function getTrackedBaseRaidIds(uint256 start, uint256 end) external view returns (uint256[] memory ids) {
    if (start > end || end > _trackedBaseRaidIds.length || end - start > MAX_STATE_READ_LENGTH) {
      revert InvalidStateReadRange();
    }
    ids = new uint256[](end - start);
    for (uint256 i; i < ids.length; ++i) ids[i] = _trackedBaseRaidIds[start + i];
  }

  function getAttackCost() public view override returns (uint256) {
    return _calculateRequestPriceNative(_expectedGasLimitFulfill);
  }

  function setExpectedGasLimitFulfill(uint24 expectedGasLimitFulfill) public override onlyOwner {
    _expectedGasLimitFulfill = expectedGasLimitFulfill;
    emit SetExpectedGasLimitFulfill(expectedGasLimitFulfill);
  }

  function addBaseRaids(uint256[] calldata baseRaidIds, BaseRaid[] calldata baseRaids) external override onlyOwner {
    _checkBaseRaidConfigurationAllowed();
    require(baseRaids.length == baseRaidIds.length, LengthMismatch());
    uint256 newMax = _maxBaseRaidId;
    for (uint256 i; i < baseRaids.length; ++i) {
      uint256 id = baseRaidIds[i];
      require(id != 0, InvalidBaseRaidId(id));
      require(!_baseRaidExists(id), RaidAlreadyExists());
      _setRaid(baseRaids[i], id);
      // Sparse keys remain discoverable but cannot introduce holes into the dense spawn range.
      if (id == newMax + 1 && id <= type(uint16).max && !_isBaseRaidRetired(id)) newMax = id;
    }
    if (newMax > _maxBaseRaidId) {
      _checkBaseRaidPrefix(_maxBaseRaidId);
      _maxBaseRaidId = uint16(newMax);
    }
    emit AddBaseRaids(baseRaidIds, baseRaids);
  }

  function editBaseRaids(
    uint256[] calldata baseRaidIds,
    BaseRaid[] calldata baseRaids
  ) external override onlyOwner noPendingSpawn {
    require(baseRaids.length == baseRaidIds.length, LengthMismatch());
    for (uint256 i; i < baseRaids.length; ++i) {
      uint256 id = baseRaidIds[i];
      require(id != 0 && _baseRaidExists(id) && !_isBaseRaidRetired(id), RaidDoesNotExist());
      _setRaid(baseRaids[i], id);
    }
    emit EditBaseRaids(baseRaidIds, baseRaids);
  }

  /// @notice Configures the dense spawn prefix without shrinking it or adding IDs to the explicit pool.
  function configureBaseRaids(BaseRaid[] calldata baseRaids) external onlyOwner {
    _checkBaseRaidConfigurationAllowed();
    uint256 count = baseRaids.length;
    require(count != 0 && count <= type(uint16).max, InvalidBaseRaidCount());
    uint256 previousMax = _maxBaseRaidId;
    for (uint256 i; i < count; ++i) {
      uint256 id = i + 1;
      if (_baseRaidExists(id)) {
        if (keccak256(abi.encode(_baseRaids[id])) == keccak256(abi.encode(baseRaids[i]))) {
          _trackBaseRaid(id);
          continue;
        }
        // A retained template may still supply loot to an older, pending fight.
        require(id <= previousMax, RetainedBaseRaidMismatch(id));
      }
      _setRaid(baseRaids[i], id);
    }
    if (count > previousMax) _maxBaseRaidId = uint16(count);
    emit ConfigureBaseRaids(_maxBaseRaidId);
  }

  function _checkBaseRaidConfigurationAllowed() private view {
    // A legacy request could be queued before the first template existed. Allow seeding it so fulfillment can finish.
    require(
      _raidSpawnRequestId == 0 || (!_baseRaidSpawnPoolConfigured && _maxBaseRaidId == 0),
      PreviousRaidNotSpawnedYet()
    );
  }

  /// @notice Stop spawning the dense suffix, including those IDs in the explicit pool. Keep the templates for loot.
  function retireBaseRaids(uint16 expectedMaxBaseRaidId, uint16 newMaxBaseRaidId) external onlyOwner noPendingSpawn {
    require(
      expectedMaxBaseRaidId == _maxBaseRaidId && newMaxBaseRaidId != 0 && newMaxBaseRaidId < expectedMaxBaseRaidId,
      InvalidBaseRaidCount()
    );
    _checkBaseRaidPrefix(newMaxBaseRaidId);
    if (expectedMaxBaseRaidId > _retiredBaseRaidHighWatermark) {
      _retiredBaseRaidHighWatermark = expectedMaxBaseRaidId;
    }
    _maxBaseRaidId = newMaxBaseRaidId;
    _pruneRetiredBaseRaidSpawnIds();
    emit RetireBaseRaids(expectedMaxBaseRaidId, newMaxBaseRaidId);
  }

  function _pruneRetiredBaseRaidSpawnIds() private {
    uint256 length = _baseRaidSpawnIds.length;
    uint256 kept;
    for (uint256 i; i < length; ++i) {
      uint16 id = _baseRaidSpawnIds[i];
      if (_isBaseRaidRetired(id)) {
        delete _inBaseRaidSpawnPool[id];
      } else {
        if (kept != i) _baseRaidSpawnIds[kept] = id;
        ++kept;
      }
    }
    if (kept != length) {
      while (_baseRaidSpawnIds.length > kept) _baseRaidSpawnIds.pop();
      emit SetBaseRaidSpawnIds(_baseRaidSpawnIds);
    }
  }

  function _checkBaseRaidPrefix(uint256 count) private view {
    for (uint256 id = 1; id <= count; ++id) {
      require(_baseRaidExists(id), InvalidBaseRaidId(id));
    }
  }

  function setSpawnRaidCooldown(uint24 spawnRaidCooldown) public override onlyOwner {
    _spawnRaidCooldown = spawnRaidCooldown;
    emit SetSpawnRaidCooldown(spawnRaidCooldown);
  }

  function setMaxClanCombatants(uint8 maxClanCombatants) public override onlyOwner {
    _maxClanCombatants = maxClanCombatants;
    emit SetMaxClanCombatants(maxClanCombatants);
  }

  function setPreventRaids(bool preventRaids) external override onlyOwner {
    _preventRaids = preventRaids;
    emit SetPreventRaids(preventRaids);
  }

  function setCombatActions(uint16[] calldata combatActionIds) public override onlyOwner {
    // Allow recovery if a legacy request was queued without combat actions.
    require(_raidSpawnRequestId == 0 || _combatActionIds.length == 0, PreviousRaidNotSpawnedYet());
    _combatActionIds = combatActionIds;
    emit SetCombatActions(combatActionIds);
  }

  function initializeAddresses(address combatantsHelper, IBankFactory bankFactory) external override onlyOwner {
    _combatantsHelper = combatantsHelper;
    _bankFactory = bankFactory;
  }

  receive() external payable {}

  // solhint-disable-next-line no-empty-blocks
  function _authorizeUpgrade(address newImplementation) internal override onlyOwner {}
}
