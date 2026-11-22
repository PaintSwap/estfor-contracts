import {id} from "ethers"
import type {ContractName, DeploymentRegistry} from "../deploymentRegistry"

// Function signatures pin the selector, including the overload and tuple parameter types.
const groups: readonly {
  groupId: number
  limit: number
  functions: readonly (readonly [ContractName | "brush", string])[]
}[] = [
  {
    groupId: 1, // Minting group
    limit: 1,
    functions: [["playerNFT", "mint(uint256,string,string,string,string,bool,bool)"]],
  },
  {
    groupId: 2, // Edit player and cosmetics group
    limit: 5,
    functions: [
      ["playerNFT", "editPlayer(uint256,string,string,string,string,bool)"],
      ["cosmetics", "applyCosmetic(uint256,uint16)"],
      ["cosmetics", "removeCosmetic(uint256,uint8)"],
      ["playerNFT", "setApprovalForAll(address,bool)"],
      ["playerNFT", "safeTransferFrom(address,address,uint256,uint256,bytes)"],
      ["playerNFT", "safeBatchTransferFrom(address,address,uint256[],uint256[],bytes)"],
    ],
  },
  {
    groupId: 3, // Shop buy and sell group
    limit: 10,
    functions: [
      ["shop", "buy(address,uint16,uint256)"],
      ["shop", "buyBatch(address,uint256[],uint256[])"],
      ["shop", "sell(uint16,uint256,uint256)"],
      ["shop", "sellBatch(uint256[],uint256[],uint256)"],
    ],
  },
  {
    groupId: 4, // Players group
    limit: 10,
    functions: [
      ["players", "activateQuest(uint256,uint256)"],
      ["players", "setActivePlayer(uint256)"],
      ["players", "deactivateQuest(uint256)"],
      ["players", "processActions(uint256)"],
      [
        "players",
        "startActionsAdvanced(uint256,((uint16,uint16,uint16,uint16,uint16,uint16,uint16,uint16),uint16,uint16,uint16,uint16,uint16,uint24,uint8,uint40)[],uint16,uint8,uint256,uint256,uint8)",
      ],
      [
        "players",
        "startActions(uint256,((uint16,uint16,uint16,uint16,uint16,uint16,uint16,uint16),uint16,uint16,uint16,uint16,uint16,uint24,uint8,uint40)[],uint8)",
      ],
      ["players", "buyBrushQuest(address,uint256,uint256,bool)"],
      ["passiveActions", "startAction(uint256,uint16,uint16)"],
      ["passiveActions", "endEarly(uint256)"],
      ["passiveActions", "claim(uint256)"],
      ["randomnessBeacon", "requestRandomWords()"],
      ["players", "donate(uint256,uint256)"],
    ],
  },
  {
    groupId: 5, // Global events group
    limit: 10,
    functions: [
      ["globalEvent", "contribute(uint256,uint256)"],
      ["blackMarketTrader", "buy(address,uint256,uint16,uint16)"],
      ["blackMarketTrader", "initialiseShopItemsForEvent(uint256)"],
    ],
  },
  {
    groupId: 6, // Clans group
    limit: 10,
    functions: [
      ["clans", "acceptInvite(uint256,uint256,uint256)"],
      ["clans", "acceptJoinRequests(uint256,uint256[],uint256)"],
      ["clans", "setJoinRequestsEnabled(uint256,bool,uint256)"],
      ["clans", "renounceOwnershipTo(uint256,uint256,uint8)"],
      ["clans", "changeRank(uint256,uint256,uint8,uint256)"],
      ["clans", "changeRanks(uint256,uint256[],uint8[],uint256)"],
      ["clans", "claimOwnership(uint256,uint256)"],
      ["clans", "createClan(uint256,string,string,string,string,uint16,uint8)"],
      ["clans", "deleteInvitesAsClan(uint256,uint256[],uint256)"],
      ["clans", "deleteInvitesAsPlayer(uint256[],uint256)"],
      ["clans", "editClan(uint256,string,string,string,string,uint256,uint256)"],
      ["clans", "gateKeep(uint256,(address,uint80)[],uint256)"],
      ["clans", "inviteMembers(uint256,uint256[],uint256)"],
      ["clans", "pinMessage(uint256,string,uint256)"],
      ["clans", "removeJoinRequest(uint256,uint256)"],
      ["clans", "removeJoinRequestsAsClan(uint256,uint256[],uint256)"],
      ["clans", "requestToJoin(uint256,uint256,uint256)"],
      ["clans", "upgradeClan(uint256,uint256,uint8)"],
    ],
  },
  {
    groupId: 7, // Clan bank group
    limit: 20,
    functions: [
      ["bankRelay", "depositItems(uint256,uint256[],uint256[])"],
      ["bankRelay", "withdrawItems(address,uint256,uint256[],uint256[])"],
      ["bankRelay", "withdrawItemsBulk((uint256[],uint256[],address)[],uint256)"],
      ["bankRelay", "depositToken(uint256,address,uint256)"],
      ["bankRelay", "withdrawToken(uint256,address,uint256,address,uint256)"],
      ["bankRelay", "withdrawTokenToMany(uint256,address[],uint256[],address,uint256[])"],
      ["bankRelay", "withdrawItemsAtBank(address,address,uint256,uint256[],uint256[])"],
      ["bankRelay", "withdrawItemsBulkAtBank(address,(uint256[],uint256[],address)[],uint256)"],
      ["bankRelay", "withdrawTokenToManyAtBank(address,uint256,address[],uint256[],address,uint256[])"],
    ],
  },
  {
    groupId: 8, // Territory treasury group
    limit: 3,
    functions: [["territoryTreasury", "harvest(uint256)"]],
  },
  {
    groupId: 9, // Territory group
    limit: 5,
    functions: [
      ["territories", "assignCombatants(uint256,uint64[],uint256,uint256)"],
      ["territories", "attackTerritory(uint256,uint256,uint256)"],
      ["territories", "blockAttacks(uint256,uint16,uint256)"],
      ["territories", "harvest(uint256,uint256)"],
    ],
  },
  {
    groupId: 10, // Locked Bank Vault group
    limit: 8,
    functions: [
      ["combatantsHelper", "assignCombatants(uint256,bool,uint64[],bool,uint64[],bool,uint64[],uint256)"],
      ["lockedBankVaults", "assignCombatants(uint256,uint64[],uint256,uint256)"],
      ["lockedBankVaults", "attackVaults(uint256,uint256,uint16,uint256)"],
      ["lockedBankVaults", "blockAttacks(uint256,uint16,uint256)"],
      ["lockedBankVaults", "claimFunds(uint256,uint256)"],
    ],
  },
  {
    groupId: 11, // Pet NFT group
    limit: 5,
    functions: [
      ["petNFT", "assignPet(address,uint256,uint256,uint256)"],
      ["petNFT", "editPet(uint256,uint256,string)"],
      ["petNFT", "setApprovalForAll(address,bool)"],
      ["petNFT", "safeTransferFrom(address,address,uint256,uint256,bytes)"],
      ["petNFT", "safeBatchTransferFrom(address,address,uint256[],uint256[],bytes)"],
      ["petNFTReroll", "rerollPet(uint256)"],
    ],
  },
  {
    groupId: 12, // Item NFT group
    limit: 5,
    functions: [
      ["itemNFT", "safeBatchTransferFrom(address,address,uint256[],uint256[],bytes)"],
      ["itemNFT", "safeBulkTransfer((uint256[],uint256[],address)[])"],
      ["itemNFT", "safeTransferFrom(address,address,uint256,uint256,bytes)"],
      ["itemNFT", "setApprovalForAll(address,bool)"],
    ],
  },
  {
    groupId: 13, // Instant Actions group
    limit: 20,
    functions: [
      ["instantActions", "doInstantActions(uint256,uint16[],uint256[],uint8)"],
      ["instantVRFActions", "doInstantVRFActions(uint256,uint16[],uint256[])"],
    ],
  },
  {
    groupId: 14, // Marketplace group
    limit: 20,
    functions: [
      ["marketplace", "buy(uint256,uint96,address)"],
      ["marketplace", "cancel(uint256)"],
      ["marketplace", "list(address,uint256,uint96,uint96)"],
    ],
  },
  {
    groupId: 15, // Order Book group
    limit: 50,
    functions: [
      ["bazaar", "cancelAndMakeLimitOrders(uint256[],(uint8,uint256,uint256)[],(uint8,uint256,uint256,uint24)[])"],
      ["bazaar", "cancelOrders(uint256[],(uint8,uint256,uint256)[])"],
      ["bazaar", "claimAll(uint256[],uint256[])"],
      ["bazaar", "claimNFTs(uint256[])"],
      ["bazaar", "claimTokens(uint256[])"],
      ["bazaar", "limitOrders((uint8,uint256,uint256,uint24)[])"],
      ["bazaar", "marketOrder((uint8,uint256,uint24,uint256))"],
      ["orderbookV2", "cancelAndMakeLimitOrders(uint256[],(uint8,uint256,uint256)[],(uint8,uint256,uint256,uint24)[])"],
      ["orderbookV2", "cancelOrders(uint256[],(uint8,uint256,uint256)[])"],
      ["orderbookV2", "claimAll(uint256[],uint256[])"],
      ["orderbookV2", "claimNFTs(uint256[])"],
      ["orderbookV2", "claimTokens(uint256[])"],
      ["orderbookV2", "limitOrders((uint8,uint256,uint256,uint24)[])"],
      ["orderbookV2", "marketOrder((uint8,uint256,uint24,uint256))"],
    ],
  },
  {
    groupId: 16, // Brush ERC20 group
    limit: 10,
    functions: [
      ["brush", "approve(address,uint256)"],
      ["brush", "transfer(address,uint256)"],
      ["brush", "transferFromBulk(address,address[],uint256[])"],
      ["brush", "transferBulk(address[],uint256[])"],
    ],
  },
  {
    groupId: 17, // Promotions group
    limit: 5,
    functions: [
      ["promotions", "payMissedPromotionDays(uint256,uint8,uint256[])"],
      ["promotions", "mintPromotion(uint256,uint8)"],
    ],
  },
]

export function getSubsidyGroups(deployment: DeploymentRegistry) {
  return groups.map(({groupId, limit, functions}) => ({
    groupId,
    limit,
    selectors: functions.map(([target, signature]) => ({
      groupId,
      contract: target === "brush" ? deployment.externals.brush : deployment.contracts[target].address,
      selector: id(signature).slice(0, 10),
    })),
  }))
}

export {getSubsidyGroups as subsidyGroups}
