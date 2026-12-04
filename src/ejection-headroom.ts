import type { Decimal as DecimalType } from "decimal.js-light";

import { bn, D9d, D27d, EPSILON, ONE, ZERO } from "./numbers";
import { PriceRange, RebalanceLimits, WeightRange } from "./types";
import { Decimal } from "./utils";

/**
 * Raise the buy side of a FINAL round so that tokens being sold to zero can be sold in full
 *
 * A FINAL round sizes buy capacity (weights.low * limits.low) to absorb the remaining surpluses at spot
 * prices. Auctions open above spot, so an ejected token that clears early returns more buy tokens than
 * planned and exhausts buy capacity before its balance reaches zero. The token then stays in the basket,
 * and since openAuction() permanently narrows the rebalance, later rounds cannot widen capacity again.
 *
 * This scales low/spot/high on the buy side by a common factor: enough extra capacity for every token
 * being sold to zero to clear at its auction start price. Limits absorb what they can; weights of the
 * tokens being kept absorb the rest. Ordering low <= spot <= high and the on-chain bounds are preserved.
 *
 * Tokens with nonzero target weight that are in surplus are not covered: they can still crowd out an
 * ejection if they clear above spot first.
 *
 * Mutates `newLimits` and `newWeights` in place.
 *
 * @param inRebalance Whether each token is part of the rebalance
 * @param folio {wholeTok/wholeShare} Current balances per share
 * @param prices {USD/wholeTok} Spot prices
 * @param decimalScale {tok/wholeTok}
 * @param shareValue {USD/wholeShare}
 * @param newPrices D27{nanoUSD/tok} Auction price ranges being opened
 * @param rebalanceLimits D18{BU/share} Current on-chain rebalance limits; newLimits must stay within these
 * @param newLimits D18{BU/share} Auction limits being opened
 * @param weightBounds D27{tok/BU} Current on-chain weight ranges; newWeights must stay within these
 * @param newWeights D27{tok/BU} Auction weights being opened
 * @returns {1} The headroom applied as a fraction of share value, before clamping; zero if nothing is ejected
 */
export const applyEjectionBuyHeadroom = (
  inRebalance: boolean[],
  folio: DecimalType[],
  prices: DecimalType[],
  decimalScale: DecimalType[],
  shareValue: DecimalType,
  newPrices: PriceRange[],
  rebalanceLimits: RebalanceLimits,
  newLimits: RebalanceLimits,
  weightBounds: WeightRange[],
  newWeights: WeightRange[],
): DecimalType => {
  // tokens being sold to zero, and tokens being kept
  const ejectIndices: number[] = [];
  const keepIndices: number[] = [];
  for (let i = 0; i < inRebalance.length; i++) {
    if (!inRebalance[i]) {
      continue;
    }

    if (newWeights[i].high == 0n) {
      ejectIndices.push(i);
    } else {
      keepIndices.push(i);
    }
  }

  // {USD/wholeShare} = {wholeTok/wholeShare} * {USD/wholeTok}
  const ejectValue = ejectIndices.map((i: number) => folio[i].mul(prices[i])).reduce((a, b) => a.add(b), ZERO);

  if (keepIndices.length == 0 || ejectValue.div(shareValue).lte(EPSILON)) {
    return ZERO;
  }

  // D27{nanoUSD/tok} = {USD/wholeTok} * {nanoUSD/USD} * D27 / {tok/wholeTok}
  const spotPrice = (i: number): DecimalType => prices[i].mul(D9d).mul(D27d).div(decimalScale[i]);

  // {1} largest factor by which an auction undercuts a buy token's spot price
  const maxBuyDiscount = keepIndices
    .map((j: number) => spotPrice(j).div(new Decimal(newPrices[j].low.toString())))
    .reduce((a, b) => (a.gt(b) ? a : b));

  // {USD/wholeShare} extra buy-token value received if every ejected token clears at its auction start price
  const extraValue = ejectIndices
    .map((i: number) => {
      // {1}
      const startPremium = new Decimal(newPrices[i].high.toString()).div(spotPrice(i)).mul(maxBuyDiscount).sub(ONE);

      // {USD/wholeShare} = {wholeTok/wholeShare} * {USD/wholeTok} * {1}
      return folio[i].mul(prices[i]).mul(startPremium.gt(ZERO) ? startPremium : ZERO);
    })
    .reduce((a, b) => a.add(b), ZERO);

  // {1} EPSILON covers on-chain rounding
  const headroom = extraValue.div(shareValue).add(EPSILON);

  // {1}
  const multiplier = ONE.add(headroom);

  // === limits ===

  const prevLimitsLow = newLimits.low;

  // D18{BU/share}
  let raisedLimitsLow = bn(new Decimal(prevLimitsLow.toString()).mul(multiplier));
  const limitsClamped = raisedLimitsLow > rebalanceLimits.high;
  if (limitsClamped) {
    raisedLimitsLow = rebalanceLimits.high;
  }

  if (raisedLimitsLow > newLimits.low) {
    newLimits.low = raisedLimitsLow;
  }
  if (newLimits.spot < newLimits.low) {
    newLimits.spot = newLimits.low;
  }
  if (newLimits.high < newLimits.spot) {
    newLimits.high = newLimits.spot;
  }

  if (!limitsClamped || newLimits.low == 0n) {
    return headroom;
  }

  // === weights of the tokens being kept ===

  // {1} portion of the headroom the limits could not absorb
  const remaining = multiplier.mul(prevLimitsLow.toString()).div(newLimits.low.toString());

  for (const j of keepIndices) {
    // D27{tok/BU}
    let raisedWeightLow = bn(new Decimal(newWeights[j].low.toString()).mul(remaining));
    if (raisedWeightLow > weightBounds[j].high) {
      raisedWeightLow = weightBounds[j].high;
    }

    if (raisedWeightLow > newWeights[j].low) {
      newWeights[j].low = raisedWeightLow;
    }
    if (newWeights[j].spot < newWeights[j].low) {
      newWeights[j].spot = newWeights[j].low;
    }
    if (newWeights[j].high < newWeights[j].spot) {
      newWeights[j].high = newWeights[j].spot;
    }
  }

  return headroom;
};
