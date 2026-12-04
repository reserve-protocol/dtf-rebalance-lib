import { strict as assert } from "node:assert";

import { bn } from "../src/numbers";
import { OpenAuctionArgs, PriceRange, RebalanceLimits, WeightRange } from "../src/types";

export const PRECISION = bn("1e3"); // 1-part-in-1000

export const assertApproxEq = (a: bigint, b: bigint, precision: bigint = PRECISION) => {
  const delta = a > b ? a - b : b - a;
  assert(a >= b / precision, `Expected ${a} to be >= ${b / precision}`); // Ensure a is not far below b
  assert(delta <= b / precision, `Expected delta ${delta} to be <= ${b / precision}`); // Ensure difference is small relative to b
  // A more robust check might be delta <= max(abs(a), abs(b)) / precision, or handle b=0
  if (b !== 0n) {
    assert(delta <= (a > b ? a : b) / precision, `Expected delta ${delta} to be <= ${(a > b ? a : b) / precision}`); // Compare delta to the larger of a or b
  } else {
    assert(delta <= precision, `Expected delta ${delta} to be <= ${precision}`); // If b is 0, delta must be small
  }
};

export const assertRangesEqual = (a: WeightRange, b: WeightRange) => {
  assertApproxEq(a.low, b.low);
  assertApproxEq(a.spot, b.spot);
  assertApproxEq(a.high, b.high);
};

export const assertPricesEqual = (a: PriceRange, b: PriceRange) => {
  assertApproxEq(a.low, b.low);
  assertApproxEq(a.high, b.high);
};

export const assertRebalanceLimitsEqual = (a: RebalanceLimits, b: RebalanceLimits, precision: bigint = PRECISION) => {
  assertApproxEq(a.low, b.low, precision);
  assertApproxEq(a.spot, b.spot, precision);
  assertApproxEq(a.high, b.high, precision);
};

export const assertOpenAuctionArgsEqual = (a: OpenAuctionArgs, b: OpenAuctionArgs, precision: bigint = PRECISION) => {
  assert.equal(a.rebalanceNonce, b.rebalanceNonce);
  assert.deepEqual(a.tokens, b.tokens);

  assert.equal(a.newWeights.length, b.newWeights.length);
  for (let i = 0; i < a.newWeights.length; i++) {
    assertRangesEqual(a.newWeights[i], b.newWeights[i]);
  }

  assert.equal(a.newPrices.length, b.newPrices.length);
  for (let i = 0; i < a.newPrices.length; i++) {
    // assertPricesEqual uses its own default precision, which is fine.
    assertPricesEqual(a.newPrices[i], b.newPrices[i]);
  }

  assertRebalanceLimitsEqual(a.newLimits, b.newLimits, precision);
  assert.equal(a.auctionLength, b.auctionLength);
};

const D18 = 10n ** 18n;
const D27 = 10n ** 27n;
const MAX_TOKEN_BUY_AMOUNT = 10n ** 36n;

export const ceilDiv = (a: bigint, b: bigint): bigint => (a + b - 1n) / b;
const minOf = (...xs: bigint[]): bigint => xs.reduce((a, b) => (a < b ? a : b));

/**
 * Mirrors RebalancingLib.getBid() in a single auction, with every bid at the pair price prices[i].high / prices[j].low
 * (by default the auction start price, the best price for the Folio)
 *
 * Sells each token in `sellIndices`, in order, into the tokens in `buyIndices`, in order, until no further bid fits.
 * Indices refer to `args.tokens`; `assets` and `maxAuctionSizes` must be aligned with it.
 *
 * @returns {tok} Every token balance after all possible bids
 */
export const simulateBids = (
  args: OpenAuctionArgs,
  supply: bigint,
  assets: bigint[],
  sellIndices: number[],
  buyIndices: number[],
  maxAuctionSizes?: bigint[],
  prices: PriceRange[] = args.newPrices,
): bigint[] => {
  const bals = [...assets];
  const traded = assets.map(() => 0n);

  // {tok} left under the cumulative per-auction size cap, if any
  const remaining = (i: number): bigint | undefined =>
    maxAuctionSizes ? (maxAuctionSizes[i] > traded[i] ? maxAuctionSizes[i] - traded[i] : 0n) : undefined;
  const capped = (amount: bigint, cap: bigint | undefined): bigint => (cap === undefined ? amount : minOf(amount, cap));

  // MAX_TOKEN_BUY_AMOUNT limits each bid, so a pair can take several bids
  for (let progress = true; progress; ) {
    progress = false;

    for (const i of sellIndices) {
      for (const j of buyIndices) {
        // {buyTok} MAX_TOKEN_BUY_AMOUNT applies per bid
        const buyLimitBal = (((args.newLimits.low * args.newWeights[j].low) / D18) * supply) / D27;
        const buyAvailable = minOf(
          capped(buyLimitBal > bals[j] ? buyLimitBal - bals[j] : 0n, remaining(j)),
          MAX_TOKEN_BUY_AMOUNT,
        );

        // {sellTok}
        const sellLimitBal = ceilDiv(ceilDiv(args.newLimits.high * args.newWeights[i].high, D18) * supply, D27);
        const sellAvailable = capped(bals[i] > sellLimitBal ? bals[i] - sellLimitBal : 0n, remaining(i));

        // D27{buyTok/sellTok}
        const price = ceilDiv(prices[i].high * D27, prices[j].low);

        // {sellTok}
        const sellAmount = minOf(sellAvailable, (buyAvailable * D27) / price);
        if (sellAmount == 0n) {
          continue;
        }

        // {buyTok}
        const bidAmount = ceilDiv(sellAmount * price, D27);

        bals[i] -= sellAmount;
        bals[j] += bidAmount;
        traded[i] += sellAmount;
        traded[j] += bidAmount;
        progress = true;
      }
    }
  }

  return bals;
};

/**
 * @returns {tok} The balance of each token in `sellIndices` left after all possible bids, see simulateBids()
 */
export const getUnsellableAtAuctionStart = (
  args: OpenAuctionArgs,
  supply: bigint,
  assets: bigint[],
  sellIndices: number[],
  buyIndices: number[],
  maxAuctionSizes?: bigint[],
  prices: PriceRange[] = args.newPrices,
): bigint[] => {
  const bals = simulateBids(args, supply, assets, sellIndices, buyIndices, maxAuctionSizes, prices);
  return sellIndices.map((i: number) => bals[i]);
};

export const assertValidOpenAuctionRanges = (
  args: OpenAuctionArgs,
  rebalanceLimits: RebalanceLimits,
  weightBounds: WeightRange[],
) => {
  const { low, spot, high } = args.newLimits;
  assert(rebalanceLimits.low <= low && low <= spot && spot <= high && high <= rebalanceLimits.high, "invalid limits");

  args.newWeights.forEach((w: WeightRange, i: number) => {
    assert(
      weightBounds[i].low <= w.low && w.low <= w.spot && w.spot <= w.high && w.high <= weightBounds[i].high,
      `invalid weights for token ${i}`,
    );
  });
};
