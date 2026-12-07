import { Decimal } from "../utils";
import type { Decimal as DecimalType } from "decimal.js-light";

import { applyEjectionHeadroom } from "../ejection-headroom";
import { bn, D9d, D18d, D27d, ONE, ZERO, D18n, D27n, EPSILON } from "../numbers";
import { AuctionMetrics, AuctionRound, OpenAuctionArgs, PriceControl, PriceRange, WeightRange } from "../types";
import { Rebalance, TokenRebalanceParams } from "./types";

/**
 * Get the values needed to call `folio.openAuction()` as the AUCTION_LAUNCHER
 *
 * Non-AUCTION_LAUNCHERs should use `folio.openAuctionUnrestricted()`
 *
 * @param rebalance The result of calling folio.getRebalance(), today
 * @param _supply {share} The totalSupply() of the basket, today
 * @param _initialSupply {share} The totalSupply() at time rebalance was first proposed
 * @param _initialAssets {tok} Initial asset balances in the Folio, e.g result of folio.totalAssets() at time rebalance was first proposed
 * @param _targetBasket D18{1} Result of calling `getTargetBasket()`, or the intended target; a zero entry ejects the token,
 *                      or sells it down to its lowest weight if its range does not reach zero
 * @param _assets {tok} Current asset balances in the Folio, e.g result of folio.totalAssets(), today
 * @param _decimals Decimals of each token
 * @param _prices {USD/wholeTok} USD prices for each *whole* token, today
 * @param _priceError {1} Price error to use for each token during auction pricing; should be smaller than price error during startRebalance
 * @param _finalStageAt {1} The % rebalanced from the initial Folio to determine when is the final stage of the rebalance
 */
