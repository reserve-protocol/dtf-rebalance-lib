import type { Decimal as DecimalType } from "decimal.js-light";

import { bn, D9d, D18n, D27d, D27n, ONE, ZERO } from "./numbers";
import { PriceRange, RebalanceLimits, WeightRange } from "./types";
import { Decimal } from "./utils";

// RebalancingLib.MAX_TOKEN_BUY_AMOUNT: the most a single bid can buy
const MAX_TOKEN_BUY_AMOUNT = 10n ** 36n;

const BINARY_SEARCH_STEPS = 64;

// most distinct bid sizes simulated per token pair: each size repeats as often as it fits, then a smaller one follows
const MAX_BID_SIZES = 64;

// {1} Most a kept token's buy limit may exceed its target balance while several kept tokens can absorb the
// ejection. A raised floor is permanent: if bidders deliver one buy token over another, the next FINAL round cannot
// sell the overfilled token back below its floor. Whatever needs more headroom clears in later EJECT rounds, as fills
// shrink the ejected remainder.
const MAX_SHARED_HEADROOM = new Decimal("0.001");

const min = (a: bigint, b: bigint): bigint => (a < b ? a : b);
const max = (a: bigint, b: bigint): bigint => (a > b ? a : b);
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
  targetBalances: DecimalType[]; // {tok} balance at the token's target share of value, at current prices
  maxAuctionSizes?: bigint[]; // {tok}; 5.0.0+
  rebalanceLimits: RebalanceLimits; // D18{BU/share}
  weightBounds: WeightRange[]; // D27{tok/BU}
}

interface Candidate {
  limits: RebalanceLimits;
  weights: WeightRange[];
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
 *   1. weights.low of kept tokens with room to buy more, by a common factor, each within its on-chain range
 *   2. limits.low, within the rebalance range
 * Sell floors stay where they are, so kept surpluses remain sellable in the next round.
 *
 * Capacity is sized for what this auction can sell: whatever maxAuctionSize leaves behind clears in a later
 * EJECT round, which sizes its own headroom.
 *
 * With several kept tokens, no kept token's buy limit exceeds its target balance by more than MAX_SHARED_HEADROOM
 * (or its next whole unit, or the floor already committed on-chain). As limits.low rises, capped weights.low come
 * down within their ranges, so a token whose weight cannot rise still gains headroom through limits.low. Since
 * EJECT rounds keep the high side open, a later round adds headroom for whatever is left.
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

  // {tok} buy limit, as RebalancingLib.getBid() computes it: both steps round down
  const buyLimitBal = (limitLow: bigint, weightLow: bigint): bigint =>
    (((limitLow * weightLow) / D18n) * supply) / D27n;

  // {tok} mirrors RebalancingLib.getBid(); without size caps, across every remaining auction
  const buyAvailable = (limits: RebalanceLimits, weights: WeightRange[], j: number, sizeCaps: boolean): bigint => {
    const buyLimit = buyLimitBal(limits.low, weights[j].low);
    const available = buyLimit > assets[j] ? buyLimit - assets[j] : 0n;
    return sizeCaps ? capped(available, maxAuctionSize(j)) : available;
  };

  // {tok} mirrors RebalancingLib.getBid(); without size caps, across every remaining auction
  const sellAvailable = (limits: RebalanceLimits, weights: WeightRange[], i: number, sizeCaps: boolean): bigint => {
    const sellLimit = ceilDiv(ceilDiv(limits.high * weights[i].high, D18n) * supply, D27n);
    const available = assets[i] > sellLimit ? assets[i] - sellLimit : 0n;

    // a zero size cap never sells, in any auction
    return sizeCaps || maxAuctionSize(i) == 0n ? capped(available, maxAuctionSize(i)) : available;
  };

