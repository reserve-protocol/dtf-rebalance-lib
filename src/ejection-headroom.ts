import type { Decimal as DecimalType } from "decimal.js-light";

import { bn, D9d, D18n, D27d, D27n, ONE, ZERO } from "./numbers";
import { PriceRange, RebalanceLimits, WeightRange } from "./types";
import { Decimal } from "./utils";

const BINARY_SEARCH_STEPS = 64;

// {1} Largest raise of a buy floor committed while several kept tokens could absorb it
// A raised floor is permanent: if bidders deliver one buy token over another, the overfilled token cannot be sold back
// to target in the next round. Larger raises wait for fills to shrink the ejected remainder first.
const MAX_SHARED_HEADROOM = new Decimal("1e-3");

const min = (a: bigint, b: bigint): bigint => (a < b ? a : b);
const ceilDiv = (a: bigint, b: bigint): bigint => (a + b - 1n) / b;

// {1} (to - from) / from; a raise from zero counts as 100%
const relativeRaise = (from: bigint, to: bigint): DecimalType =>
  from == 0n ? ONE : new Decimal((to - from).toString()).div(from.toString());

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
 * Capacity is sized for what this auction can sell: whatever maxAuctionSize leaves behind clears in a later
 * EJECT round, which sizes its own headroom.
 *
 * Raised floors are permanent. With several kept tokens, headroom above MAX_SHARED_HEADROOM is not committed: the
 * round sizes at spot, and since EJECT rounds keep the high side open, a later round adds headroom for what is left.
 *
 * Mutates `newLimits` and `newWeights` in place.
 *
 * @returns {tok} Balance of each ejected token that cannot clear at sizing prices even with the most headroom the
 *          on-chain ranges allow, across any number of auctions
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
  // the auction price range, but no wider than the declared price error around spot (if any)
  const sizingPrices: PriceRange[] = params.auctionPrices.map((range: PriceRange, i: number) => {
    if (!inRebalance[i] || params.priceError[i].lte(ZERO) || params.priceError[i].gte(ONE)) {
      return range;
    }

    const lowWithinError = toD27(params.prices[i].mul(ONE.sub(params.priceError[i])), i);
    const highWithinError = toD27(params.prices[i].div(ONE.sub(params.priceError[i])), i);

    return {
      low: range.low > lowWithinError ? range.low : lowWithinError,
      high: range.high < highWithinError ? range.high : highWithinError,
    };
  });

  // {tok} cumulative per-auction size cap (5.0.0+), or none when simulating every remaining auction at once
  // RebalancingLib.MAX_TOKEN_BUY_AMOUNT applies per bid and does not limit the total
  const sizeCap = (i: number, sizeCaps: boolean): bigint | undefined =>
    sizeCaps && params.maxAuctionSizes ? params.maxAuctionSizes[i] : undefined;

  const capped = (amount: bigint, cap: bigint | undefined): bigint => (cap === undefined ? amount : min(amount, cap));

  // {tok} mirrors RebalancingLib.getBid()
  const buyAvailable = (
    limits: RebalanceLimits,
    weights: WeightRange[],
    bals: bigint[],
    j: number,
    sizeCaps: boolean,
  ): bigint => {
    const buyLimitBal = (((limits.low * weights[j].low) / D18n) * supply) / D27n;
    const available = buyLimitBal > bals[j] ? buyLimitBal - bals[j] : 0n;
    return capped(available, sizeCap(j, sizeCaps));
  };

  // {tok} mirrors RebalancingLib.getBid()
  const sellAvailable = (
    limits: RebalanceLimits,
    weights: WeightRange[],
    bals: bigint[],
    i: number,
    sizeCaps: boolean,
  ): bigint => {
    const sellLimitBal = ceilDiv(ceilDiv(limits.high * weights[i].high, D18n) * supply, D27n);
    const available = bals[i] > sellLimitBal ? bals[i] - sellLimitBal : 0n;
    return capped(available, sizeCap(i, sizeCaps));
  };

  const isEjected = (i: number): boolean => params.ejected[i];

  // {tok} balance of each ejected token left after every possible fill at sizing prices
  // kept-token surpluses sell first, as the worst case for the ejection
  const getUnsellable = (limits: RebalanceLimits, weights: WeightRange[], sizeCaps = true): bigint[] => {
    const bals = [...assets];
    const buyRemaining = bals.map((_, j: number) =>
      inRebalance[j] ? buyAvailable(limits, weights, bals, j, sizeCaps) : 0n,
    );

    const sellers = [...Array(len).keys()].filter((i: number) => inRebalance[i]);
    sellers.sort((a: number, b: number) => Number(isEjected(a)) - Number(isEjected(b)));

    for (const i of sellers) {
      let sellRemaining = sellAvailable(limits, weights, bals, i, sizeCaps);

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

  // === candidates ===

  // tokens already in deficit, whose weights.low can rise
  // unrounded: an indivisible token can be short of its target by less than one unit
  const deficitIndices = [...Array(len).keys()].filter(
    (j: number) =>
      inRebalance[j] &&
      !isEjected(j) &&
      newWeights[j].low > 0n &&
      newWeights[j].low < weightBounds[j].high &&
      newLimits.low * newWeights[j].low * supply > assets[j] * D18n * D27n,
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

  const limitsAt = (low: bigint): RebalanceLimits => {
    const spot = newLimits.spot > low ? newLimits.spot : low;
    return { low, spot, high: newLimits.high > spot ? newLimits.high : spot };
  };

  // {1} enough to put every deficit token at its upper bound
  const maxFactor = deficitIndices
    .map((j: number) => new Decimal(weightBounds[j].high.toString()).div(newWeights[j].low.toString()))
    .reduce((a, b) => (a.gt(b) ? a : b), ONE);

  // D18{BU/share}
  const maxLimitLow = rebalanceLimits.high > newLimits.low ? rebalanceLimits.high : newLimits.low;

  const maxWeights = weightsAt(maxFactor);
  const maxLimits = limitsAt(maxLimitLow);

  // {tok} the least each ejected token can be left with in this auction
  const target = getUnsellable(maxLimits, maxWeights);

  // {tok} the least each ejected token can be left with across all remaining auctions
  const shortfall = getUnsellable(maxLimits, maxWeights, false);

  const reachesTarget = (limits: RebalanceLimits, weights: WeightRange[]): boolean =>
    getUnsellable(limits, weights).every((bal: bigint, i: number) => bal <= target[i]);

  if (reachesTarget(newLimits, newWeights)) {
    return shortfall;
  }

  // === 1. weights of tokens already in deficit ===

  let weights = newWeights;

  if (deficitIndices.length > 0) {
    if (reachesTarget(newLimits, maxWeights)) {
      // geometric: deferred weight ranges reach MAX_WEIGHT, so the factor can span many orders of magnitude
      let lo = ONE;
      let hi = maxFactor;
      for (let step = 0; step < BINARY_SEARCH_STEPS; step++) {
        const mid = lo.mul(hi).sqrt();
        if (reachesTarget(newLimits, weightsAt(mid))) {
          hi = mid;
        } else {
          lo = mid;
        }
      }

      weights = weightsAt(hi);
    } else {
      weights = maxWeights;
    }
  }

  // === 2. limits ===

  let limits: RebalanceLimits = newLimits;

  if (!reachesTarget(limits, weights)) {
    // reachable: `target` is reached at maxLimits and maxWeights
    let lo = newLimits.low;
    let hi = maxLimitLow;
    while (hi - lo > 1n) {
      const mid = (lo + hi) / 2n;
      if (reachesTarget(limitsAt(mid), weights)) {
        hi = mid;
      } else {
        lo = mid;
      }
    }

    limits = limitsAt(hi);
  }

  // === 3. commit ===

  // {1} largest relative raise of any buy floor
  const raises: DecimalType[] = weights.map((weight: WeightRange, j: number) =>
    weight.low > newWeights[j].low ? relativeRaise(newWeights[j].low, weight.low) : ZERO,
  );
  if (limits.low > newLimits.low) {
    raises.push(relativeRaise(newLimits.low, limits.low));
  }
  const maxRaise = raises.reduce((a, b) => (a.gt(b) ? a : b), ZERO);

  // with a single kept token there is nothing for bidders to misallocate
  const keptTokens = [...Array(len).keys()].filter((j: number) => inRebalance[j] && !isEjected(j)).length;

  if (keptTokens > 1 && maxRaise.gt(MAX_SHARED_HEADROOM)) {
    return shortfall;
  }

  newLimits.low = limits.low;
  newLimits.spot = limits.spot;
  newLimits.high = limits.high;

  weights.forEach((weight: WeightRange, j: number) => {
    newWeights[j] = weight;
  });

  return shortfall;
};