export const getOpenAuction = (
  rebalance: Rebalance,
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
): [OpenAuctionArgs, AuctionMetrics] => {
  if (debug) {
    console.log(
      "getOpenAuction",
      rebalance,
      _supply,
      _initialSupply,
      _initialAssets,
      _targetBasket,
      _assets,
      _decimals,
      _prices,
      _priceError,
      _finalStageAt,
    );
  }

  if (
    rebalance.tokens.length != _initialAssets.length ||
    _initialAssets.length != _targetBasket.length ||
    _targetBasket.length != _assets.length ||
    _assets.length != _decimals.length ||
    _decimals.length != _prices.length ||
    _prices.length != _priceError.length
  ) {
    throw new Error("getOpenAuction: length mismatch");
  }

  if (_finalStageAt > 1) {
    throw new Error("finalStageAt must be less than 1");
  }

  // ================================================================

  // {wholeShare} = {share} / {share/wholeShare}
  const supply = new Decimal(_supply.toString()).div(D18d);

  // {wholeShare} = {share} / {share/wholeShare}
  const initialSupply = new Decimal(_initialSupply.toString()).div(D18d);

  // {1} = D18{1} / D18
  let targetBasket = _targetBasket.map((a) => new Decimal(a.toString()).div(D18d));

  // {USD/wholeTok}
  const prices = _prices.map((a) => new Decimal(a.toString()));
  for (let i = 0; i < prices.length; i++) {
    if (prices[i].lte(ZERO)) {
      // getRebalance() returns basket tokens outside the rebalance too; their prices are never used
      if (!rebalance.tokens[i].inRebalance) {
        prices[i] = ONE;
        continue;
      }

      throw new Error(`missing price for token ${rebalance.tokens[i].token}`);
    }
  }

  // {1}
  const priceError = _priceError.map((a) => new Decimal(a.toString()));

  // {tok/wholeTok}
  const decimalScale = _decimals.map((a) => new Decimal(`1e${a}`));

  // {wholeTok/wholeShare} = {tok} / {tok/wholeTok} / {wholeShare}
  const initialFolio = _initialAssets.map((bal: bigint, i: number) =>
    new Decimal(bal.toString()).div(decimalScale[i]).div(initialSupply),
  );

  // {wholeTok/wholeShare} = {tok} / {tok/wholeTok} / {wholeShare}
  const folio = _assets.map((bal: bigint, i: number) => new Decimal(bal.toString()).div(decimalScale[i]).div(supply));

  // {wholeTok/wholeBU} = D27{tok/BU} * {BU/wholeBU} / {tok/wholeTok} / D27
  let weightRanges = rebalance.tokens.map((params: TokenRebalanceParams, i: number) => {
    return {
      low: new Decimal(params.weight.low.toString()).div(decimalScale[i]).div(D9d),
      spot: new Decimal(params.weight.spot.toString()).div(decimalScale[i]).div(D9d),
      high: new Decimal(params.weight.high.toString()).div(decimalScale[i]).div(D9d),
    };
  });

  // {wholeTok} = {tok} / {tok/wholeTok}
  const maxAuctionSizes = rebalance.tokens.map((params: TokenRebalanceParams, i: number) =>
    new Decimal(params.maxAuctionSize.toString()).div(decimalScale[i]),
  );

  const finalStageAt = new Decimal(_finalStageAt.toString());

  // ================================================================

  // calculate ideal spot limit, the actual BU<->share ratio

  // {USD/wholeShare} = {wholeTok/wholeShare} * {USD/wholeTok}
  const shareValue = folio
    .map((f: DecimalType, i: number) => {
      if (!rebalance.tokens[i].inRebalance) {
        return ZERO;
      }

      return f.mul(prices[i]);
    })
    .reduce((a, b) => a.add(b));

  // {USD/wholeBU} = {wholeTok/wholeBU} * {USD/wholeTok}
  const buValue = weightRanges
    .map((weightRange, i) => {
      if (!rebalance.tokens[i].inRebalance) {
        return ZERO;
      }

      return weightRange.spot.mul(prices[i]);
    })
    .reduce((a, b) => a.add(b));

  const buPriceChange = buValue.sub(shareValue).div(shareValue);
  console.log(`      🧺  ${buPriceChange.mul(100).toFixed(2)}% basket price difference`);

  if (debug) {
    console.log("shareValue", shareValue.toString());
    console.log("buValue", buValue.toString());
  }

  if (buValue.div(shareValue).gt(10) || shareValue.div(buValue).gt(10)) {
    throw new Error("buValue and shareValue are too different, something probably went wrong");
  }

  // ================================================================

  // calculate portionBeingEjected

  // a token is ejected when this auction sets its spot weight to zero: the caller decides through `targetBasket`, unless
  // the weight range only allows zero. The start range alone does not decide it: with deferWeights any token can go to
  // zero, and a spot weight of 1 is a real weight unless the caller targets zero
  const ejectionIndices: number[] = [];
  for (let i = 0; i < rebalance.tokens.length; i++) {
    const { token, inRebalance, weight } = rebalance.tokens[i];
    if (!inRebalance) {
      continue;
    }

    if (targetBasket[i].isZero()) {
      // e.g. a 5.0.0 deferWeights removal placeholder {0, 1, MAX_WEIGHT} that openAuctionUnrestricted() collapsed to
      // {1, 1, 1}: it cannot reach zero, so it stays and sells down to the bottom of its range
      if (weight.low > 0n) {
        console.log(
          `      ⚠️  ${token}: zero target, but its weight range does not reach zero; selling down to its lowest weight`,
        );
        continue;
      }

      ejectionIndices.push(i);
    } else if (weight.high == 0n) {
      ejectionIndices.push(i);
    }
  }

  // only tokens that stay in the rebalance are bought
  const isBought = (i: number): boolean => rebalance.tokens[i].inRebalance && !ejectionIndices.includes(i);

  // everything sold goes into the tokens that stay, so at least one must have a target
  if (!targetBasket.some((portion: DecimalType, i: number) => isBought(i) && portion.gt(ZERO))) {
    throw new Error(
      "no token that stays in the rebalance has a target: targetBasket needs a positive entry to buy into",
    );
  }

  // a positive target on an ejected token (whose range only allows zero) or on a token outside the rebalance goes to
  // the tokens that stay, pro rata, or every one of them would stop short
  // {1}
  const unboughtTarget = targetBasket.reduce(
    (sum: DecimalType, portion: DecimalType, i: number) => (isBought(i) ? sum : sum.add(portion)),
    ZERO,
  );
  if (unboughtTarget.gt(ZERO)) {
    const boughtTarget = targetBasket.reduce(
      (sum: DecimalType, portion: DecimalType, i: number) => (isBought(i) ? sum.add(portion) : sum),
      ZERO,
    );

    targetBasket = targetBasket.map((portion: DecimalType, i: number) =>
      isBought(i) ? portion.div(boughtTarget) : ZERO,
    );
  }

  // {1} = {wholeTok/wholeShare} * {USD/wholeTok} / {USD/wholeShare}
  const portionBeingEjected = ejectionIndices
    .map((i) => {
      return folio[i].mul(prices[i]);
    })
    .reduce((a, b) => a.add(b), ZERO)
    .div(shareValue);

  // ================================================================

  // calculate progressions

  // {wholeBU/wholeShare} = {USD/wholeShare} / {USD/wholeBU}
  const idealSpotLimit = shareValue.div(buValue);

  // {wholeTok/wholeShare} = {wholeTok/wholeBU} * {wholeBU/wholeShare}
  const expectedBalances = weightRanges.map((weightRange) => weightRange.spot.mul(idealSpotLimit));

  // absoluteProgression
  // {1} = {USD/wholeShare} / {USD/wholeShare}
  const progression = folio
    .map((actualBalance, i) => {
      if (!rebalance.tokens[i].inRebalance) {
        return ZERO;
      }

      // {wholeTok/wholeShare}
      const balanceInBasket = expectedBalances[i].gt(actualBalance) ? actualBalance : expectedBalances[i];

      // {USD/wholeShare} = {wholeTok/wholeShare} * {USD/wholeTok}
      return balanceInBasket.mul(prices[i]);
    })
    .reduce((a, b) => a.add(b))
    .div(shareValue);

  // absolute
  // {1} = {USD/wholeShare} / {USD/wholeShare}
  let initialProgression = initialFolio
    .map((initialBalance, i) => {
      if (!rebalance.tokens[i].inRebalance) {
        return ZERO;
      }

      // {wholeTok/wholeShare}
      const balanceInBasket = expectedBalances[i].gt(initialBalance) ? initialBalance : expectedBalances[i];

      // {USD/wholeShare} = {wholeTok/wholeShare} * {USD/wholeTok}
      return balanceInBasket.mul(prices[i]);
    })
    .reduce((a, b) => a.add(b))
    .div(shareValue);

  if (progression.lt(initialProgression)) {
    if (debug) {
      console.log("progression < initialProgression", progression.toString(), initialProgression.toString());
    }
    initialProgression = progression; // don't go backwards, should only happen due to negligible rounding errors
  }

  // {1} = {1} / {1}
  let relativeProgression = initialProgression.eq(ONE)
    ? ONE
    : progression.sub(initialProgression).div(ONE.sub(initialProgression));

  let target = ONE; // absolute
  let round: AuctionRound = AuctionRound.FINAL;

  if (debug) {
    console.log("initialProgression", initialProgression.toString());
    console.log("progression", progression.toString());
    console.log("relativeProgression", relativeProgression.toString());
    console.log("portionBeingEjected", portionBeingEjected.toString());
    console.log("finalStageAt", finalStageAt.toString());
  }

  // approach finalStageAt first
  if (relativeProgression.lt(finalStageAt.sub(0.01))) {
    round = AuctionRound.PROGRESS;

    target = initialProgression.add(ONE.sub(initialProgression).mul(finalStageAt));

    if (target.gt(ONE.sub(EPSILON))) {
      target = ONE;
    }

    if (target.eq(ONE)) {
      round = AuctionRound.FINAL;
    }
  }

  // EJECT -- used later to adjust weights.high and limits.high
  // includes the final stage: hold kept-token surpluses aside until the ejection completes
  if (portionBeingEjected.gt(EPSILON)) {
    round = AuctionRound.EJECT;
  }

  if (target.lte(ZERO) || target.lt(initialProgression) || target.gt(ONE)) {
    throw new Error("something has gone very wrong");
  }

  if (debug) {
    console.log("round", round);
    console.log("target", target.toString());
  }

  // {1}
  const delta = ONE.sub(target);

  // ================================================================

  // get new limits, constrained by extremes

  const idealLowLimit = idealSpotLimit.mul(ONE.sub(delta));
  const idealHighLimit = idealSpotLimit.mul(ONE.add(delta));

  // D18{BU/share} = {wholeBU/wholeShare} * D18 * {1}
  const newLimits = {
    low: bn(idealLowLimit.mul(D18d)),
    spot: bn(idealSpotLimit.mul(D18d)),

    // hold non-eject surpluses aside if ejecting
    high: round == AuctionRound.EJECT ? rebalance.limits.high : bn(idealHighLimit.mul(D18d)),
  };

  // enforce in range
  if (newLimits.low < rebalance.limits.low) {
    newLimits.low = rebalance.limits.low;
  }
  if (newLimits.low > rebalance.limits.high) {
    newLimits.low = rebalance.limits.high;
  }
  if (newLimits.spot < rebalance.limits.low) {
    newLimits.spot = rebalance.limits.low;
  }
  if (newLimits.spot > rebalance.limits.high) {
    newLimits.spot = rebalance.limits.high;
  }
  if (newLimits.high < rebalance.limits.low) {
    newLimits.high = rebalance.limits.low;
  }
  if (newLimits.high > rebalance.limits.high) {
    newLimits.high = rebalance.limits.high;
  }

  if (debug) {
    console.log("newLimits", newLimits);
  }

  // ================================================================

  // get new weights, constrained by extremes

  // {wholeBU/wholeShare} = D18{BU/share} / D18
  const actualLimits = {
    low: new Decimal(newLimits.low.toString()).div(D18d),
    spot: new Decimal(newLimits.spot.toString()).div(D18d),
    high: new Decimal(newLimits.high.toString()).div(D18d),
  };

  // D27{tok/BU}
  const newWeights = rebalance.tokens.map((params: TokenRebalanceParams, i: number) => {
    // {wholeTok/wholeBU} = {USD/wholeShare} * {1} / {wholeBU/wholeShare} / {USD/wholeTok}
    const idealWeight = shareValue.mul(targetBasket[i]).div(actualLimits.spot).div(prices[i]);

    // D27{tok/BU} = {wholeTok/wholeBU} * D27 * {tok/wholeTok} / {BU/wholeBU}
    const newWeightsD27 = {
      low: bn(
        idealWeight
          .mul(idealLowLimit.div(actualLimits.low)) // add the portion of `delta` we failed to propagate through to the low limit
          .mul(D9d)
          .mul(decimalScale[i]),
      ),
      spot: bn(idealWeight.mul(D9d).mul(decimalScale[i])),

      high:
        // hold surpluses aside if ejecting
        round == AuctionRound.EJECT && !ejectionIndices.includes(i)
          ? params.weight.high
          : bn(
              idealWeight
                .mul(idealHighLimit.div(actualLimits.high)) // add the portion of `delta` we failed to propagate through to the high limit
                .mul(D9d)
                .mul(decimalScale[i]),
            ),
    };

    // enforce relative ordering
    if (newWeightsD27.low > newWeightsD27.spot) {
      newWeightsD27.low = newWeightsD27.spot;
    }
    if (newWeightsD27.spot > newWeightsD27.high) {
      newWeightsD27.high = newWeightsD27.spot;
    }

    // enforce in range
    if (newWeightsD27.low < params.weight.low) {
      newWeightsD27.low = params.weight.low;
    } else if (newWeightsD27.low > params.weight.high) {
      newWeightsD27.low = params.weight.high;
    }

    if (newWeightsD27.spot < params.weight.low) {
      newWeightsD27.spot = params.weight.low;
    } else if (newWeightsD27.spot > params.weight.high) {
      newWeightsD27.spot = params.weight.high;
    }

    if (newWeightsD27.high < params.weight.low) {
      newWeightsD27.high = params.weight.low;
    } else if (newWeightsD27.high > params.weight.high) {
      newWeightsD27.high = params.weight.high;
    }

    return newWeightsD27;
  });

  if (debug) {
    console.log("newWeights", newWeights);
  }

  // ================================================================

  // get new prices, constrained by extremes

  // D27{nanoUSD/tok}
  const newPrices = rebalance.tokens.map((params: TokenRebalanceParams, i: number) => {
    // getRebalance() returns basket tokens outside the rebalance with zero prices; they are not auctioned
    if (!params.inRebalance) {
      return params.price;
    }

    // D27{nanoUSD/tok} = {USD/wholeTok} * {nanoUSD/USD} * D27 / {tok/wholeTok}
    const spotPrice = bn(prices[i].mul(D9d).mul(D27d).div(decimalScale[i]));

    if (spotPrice < params.price.low || spotPrice > params.price.high) {
      throw new Error(
        `Token ${params.token}: spot price ${spotPrice.toString()} out of bounds relative to initial range [${params.price.low.toString()}, ${params.price.high.toString()}]! auction launcher MUST closeRebalance to prevent loss!`,
      );
    }

    if (rebalance.priceControl == PriceControl.NONE) {
      return params.price;
    }

    // D27{nanoUSD/tok} = {USD/wholeTok} * {nanoUSD/USD} * D27 / {tok/wholeTok}
    const pricesD27 = {
      low: bn(prices[i].mul(ONE.sub(priceError[i])).mul(D9d).mul(D27d).div(decimalScale[i])),
      high: bn(prices[i].div(ONE.sub(priceError[i])).mul(D9d).mul(D27d).div(decimalScale[i])),
    };

    // low
    if (pricesD27.low < params.price.low) {
      pricesD27.low = params.price.low;
    }
    if (pricesD27.low > params.price.high) {
      pricesD27.low = params.price.high;
    }

    // high
    if (pricesD27.high < params.price.low) {
      pricesD27.high = params.price.low;
    }
    if (pricesD27.high > params.price.high) {
      pricesD27.high = params.price.high;
    }

    if (pricesD27.low == pricesD27.high && priceError[i].gt(ZERO)) {
      throw new Error("no price range");
    }

    return pricesD27;
  });

  if (debug) {
    console.log("newPrices", newPrices);
  }

  // ================================================================

  // final-stage EJECT round: leave room for ejected tokens to clear above spot

  // {USD} value of ejected tokens that cannot clear even with the most headroom the on-chain ranges allow
  let ejectionShortfall = ZERO;

  if (round == AuctionRound.EJECT && delta.eq(ZERO)) {
    const { shortfall, clearsThisAuction } = applyEjectionHeadroom(
      {
        inRebalance: rebalance.tokens.map((params: TokenRebalanceParams) => params.inRebalance),
        ejected: rebalance.tokens.map((_, i: number) => ejectionIndices.includes(i)),
        assets: _assets,
        supply: _supply,
        prices,
        priceError,
        decimalScale,
        auctionPrices: newPrices,
        // {tok} = {USD/wholeShare} * {1} / {USD/wholeTok} * {wholeShare} * {tok/wholeTok}
        targetBalances: targetBasket.map((portion: DecimalType, i: number) =>
          shareValue.mul(portion).div(prices[i]).mul(supply).mul(decimalScale[i]),
        ),
        maxAuctionSizes: rebalance.tokens.map((params: TokenRebalanceParams) => params.maxAuctionSize),
        rebalanceLimits: rebalance.limits,
        weightBounds: rebalance.tokens.map((params: TokenRebalanceParams) => params.weight),
      },
      newLimits,
      newWeights,
    );

    // {USD} = {tok} / {tok/wholeTok} * {USD/wholeTok}
    ejectionShortfall = shortfall
      .map((bal: bigint, i: number) => new Decimal(bal.toString()).div(decimalScale[i]).mul(prices[i]))
      .reduce((a, b) => a.add(b), ZERO);

    if (ejectionShortfall.gt(ZERO)) {
      console.log(
        `      ⚠️  $${ejectionShortfall.toFixed(2)} of ejected tokens may not clear within the on-chain ranges and size caps`,
      );
    }

    if (debug) {
      if (!clearsThisAuction) {
        console.log("ejected tokens may need more than one auction to clear");
      }
      console.log("newLimits (with ejection headroom)", newLimits);
      console.log("newWeights (with ejection headroom)", newWeights);
    }
  }

  // a token that stays keeps a positive spot weight: rounding, or the ejection headroom caps, must not set it to zero,
  // which would eject it, and which an unrestricted reopen would make permanent
  // within range: its weight range does not only allow zero, or it would be ejected
  newWeights.forEach((weight: WeightRange, i: number) => {
    if (rebalance.tokens[i].inRebalance && !ejectionIndices.includes(i) && weight.spot == 0n) {
      newWeights[i] = { low: weight.low, spot: 1n, high: weight.high > 1n ? weight.high : 1n };
    }
  });

  // ================================================================

  // calculate metrics

  // basket
  const auctionTokens: string[] = [];
  const auctionWeights: WeightRange[] = []; // D27{tok/BU}
  const auctionPrices: PriceRange[] = []; // D27{nanoUSD/tok}

  // surpluses and deficits
  const surplusTokens: string[] = [];
  const surplusTokenSizes: number[] = []; // {USD}
  const deficitTokens: string[] = [];
  const deficitTokenSizes: number[] = []; // {USD}

  rebalance.tokens.forEach((params: TokenRebalanceParams, i: number) => {
    if (!rebalance.tokens[i].inRebalance) {
      return;
    }

    auctionTokens.push(params.token);
    auctionWeights.push(newWeights[i]);
    auctionPrices.push(newPrices[i]);

    // {tok} = D27{tok/BU} * D18{BU/share} * {share} / D18 / D27
    const buyUpTo = (newWeights[i].low * newLimits.low * _supply) / D18n / D27n;
    const sellDownTo = (newWeights[i].high * newLimits.high * _supply + (D18n * D27n - 1n)) / D18n / D27n;

    if (_assets[i] < buyUpTo) {
      // {wholeTok} = {tok} / {tok/wholeTok}
      let deficitAmount = new Decimal((buyUpTo - _assets[i]).toString()).div(decimalScale[i]);

      if (deficitAmount.gt(maxAuctionSizes[i])) {
        deficitAmount = maxAuctionSizes[i];
      }

      // {USD} = {wholeTok} * {USD/wholeTok}
      const tokenDeficitValue = deficitAmount.mul(prices[i]);

      if (tokenDeficitValue.gt(EPSILON)) {
        deficitTokens.push(params.token);
        deficitTokenSizes.push(tokenDeficitValue.toNumber());
      }
    } else if (_assets[i] > sellDownTo) {
      // {wholeTok} = {tok} / {tok/wholeTok}
      let surplusAmount = new Decimal((_assets[i] - sellDownTo).toString()).div(decimalScale[i]);

      if (surplusAmount.gt(maxAuctionSizes[i])) {
        surplusAmount = maxAuctionSizes[i];
      }

      // {USD} = {wholeTok} * {USD/wholeTok}
      const tokenSurplusValue = surplusAmount.mul(prices[i]);

      if (tokenSurplusValue.gt(EPSILON)) {
        surplusTokens.push(params.token);
        surplusTokenSizes.push(tokenSurplusValue.toNumber());
      }
    }
  });

  const surplusSize = surplusTokenSizes.reduce((a, b) => a + b, 0);
  const deficitSize = deficitTokenSizes.reduce((a, b) => a + b, 0);
  const auctionSize = surplusSize > deficitSize ? deficitSize : surplusSize;

  // update targeting estimates

  // {1} = {1} + {USD} / ({share} * {USD/share})
  const adjustedTarget = progression.add(new Decimal(auctionSize).div(shareValue.mul(supply)));
  if (adjustedTarget.lte(ONE)) {
    target = adjustedTarget;
  }

  const relativeTarget = target.sub(initialProgression).div(ONE.sub(initialProgression));

  return [
    {
      rebalanceNonce: rebalance.nonce,
      tokens: auctionTokens,
      newWeights: auctionWeights,
      newPrices: auctionPrices,
      newLimits: newLimits,
    },
    {
      round: round,
      initialProgression: initialProgression.toNumber(),
      absoluteProgression: progression.toNumber(),
      relativeProgression: relativeProgression.toNumber(),
      target: target.toNumber(),
      relativeTarget: relativeTarget.toNumber(),
      auctionSize: auctionSize,
      surplusTokens: surplusTokens,
      surplusTokenSizes: surplusTokenSizes,
      deficitTokens: deficitTokens,
      deficitTokenSizes: deficitTokenSizes,
      ejectionShortfall: ejectionShortfall.toNumber(),
    },
  ];
};