  // {tok} balance of each ejected token left after every possible fill at sizing prices
  // kept-token surpluses sell first, as the worst case for the ejection; then the largest ejected lots, each into the
  // buyer with the most remaining capacity: fewer partial bids lose less to rounding up
  // without size caps, every auction is at least one bid, so no bid is larger than one auction's size caps
  const getUnsellable = (limits: RebalanceLimits, weights: WeightRange[], sizeCaps = true): bigint[] => {
    const sellable = indices.map((i: number) => (inRebalance[i] ? sellAvailable(limits, weights, i, sizeCaps) : 0n));
    const sellRemaining = [...sellable];
    const buyRemaining = indices.map((j: number) => (inRebalance[j] ? buyAvailable(limits, weights, j, sizeCaps) : 0n));

    // {tok} the most a single bid can buy or sell
    const buyPerBid = (j: number): bigint =>
      sizeCaps ? MAX_TOKEN_BUY_AMOUNT : capped(MAX_TOKEN_BUY_AMOUNT, maxAuctionSize(j));
    const sellPerBid = (i: number): bigint | undefined => (sizeCaps ? undefined : maxAuctionSize(i));

    // D27{nanoUSD} = {tok} * D27{nanoUSD/tok}
    const byValueDesc = (amounts: bigint[], prices: bigint[]) => (a: number, b: number) => {
      const valueA = amounts[a] * prices[a];
      const valueB = amounts[b] * prices[b];
      return valueA > valueB ? -1 : valueA < valueB ? 1 : a - b;
    };

    const sellPrices = sizingPrices.map((range: PriceRange) => range.high);
    const buyPrices = sizingPrices.map((range: PriceRange) => range.low);

    const sellers = indices.filter((i: number) => sellRemaining[i] > 0n);
    sellers.sort((a: number, b: number) => {
      if (isEjected(a) != isEjected(b)) {
        return isEjected(a) ? 1 : -1;
      }

      return byValueDesc(sellRemaining, sellPrices)(a, b);
    });

    for (const i of sellers) {
      const buyers = indices.filter((j: number) => j != i && buyRemaining[j] > 0n);
      buyers.sort(byValueDesc(buyRemaining, buyPrices));

      for (const j of buyers) {
        // D27{buyTok/sellTok}
        const price = ceilDiv(sizingPrices[i].high * D27n, sizingPrices[j].low);

        for (let size = 0; size < MAX_BID_SIZES && sellRemaining[i] > 0n; size++) {
          // {sellTok} zero when a single sell unit costs more than one bid can buy
          const sellAmount = capped(
            min(sellRemaining[i], (min(buyRemaining[j], buyPerBid(j)) * D27n) / price),
            sellPerBid(i),
          );
          if (sellAmount == 0n) {
            break;
          }

          // {buyTok}
          const bidAmount = ceilDiv(sellAmount * price, D27n);

          // identical bids, as many as fit
          const bids = min(sellRemaining[i] / sellAmount, buyRemaining[j] / bidAmount);
          sellRemaining[i] -= bids * sellAmount;
          buyRemaining[j] -= bids * bidAmount;
        }
      }
    }

    // {tok} what could not be sold, plus what was never available to sell
    return indices.map((i: number) => (isEjected(i) ? assets[i] - (sellable[i] - sellRemaining[i]) : 0n));
  };

  // headroom applies at delta 0, where limits.spot == limits.low: spot follows low, so that an unrestricted
  // reopen, which collapses the ranges to spot, sees the same buy limits
  const limitsAt = (low: bigint): RebalanceLimits => ({ low, spot: low, high: max(newLimits.high, low) });

  // D18{BU/share} the highest limits.low the rebalance allows
  const rangeLimitLow = max(rebalanceLimits.high, newLimits.low);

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

  // {tok} highest buy limit for each kept token, if capped: its target balance plus MAX_SHARED_HEADROOM, at least up
  // to its next whole unit (an indivisible token short by a fraction cannot otherwise buy), and never below the floor
  // already committed on-chain
  const balanceCaps: (bigint | undefined)[] = indices.map((j: number) => {
    if (!shared || !isKept(j)) {
      return undefined;
    }

    const target = params.targetBalances[j];
    const withHeadroom = bn(target.mul(ONE.add(MAX_SHARED_HEADROOM)).toDecimalPlaces(0, Decimal.ROUND_DOWN));
    const nextUnit = bn(target.toDecimalPlaces(0, Decimal.ROUND_UP));
    const committed = buyLimitBal(rebalanceLimits.low, weightBounds[j].low);

    return max(committed, max(withHeadroom, nextUnit));
  });

  // D45{BU/share * tok/BU} highest floor(limits.low * weights.low / D18) * D18 + (D18 - 1) within token j's cap
  const maxProduct = (cap: bigint): bigint => (((cap + 1n) * D27n - 1n) / supply + 1n) * D18n - 1n;

  // D27{tok/BU} highest weights.low within token j's range and cap, at limits.low `low`
  const maxWeightLow = (j: number, low: bigint): bigint => {
    const cap = balanceCaps[j];
    return cap === undefined || low == 0n ? weightBounds[j].high : min(weightBounds[j].high, maxProduct(cap) / low);
  };

  // D18{BU/share} highest limits.low that keeps every capped token within its cap, at the bottom of its weight range
  const maxLimitLow = indices.reduce((highest: bigint, j: number) => {
    const cap = balanceCaps[j];
    return cap === undefined || weightBounds[j].low == 0n
      ? highest
      : min(highest, maxProduct(cap) / weightBounds[j].low);
  }, rangeLimitLow);

  // capped weights.low and weights.spot come down as limits.low rises, as far as their ranges allow
  const candidateAt = (low: bigint, weights: WeightRange[]): Candidate => ({
    limits: limitsAt(low),
    weights: weights.map((weight: WeightRange, j: number) => {
      const highest = maxWeightLow(j, low);
      if (weight.spot <= highest) {
        return weight;
      }

      const fitLow = weight.low <= highest ? weight.low : max(highest, weightBounds[j].low);
      return { low: fitLow, spot: max(highest, fitLow), high: weight.high };
    }),
  });

