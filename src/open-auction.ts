import { Decimal } from "./utils";

import type { Decimal as DecimalType } from "decimal.js-light";

import { bn, D9d, D18d, D27n } from "./numbers";
import { AuctionMetrics, FolioVersion, OpenAuctionArgs, WeightRange } from "./types";

import { Rebalance as Rebalance_4_0_0 } from "./4.0.0/types";
import { Rebalance as Rebalance_5_0_0 } from "./5.0.0/types";
import { Rebalance as Rebalance_6_0_0 } from "./6.0.0/types";

import { getOpenAuction as getOpenAuction_4_0_0 } from "./4.0.0/open-auction";
import { getOpenAuction as getOpenAuction_5_0_0 } from "./5.0.0/open-auction";
import { getOpenAuction as getOpenAuction_6_0_0 } from "./6.0.0/open-auction";

// {1} Largest share of basket value a spot weight of 1 can hold and still be read as a removal placeholder
// a removal is far more likely than a target that rounds to a weight of exactly 1; above this share, a single weight
// unit is too coarse to tell them apart. Callers that know the proposal's target basket should pass it directly.
const REMOVAL_PLACEHOLDER_MAX_PORTION = new Decimal("1e-3");

/**
 * Generator for the `_targetBasket` parameter
 *
 * Depending on the usecase, pass either:
 * - TRACKING: CURRENT prices
 * - NATIVE: HISTORICAL prices
 *
 * @param _initialWeights D27{tok/BU} The initial historical weights emitted in the RebalanceStarted event
 * @param _prices {USD/wholeTok} either CURRENT or HISTORICAL prices
 * @returns D18{1} The target basket
 */
export const getTargetBasket = (
  _initialWeights: WeightRange[],
  _prices: number[],
  _decimals: bigint[],
  debug?: boolean,
): bigint[] => {
  if (debug === undefined) {
    debug = true;
  }

  if (debug) {
    console.log("getTargetBasket", _initialWeights, _prices, _decimals);
  }

  if (_initialWeights.length != _prices.length) {
    throw new Error("length mismatch");
  }

  const vals = _initialWeights.map((initialWeight: WeightRange, i: number) => {
    if (_prices[i] <= 0) {
      throw new Error(`missing price for token index ${i}`);
    }

    const price = new Decimal(_prices[i]);
    const decimalScale = new Decimal(`1e${_decimals[i]}`);

    // {USD/wholeBU} = D27{tok/BU} * {BU/wholeBU} / {tok/wholeTok} / D27 * {USD/wholeTok}
    return new Decimal(initialWeight.spot.toString()).div(decimalScale).mul(price).div(D9d);
  });

  const totalValue = vals.reduce((a, b) => a.add(b));

  // {0, 1, MAX_WEIGHT} is the 5.0.0 deferWeights placeholder for a removal, see getStartRebalance(), but also a
  // deferred target that rounds to a spot weight of 1: treat it as a removal unless it would hold a material share
  const isRemoval = vals.map(
    (val: DecimalType, i: number) =>
      _initialWeights[i].low == 0n &&
      _initialWeights[i].spot == 1n &&
      _initialWeights[i].high == D27n * D27n &&
      val.div(totalValue).lt(REMOVAL_PLACEHOLDER_MAX_PORTION),
  );

  const keptValue = vals.reduce((a, b, i) => (isRemoval[i] ? a : a.add(b)), new Decimal(0));

  // D18{1} = {USD/wholeBU} / {USD/wholeBU} * D18
  return vals.map((val: DecimalType, i: number) => (isRemoval[i] ? 0n : bn(val.div(keptValue).mul(D18d))));
};

/**
 * Get the values needed to call `folio.openAuction()` as the AUCTION_LAUNCHER
 *
 * Non-AUCTION_LAUNCHERs should use `folio.openAuctionUnrestricted()`
 *
 * @param version The version of the Folio, MUST match `_rebalance` type
 * @param _rebalance The result of calling folio.getRebalance(), today
 * @param _supply {share} The totalSupply() of the basket, today
 * @param _initialSupply {share} The totalSupply() at time rebalance was first proposed
 * @param _initialAssets {tok} Initial asset balances in the Folio, e.g result of folio.totalAssets() at time rebalance was first proposed
 * @param _targetBasket D18{1} Result of calling `getTargetBasket()`
 * @param _assets {tok} Current asset balances in the Folio, e.g result of folio.totalAssets(), today
 * @param _decimals Decimals of each token
 * @param _prices {USD/wholeTok} USD prices for each *whole* token, today
 * @param _priceError {1} Price error to use for each token during auction pricing; should be smaller than price error during startRebalance
 * @param _finalStageAt {1} The % rebalanced from the initial Folio to determine when is the final stage of the rebalance
 *
 * @return OpenAuctionArgs
 * @return AuctionMetrics
 */
export const getOpenAuction = (
  version: FolioVersion,
  _rebalance: Rebalance_6_0_0 | Rebalance_5_0_0 | Rebalance_4_0_0,
  _supply: bigint,
  _initialSupply: bigint,
  _initialAssets: bigint[] = [],
  _targetBasket: bigint[] = [],
  _assets: bigint[],
  _decimals: bigint[],
  _prices: number[],
  _priceError: number[],
  _finalStageAt: number,
  debug?: boolean,
  _auctionLength?: bigint,
): [OpenAuctionArgs, AuctionMetrics] => {
  if (debug) {
    console.log("getOpenAuction version", version);
  }

  switch (version) {
    case FolioVersion.V4:
      return getOpenAuction_4_0_0(
        _rebalance as Rebalance_4_0_0,
        _supply,
        _initialSupply,
        _initialAssets,
        _targetBasket,
        _assets,
        _decimals,
        _prices,
        _priceError,
        _finalStageAt,
        debug,
      );
    case FolioVersion.V5:
      return getOpenAuction_5_0_0(
        _rebalance as Rebalance_5_0_0,
        _supply,
        _initialSupply,
        _initialAssets,
        _targetBasket,
        _assets,
        _decimals,
        _prices,
        _priceError,
        _finalStageAt,
        debug,
      );
    case FolioVersion.V6:
      return getOpenAuction_6_0_0(
        _rebalance as Rebalance_6_0_0,
        _supply,
        _initialSupply,
        _initialAssets,
        _targetBasket,
        _assets,
        _decimals,
        _prices,
        _priceError,
        _finalStageAt,
        debug,
        _auctionLength,
      );
    default:
      throw new Error(`unsupported version: ${version}`);
  }
};
