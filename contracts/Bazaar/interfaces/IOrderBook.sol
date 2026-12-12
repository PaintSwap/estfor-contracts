// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {IERC1155} from "@openzeppelin/contracts/token/ERC1155/IERC1155.sol";
import {IERC1155Receiver} from "@openzeppelin/contracts/token/ERC1155/IERC1155Receiver.sol";
import {BokkyPooBahsRedBlackTreeLibrary} from "../BokkyPooBahsRedBlackTreeLibrary.sol";

interface IOrderBook is IERC1155Receiver {
  enum OrderSide {
    Buy,
    Sell
  }

  struct TokenIdInfo {
    uint128 tick;
    uint128 minQuantity;
  }

  struct LimitOrder {
    OrderSide side;
    uint256 tokenId;
    uint256 price;
    uint24 quantity;
  }

  struct MarketOrder {
    OrderSide side;
    uint256 tokenId;
    uint24 quantity;
    uint256 totalCost;
  }

  struct CancelOrder {
    OrderSide side;
    uint256 tokenId;
    uint256 price;
  }

  struct ClaimableTokenInfo {
    address maker;
    uint80 amount;
    uint16 tokenId;
  }

  // A helper type for a view function to return orders
  struct Order {
    address maker;
    uint24 quantity;
    uint40 id;
  }

  event AddedToBook(address maker, OrderSide side, uint256 orderId, uint256 tokenId, uint256 price, uint256 quantity);
  event OrdersMatched(address taker, uint256[] orderIds, uint256[] quantities);
  event OrdersCancelled(address maker, uint256[] orderIds);
  event OrdersTransferred(address indexed from, address indexed to, uint40[] orderIds);
  event FailedToAddToBook(address maker, OrderSide side, uint256 tokenId, uint256 price, uint256 quantity);
  event ClaimedTokens(address user, uint256[] orderIds, uint256 amount);
  event ClaimedNFTs(address user, uint256[] orderIds, uint256[] tokenIds, uint256[] amounts);
  event SetTokenIdInfos(uint256[] tokenIds, TokenIdInfo[] tokenInfos);
  event RegisteredTokenId(uint256 tokenId);
  event RemovedTokenIdInfos(uint256[] tokenIds);
  event SetMaxOrdersPerPriceLevel(uint256 maxOrdesrsPerPrice);
  event SetFees(address devAddr, uint256 devFee, uint256 burntFee);

  error ZeroAddress();
  error DevFeeNotSet();
  error DevFeeTooHigh();
  error NotERC1155();
  error NoQuantity();
  error OrderNotFound(uint256 orderId, uint256 price);
  error OrderNotFoundInTree(uint256 orderId, uint256 price);
  error PriceNotMultipleOfTick(uint256 tick);
  error TokenDoesntExist(uint256 tokenId);
  error PriceZero();
  error LengthMismatch();
  error NotMaker();
  error InvalidRecoveryAddress();
  error InvalidOrderCount();
  error NothingToClaim();
  error TooManyOrdersHit();
  error MaxOrdersNotMultipleOfOrdersInSegment();
  error TickCannotBeChanged();
  error InvalidTokenIdRange();
  error TokenHasOpenOrders(uint256 tokenId);
  error ClaimingTooManyOrders();
  error ClaimableAmountTooHigh();
  error FailedToTakeFromBook(address taker, OrderSide side, uint256 tokenId, uint256 quantityRemaining);
  error TotalCostConditionNotMet();

  function initialize(
    IERC1155 nft,
    address token,
    address devAddr,
    uint16 devFee,
    uint8 burntFee,
    uint16 maxOrdersPerPrice
  ) external;

  function marketOrder(MarketOrder calldata order) external;

  function limitOrders(LimitOrder[] calldata orders) external;

  function cancelOrders(uint256[] calldata orderIds, CancelOrder[] calldata cancelClaimableTokenInfos) external;

  /// @notice Transfer the maker's cancellation rights and all existing and future claims without moving escrow.
  function adminTransferOrders(address from, address to, uint40[] calldata orderIds) external;

  function cancelAndMakeLimitOrders(
    uint256[] calldata orderIds,
    CancelOrder[] calldata orders,
    LimitOrder[] calldata newOrders
  ) external;

  function claimTokens(uint256[] calldata _orderIds) external;

  function claimNFTs(uint256[] calldata orderIds) external;

  function claimAll(uint256[] calldata coinOrderIds, uint256[] calldata nftOrderIds) external;

  function tokensClaimable(uint40[] calldata orderIds) external view returns (uint256 amount);

  function nftsClaimable(uint40[] calldata orderIds) external view returns (uint256[] memory amounts);

  function getHighestBid(uint256 tokenId) external view returns (uint72);

  function getLowestAsk(uint256 tokenId) external view returns (uint72);

  function getNode(
    OrderSide side,
    uint256 tokenId,
    uint256 price
  ) external view returns (BokkyPooBahsRedBlackTreeLibrary.Node memory);

  function nodeExists(OrderSide side, uint256 tokenId, uint256 price) external view returns (bool);

  function getTokenIdInfo(uint256 tokenId) external view returns (TokenIdInfo memory);

  function getKnownTokenIds(uint256 start, uint256 end) external view returns (uint256[] memory tokenIds);

  function getTokenIdDiscoveryState() external view returns (uint256 count, bool complete);

  function getImmutableTick(uint256 tokenId) external view returns (uint128);

  function registerTokenIds(uint256[] calldata tokenIds) external;

  function removeTokenIdInfos(uint256[] calldata tokenIds) external;

  function getClaimableTokenInfo(uint40 _orderId) external view returns (ClaimableTokenInfo memory);

  function allOrdersAtPrice(
    OrderSide side,
    uint256 tokenId,
    uint256 price
  ) external view returns (Order[] memory orderBookEntries);

  function updateRoyaltyFee() external;

  function setMaxOrdersPerPrice(uint16 maxOrdersPerPrice) external payable;

  function setTokenIdInfos(uint256[] calldata tokenIds, TokenIdInfo[] calldata tokenIdInfos) external payable;

  function setFees(address devAddr, uint16 devFee, uint8 burntFee) external;
}
