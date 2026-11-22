// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {UUPSUpgradeable} from "@openzeppelin/contracts-upgradeable/proxy/utils/UUPSUpgradeable.sol";
import {OwnableUpgradeable} from "@openzeppelin/contracts-upgradeable/access/OwnableUpgradeable.sol";

import {Treasury} from "./Treasury.sol";
import {IBrushToken} from "./interfaces/external/IBrushToken.sol";
import {IItemNFT} from "./interfaces/IItemNFT.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";

import {IActivityPoints, IActivityPointsCaller, ActivityType} from "./ActivityPoints/interfaces/IActivityPoints.sol";

// The contract allows items to be bought/sold
/// @custom:oz-upgrades-from ShopV3
contract Shop is UUPSUpgradeable, OwnableUpgradeable, IActivityPointsCaller {
  using SafeERC20 for IERC20;

  uint256 public constant MAX_STATE_READ_LENGTH = 1024;

  event AddShopItems(ShopItem[] shopItems);
  event EditShopItems(ShopItem[] shopItems);
  event RemoveShopItems(uint16[] tokenIds);
  event Buy(address buyer, address to, uint256 tokenId, uint256 quantity, uint256 price);
  event BuyBatch(address buyer, address to, uint256[] tokenIds, uint256[] quantities, uint256[] prices);
  event Sell(address seller, uint256 tokenId, uint256 quantity, uint256 price);
  event SellBatch(address seller, uint256[] tokenIds, uint256[] quantities, uint256[] prices);
  event NewAllocation(uint16 tokenId, uint256 allocation);
  event AddUnsellableItems(uint16[] tokenIds);
  event RemoveUnsellableItems(uint16[] tokenIds);
  event SetMinItemQuantityBeforeSellsAllowed(uint256 minItemQuantityBeforeSellsAllowed);
  event SetBrushDistributionPercentages(
    uint256 brushBurntPercentage,
    uint256 brushTreasuryPercentage,
    uint256 brushDevPercentage
  );
  event SetSellingCutoffDuration(uint256 duration);
  event SetPromotionDiscountPercentage(uint8 promotionDiscountPercentage);
  event BuySupporterPack(address buyer, address to, uint24 packId, uint256 totalPrice, uint16 amount);
  event SetSupporterPacks(uint24[] packIds, SupporterPack[] packs);
  event SetSupporterPackOffer(uint24 indexed packId, uint80 offeredPrice);

  error LengthMismatch();
  error LengthEmpty();
  error ItemCannotBeBought();
  error ItemDoesNotExist();
  error ShopItemDoesNotExist();
  error ShopItemAlreadyExists();
  error PriceCannotBeZero();
  error NotEnoughBrush(uint256 brushNeeded, uint256 brushAvailable);
  error MinExpectedBrushNotReached(uint256 totalBrush, uint256 minExpectedBrush);
  error LiquidatePriceIsHigherThanShop(uint256 tokenId);
  error SellingTooQuicklyAfterItemIntroduction();
  error NotEnoughAllocationRemaining(uint256 tokenId, uint256 totalSold, uint256 allocationRemaining);
  error AlreadyUnsellable();
  error AlreadySellable();
  error ItemNotSellable(uint256 tokenId);
  error PercentNotTotal100();
  error PromotionDiscountOver99();
  error SupporterPackSoldOut();
  error SupporterPackNotStarted(uint256 startTimestamp, uint256 currentTimestamp);
  error SupporterPackInsufficientRemaining(uint16 requested, uint16 remaining);
  error SupporterPackTokenNotSet();
  error SupporterPackAmountZero();
  error SupporterPackRecipientZero();
  error SupporterPackNotConfigured();
  error SupporterPackConfigurationChanged();
  error InvalidStateReadRange();

  struct ShopItem {
    uint16 tokenId;
    uint128 price;
  }

  struct TokenInfo {
    uint80 allocationRemaining;
    uint80 price;
    uint40 checkpointTimestamp; // 00:00 UTC
    bool unsellable;
  }

  struct SupporterPack {
    uint80 price; // remember this is USDC with 6 decimals
    uint16[] itemTokenIds;
    uint16[] itemQuantities;
    uint16 amountRemaining;
    uint32 startTimestamp;
    uint96 brushToGive;
  }

  struct SupporterPackOfferConfig {
    uint80 offeredPrice; // Zero disables purchases.
    uint16[] itemTokenIds;
    uint16[] itemQuantities;
    uint32 startTimestamp;
    uint96 brushToGive;
  }

  struct ShopItemState {
    uint16 tokenId;
    uint256 price;
    bool unsellable;
  }

  struct SupporterPackConfig {
    uint80 price;
    uint16[] itemTokenIds;
    uint16[] itemQuantities;
    uint32 startTimestamp;
    uint96 brushToGive;
  }

  event SetSupporterPackConfig(uint24 packId, SupporterPackConfig config);
  event RemoveSupporterPack(uint24 packId);

  mapping(uint256 tokenId => TokenInfo tokenInfo) private _tokenInfos;

  IBrushToken private _brush;
  Treasury private _treasury;
  IItemNFT private _itemNFT;
  uint16 private _numUnsellableItems;
  uint24 private _minItemQuantityBeforeSellsAllowed;
  address private _dev;
  uint8 private _brushBurntPercentage;
  uint8 private _brushTreasuryPercentage;
  uint8 private _brushDevPercentage;
  uint24 private _sellingCutoffDuration;
  mapping(uint256 itemId => uint256 price) private _shopItems;
  IActivityPoints private _activityPoints;
  uint8 private _promotionDiscountPercentage;
  mapping(uint24 packId => SupporterPack pack) private _packPrices;
  address private _supporterPackToken; // usdc
  mapping(uint24 packId => bool known) private _disabledSupporterPackOffers;

  /// @custom:oz-upgrades-unsafe-allow constructor
  constructor() {
    _disableInitializers();
  }

  function initialize(
    IBrushToken brush,
    Treasury treasury,
    address dev,
    uint24 minItemQuantityBeforeSellsAllowed,
    uint24 sellingCutoffDuration
  ) external initializer {
    __Ownable_init(_msgSender());
    __UUPSUpgradeable_init();

    _brush = brush;
    _treasury = treasury;
    _dev = dev;

    setMinItemQuantityBeforeSellsAllowed(minItemQuantityBeforeSellsAllowed);
    setSellingCutoffDuration(sellingCutoffDuration);
  }

  function getMinItemQuantityBeforeSellsAllowed() external view returns (uint24) {
    return _minItemQuantityBeforeSellsAllowed;
  }

  function getShopItemStates(uint256 startTokenId, uint256 endTokenId) external view returns (ShopItemState[] memory) {
    if (
      startTokenId >= endTokenId ||
      endTokenId > uint256(type(uint16).max) + 1 ||
      endTokenId - startTokenId > MAX_STATE_READ_LENGTH
    ) revert InvalidStateReadRange();

    uint256 count;
    for (uint256 tokenId = startTokenId; tokenId < endTokenId; ++tokenId) {
      uint256 price = _shopItems[uint16(tokenId)];
      TokenInfo memory tokenInfo = _tokenInfos[uint16(tokenId)];
      if (price != 0 || tokenInfo.unsellable) ++count;
    }

    ShopItemState[] memory states = new ShopItemState[](count);
    uint256 index;
    for (uint256 tokenId = startTokenId; tokenId < endTokenId; ++tokenId) {
      uint256 price = _shopItems[uint16(tokenId)];
      TokenInfo memory tokenInfo = _tokenInfos[uint16(tokenId)];
      if (price != 0 || tokenInfo.unsellable)
        states[index++] = ShopItemState(uint16(tokenId), price, tokenInfo.unsellable);
    }
    return states;
  }

  function liquidatePrice(uint16 tokenId) external view returns (uint256) {
    return _liquidatePrice(tokenId, _totalBrushForItem());
  }

  function liquidatePrices(uint16[] calldata tokenIds) external view returns (uint256[] memory prices) {
    uint256 length = tokenIds.length;
    if (length != 0) {
      uint256 totalBrushForItem = _totalBrushForItem();
      prices = new uint256[](length);
      for (uint256 i; i < length; ++i) {
        prices[i] = _liquidatePrice(tokenIds[i], totalBrushForItem);
      }
    }
  }

  // Buy supporter packs using USDC (remember to approve first)
  function buySupporterPack(uint24 packId, address to, uint16 amount) external {
    require(amount != 0, SupporterPackAmountZero());
    require(to != address(0), SupporterPackRecipientZero());
    require(_supporterPackToken != address(0), SupporterPackTokenNotSet());

    SupporterPack storage pack = _packPrices[packId];
    require(pack.price != 0, ShopItemDoesNotExist());
    require(pack.amountRemaining >= amount, SupporterPackInsufficientRemaining(amount, pack.amountRemaining));
    require(block.timestamp >= pack.startTimestamp, SupporterPackNotStarted(pack.startTimestamp, block.timestamp));

    // Update pack remaining
    pack.amountRemaining -= amount;

    address sender = _msgSender();
    // Pay in _supporterPackToken (USDC)
    IERC20(_supporterPackToken).safeTransferFrom(sender, address(_dev), uint256(pack.price) * amount);
    emit BuySupporterPack(sender, to, packId, pack.price * amount, amount);

    // Deliver items
    uint256[] memory itemQuantities = new uint256[](pack.itemQuantities.length);
    uint256[] memory itemTokenIds = new uint256[](pack.itemTokenIds.length);
    for (uint16 i = 0; i < pack.itemQuantities.length; ++i) {
      itemQuantities[i] = pack.itemQuantities[i] * amount;
      itemTokenIds[i] = pack.itemTokenIds[i];
    }
    _itemNFT.mintBatch(to, itemTokenIds, itemQuantities);

    // Deliver brush
    if (pack.brushToGive > 0) {
      _brush.transferFrom(_dev, to, pack.brushToGive * amount); // dev holds the brush for supporter packs (ensure Shop approved)
    }
  }

  // Buy simple items and XP boosts using brush
  function buy(address to, uint16 tokenId, uint256 quantity) external {
    uint256 price = _shopItems[tokenId];
    if (_isPromotionRunning()) {
      price = (price * (100 - _promotionDiscountPercentage)) / 100;
    }
    require(price != 0, ItemCannotBeBought());
    uint256 tokenCost = price * quantity;
    // Pay
    (address[] memory accounts, uint256[] memory amounts) = _buyDistribution(tokenCost);
    address sender = _msgSender();
    emit Buy(sender, to, tokenId, quantity, price);
    _brush.transferFromBulk(sender, accounts, amounts);
    _itemNFT.mint(to, tokenId, quantity);
    // _activityPoints.rewardBlueTickets(ActivityType.shop_evt_buy, sender, true, tokenCost / 1 ether);
  }

  function buyBatch(address to, uint256[] calldata tokenIds, uint256[] calldata quantities) external {
    require(tokenIds.length != 0, LengthEmpty());
    require(tokenIds.length == quantities.length, LengthMismatch());
    uint256 tokenCost;
    uint256[] memory prices = new uint256[](tokenIds.length);
    for (uint256 i = 0; i < tokenIds.length; ++i) {
      uint256 price = _shopItems[uint16(tokenIds[i])];
      if (_isPromotionRunning()) {
        price = (price * (100 - _promotionDiscountPercentage)) / 100;
      }
      require(price != 0, ItemCannotBeBought());
      tokenCost += price * quantities[i];
      prices[i] = price;
    }

    // Pay
    (address[] memory accounts, uint256[] memory amounts) = _buyDistribution(tokenCost);
    address sender = _msgSender();
    emit BuyBatch(sender, to, tokenIds, quantities, prices);
    _brush.transferFromBulk(sender, accounts, amounts);
    _itemNFT.mintBatch(to, tokenIds, quantities);
    // _activityPoints.rewardBlueTickets(ActivityType.shop_evt_buy, sender, true, tokenCost / 1 ether);
  }

  function sell(uint16 tokenId, uint256 quantity, uint256 minExpectedBrush) external {
    uint256 price = _liquidatePrice(tokenId, _totalBrushForItem());
    uint256 totalBrush = price * quantity;
    _sell(tokenId, quantity, price);
    require(totalBrush >= minExpectedBrush, MinExpectedBrushNotReached(totalBrush, minExpectedBrush));
    address sender = _msgSender();
    emit Sell(sender, tokenId, quantity, price);
    _treasury.spend(sender, totalBrush);
    _itemNFT.burn(sender, tokenId, quantity);
    // _activityPoints.rewardBlueTickets(ActivityType.shop_evt_sell, sender, true, totalBrush / 1 ether);
  }

  function sellBatch(uint256[] calldata tokenIds, uint256[] calldata quantities, uint256 minExpectedBrush) external {
    // check array lengths
    require(tokenIds.length != 0, LengthEmpty());
    require(tokenIds.length == quantities.length, LengthMismatch());

    uint256 totalBrush;
    uint256[] memory prices = new uint256[](tokenIds.length);
    uint256 totalBrushForItem = _totalBrushForItem();
    for (uint256 i = 0; i < tokenIds.length; ++i) {
      uint256 sellPrice = _liquidatePrice(uint16(tokenIds[i]), totalBrushForItem);
      totalBrush += sellPrice * quantities[i];
      prices[i] = sellPrice;
      _sell(tokenIds[i], quantities[i], prices[i]);
    }
    require(totalBrush >= minExpectedBrush, MinExpectedBrushNotReached(totalBrush, minExpectedBrush));
    address sender = _msgSender();
    emit SellBatch(sender, tokenIds, quantities, prices);
    _treasury.spend(sender, totalBrush);
    _itemNFT.burnBatch(sender, tokenIds, quantities);
    // _activityPoints.rewardBlueTickets(ActivityType.shop_evt_sell, sender, true, totalBrush / 1 ether);
  }

  // Does not burn!
  function _sell(uint256 tokenId, uint256 quantity, uint256 sellPrice) private {
    uint256 price = _shopItems[tokenId];
    require(price == 0 || price >= sellPrice, LiquidatePriceIsHigherThanShop(tokenId));

    // A period of no selling allowed for a newly minted item
    require(
      _itemNFT.getTimestampFirstMint(tokenId) + _sellingCutoffDuration <= block.timestamp,
      SellingTooQuicklyAfterItemIntroduction()
    );

    // Check if tokenInfo checkpoint is older than 24 hours
    TokenInfo storage tokenInfo = _tokenInfos[tokenId];
    require(!tokenInfo.unsellable, ItemNotSellable(tokenId));

    uint256 allocationRemaining;
    if (_hasNewDailyData(tokenInfo.checkpointTimestamp)) {
      uint256 numItems = _getNumItems();
      // New day, reset max allocation can be sold
      allocationRemaining = _treasury.totalClaimable(address(this)) / numItems;
      tokenInfo.checkpointTimestamp = uint40((block.timestamp / 1 days) * 1 days);
      tokenInfo.price = uint80(sellPrice);
      emit NewAllocation(uint16(tokenId), allocationRemaining);
    } else {
      allocationRemaining = tokenInfo.allocationRemaining;
    }

    uint256 totalSold = quantity * sellPrice;
    require(allocationRemaining >= totalSold, NotEnoughAllocationRemaining(tokenId, totalSold, allocationRemaining));
    tokenInfo.allocationRemaining = uint80(allocationRemaining - totalSold);
  }

  function _liquidatePrice(uint16 tokenId, uint256 totalBrushPerItem) private view returns (uint80 price) {
    TokenInfo storage tokenInfo = _tokenInfos[tokenId];
    uint256 totalOfThisItem = _itemNFT.totalSupply(tokenId);
    if (_hasNewDailyData(tokenInfo.checkpointTimestamp)) {
      if (totalOfThisItem != 0) {
        price = uint80(totalBrushPerItem / totalOfThisItem);
      }
    } else {
      price = uint80(tokenInfo.price);
    }

    if (totalOfThisItem < _minItemQuantityBeforeSellsAllowed || tokenInfo.unsellable) {
      // Needs to have a minimum of an item before any can be sold, and the item must be sellable
      price = 0;
    }
  }

  function _buyDistribution(
    uint256 tokenCost
  ) private view returns (address[] memory accounts, uint256[] memory amounts) {
    accounts = new address[](3);
    amounts = new uint256[](3);
    amounts[0] = (tokenCost * _brushBurntPercentage) / 100;
    amounts[1] = (tokenCost * _brushTreasuryPercentage) / 100;
    amounts[2] = (tokenCost * _brushDevPercentage) / 100;
    accounts[0] = address(0);
    accounts[1] = address(_treasury);
    accounts[2] = _dev;
  }

  function _getNumItems() private view returns (uint256) {
    uint256 totalSupply = _itemNFT.totalSupply();
    uint16 numUnsellableItems = _numUnsellableItems;
    return (numUnsellableItems >= totalSupply) ? totalSupply : totalSupply - numUnsellableItems;
  }

  function _totalBrushForItem() private view returns (uint256) {
    return _treasury.totalClaimable(address(this)) / _getNumItems();
  }

  function _addBuyableItem(ShopItem calldata buyableItem) private {
    // Check item exists
    require(_itemNFT.exists(buyableItem.tokenId), ItemDoesNotExist());
    require(_shopItems[buyableItem.tokenId] == 0, ShopItemAlreadyExists());
    require(buyableItem.price != 0, PriceCannotBeZero());
    _shopItems[buyableItem.tokenId] = buyableItem.price;
  }

  function _hasNewDailyData(uint256 checkpointTimestamp) private view returns (bool) {
    return (block.timestamp / 1 days) * 1 days >= checkpointTimestamp + 1 days;
  }

  function _isPromotionRunning() private view returns (bool) {
    return ((block.timestamp / 1 weeks) % 3) == 2 && ((block.timestamp / 1 days) % 7) < 4;
  }

  function tokenInfos(uint16 tokenId) external view returns (TokenInfo memory tokenInfo) {
    return _tokenInfos[tokenId];
  }

  function shopItems(uint16 tokenId) external view returns (uint256 price) {
    return _shopItems[tokenId];
  }

  // Every third week since unix epoch, for 4 days, a promotion is running where items are cheaper (Thursday to Sunday)
  function isPromotionRunning() external view returns (bool) {
    return _isPromotionRunning();
  }

  function addBuyableItems(ShopItem[] calldata buyableItems) external onlyOwner {
    for (uint256 i; i < buyableItems.length; ++i) {
      _addBuyableItem(buyableItems[i]);
    }
    emit AddShopItems(buyableItems);
  }

  function setPromotionDiscountPercentage(uint8 promotionDiscountPercentage) external onlyOwner {
    require(promotionDiscountPercentage < 100, PromotionDiscountOver99());
    _promotionDiscountPercentage = promotionDiscountPercentage;
    emit SetPromotionDiscountPercentage(promotionDiscountPercentage);
  }

  function editItems(ShopItem[] calldata itemsToEdit) external onlyOwner {
    for (uint256 i; i < itemsToEdit.length; ++i) {
      require(_shopItems[itemsToEdit[i].tokenId] != 0, ShopItemDoesNotExist());
      _shopItems[itemsToEdit[i].tokenId] = itemsToEdit[i].price;
    }
    emit EditShopItems(itemsToEdit);
  }

  function removeItems(uint16[] calldata tokenIds) external onlyOwner {
    for (uint256 i; i < tokenIds.length; ++i) {
      uint16 tokenId = tokenIds[i];
      require(_shopItems[tokenId] != 0, ShopItemDoesNotExist());
      delete _shopItems[tokenId];
    }
    emit RemoveShopItems(tokenIds);
  }

  function addUnsellableItems(uint16[] calldata itemTokenIds) external onlyOwner {
    for (uint256 i; i < itemTokenIds.length; ++i) {
      uint16 tokenId = itemTokenIds[i];
      TokenInfo storage tokenInfo = _tokenInfos[tokenId];
      require(!tokenInfo.unsellable, AlreadyUnsellable());
      require(_itemNFT.exists(tokenId), ItemDoesNotExist());
      tokenInfo.unsellable = true;
    }
    _numUnsellableItems += uint16(itemTokenIds.length);
    emit AddUnsellableItems(itemTokenIds);
  }

  function removeUnsellableItems(uint16[] calldata itemTokenIds) external onlyOwner {
    for (uint256 i; i < itemTokenIds.length; ++i) {
      TokenInfo storage tokenInfo = _tokenInfos[itemTokenIds[i]];
      require(tokenInfo.unsellable, AlreadySellable());
      tokenInfo.unsellable = false;
    }
    _numUnsellableItems -= uint16(itemTokenIds.length);
    emit RemoveUnsellableItems(itemTokenIds);
  }

  function setItemNFT(IItemNFT itemNFT) external onlyOwner {
    _itemNFT = itemNFT;
  }

  // TODO: Remove once on prod
  function setActivityPoints(address activityPoints) external override onlyOwner {
    _activityPoints = IActivityPoints(activityPoints);
  }

  function setMinItemQuantityBeforeSellsAllowed(uint24 minItemQuantityBeforeSellsAllowed) public onlyOwner {
    _minItemQuantityBeforeSellsAllowed = minItemQuantityBeforeSellsAllowed;
    emit SetMinItemQuantityBeforeSellsAllowed(minItemQuantityBeforeSellsAllowed);
  }

  function setBrushDistributionPercentages(
    uint8 brushBurntPercentage,
    uint8 brushTreasuryPercentage,
    uint8 brushDevPercentage
  ) external onlyOwner {
    require(brushBurntPercentage + brushTreasuryPercentage + brushDevPercentage == 100, PercentNotTotal100());

    _brushBurntPercentage = brushBurntPercentage;
    _brushTreasuryPercentage = brushTreasuryPercentage;
    _brushDevPercentage = brushDevPercentage;
    emit SetBrushDistributionPercentages(brushBurntPercentage, brushTreasuryPercentage, brushDevPercentage);
  }

  function setSellingCutoffDuration(uint24 duration) public onlyOwner {
    _sellingCutoffDuration = duration;
    emit SetSellingCutoffDuration(duration);
  }

  function setDevAddress(address dev) external onlyOwner {
    _dev = dev;
  }

  function setSupporterPackToken(address supporterPackToken) external onlyOwner {
    _supporterPackToken = supporterPackToken;
  }

  function getSupporterPackConfig(uint24 packId) external view returns (SupporterPackConfig memory config) {
    SupporterPack storage pack = _packPrices[packId];
    if (pack.price == 0) return config;
    return
      SupporterPackConfig(pack.price, pack.itemTokenIds, pack.itemQuantities, pack.startTimestamp, pack.brushToGive);
  }

  /// @notice Returns the configuration of a known pack, including disabled packs, without remaining inventory.
  /// @dev A false `configured` value does not prove that the ID was never used.
  function getSupporterPackOfferConfig(
    uint24 packId
  ) public view returns (bool configured, SupporterPackOfferConfig memory config) {
    SupporterPack storage pack = _packPrices[packId];
    config = SupporterPackOfferConfig(
      pack.price,
      pack.itemTokenIds,
      pack.itemQuantities,
      pack.startTimestamp,
      pack.brushToGive
    );
    configured =
      pack.price != 0 ||
      pack.itemTokenIds.length != 0 ||
      pack.itemQuantities.length != 0 ||
      pack.startTimestamp != 0 ||
      pack.brushToGive != 0 ||
      _disabledSupporterPackOffers[packId];
  }

  /// @notice Scan [start, end), at most 1024 IDs. Sold-out packs remain configured.
  function getSupporterPackIds(uint256 start, uint256 end) external view returns (uint24[] memory ids) {
    require(
      start <= end && end <= uint256(type(uint24).max) + 1 && end - start <= MAX_STATE_READ_LENGTH,
      InvalidStateReadRange()
    );
    ids = new uint24[](end - start);
    uint256 count;
    for (uint256 id = start; id < end; ++id) {
      if (_packPrices[uint24(id)].price != 0) ids[count++] = uint24(id);
    }
    assembly ("memory-safe") {
      mstore(ids, count)
    }
  }

  /// @notice Update configuration without replenishing inventory, including after removal.
  /// @dev A new ID has zero inventory. Use the explicit inventory-bearing legacy setter to provision it.
  function setSupporterPackConfig(uint24 packId, SupporterPackConfig calldata config) external onlyOwner {
    require(config.price != 0, PriceCannotBeZero());
    require(config.itemTokenIds.length == config.itemQuantities.length, LengthMismatch());
    SupporterPack storage pack = _packPrices[packId];
    pack.price = config.price;
    pack.itemTokenIds = config.itemTokenIds;
    pack.itemQuantities = config.itemQuantities;
    pack.startTimestamp = config.startTimestamp;
    pack.brushToGive = config.brushToGive;
    delete _disabledSupporterPackOffers[packId];
    emit SetSupporterPackConfig(packId, config);
  }

  function removeSupporterPack(uint24 packId) external onlyOwner {
    require(_packPrices[packId].price != 0, ShopItemDoesNotExist());
    // Price is the purchase gate. Keep inventory so reconfiguration cannot replenish it.
    _packPrices[packId].price = 0;
    _disabledSupporterPackOffers[packId] = true;
    emit RemoveSupporterPack(packId);
  }

  /// @notice Updates only the offered price of a known pack. Zero disables purchases.
  /// @param expectedConfigHash The hash of `abi.encode(config)` from `getSupporterPackOfferConfig`.
  function setSupporterPackOffer(uint24 packId, uint80 offeredPrice, bytes32 expectedConfigHash) external onlyOwner {
    (bool configured, SupporterPackOfferConfig memory config) = getSupporterPackOfferConfig(packId);
    require(configured, SupporterPackNotConfigured());
    require(keccak256(abi.encode(config)) == expectedConfigHash, SupporterPackConfigurationChanged());

    // A disabled legacy record can otherwise become indistinguishable from an empty slot.
    _disabledSupporterPackOffers[packId] = offeredPrice == 0;
    _packPrices[packId].price = offeredPrice;
    emit SetSupporterPackOffer(packId, offeredPrice);
  }

  /// @dev Legacy full-record setter. It can replace remaining inventory and is not for reconciliation.
  function setSupporterPacks(uint24[] calldata packIds, SupporterPack[] calldata packs) external onlyOwner {
    require(packIds.length == packs.length, LengthMismatch());
    for (uint256 i; i < packIds.length; ++i) {
      delete _disabledSupporterPackOffers[packIds[i]];
      _packPrices[packIds[i]] = packs[i];
    }
    emit SetSupporterPacks(packIds, packs);
  }

  // solhint-disable-next-line no-empty-blocks
  function _authorizeUpgrade(address newImplementation) internal override onlyOwner {}
}