  // the round's own limits and weights, within the caps: the round can overshoot them, e.g. once earlier rounds have
  // narrowed the weight ranges
  const baseLow = min(newLimits.low, maxLimitLow);
  const base = candidateAt(baseLow, newWeights);

  // === candidates ===

  // kept tokens whose weights.low can rise into more buy capacity, within their range and cap: including tokens at
  // target, and indivisible tokens short of their target by less than one unit
  const buyerIndices = indices.filter(
    (j: number) =>
      isKept(j) &&
      base.weights[j].low > 0n &&
      base.weights[j].low < maxWeightLow(j, baseLow) &&
      buyLimitBal(baseLow, maxWeightLow(j, baseLow)) > assets[j],
  );

  const weightsAt = (factor: DecimalType): WeightRange[] =>
    base.weights.map((weight: WeightRange, j: number) => {
      if (!buyerIndices.includes(j)) {
        return weight;
      }

      // D27{tok/BU}
      const low = min(
        bn(new Decimal(weight.low.toString()).mul(factor).toDecimalPlaces(0, Decimal.ROUND_UP)),
        maxWeightLow(j, baseLow),
      );

      const spot = weight.spot > low ? weight.spot : low;
      return { low, spot, high: weight.high > spot ? weight.high : spot };
    });

  // {1} enough to put every buyer at its highest weight
  const maxFactor = buyerIndices
    .map((j: number) => new Decimal(maxWeightLow(j, baseLow).toString()).div(base.weights[j].low.toString()))
    .reduce((a, b) => (a.gt(b) ? a : b), ONE);

  const maxWeights = weightsAt(maxFactor);

  const unsellableAt = (candidate: Candidate): bigint[] => getUnsellable(candidate.limits, candidate.weights);

  // D27{nanoUSD} = {tok} * D27{nanoUSD/tok}
  const valueOf = (bals: bigint[]): bigint =>
    bals.reduce((sum: bigint, bal: bigint, i: number) => sum + bal * sizingPrices[i].high, 0n);

  // D18{BU/share} limits.low worth trying: usually as high as the caps allow, but where a weight unit spans whole token
  // units, fitting weights to the caps rounds capacity away, at the top and in between. Each capped token's highest
  // weight reaches its cap exactly at one limit; the round's own limit is the other end
  const limitCandidates = [
    baseLow,
    ...indices.flatMap((j: number) => {
      const cap = balanceCaps[j];
      if (cap === undefined || weightBounds[j].high == 0n) {
        return [];
      }

      const low = maxProduct(cap) / weightBounds[j].high;
      return low > baseLow && low < maxLimitLow ? [low] : [];
    }),
  ];

  // {tok} the least each ejected token can be left with in this auction, and a limits.low that gets there
  let target = unsellableAt(candidateAt(maxLimitLow, maxWeights));
  let targetLow = maxLimitLow;
  for (const low of limitCandidates) {
    const left = unsellableAt(candidateAt(low, maxWeights));
    if (valueOf(left) < valueOf(target)) {
      target = left;
      targetLow = low;
    }
  }

  const reachesTarget = (candidate: Candidate): boolean =>
    unsellableAt(candidate).every((bal: bigint, i: number) => bal <= target[i]);

  let chosen = base;

  if (!reachesTarget(chosen)) {
    // === 1. weights of kept tokens with room to buy more ===

    let weights = base.weights;

    if (buyerIndices.length > 0) {
      if (reachesTarget(candidateAt(baseLow, maxWeights))) {
        // geometric: deferred weight ranges reach MAX_WEIGHT, so the factor can span many orders of magnitude
        let lo = ONE;
        let hi = maxFactor;
        for (let step = 0; step < BINARY_SEARCH_STEPS; step++) {
          const mid = lo.mul(hi).sqrt();
          if (reachesTarget(candidateAt(baseLow, weightsAt(mid)))) {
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

    chosen = candidateAt(baseLow, weights);

    // === 2. limits ===

    if (!reachesTarget(chosen)) {
      // reachable: stage 1 stopped short of `target`, so it comes from targetLow with maxWeights
      let lo = baseLow;
      let hi = targetLow;
      while (hi - lo > 1n) {
        const mid = (lo + hi) / 2n;
        if (reachesTarget(candidateAt(mid, weights))) {
          hi = mid;
        } else {
          lo = mid;
        }
      }

      chosen = candidateAt(hi, weights);
    }
  }

  newLimits.low = chosen.limits.low;
  newLimits.spot = chosen.limits.spot;
  newLimits.high = chosen.limits.high;

  chosen.weights.forEach((weight: WeightRange, j: number) => {
    newWeights[j] = weight;
  });

  return {
    shortfall,
    clearsThisAuction: getUnsellable(newLimits, newWeights).every((bal: bigint) => bal == 0n),
  };
};
