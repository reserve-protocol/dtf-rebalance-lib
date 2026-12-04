import type { Decimal as DecimalType } from "decimal.js-light";

import { bn, D9d, D18n, D27d, D27n, ONE, ZERO } from "./numbers";
import { PriceRange, RebalanceLimits, WeightRange } from "./types";
import { Decimal } from "./utils";

// RebalancingLib.MAX_TOKEN_BUY_AMOUNT: the most a single bid can buy
const MAX_TOKEN_BUY_AMOUNT = 10n ** 36n;

const BINARY_SEARCH_STEPS = 64;

// {1/1000} Most a kept token's buy floor may rise above its nominal value while several kept tokens can absorb the
// ejection. A raised floor is permanent: if bidders deliver one buy token over another, the next FINAL round cannot
// sell the overfilled token back below its floor. Whatever needs more headroom clears in later EJECT rounds, as fills
// shrink the ejected remainder.
const MAX_SHARED_HEADROOM_PER_MILLE = 1n;

const min = (a: bigint, b: bigint): bigint => (a < b ? a : b);
const ceilDiv = (a: bigint, b: bigint): bigint => (a + b - 1n) / b;

export interface EjectionHeadroomResult {
  // {tok} balance of each ejected token that cannot clear at sizing prices even with the most headroom the on-chain
  // ranges allow, across any number of auctions
  shortfall: bigint[];

  // whether every ejected token can clear in this auction at sizing prices
  clearsThisAuction: boolean;
}

