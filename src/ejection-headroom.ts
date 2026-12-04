import type { Decimal as DecimalType } from "decimal.js-light";

import { bn, D9d, D18n, D27d, D27n, ONE } from "./numbers";
import { PriceRange, RebalanceLimits, WeightRange } from "./types";
import { Decimal } from "./utils";

// RebalancingLib.MAX_TOKEN_BUY_AMOUNT
const MAX_TOKEN_BUY_AMOUNT = 10n ** 36n;

const BINARY_SEARCH_STEPS = 64;

const min = (a: bigint, b: bigint): bigint => (a < b ? a : b);
const ceilDiv = (a: bigint, b: bigint): bigint => (a + b - 1n) / b;

export interface EjectionHeadroomParams {
  inRebalance: boolean[];
  ejected: boolean[]; // tokens being sold to zero
  assets: bigint[]; // {tok}
  supply: bigint; // {share}
  prices: DecimalType[]; // {USD/wholeTok}
  priceError: DecimalType[]; // {1}
  decimalScale: DecimalType[]; // {tok/wholeTok}
  auctionPrices: PriceRange[]; // D27{nanoUSD/tok}
  maxAuctionSizes?: bigint[]; // {tok}; 5.0.0+
  rebalanceLimits: RebalanceLimits; // D18{BU/share}
  weightBounds: WeightRange[]; // D27{tok/BU}
}

/**
 * Add buy headroom so that tokens being sold to zero can be sold in full in a final-stage EJECT round
 *
 * Buy capacity is weights.low * limits.low. Auctions open above spot, so an ejected token that clears early
 * returns more buy tokens than spot implies and can exhaust capacity before its balance reaches zero. The
 * token then stays in the basket, and since openAuction() permanently narrows the rebalance, later rounds
 * cannot widen capacity again.
 *
 * Simulates RebalancingLib.getBid() with every bid at the highest pair price the auction can reach within the
 * declared price error, and raises buy capacity only by the amount that is missing:
 *   1. weights.low of tokens already in deficit, by a common factor, each within its on-chain range
 *   2. limits.low, within the rebalance range
 * Tokens that are not in deficit keep their sell floors, so their surpluses remain sellable in the next round.
 *
 * Mutates `newLimits` and `newWeights` in place.
 *
 * @returns {tok} Balance of each token that still cannot be sold; nonzero only if the on-chain ranges are too narrow
 */
