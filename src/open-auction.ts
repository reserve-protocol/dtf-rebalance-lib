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

  // {0, 1, MAX_WEIGHT} is the 5.0.0 deferWeights placeholder for a zero target, see getStartRebalance()
  // a zero target ejects the token in getOpenAuction(); to keep it instead, pass a nonzero target there
  const isPlaceholder = _initialWeights.map(
    (weight: WeightRange) => weight.low == 0n && weight.spot == 1n && weight.high == D27n * D27n,
  );

  const totalValue = vals.reduce((a, b, i) => (isPlaceholder[i] ? a : a.add(b)), new Decimal(0));
  if (totalValue.lte(0)) {
    // e.g. real weights of 1, which read as placeholders
    throw new Error("no token has a target weight: pass the intended target basket to getOpenAuction() instead");
  }

  // D18{1} = {USD/wholeBU} / {USD/wholeBU} * D18
  // a token with a target never rounds to zero, which would eject it
  return vals.map((val: DecimalType, i: number) => {
    if (isPlaceholder[i]) {
      return 0n;
    }

    const portion = bn(val.div(totalValue).mul(D18d));
    return portion == 0n && val.gt(0) ? 1n : portion;
  });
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
 * @param _targetBasket D18{1} Result of calling `getTargetBasket()`, or the intended target; from 5.0.0, a zero entry ejects the token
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