export interface EjectionHeadroomParams {
  inRebalance: boolean[];
  ejected: boolean[]; // tokens being sold to zero
  assets: bigint[]; // {tok}
  supply: bigint; // {share}
  prices: DecimalType[]; // {USD/wholeTok}
  priceError: DecimalType[]; // {1}
  decimalScale: DecimalType[]; // {tok/wholeTok}
  auctionPrices: PriceRange[]; // D27{nanoUSD/tok}
  nominalWeightLows: bigint[]; // D27{tok/BU} weights.low before they are fit to the on-chain ranges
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
 * With several kept tokens, no kept token's buy floor rises more than MAX_SHARED_HEADROOM_PER_MILLE above its
 * nominal value. Since EJECT rounds keep the high side open, a later round adds headroom for whatever is left.
 *
 * Mutates `newLimits` and `newWeights` in place.
 */
export const applyEjectionHeadroom = (
  params: EjectionHeadroomParams,
  newLimits: RebalanceLimits,
  newWeights: WeightRange[],
): EjectionHeadroomResult => {
  const { inRebalance, assets, supply, weightBounds, rebalanceLimits } = params;
  const len = assets.length;
  const indices = [...Array(len).keys()];

  const isEjected = (i: number): boolean => params.ejected[i];
  const isKept = (i: number): boolean => inRebalance[i] && !isEjected(i);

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

  // {tok} cumulative per-auction size cap (5.0.0+)
  const maxAuctionSize = (i: number): bigint | undefined =>
    params.maxAuctionSizes ? params.maxAuctionSizes[i] : undefined;

  const capped = (amount: bigint, cap: bigint | undefined): bigint => (cap === undefined ? amount : min(amount, cap));

  // {tok} mirrors RebalancingLib.getBid(); without size caps, across every remaining auction
  const buyAvailable = (
    limits: RebalanceLimits,
    weights: WeightRange[],
    bals: bigint[],
    j: number,
    sizeCaps: boolean,
  ): bigint => {
    const buyLimitBal = (((limits.low * weights[j].low) / D18n) * supply) / D27n;
    const available = buyLimitBal > bals[j] ? buyLimitBal - bals[j] : 0n;
    return sizeCaps ? capped(available, maxAuctionSize(j)) : available;
  };

  // {tok} mirrors RebalancingLib.getBid(); without size caps, across every remaining auction
  const sellAvailable = (
    limits: RebalanceLimits,
    weights: WeightRange[],
    bals: bigint[],
    i: number,
    sizeCaps: boolean,
  ): bigint => {
    const sellLimitBal = ceilDiv(ceilDiv(limits.high * weights[i].high, D18n) * supply, D27n);
    const available = bals[i] > sellLimitBal ? bals[i] - sellLimitBal : 0n;

    // a zero size cap never sells, in any auction
    return sizeCaps || maxAuctionSize(i) == 0n ? capped(available, maxAuctionSize(i)) : available;
  };

  // {buyTok} the most a single bid can buy
  const bidLimit = (j: number): bigint => capped(MAX_TOKEN_BUY_AMOUNT, maxAuctionSize(j));

  // {tok} balance of each ejected token left after every possible fill at sizing prices
  // kept-token surpluses sell first, as the worst case for the ejection
  // each seller fills the buyer with the most remaining capacity first: fewer partial bids lose less to rounding up
  const getUnsellable = (limits: RebalanceLimits, weights: WeightRange[], sizeCaps = true): bigint[] => {
    const bals = [...assets];
    const buyRemaining = bals.map((_, j: number) =>
      inRebalance[j] ? buyAvailable(limits, weights, bals, j, sizeCaps) : 0n,
    );

    const sellers = indices.filter((i: number) => inRebalance[i]);
    sellers.sort((a: number, b: number) => Number(isEjected(a)) - Number(isEjected(b)));

    for (const i of sellers) {
      let sellRemaining = sellAvailable(limits, weights, bals, i, sizeCaps);

      // D27{nanoUSD} = {tok} * D27{nanoUSD/tok}
      const buyers = indices.filter((j: number) => j != i && buyRemaining[j] > 0n);
      buyers.sort((a: number, b: number) => {
        const valueA = buyRemaining[a] * sizingPrices[a].low;
        const valueB = buyRemaining[b] * sizingPrices[b].low;
        return valueA > valueB ? -1 : valueA < valueB ? 1 : a - b;
      });

      for (const j of buyers) {
        if (sellRemaining == 0n) {
          break;
        }

        // D27{buyTok/sellTok}
        const price = ceilDiv(sizingPrices[i].high * D27n, sizingPrices[j].low);

        // a single sell unit can cost more than any one bid may buy
        if (ceilDiv(price, D27n) > bidLimit(j)) {
          continue;
        }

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

  const limitsAt = (low: bigint): RebalanceLimits => {
    const spot = newLimits.spot > low ? newLimits.spot : low;
    return { low, spot, high: newLimits.high > spot ? newLimits.high : spot };
  };

  // D18{BU/share} the highest limits.low the rebalance allows
  const rangeLimitLow = rebalanceLimits.high > newLimits.low ? rebalanceLimits.high : newLimits.low;

  // === shortfall: the most headroom the on-chain ranges allow, over every remaining auction ===

  // every kept token at its upper bound: share value grows as ejections clear, so tokens at target can become buyers
  const loosestWeights = newWeights.map((weight: WeightRange, j: number) => {
    if (!isKept(j) || weightBounds[j].high <= weight.low) {
      return weight;
    }

    const bound = weightBounds[j].high;
    return { low: bound, spot: bound, high: weight.high > bound ? weight.high : bound };
  });

  const shortfall = getUnsellable(limitsAt(rangeLimitLow), loosestWeights, false);

  // === caps ===

  // with a single kept token there is nothing for bidders to misallocate
  const shared = indices.filter(isKept).length > 1;

  // D45{BU/share * tok/BU} highest buy floor (limits.low * weights.low) for each kept token, if capped
  const floorCaps: (bigint | undefined)[] = indices.map((j: number) => {
    if (!shared || !isKept(j)) {
      return undefined;
    }

    // anchored to this round's nominal floor, so reopening without fills does not compound
    const floor = newLimits.low * newWeights[j].low;
    const nominalFloor = newLimits.low * params.nominalWeightLows[j];
    const sharedFloor = nominalFloor + (nominalFloor * MAX_SHARED_HEADROOM_PER_MILLE) / 1000n;

    // at least up to the next whole token unit: an indivisible token short by a fraction cannot otherwise buy
    // {tok} = D45 * {share} / D45, rounded up
    const nextUnit = ceilDiv(nominalFloor * supply, D18n * D27n);
    const unitFloor = ceilDiv(nextUnit * D27n, supply) * D18n;

    const allowed = sharedFloor > unitFloor ? sharedFloor : unitFloor;
    return floor > allowed ? floor : allowed;
  });

  // D27{tok/BU} highest weights.low for token j at the current limits
  // rounded up: a floor just short of its cap can round down to one token unit less
  const maxWeightLow = (j: number): bigint => {
    const cap = floorCaps[j];
    return cap === undefined ? weightBounds[j].high : min(weightBounds[j].high, ceilDiv(cap, newLimits.low));
  };

  // D18{BU/share} highest limits.low with the given weights, rounded up like maxWeightLow()
  const maxLimitLow = (weights: WeightRange[]): bigint => {
    let highest = rangeLimitLow;
    indices.forEach((j: number) => {
      const cap = floorCaps[j];
      if (cap !== undefined && weights[j].low > 0n) {
        highest = min(highest, ceilDiv(cap, weights[j].low));
      }
    });

    return highest > newLimits.low ? highest : newLimits.low;
  };

  // === candidates ===

  // tokens already in deficit, whose weights.low can rise
  // unrounded: an indivisible token can be short of its target by less than one unit
  const deficitIndices = indices.filter(
    (j: number) =>
      isKept(j) &&
      newWeights[j].low > 0n &&
      newWeights[j].low < maxWeightLow(j) &&
      newLimits.low * newWeights[j].low * supply > assets[j] * D18n * D27n,
  );

  const weightsAt = (factor: DecimalType): WeightRange[] =>
    newWeights.map((weight: WeightRange, j: number) => {
      if (!deficitIndices.includes(j)) {
        return weight;
      }

      // D27{tok/BU}
      const low = min(
        bn(new Decimal(weight.low.toString()).mul(factor).toDecimalPlaces(0, Decimal.ROUND_UP)),
        maxWeightLow(j),
      );

      const spot = weight.spot > low ? weight.spot : low;
      return { low, spot, high: weight.high > spot ? weight.high : spot };
    });

  // {1} enough to put every deficit token at its highest weight
  const maxFactor = deficitIndices
    .map((j: number) => new Decimal(maxWeightLow(j).toString()).div(newWeights[j].low.toString()))
    .reduce((a, b) => (a.gt(b) ? a : b), ONE);

  const maxWeights = weightsAt(maxFactor);
  const maxLimits = limitsAt(maxLimitLow(maxWeights));

  // {tok} the least each ejected token can be left with in this auction
  const target = getUnsellable(maxLimits, maxWeights);

  const reachesTarget = (limits: RebalanceLimits, weights: WeightRange[]): boolean =>
    getUnsellable(limits, weights).every((bal: bigint, i: number) => bal <= target[i]);

  const result = (): EjectionHeadroomResult => ({
    shortfall,
    clearsThisAuction: getUnsellable(newLimits, newWeights).every((bal: bigint) => bal == 0n),
  });

  if (reachesTarget(newLimits, newWeights)) {
    return result();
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
    let hi = maxLimitLow(weights);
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

  newLimits.low = limits.low;
  newLimits.spot = limits.spot;
  newLimits.high = limits.high;

  weights.forEach((weight: WeightRange, j: number) => {
    newWeights[j] = weight;
  });

  return result();
};