export const applyEjectionHeadroom = (
  params: EjectionHeadroomParams,
  newLimits: RebalanceLimits,
  newWeights: WeightRange[],
): bigint[] => {
  const { inRebalance, assets, supply, weightBounds, rebalanceLimits } = params;
  const len = assets.length;

  // D27{nanoUSD/tok} = {USD/wholeTok} * {nanoUSD/USD} * D27 / {tok/wholeTok}
  const toD27 = (usd: DecimalType, i: number): bigint => bn(usd.mul(D9d).mul(D27d).div(params.decimalScale[i]));

  // D27{nanoUSD/tok} highest sell price and lowest buy price that fills are sized for:
  // the auction price range, but no wider than the declared price error around spot
  const sizingPrices: PriceRange[] = params.auctionPrices.map((range: PriceRange, i: number) => {
    if (!inRebalance[i] || params.priceError[i].gte(ONE)) {
      return range;
    }

    const lowWithinError = toD27(params.prices[i].mul(ONE.sub(params.priceError[i])), i);
    const highWithinError = toD27(params.prices[i].div(ONE.sub(params.priceError[i])), i);

    return {
      low: range.low > lowWithinError ? range.low : lowWithinError,
      high: range.high < highWithinError ? range.high : highWithinError,
    };
  });

  const maxSize = (i: number): bigint => (params.maxAuctionSizes ? params.maxAuctionSizes[i] : MAX_TOKEN_BUY_AMOUNT);

  // {tok} mirrors RebalancingLib.getBid()
  const buyAvailable = (limits: RebalanceLimits, weights: WeightRange[], bals: bigint[], j: number): bigint => {
    const buyLimitBal = (((limits.low * weights[j].low) / D18n) * supply) / D27n;
    const available = buyLimitBal > bals[j] ? buyLimitBal - bals[j] : 0n;
    return min(min(available, maxSize(j)), MAX_TOKEN_BUY_AMOUNT);
  };

  // {tok} mirrors RebalancingLib.getBid()
  const sellAvailable = (limits: RebalanceLimits, weights: WeightRange[], bals: bigint[], i: number): bigint => {
    const sellLimitBal = ceilDiv(ceilDiv(limits.high * weights[i].high, D18n) * supply, D27n);
    const available = bals[i] > sellLimitBal ? bals[i] - sellLimitBal : 0n;
    return min(available, maxSize(i));
  };

  const isEjected = (i: number): boolean => params.ejected[i];

  // {tok} balance of each ejected token left after every possible fill at sizing prices
  // kept-token surpluses sell first, as the worst case for the ejection
  const getUnsellable = (limits: RebalanceLimits, weights: WeightRange[]): bigint[] => {
    const bals = [...assets];
    const buyRemaining = bals.map((_, j: number) => (inRebalance[j] ? buyAvailable(limits, weights, bals, j) : 0n));

    const sellers = [...Array(len).keys()].filter((i: number) => inRebalance[i]);
    sellers.sort((a: number, b: number) => Number(isEjected(a)) - Number(isEjected(b)));

    for (const i of sellers) {
      let sellRemaining = sellAvailable(limits, weights, bals, i);

      for (let j = 0; j < len && sellRemaining > 0n; j++) {
        if (j == i || buyRemaining[j] == 0n) {
          continue;
        }

        // D27{buyTok/sellTok}
        const price = ceilDiv(sizingPrices[i].high * D27n, sizingPrices[j].low);

        // {sellTok}
        const sellAmount = min(sellRemaining, (buyRemaining[j] * D27n) / price);
        if (sellAmount == 0n) {
          continue;
        }

        // {buyTok}
        const bidAmount = ceilDiv(sellAmount * price, D27n);

        sellRemaining -= sellAmount;
        bals[i] -= sellAmount;
        buyRemaining[j] -= bidAmount;
      }
    }

    return bals.map((bal: bigint, i: number) => (isEjected(i) ? bal : 0n));
  };

  const isSellable = (limits: RebalanceLimits, weights: WeightRange[]): boolean =>
    getUnsellable(limits, weights).every((bal: bigint) => bal == 0n);

  if (isSellable(newLimits, newWeights)) {
    return getUnsellable(newLimits, newWeights);
  }

  // === 1. weights of tokens already in deficit ===

  const deficitIndices = [...Array(len).keys()].filter(
    (j: number) =>
      inRebalance[j] &&
      !isEjected(j) &&
      newWeights[j].low > 0n &&
      newWeights[j].low < weightBounds[j].high &&
      buyAvailable(newLimits, newWeights, assets, j) > 0n,
  );

  const weightsAt = (factor: DecimalType): WeightRange[] =>
    newWeights.map((weight: WeightRange, j: number) => {
      if (!deficitIndices.includes(j)) {
        return weight;
      }

      // D27{tok/BU}
      let low = bn(new Decimal(weight.low.toString()).mul(factor).toDecimalPlaces(0, Decimal.ROUND_UP));
      if (low > weightBounds[j].high) {
        low = weightBounds[j].high;
      }

      const spot = weight.spot > low ? weight.spot : low;
      return { low, spot, high: weight.high > spot ? weight.high : spot };
    });

  let weights = newWeights;

  if (deficitIndices.length > 0) {
    // {1} enough to put every deficit token at its upper bound
    const maxFactor = deficitIndices
      .map((j: number) => new Decimal(weightBounds[j].high.toString()).div(newWeights[j].low.toString()))
      .reduce((a, b) => (a.gt(b) ? a : b));

    weights = weightsAt(maxFactor);

    if (isSellable(newLimits, weights)) {
      // geometric: deferred weight ranges reach MAX_WEIGHT, so the factor can span many orders of magnitude
      let lo = ONE;
      let hi = maxFactor;
      for (let step = 0; step < BINARY_SEARCH_STEPS; step++) {
        const mid = lo.mul(hi).sqrt();
        if (isSellable(newLimits, weightsAt(mid))) {
          hi = mid;
        } else {
          lo = mid;
        }
      }

      weights = weightsAt(hi);
    }
  }

  // === 2. limits ===

  const limitsAt = (low: bigint): RebalanceLimits => {
    const spot = newLimits.spot > low ? newLimits.spot : low;
    return { low, spot, high: newLimits.high > spot ? newLimits.high : spot };
  };

  let limits: RebalanceLimits = newLimits;

  if (!isSellable(limits, weights) && rebalanceLimits.high > newLimits.low) {
    limits = limitsAt(rebalanceLimits.high);

    if (isSellable(limits, weights)) {
      let lo = newLimits.low;
      let hi = rebalanceLimits.high;
      while (hi - lo > 1n) {
        const mid = (lo + hi) / 2n;
        if (isSellable(limitsAt(mid), weights)) {
          hi = mid;
        } else {
          lo = mid;
        }
      }

      limits = limitsAt(hi);
    }
  }

  newLimits.low = limits.low;
  newLimits.spot = limits.spot;
  newLimits.high = limits.high;

  weights.forEach((weight: WeightRange, j: number) => {
    newWeights[j] = weight;
  });

  return getUnsellable(newLimits, newWeights);
};
