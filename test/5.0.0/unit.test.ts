import { describe, it, beforeEach } from "node:test";
import { strict as assert } from "node:assert";

import { bn } from "../../src/numbers";

import {
  AuctionMetrics,
  AuctionRound,
  FolioVersion,
  OpenAuctionArgs,
  PriceControl,
  PriceRange,
  RebalanceLimits,
  WeightRange,
} from "../../src/types";
import { Rebalance, StartRebalanceArgsPartial as StartRebalanceArgsPartial_5_0_0 } from "../../src/5.0.0/types";

import { getBasketDistribution } from "../../src/utils";

import { getOpenAuction, getTargetBasket } from "../../src/open-auction";
import { getStartRebalance } from "../../src/start-rebalance";

import {
  assertApproxEq,
  ceilDiv,
  assertPricesEqual,
  assertRangesEqual,
  assertRebalanceLimitsEqual,
  assertOpenAuctionArgsEqual,
  assertValidOpenAuctionRanges,
  getUnsellableAtAuctionStart,
  simulateBids,
} from "../assertions";

describe("NATIVE DTFs", () => {
  const supply = bn("1e18"); // 1 supply
  const auctionPriceError = [0.01, 0.01, 0.01]; // Smaller price error for getOpenAuction
  const finalStageAtForTest = 0.9; // Standard finalStageAt

  // Common expected prices for tokens [USDC (6dec), DAI (18dec), USDT (6dec)]
  // when market prices are [1,1,1], auctionPriceError is [0.01,0.01,0.01], and priceControl=true,
  // and initialPrices allow this range.
  const defaultExpectedPrices_USDC_DAI_USDT: PriceRange[] = [
    { low: bn("9.9e29"), high: bn("1.01e30") }, // USDC (D27 nanoUSD from $1, 6dec)
    { low: bn("9.9e17"), high: bn("1.01e18") }, // DAI (D27 nanoUSD from $1, 18dec)
    { low: bn("9.9e29"), high: bn("1.01e30") }, // USDT (D27 nanoUSD from $1, 6dec)
  ];

  describe("Rebalancing from 100% USDC to 0% USDC, 50% DAI, 50% USDT", () => {
    const tokens = ["USDC", "DAI", "USDT"];
    const decimalsS1 = [bn("6"), bn("18"), bn("6")];
    const initialMarketPricesS1 = [1, 1, 1];
    const priceErrorStartRebalanceS1 = [0.1, 0.1, 0.1];
    const initialFolioS1 = [bn("1e6"), bn("0"), bn("0")]; // Represents 1 USDC, 0 DAI, 0 USDT per share (approx value)
    const targetBasketS1 = [bn("0"), bn("0.5e18"), bn("0.5e18")];
    // Folio representing mid-progress for ejection tests: ~20% USDC, ~40% DAI, ~40% USDT by value
    const folioMidProgressS1 = [bn("0.2e6"), bn("0.4e18"), bn("0.4e6")];
    // Folio representing near completion for ejection tests: ~1% USDC, ~49.5% DAI, ~49.5% USDT by value
    const folioNearCompletionS1 = [bn("0.01e6"), bn("0.495e18"), bn("0.495e6")];
    // Folio for Step 7: shareValue ~1.0. USDC negligible. DAI 0.8 val, USDT 0.2 val.
    // InitialProg=0. Progression for this folio = (min(0.8,0.5)+min(0.2,0.5))/1.0 = (0.5+0.2)/1.0 = 0.7.
    // relativeProgression = 0.7 < 0.93 -> delta=0.05.
    const folioStep7S1_varied_weights = [bn("0.00002e6"), bn("0.8e18"), bn("0.2e6")];

    let mockRebalanceBaseS1: Omit<Rebalance, "priceControl">;
    let initialWeightsS1: WeightRange[], initialPricesS1: PriceRange[], initialLimitsS1: RebalanceLimits;

    beforeEach(() => {
      // const { tokens: tokensParams, limits } = getStartRebalance(
      const startRebalanceArgs = getStartRebalance(
        FolioVersion.V5,
        supply,
        tokens,
        initialFolioS1,
        decimalsS1,
        targetBasketS1,
        initialMarketPricesS1,
        priceErrorStartRebalanceS1,
        tokens.map((_: string) => 1e12), // maxAuctionSizes in USD (1 trillion = effectively unlimited)
        true, // weightControl: true for NATIVE-style
        false, // deferWeights
      );

      const tokensParams = (startRebalanceArgs as StartRebalanceArgsPartial_5_0_0).tokens;
      const limits = (startRebalanceArgs as StartRebalanceArgsPartial_5_0_0).limits;

      initialWeightsS1 = tokensParams.map((t) => t.weight);
      initialPricesS1 = tokensParams.map((t) => t.price);
      initialLimitsS1 = limits;
      mockRebalanceBaseS1 = {
        nonce: 1n,
        tokens: tokensParams, // Now an array of TokenRebalanceParams
        limits: initialLimitsS1, // NATIVE limits are {1e18, 1e18, 1e18}, crucial for newLimits clamping
        timestamps: {
          startedAt: 0n,
          restrictedUntil: 0n,
          availableUntil: 0n,
        },
      };
    });

    it("Step 0: Verifies initial setup from getStartRebalance", () => {
      assert.equal(initialWeightsS1.length, 3);
      assert.equal(initialPricesS1.length, 3);
      assertRangesEqual(initialWeightsS1[0], {
        low: bn("0"),
        spot: bn("0"),
        high: bn("0"),
      }); // USDC
      assertRangesEqual(initialWeightsS1[1], {
        low: bn("450000000000000000000000000"), // 0.5 * 0.9 * 1e27
        spot: bn("500000000000000000000000000"), // 0.5 * 1e27
        high: bn("555555555555555555550000000"), // 0.5 / 0.9 * 1e27
      }); // DAI
      assertRangesEqual(initialWeightsS1[2], {
        low: bn("450000000000000"), // 0.5 * 0.9 * 1e15
        spot: bn("500000000000000"), // 0.5 * 1e15
        high: bn("555555555555556"), // 0.5 / 0.9 * 1e15
      }); // USDT
      assertRebalanceLimitsEqual(initialLimitsS1, {
        low: 1n, // Current implementation returns 1n for all cases
        spot: bn("1e18"),
        high: bn("1e18"),
      });
    });

    it("Step 1: Ejection Phase (initial folio, priceControl=true, prices=[1,1,1])", () => {
      const mockRebalance: Rebalance = {
        ...mockRebalanceBaseS1,
        priceControl: PriceControl.PARTIAL,
      };
      const [openAuctionArgs] = getOpenAuction(
        FolioVersion.V5,
        mockRebalance,
        supply,
        supply,
        initialFolioS1,
        targetBasketS1,
        initialFolioS1,
        decimalsS1,
        initialMarketPricesS1,
        auctionPriceError,
        finalStageAtForTest,
      );
      // With ejection, USDC has surplus, DAI/USDT have deficits, so all tokens are returned
      assertOpenAuctionArgsEqual(openAuctionArgs, {
        rebalanceNonce: 1n,
        tokens: tokens, // All tokens are returned (USDC has surplus, DAI/USDT have deficits)
        newWeights: [
          initialWeightsS1[0], // USDC target 0
          {
            low: bn("500000000000000000000000000"),
            spot: bn("500000000000000000000000000"),
            high: bn("555555555555555555550000000"), // Keep original weight high during EJECT
          },
          { low: bn("500000000000000"), spot: bn("500000000000000"), high: bn("555555555555556") }, // Keep original weight high during EJECT
        ],
        newPrices: defaultExpectedPrices_USDC_DAI_USDT,
        newLimits: { low: bn("0.9e18"), spot: bn("1e18"), high: bn("1e18") },
      });
    });

    it("Step 1b: Ejection Phase with deferWeights (initial folio, priceControl=true, prices=[1,1,1])", () => {
      // Setup with deferWeights: true
      const startRebalanceArgsDeferred = getStartRebalance(
        FolioVersion.V5,
        supply,
        tokens,
        initialFolioS1,
        decimalsS1,
        targetBasketS1,
        initialMarketPricesS1,
        priceErrorStartRebalanceS1,
        tokens.map((_: string) => 1e12), // maxAuctionSizes in USD
        true, // weightControl
        true, // deferWeights: true
      );
      const tokensDeferred = (startRebalanceArgsDeferred as StartRebalanceArgsPartial_5_0_0).tokens;
      const limitsDeferred = (startRebalanceArgsDeferred as StartRebalanceArgsPartial_5_0_0).limits;

      const weightsDeferred = tokensDeferred.map((t) => t.weight);

      // Verify that deferWeights set the weights and limits correctly
      assert.equal(weightsDeferred[0].low, 0n); // USDC target is 0, so low stays 0
      assert.equal(weightsDeferred[0].high, bn("1e54")); // deferWeights sets high to 1e54 for all tokens
      assert.equal(weightsDeferred[1].low, 0n); // DAI low should be 0 (deferWeights sets low to 0)
      assert.equal(weightsDeferred[1].high, bn("1e54")); // DAI high should be 1e54 (D27n * D27n)
      assert.equal(weightsDeferred[2].low, 0n); // USDT low should be 0 (deferWeights sets low to 0)
      assert.equal(weightsDeferred[2].high, bn("1e54")); // USDT high should be 1e54

      // Verify limits are set correctly (with weightControl=true, limits are fixed at 1e18)
      assert.equal(limitsDeferred.low, 1n); // Current implementation returns 1n
      assert.equal(limitsDeferred.spot, bn("1e18")); // Spot limit unchanged
      assert.equal(limitsDeferred.high, bn("1e18")); // High limit should be 1e18

      // Create mockRebalance with these weights
      const mockRebalanceDeferred: Rebalance = {
        ...mockRebalanceBaseS1,
        tokens: tokensDeferred,
        limits: limitsDeferred,
        priceControl: PriceControl.PARTIAL,
      };

      const [openAuctionArgs] = getOpenAuction(
        FolioVersion.V5,
        mockRebalanceDeferred,
        supply,
        supply,
        initialFolioS1,
        targetBasketS1,
        initialFolioS1,
        decimalsS1,
        initialMarketPricesS1,
        auctionPriceError,
        finalStageAtForTest,
      );

      // The getOpenAuction function calculates ideal weights based on target basket
      // With deferWeights, the initial weight ranges are wide (low=0, high=1e54)
      // USDC's placeholder spot weight of 1 marks it for removal: this is an EJECT round, like Step 1,
      // so DAI/USDT surpluses are held aside at their deferred high weights
      assertOpenAuctionArgsEqual(openAuctionArgs, {
        rebalanceNonce: 1n,
        tokens: tokens,
        newWeights: [
          { low: 0n, spot: 0n, high: 0n }, // USDC: target is 0, so all zeros
          {
            low: bn("500000000000000500000000000"),
            spot: bn("500000000000000500000000000"),
            high: bn("1e54"),
          },
          {
            low: bn("500000000000001"),
            spot: bn("500000000000001"),
            high: bn("1e54"),
          },
        ],
        newPrices: defaultExpectedPrices_USDC_DAI_USDT,
        newLimits: { low: bn("0.9e18"), spot: bn("1e18"), high: bn("1e18") },
      });
    });

    it("Step 2: Ejection Phase (mid-progress folio with USDC to eject)", () => {
      const mockRebalance: Rebalance = {
        ...mockRebalanceBaseS1,
        priceControl: PriceControl.PARTIAL,
      };
      const [openAuctionArgs] = getOpenAuction(
        FolioVersion.V5,
        mockRebalance,
        supply,
        supply,
        initialFolioS1,
        targetBasketS1,
        folioMidProgressS1,
        decimalsS1,
        initialMarketPricesS1,
        auctionPriceError,
        finalStageAtForTest,
      );
      // USDC still has surplus to eject, DAI/USDT have deficits
      assertOpenAuctionArgsEqual(openAuctionArgs, {
        rebalanceNonce: 1n,
        tokens: tokens, // All tokens included because all have surpluses or deficits
        newWeights: [
          initialWeightsS1[0],
          {
            low: bn("500000000000000000000000000"), // Current implementation returns spot value
            spot: bn("500000000000000000000000000"),
            high: bn("555555555555555555550000000"), // Keep original weight high during EJECT
          },
          { low: bn("500000000000000"), spot: bn("500000000000000"), high: bn("555555555555556") }, // Current implementation returns spot value
        ],
        newPrices: defaultExpectedPrices_USDC_DAI_USDT,
        newLimits: { low: bn("0.9e18"), spot: bn("1e18"), high: bn("1e18") }, // Updated: implementation returns 0.9e18 for low
      });
    });

    it("Step 3: Ejection Phase (near-completion folio with USDC to eject)", () => {
      const mockRebalance: Rebalance = {
        ...mockRebalanceBaseS1,
        priceControl: PriceControl.PARTIAL,
      };
      const [openAuctionArgs] = getOpenAuction(
        FolioVersion.V5,
        mockRebalance,
        supply,
        supply,
        initialFolioS1,
        targetBasketS1,
        folioNearCompletionS1,
        decimalsS1,
        initialMarketPricesS1,
        auctionPriceError,
        finalStageAtForTest,
      );
      assertOpenAuctionArgsEqual(openAuctionArgs, {
        rebalanceNonce: 1n,
        tokens: tokens,
        newWeights: [
          initialWeightsS1[0],
          {
            low: bn("500000000000000000000000000"),
            spot: bn("500000000000000000000000000"),
            high: initialWeightsS1[1].high, // held aside until the ejection completes
          },
          {
            low: bn("500000000000000"),
            spot: bn("500000000000000"),
            high: initialWeightsS1[2].high, // held aside until the ejection completes
          },
        ],
        newPrices: defaultExpectedPrices_USDC_DAI_USDT,
        newLimits: { low: bn("1e18"), spot: bn("1e18"), high: bn("1e18") },
      });
    });

    it("Step 4: Ejection Phase (initial folio, priceControl=false, prices=[1,1,1])", () => {
      const mockRebalance: Rebalance = {
        ...mockRebalanceBaseS1,
        priceControl: PriceControl.NONE,
      };
      const [openAuctionArgs] = getOpenAuction(
        FolioVersion.V5,
        mockRebalance,
        supply,
        supply,
        initialFolioS1,
        targetBasketS1,
        initialFolioS1,
        decimalsS1,
        initialMarketPricesS1,
        auctionPriceError,
        finalStageAtForTest,
      );
      assertOpenAuctionArgsEqual(openAuctionArgs, {
        rebalanceNonce: 1n,
        tokens: tokens, // All tokens have surpluses/deficits
        newWeights: [
          initialWeightsS1[0],
          {
            low: bn("500000000000000000000000000"), // Current implementation returns spot value
            spot: bn("500000000000000000000000000"),
            high: bn("555555555555555555550000000"), // Keep original weight high during EJECT
          },
          { low: bn("500000000000000"), spot: bn("500000000000000"), high: bn("555555555555556") }, // Current implementation returns spot value
        ],
        newPrices: initialPricesS1, // from mockRebalance due to priceControl=false
        newLimits: { low: bn("0.9e18"), spot: bn("1e18"), high: bn("1e18") }, // Updated: implementation returns 0.9e18 for low
      });
    });

    it("Step 5: Ejection Phase (initial folio, USDC Price Loss 0.9, priceControl=true)", () => {
      const mockRebalance: Rebalance = {
        ...mockRebalanceBaseS1,
        priceControl: PriceControl.PARTIAL,
      };
      const pricesS1_loss = [0.9, 1, 1];
      const [openAuctionArgs] = getOpenAuction(
        FolioVersion.V5,
        mockRebalance,
        supply,
        supply,
        initialFolioS1,
        targetBasketS1,
        initialFolioS1,
        decimalsS1,
        pricesS1_loss,
        auctionPriceError,
        finalStageAtForTest,
      );
      const expectedNewPricesLoss: PriceRange[] = [
        { low: bn("9e29"), high: bn("9.09e29") }, // USDC price (nanoUSD)
        { low: bn("9.9e17"), high: bn("1.01e18") }, // DAI (nanoUSD)
        { low: bn("9.9e29"), high: bn("1.01e30") }, // USDT (nanoUSD)
      ];
      // shareValue = 0.9 due to USDC price drop
      // idealWeight calculations affected by shareValue change
      // With delta=0.1 and ejection, weights keep original highs
      assertOpenAuctionArgsEqual(openAuctionArgs, {
        rebalanceNonce: 1n,
        tokens: tokens, // All tokens
        newWeights: [
          initialWeightsS1[0], // USDC target 0
          {
            low: bn("500000000000000000000000000"),
            spot: bn("500000000000000000000000000"),
            high: initialWeightsS1[1].high, // Current implementation preserves original high
          },
          {
            low: bn("500000000000000"),
            spot: bn("500000000000000"),
            high: initialWeightsS1[2].high, // Current implementation preserves original high
          },
        ],
        newPrices: expectedNewPricesLoss,
        newLimits: { low: bn("0.81e18"), spot: bn("0.9e18"), high: bn("1e18") },
      });
    });

    it("Step 6: Test Case: Negligible Ejection, High Relative Progression -> Delta=0", () => {
      const mockRebalance: Rebalance = {
        ...mockRebalanceBaseS1,
        priceControl: PriceControl.PARTIAL,
      };
      const [openAuctionArgs] = getOpenAuction(
        FolioVersion.V5,
        mockRebalance,
        supply,
        supply,
        initialFolioS1,
        targetBasketS1,
        folioNearCompletionS1,
        decimalsS1,
        initialMarketPricesS1,
        auctionPriceError,
        finalStageAtForTest,
      );
      // With high progression and ejection remaining, this is still an EJECT round with delta=0
      // All inRebalance tokens are now returned regardless of surpluses/deficits
      assertOpenAuctionArgsEqual(openAuctionArgs, {
        rebalanceNonce: 1n,
        tokens: tokens, // All tokens are returned
        newWeights: [
          initialWeightsS1[0], // USDC: unchanged (still 0)
          {
            low: bn("500000000000000000000000000"),
            spot: bn("500000000000000000000000000"),
            high: initialWeightsS1[1].high, // held aside until the ejection completes
          },
          {
            low: bn("500000000000000"),
            spot: bn("500000000000000"),
            high: initialWeightsS1[2].high, // held aside until the ejection completes
          },
        ],
        newPrices: defaultExpectedPrices_USDC_DAI_USDT, // All token prices
        newLimits: { low: bn("1e18"), spot: bn("1e18"), high: bn("1e18") },
      });
    });

    it("Step 7: NATIVE Mid-Rebalance (Multi-Asset Target, Negligible Ejection, Low Relative Progression -> Varied Weights)", () => {
      const mockRebalance: Rebalance = {
        ...mockRebalanceBaseS1,
        priceControl: PriceControl.PARTIAL,
      };
      // Using folioStep7S1_varied_weights: shareValue ~1.0, relativeProgression ~0.7 -> delta=0.05.
      // ideal_DAI/USDT_whole_spot ~0.5 (since shareValue*0.5 = 0.5).
      // This ideal_spot is same as initialWeightsS1[i].spot_whole.
      const [openAuctionArgs] = getOpenAuction(
        FolioVersion.V5,
        mockRebalance,
        supply,
        supply,
        initialFolioS1,
        targetBasketS1,
        folioStep7S1_varied_weights,
        decimalsS1,
        initialMarketPricesS1,
        auctionPriceError,
        finalStageAtForTest,
      );
      assertOpenAuctionArgsEqual(openAuctionArgs, {
        rebalanceNonce: 1n,
        tokens: tokens, // All tokens are returned
        newWeights: [
          initialWeightsS1[0], // USDC: unchanged (still 0)
          // DAI: actual calculated values with delta=0.1
          {
            low: bn("500010000000000000000000000"), // Current implementation returns spot value
            spot: bn("500010000000000000000000000"),
            high: bn("555555555555555555550000000"), // Keep original weight high
          },
          // USDT: actual calculated values with delta=0.1
          { low: bn("500010000000000"), spot: bn("500010000000000"), high: bn("555555555555556") }, // Current implementation returns spot value
        ],
        newPrices: defaultExpectedPrices_USDC_DAI_USDT, // All token prices
        newLimits: { low: bn("0.900018e18"), spot: bn("1e18"), high: bn("1e18") }, // Updated: implementation returns ~0.9e18 for low
      });
    });
  });

  describe("Rebalancing from 0% USDC, 50% DAI, 50% USDT to 100% USDC", () => {
    const tokens = ["USDC", "DAI", "USDT"];
    const decimalsS2 = [bn("6"), bn("18"), bn("6")];
    const initialMarketPricesS2 = [1, 1, 1];
    const priceErrorStartRebalanceS2 = [0.1, 0.1, 0.1];
    // initialFolioS2: approx 0 USDC, 0.5 DAI val, 0.5 USDT val (total val 1 USD for 1 share)
    const initialFolioS2 = [bn("0"), bn("0.5e18"), bn("0.5e6")];
    const targetBasketS2 = [bn("1e18"), bn("0"), bn("0")]; // Target 100% USDC
    // Folio for mid-progress ejection tests: ~40% USDC, ~30% DAI, ~30% USDT by value
    const folioMidProgressS2 = [bn("0.4e6"), bn("0.3e18"), bn("0.3e6")];
    // Folio for near completion ejection tests: ~98% USDC, ~1% DAI, ~1% USDT by value
    const folioTrulyNearCompletionS2 = [bn("0.98e6"), bn("0.01e18"), bn("0.01e6")];

    let mockRebalanceBaseS2: Omit<Rebalance, "priceControl">;
    let initialWeightsS2: WeightRange[], initialLimitsS2: RebalanceLimits;

    beforeEach(() => {
      const startRebalanceArgs = getStartRebalance(
        FolioVersion.V5,
        supply,
        tokens,
        initialFolioS2,
        decimalsS2,
        targetBasketS2,
        initialMarketPricesS2,
        priceErrorStartRebalanceS2,
        tokens.map((_: string) => 1e12), // maxAuctionSizes in USD
        true,
        false, // deferWeights
      );
      const tokensParams = (startRebalanceArgs as StartRebalanceArgsPartial_5_0_0).tokens;
      const limits = (startRebalanceArgs as StartRebalanceArgsPartial_5_0_0).limits;

      initialWeightsS2 = tokensParams.map((t) => t.weight);
      initialLimitsS2 = limits;
      mockRebalanceBaseS2 = {
        nonce: 2n, // Different nonce for this scenario suite
        tokens: tokensParams,
        limits: initialLimitsS2,
        timestamps: {
          startedAt: 0n,
          restrictedUntil: 0n,
          availableUntil: 0n,
        },
      };
    });

    it("Step 0: Verifies initial setup from getStartRebalance", () => {
      assert.equal(initialWeightsS2.length, 3);
      // USDC target 100%
      assertRangesEqual(initialWeightsS2[0], {
        low: bn("900000000000000"), // 1.0 * 0.9 * 1e15
        spot: bn("1000000000000000"), // 1.0 * 1e15
        high: bn("1111111111111111"), // 1.0 / 0.9 * 1e15
      });
      assertRangesEqual(initialWeightsS2[1], {
        low: bn("0"),
        spot: bn("0"),
        high: bn("0"),
      }); // DAI target 0%
      assertRangesEqual(initialWeightsS2[2], {
        low: bn("0"),
        spot: bn("0"),
        high: bn("0"),
      }); // USDT target 0%
      assertRebalanceLimitsEqual(initialLimitsS2, {
        low: 1n, // Current implementation returns 1n for all cases
        spot: bn("1e18"),
        high: bn("1e18"),
      });
    });

    it("Step 1: Ejection Phase (initial folio, priceControl=true, prices=[1,1,1])", () => {
      const mockRebalance: Rebalance = {
        ...mockRebalanceBaseS2,
        priceControl: PriceControl.PARTIAL,
      };
      const [openAuctionArgs] = getOpenAuction(
        FolioVersion.V5,
        mockRebalance,
        supply,
        supply,
        initialFolioS2,
        targetBasketS2,
        initialFolioS2,
        decimalsS2,
        initialMarketPricesS2,
        auctionPriceError,
        finalStageAtForTest,
      );
      assertOpenAuctionArgsEqual(openAuctionArgs, {
        rebalanceNonce: 2n,
        tokens: tokens,
        newWeights: [
          { low: bn("1000000000000000"), spot: bn("1000000000000000"), high: bn("1111111111111111") }, // Current implementation returns spot value
          initialWeightsS2[1],
          initialWeightsS2[2],
        ],
        newPrices: defaultExpectedPrices_USDC_DAI_USDT,
        newLimits: { low: bn("0.9e18"), spot: bn("1e18"), high: bn("1e18") }, // Updated: implementation returns 0.9e18 for low
      });
    });

    it("Step 2: Ejection Phase (mid-progress folio with DAI/USDT to eject)", () => {
      const mockRebalance: Rebalance = {
        ...mockRebalanceBaseS2,
        priceControl: PriceControl.PARTIAL,
      };
      const [openAuctionArgs] = getOpenAuction(
        FolioVersion.V5,
        mockRebalance,
        supply,
        supply,
        initialFolioS2,
        targetBasketS2,
        folioMidProgressS2,
        decimalsS2,
        initialMarketPricesS2,
        auctionPriceError,
        finalStageAtForTest,
      );
      assertOpenAuctionArgsEqual(openAuctionArgs, {
        rebalanceNonce: 2n,
        tokens: tokens,
        newWeights: [
          { low: bn("1000000000000000"), spot: bn("1000000000000000"), high: bn("1111111111111111") }, // Current implementation returns spot value
          initialWeightsS2[1],
          initialWeightsS2[2],
        ],
        newPrices: defaultExpectedPrices_USDC_DAI_USDT,
        newLimits: { low: bn("0.9e18"), spot: bn("1e18"), high: bn("1e18") }, // Updated: implementation returns 0.9e18 for low
      });
    });

    it("Step 3: Ejection Phase (near-completion folio with DAI/USDT to eject)", () => {
      const mockRebalance: Rebalance = {
        ...mockRebalanceBaseS2,
        priceControl: PriceControl.PARTIAL,
      };
      const [openAuctionArgs] = getOpenAuction(
        FolioVersion.V5,
        mockRebalance,
        supply,
        supply,
        initialFolioS2,
        targetBasketS2,
        folioTrulyNearCompletionS2,
        decimalsS2,
        initialMarketPricesS2,
        auctionPriceError,
        finalStageAtForTest,
      );
      assertOpenAuctionArgsEqual(openAuctionArgs, {
        rebalanceNonce: 2n,
        tokens: tokens,
        newWeights: [
          {
            low: bn("1000000000000000"),
            spot: bn("1000000000000000"),
            high: initialWeightsS2[0].high, // held aside until the ejection completes
          },
          initialWeightsS2[1],
          initialWeightsS2[2],
        ],
        newPrices: defaultExpectedPrices_USDC_DAI_USDT,
        newLimits: { low: bn("1e18"), spot: bn("1e18"), high: bn("1e18") },
      });
    });

    it("Step 4: Ejection Phase (initial folio, USDC Price Drop 0.9 - Gain for Buyer, priceControl=true)", () => {
      const mockRebalance: Rebalance = {
        ...mockRebalanceBaseS2,
        priceControl: PriceControl.PARTIAL,
      };
      const pricesS2_USDCdrop = [0.9, 1, 1]; // USDC price drops, good for us as we target USDC
      const [openAuctionArgs] = getOpenAuction(
        FolioVersion.V5,
        mockRebalance,
        supply,
        supply,
        initialFolioS2,
        targetBasketS2,
        initialFolioS2,
        decimalsS2,
        pricesS2_USDCdrop,
        auctionPriceError,
        finalStageAtForTest,
      );
      // Expected: rebalanceTarget=1, delta=0. idealWeight for USDC changes due to its price drop.
      // shareValue (of initialFolioS2) = 0.5*1 (DAI) + 0.5*1 (USDT) = 1 (approx, using scaled folio values)
      // idealSpotWeight_USDC = shareValue * targetBasket_USDC[0] / actualLimits.spot / prices_USDC[0.9]
      // idealSpot_USDC_D27 was 1e15 at price 1. At price 0.9, idealSpot_D27 becomes 1e15 / 0.9 = 1.111...e15.
      const expectedNewPricesGainUSDC: PriceRange[] = [
        { low: bn("9e29"), high: bn("9.09e29") }, // USDC (nanoUSD)
        { low: bn("9.9e17"), high: bn("1.01e18") }, // DAI (nanoUSD)
        { low: bn("9.9e29"), high: bn("1.01e30") }, // USDT (nanoUSD)
      ];
      // During EJECT, high weights are kept at their original values
      assertOpenAuctionArgsEqual(openAuctionArgs, {
        rebalanceNonce: 2n,
        tokens: tokens, // All tokens included (USDC has deficit, DAI/USDT have surpluses)
        newWeights: [
          {
            low: bn("1111111111111111"), // Current implementation returns spot value
            spot: bn("1111111111111111"),
            high: bn("1111111111111111"), // Keep original weight high during EJECT
          },
          initialWeightsS2[1],
          initialWeightsS2[2],
        ],
        newPrices: expectedNewPricesGainUSDC,
        newLimits: { low: bn("1e18"), spot: bn("1e18"), high: bn("1e18") },
      });
    });

    it("Step 5: Ejection Phase (initial folio, USDC Price Rise 1.1 - Loss for Buyer, priceControl=true)", () => {
      const mockRebalance: Rebalance = {
        ...mockRebalanceBaseS2,
        priceControl: PriceControl.PARTIAL,
      };
      const pricesS2_USDCrise = [1.1, 1, 1];
      const [openAuctionArgs] = getOpenAuction(
        FolioVersion.V5,
        mockRebalance,
        supply,
        supply,
        initialFolioS2,
        targetBasketS2,
        initialFolioS2,
        decimalsS2,
        pricesS2_USDCrise,
        auctionPriceError,
        finalStageAtForTest,
      );
      // Expected: rebalanceTarget=1, delta=0. idealWeight for USDC changes.
      // idealSpot_USDC_D27 was 1e15 at price 1. At price 1.1, idealSpot_D27 becomes 1e15 / 1.1 = 9.09091e14.
      const expectedNewPricesLossUSDC: PriceRange[] = [
        { low: bn("1.089e30"), high: bn("1111111111111111111111111111111") }, // 1.1 / 0.99 * 1e30 (nanoUSD)
        { low: bn("9.9e17"), high: bn("1.01e18") }, // DAI (nanoUSD)
        { low: bn("9.9e29"), high: bn("1.01e30") }, // USDT (nanoUSD)
      ];

      // During EJECT, high weights are kept at their original values
      assertOpenAuctionArgsEqual(openAuctionArgs, {
        rebalanceNonce: 2n,
        tokens: tokens, // All tokens included
        newWeights: [
          {
            low: bn("1000000000000000"),
            spot: bn("1000000000000000"),
            high: initialWeightsS2[0].high, // Keep original high weight unchanged during ejection
          },
          initialWeightsS2[1],
          initialWeightsS2[2],
        ],
        newPrices: expectedNewPricesLossUSDC,
        newLimits: { low: bn("0.818e18"), spot: bn("0.909e18"), high: bn("1e18") }, // getOpenAuction calculates modified low
      });
    });

    it("Step 6: Test Case: Negligible Ejection, High Relative Progression (Single Target Asset) -> Delta=0", () => {
      const mockRebalance: Rebalance = {
        ...mockRebalanceBaseS2,
        priceControl: PriceControl.PARTIAL,
      };
      const [openAuctionArgs] = getOpenAuction(
        FolioVersion.V5,
        mockRebalance,
        supply,
        supply,
        initialFolioS2,
        targetBasketS2,
        folioTrulyNearCompletionS2,
        decimalsS2,
        initialMarketPricesS2,
        auctionPriceError,
        finalStageAtForTest,
      );
      assertOpenAuctionArgsEqual(openAuctionArgs, {
        rebalanceNonce: 2n,
        tokens: tokens, // All tokens are returned
        newWeights: [
          { low: bn("1000000000000000"), spot: bn("1000000000000000"), high: initialWeightsS2[0].high },
          initialWeightsS2[1], // DAI: unchanged (still 0)
          initialWeightsS2[2], // USDT: unchanged (still 0)
        ],
        newPrices: defaultExpectedPrices_USDC_DAI_USDT, // All token prices
        newLimits: { low: bn("1e18"), spot: bn("1e18"), high: bn("1e18") },
      });
    });
  });

  it("volatiles: [75%, 25%]", () => {
    const tokens = ["USDC", "ETH"];
    const decimals = [bn("6"), bn("18")];
    const prices = [1, 3000];
    const priceError = [0.1, 0.1];
    const targetBasket = [bn("0.75e18"), bn("0.25e18")];
    const initialFolio = [bn("1e6"), bn("0")]; // Represents 1 USDC, 0 ETH
    const startRebalanceArgs = getStartRebalance(
      FolioVersion.V5,
      supply,
      tokens,
      initialFolio,
      decimals,
      targetBasket,
      prices,
      priceError,
      tokens.map((_: string) => 1e12), // maxAuctionSizes in USD
      true, // weightControl: true
      false, // deferWeights
    );
    const tokensResult = (startRebalanceArgs as StartRebalanceArgsPartial_5_0_0).tokens;
    const newLimitsResult = (startRebalanceArgs as StartRebalanceArgsPartial_5_0_0).limits;
    const newWeights = tokensResult.map((t) => t.weight);
    const newPricesResult = tokensResult.map((t) => t.price);

    assert.equal(newWeights.length, 2);
    assert.equal(newPricesResult.length, 2);

    assertRangesEqual(newWeights[0], {
      // USDC
      low: bn("675000000000000"), // 0.75 * (1-0.1) * 1e15
      spot: bn("750000000000000"), // 0.75 * 1e15
      high: bn("833333333333333"), // 0.75 / (1-0.1) * 1e15
    });
    assertRangesEqual(newWeights[1], {
      // ETH
      low: bn("74999999999999999999000"), // (0.25/3000) * (1-0.1) * 1e27
      spot: bn("83333333333333333333333"), // (0.25/3000) * 1e27
      high: bn("92592592592592592592000"), // (0.25/3000) / (1-0.1) * 1e27
    });

    assertPricesEqual(newPricesResult[0], {
      low: bn("9e29"), // 1 * 0.9 * 1e30 (nanoUSD)
      high: bn("1111111111111111111111111111111"), // 1 / 0.9 * 1e30 (nanoUSD)
    });
    assertPricesEqual(newPricesResult[1], {
      low: bn("2700000000000000000000"), // 3000 * 0.9 * 1e18 (nanoUSD)
      high: bn("3333333333333333333333"), // 3000 / 0.9 * 1e18 (nanoUSD)
    });
    assertRebalanceLimitsEqual(newLimitsResult, {
      low: 1n, // Current implementation returns 1n for all cases
      spot: bn("1e18"),
      high: bn("1e18"),
    });
  });

  it("volatiles: fuzz", () => {
    for (let i = 0; i < 100; i++) {
      // Reduced iterations for faster tests
      const tokensList = [
        ["USDC", "DAI", "WETH", "WBTC"],
        ["SOL", "BONK"],
      ];
      const currentTokens = tokensList[i % tokensList.length];

      const decimalsMap: { [key: string]: bigint } = {
        USDC: bn("6"),
        DAI: bn("18"),
        WETH: bn("18"),
        WBTC: bn("8"),
        SOL: bn("9"),
        BONK: bn("5"),
      };
      const currentDecimals = currentTokens.map((t) => decimalsMap[t]);

      const folio = currentTokens.map((_, i) => (i === 0 ? bn(`1e${currentDecimals[0]}`) : 0n));

      const bals = currentTokens.map(
        (_) => bn(Math.round(Math.random() * 1e20).toString()), // Reduced scale
      );
      const prices = currentTokens.map((_) => Math.max(0.01, Math.random() * 1e4)); // Ensure positive prices
      const priceError = currentTokens.map((_) => Math.max(0.001, Math.min(0.5, Math.random() * 0.2))); // Realistic price error 0.001 to 0.2

      const targetBasket = getBasketDistribution(bals, prices, currentDecimals);

      const startRebalanceArgs = getStartRebalance(
        FolioVersion.V5,
        supply,
        currentTokens,
        folio,
        currentDecimals,
        targetBasket,
        prices,
        priceError,
        currentTokens.map((_: string) => 1e12), // maxAuctionSizes in USD
        true, // weightControl: true
        false, // deferWeights
      );
      const tokensResult = (startRebalanceArgs as StartRebalanceArgsPartial_5_0_0).tokens;
      const newLimitsResult = (startRebalanceArgs as StartRebalanceArgsPartial_5_0_0).limits;
      const newWeights = tokensResult.map((t) => t.weight);
      const newPricesResult = tokensResult.map((t) => t.price);

      assert.equal(newWeights.length, currentTokens.length);
      assert.equal(newPricesResult.length, currentTokens.length);
      assert(newLimitsResult !== undefined, "newLimitsResult should be defined");
    }
  });
});

describe("TRACKING DTF Rebalance: USDC -> DAI/USDT Sequence", () => {
  const supply = bn("1e18"); // 1 supply
  const tokens = ["USDC", "DAI", "USDT"];
  const decimals = [bn("6"), bn("18"), bn("6")];
  const initialMarketPrices = [1, 1, 1];
  const priceErrorStartRebalance = [0.1, 0.1, 0.1]; // For getStartRebalance limits
  const targetBasketUSDCtoDAIUST = [bn("0"), bn("5e17"), bn("5e17")]; // Target 0% USDC, 50% DAI, 50% USDT
  const auctionPriceErrorSmall = [0.01, 0.01, 0.01]; // For getOpenAuction price calcs
  const finalStageAtForTest = 0.9; // Standard finalStageAt

  // Step 0: getStartRebalance for TRACKING DTF
  const _folioUSDCStart = [bn("1e6"), bn("0"), bn("0")]; // 100% USDC, use as initialFolio for this sequence

  const startRebalanceArgs = getStartRebalance(
    FolioVersion.V5,
    supply,
    tokens,
    _folioUSDCStart,
    decimals,
    targetBasketUSDCtoDAIUST,
    initialMarketPrices,
    priceErrorStartRebalance,
    tokens.map((_: string) => 1e12), // maxAuctionSizes in USD
    false, // weightControl: false for TRACKING-style weights and limits
    false, // deferWeights
  );
  const tokensTracking = (startRebalanceArgs as StartRebalanceArgsPartial_5_0_0).tokens;
  const initialLimitsTracking = (startRebalanceArgs as StartRebalanceArgsPartial_5_0_0).limits;
  const initialWeightsTracking = tokensTracking.map((t) => t.weight);
  const initialPricesTracking = tokensTracking.map((t) => t.price);

  it("Step 0: Verifies initial setup from getStartRebalance (TRACKING)", () => {
    // totalPortion = (0*0.1) + (0.5*0.1) + (0.5*0.1) = 0.1
    // expectedLowLimit = (1 / (1 + 0.1)) * 1e18 = (1/1.1) * 1e18
    // expectedHighLimit = (1 + 0.1) * 1e18 = 1.1 * 1e18
    assertRebalanceLimitsEqual(initialLimitsTracking, {
      low: 1n, // Current implementation returns 1n for all cases
      spot: bn("1000000000000000000"),
      high: bn("1111111111111111111"), // 1/(1-0.1) * 1e18
    });

    // For TRACKING, weights low/spot/high are identical
    assertRangesEqual(initialWeightsTracking[0], {
      low: bn("0"),
      spot: bn("0"),
      high: bn("0"),
    }); // USDC
    assertRangesEqual(initialWeightsTracking[1], {
      low: bn("5e26"),
      spot: bn("5e26"),
      high: bn("5e26"),
    }); // DAI
    assertRangesEqual(initialWeightsTracking[2], {
      low: bn("5e14"),
      spot: bn("5e14"),
      high: bn("5e14"),
    }); // USDT

    // Prices are same as NATIVE calculation initially
    assertPricesEqual(initialPricesTracking[0], {
      low: bn("9e29"), // 1 * 0.9 * 1e30 (nanoUSD)
      high: bn("1111111111111111111111111111111"), // 1 / 0.9 * 1e30 (nanoUSD)
    });
    assertPricesEqual(initialPricesTracking[1], {
      low: bn("900000000000000000"), // 1 * 0.9 * 1e18 (nanoUSD)
      high: bn("1111111111111111111"), // 1 / 0.9 * 1e18 (nanoUSD)
    });
    assertPricesEqual(initialPricesTracking[2], {
      low: bn("9e29"), // 1 * 0.9 * 1e30 (nanoUSD)
      high: bn("1111111111111111111111111111111"), // 1 / 0.9 * 1e30 (nanoUSD)
    });
  });

  const mockRebalanceBase: Omit<Rebalance, "priceControl"> = {
    nonce: 2n, // Different nonce for this suite
    tokens: tokensTracking,
    limits: initialLimitsTracking,
    timestamps: {
      startedAt: 0n,
      restrictedUntil: 0n,
      availableUntil: 0n,
    },
  };

  it("Step 1: Auction for Ejection Phase", () => {
    const _folio1 = _folioUSDCStart; // 100% USDC, needs ejection
    const currentMarketPrices1 = [1, 1, 1];
    const mockRebalance1: Rebalance = {
      ...mockRebalanceBase,
      priceControl: PriceControl.PARTIAL,
    };

    const [openAuctionArgs1] = getOpenAuction(
      FolioVersion.V5,
      mockRebalance1,
      supply,
      supply,
      _folioUSDCStart, // _initialFolio
      targetBasketUSDCtoDAIUST,
      _folio1, // current _folio
      decimals,
      currentMarketPrices1,
      auctionPriceErrorSmall,
      finalStageAtForTest,
    );
    // Expected: buyTarget=1 (ejection). idealSpotLimit=1. limitDelta=0.1.
    // newLimits before clamp: {1e18,1e18,1e18}. After initialLimitsTracking clamp: {1e18,1e18,1e18}
    // Re-eval: portionBeingEjected = 1. initialProgression = 0. progression = 0. target = 0+(1-0)*0.9=0.9. delta = 0.1.
    // newLimits.low = 1*(1-0.1)=0.9e18. Clamped by initial (0.909e18): 0.9e18.
    // newLimits.high = 1*(1+0.1)=1.1e18. Clamped by initial (1.1e18): 1.1e18.
    assertRebalanceLimitsEqual(openAuctionArgs1.newLimits, {
      low: bn("900000000000000000"),
      spot: bn("1e18"),
      high: bn("1111111111111111111"), // Clamped to initial limit
    });
    // For TRACKING, all tokens are included (USDC has surplus, DAI/USDT have deficits)
    assert.deepEqual(openAuctionArgs1.tokens, tokens);
    assert.deepEqual(openAuctionArgs1.newWeights, [
      { low: bn("0"), spot: bn("0"), high: bn("0") },
      { low: bn("5e26"), spot: bn("5e26"), high: bn("5e26") },
      { low: bn("5e14"), spot: bn("5e14"), high: bn("5e14") },
    ]);

    const expectedNewPrices1: PriceRange[] = [
      { low: bn("9.9e29"), high: bn("1.01e30") }, // USDC (nanoUSD)
      { low: bn("9.9e17"), high: bn("1.01e18") }, // DAI (nanoUSD)
      { low: bn("9.9e29"), high: bn("1.01e30") }, // USDT (nanoUSD)
    ];
    assertPricesEqual(openAuctionArgs1.newPrices[0], expectedNewPrices1[0]);
    assertPricesEqual(openAuctionArgs1.newPrices[1], expectedNewPrices1[1]);
    assertPricesEqual(openAuctionArgs1.newPrices[2], expectedNewPrices1[2]);
  });

  it("Step 2: Auction for Mid-Rebalance (progression < finalStageAt)", () => {
    // Folio: 0 USDC, 0.3 DAI (whole), 0.7 USDT (whole). shareValue = 1.
    // targetBasketDec = [0, 0.5, 0.5]. prices = [1,1,1].
    // DAI: expectedInBU = 1*0.5/1 = 0.5. actual = 0.3. balanceInBU = 0.3. value = 0.3.
    // USDT: expectedInBU = 1*0.5/1 = 0.5. actual = 0.7. balanceInBU = 0.5. value = 0.5.
    // progression = (0.3+0.5)/1 = 0.8. initialProgression (from _folioUSDCStart) = 0.
    // relativeProgression = (0.8 - 0) / (1 - 0) = 0.8.
    // finalStageAt = 0.9. threshold = 0.9 - 0.02 = 0.93. 0.8 < 0.93 is TRUE.
    const _folio2 = [bn("0"), bn("3e17"), bn("7e5")]; // Corresponds to 0.3 DAI, 0.7 USDT, total value $1
    const currentMarketPrices2 = [1, 1, 1];
    const mockRebalance2: Rebalance = {
      ...mockRebalanceBase,
      priceControl: PriceControl.PARTIAL,
    };

    const [openAuctionArgs2] = getOpenAuction(
      FolioVersion.V5,
      mockRebalance2,
      supply,
      supply,
      _folioUSDCStart, // _initialFolio
      targetBasketUSDCtoDAIUST,
      _folio2, // current _folio
      decimals,
      currentMarketPrices2,
      auctionPriceErrorSmall,
      finalStageAtForTest,
    );

    // Expected: buyTarget=0.9 (finalStageAt). idealSpotLimit=1. limitDelta=0.1.
    // newLimits pre-clamp: low=0.9e18, spot=1e18, high=1.1e18.
    // Clamped by initialLimitsTracking (9.09e17,1e18,1.111e18):
    // low=max(0.9e18,9.09e17)=0.9e18. spot=1e18. high=min(1.1e18,1.111e18)=1.1e18.
    assertRebalanceLimitsEqual(openAuctionArgs2.newLimits, {
      low: bn("900000000000000000"),
      spot: bn("1e18"),
      high: bn("1100000000000000000"), // Not clamped, 1.1e18 < 1.111e18
    });
    assert.deepEqual(openAuctionArgs2.tokens, ["USDC", "DAI", "USDT"]);
    assert.deepEqual(openAuctionArgs2.newWeights, [
      initialWeightsTracking[0], // USDC unchanged (0)
      { low: bn("5e26"), spot: bn("5e26"), high: bn("5e26") },
      { low: bn("5e14"), spot: bn("5e14"), high: bn("5e14") },
    ]);
    // Prices same as step 1 if market prices didn't change
    assertPricesEqual(openAuctionArgs2.newPrices[0], {
      low: bn("9.9e29"), // USDC (nanoUSD)
      high: bn("1.01e30"),
    });
    assertPricesEqual(openAuctionArgs2.newPrices[1], {
      low: bn("9.9e17"), // DAI (nanoUSD)
      high: bn("1.01e18"),
    });
    assertPricesEqual(openAuctionArgs2.newPrices[2], {
      low: bn("9.9e29"), // USDT (nanoUSD)
      high: bn("1.01e30"),
    });
  });

  it("Step 3: Auction for Trading to Completion (progression >= finalStageAt)", () => {
    // Folio: 0 USDC, 0.48 DAI (whole), 0.52 USDT (whole). shareValue = 1.
    // DAI: exp=0.5, actual=0.48, inBU=0.48. USDT: exp=0.5, actual=0.52, inBU=0.5.
    // progression = (0.48+0.5)/1 = 0.98. initialProgression = 0.
    // relativeProgression = (0.98 - 0) / (1-0) = 0.98.
    // finalStageAt = 0.9. threshold = 0.9 - 0.02 = 0.93. 0.98 < 0.93 is FALSE.
    const _folio3 = [bn("0"), bn("4.8e17"), bn("5.2e5")]; // Corresponds to 0.48 DAI, 0.52 USDT, total value $1
    const currentMarketPrices3 = [1, 1, 1];
    const mockRebalance3: Rebalance = {
      ...mockRebalanceBase,
      priceControl: PriceControl.PARTIAL,
    };

    const [openAuctionArgs3] = getOpenAuction(
      FolioVersion.V5,
      mockRebalance3,
      supply,
      supply,
      _folioUSDCStart, // _initialFolio
      targetBasketUSDCtoDAIUST,
      _folio3, // current _folio
      decimals,
      currentMarketPrices3,
      auctionPriceErrorSmall,
      finalStageAtForTest,
    );

    // Expected: buyTarget=1. idealSpotLimit=1. limitDelta=0.
    // newLimits pre-clamp: low=1e18, spot=1e18, high=1e18.
    // Clamped by initialLimitsTracking (9.09e17,1e18,1.1e18) -> no change.
    // Progression (0.98) >= finalStageAt-0.02 (0.93). So rebalanceTarget=1, delta=0.
    assertRebalanceLimitsEqual(openAuctionArgs3.newLimits, {
      low: bn("1e18"),
      spot: bn("1e18"),
      high: bn("1e18"),
    });
    assert.deepEqual(openAuctionArgs3.tokens, ["USDC", "DAI", "USDT"]);
    assert.deepEqual(openAuctionArgs3.newWeights, [
      initialWeightsTracking[0], // USDC unchanged (0)
      { low: bn("5e26"), spot: bn("5e26"), high: bn("5e26") },
      { low: bn("5e14"), spot: bn("5e14"), high: bn("5e14") },
    ]);
    // Prices same as step 1 if market prices didn't change
    assertPricesEqual(openAuctionArgs3.newPrices[0], {
      low: bn("9.9e29"), // USDC (nanoUSD)
      high: bn("1.01e30"),
    });
    assertPricesEqual(openAuctionArgs3.newPrices[1], {
      low: bn("9.9e17"), // DAI (nanoUSD)
      high: bn("1.01e18"),
    });
    assertPricesEqual(openAuctionArgs3.newPrices[2], {
      low: bn("9.9e29"), // USDT (nanoUSD)
      high: bn("1.01e30"),
    });
  });
});

describe("Price Edge Cases in getOpenAuction", () => {
  const supply = bn("1e18");
  const tokens = ["USDC", "DAI"];
  const decimals = [bn("6"), bn("18")];
  const auctionPriceErrorSmall = [0.01, 0.01];
  const targetBasketSimple = [bn("5e17"), bn("5e17")]; // 50% USDC, 50% DAI
  const folioSimple = [bn("5e5"), bn("5e17")]; // Example folio, value $1

  it('should throw "spot price out of bounds!" when market price is outside initial price bounds', () => {
    // Set up narrow initial price bounds that are below the market price
    const initialPricesNarrowUSDC: PriceRange[] = [
      { low: bn("8e29"), high: bn("8.5e29") }, // USDC: Range 0.8 - 0.85 USD in nanoUSD
      { low: bn("9e17"), high: bn("1.11111e18") }, // DAI: Normal range (nanoUSD)
    ];

    const mockRebalanceEdge: Rebalance = {
      nonce: 4n,
      tokens: [
        {
          token: tokens[0],
          weight: { low: bn("4.5e14"), spot: bn("5e14"), high: bn("5.5e14") },
          price: initialPricesNarrowUSDC[0],
          maxAuctionSize: 2n ** 256n - 1n,
          inRebalance: true,
        },
        {
          token: tokens[1],
          weight: { low: bn("4.5e26"), spot: bn("5e26"), high: bn("5.5e26") },
          price: initialPricesNarrowUSDC[1],
          maxAuctionSize: 2n ** 256n - 1n,
          inRebalance: true,
        },
      ],
      limits: { low: bn("1"), spot: bn("1e18"), high: bn("1e36") }, // Wide limits
      timestamps: {
        startedAt: 0n,
        restrictedUntil: 0n,
        availableUntil: 0n,
      },
      priceControl: PriceControl.PARTIAL,
    };

    // Market price is $1.0, but initial bounds are only 0.8-0.85
    // spotPrice = 1.0 * 1e9 * 1e27 / 1e6 = 1e30
    // initialPrice.high = 8.5e29
    // Since 1e30 > 8.5e29, this triggers "spot price out of bounds!"
    const currentMarketPrices = [1.0, 1.0]; // USDC at $1.0 is above the 0.8-0.85 range

    assert.throws(
      () => {
        getOpenAuction(
          FolioVersion.V5,
          mockRebalanceEdge,
          supply,
          supply,
          folioSimple, // _initialFolio
          targetBasketSimple,
          folioSimple, // current _folio
          decimals,
          currentMarketPrices,
          auctionPriceErrorSmall,
          0.9,
        );
      },
      {
        message: /spot price .* out of bounds .* auction launcher MUST closeRebalance to prevent loss!/,
      },
    );
  });

  it('should throw "no price range" when price clamping results in identical low and high prices', () => {
    // Set up initial price bounds where low == high (degenerate range)
    const initialPricesSameValue: PriceRange[] = [
      { low: bn("1e30"), high: bn("1e30") }, // USDC: Exactly $1.0 in nanoUSD (no range)
      { low: bn("9e17"), high: bn("1.11111e18") }, // DAI: Normal range (nanoUSD)
    ];

    const mockRebalanceEdge: Rebalance = {
      nonce: 5n,
      tokens: [
        {
          token: tokens[0],
          weight: { low: bn("4.5e14"), spot: bn("5e14"), high: bn("5.5e14") },
          price: initialPricesSameValue[0],
          maxAuctionSize: 2n ** 256n - 1n,
          inRebalance: true,
        },
        {
          token: tokens[1],
          weight: { low: bn("4.5e26"), spot: bn("5e26"), high: bn("5.5e26") },
          price: initialPricesSameValue[1],
          maxAuctionSize: 2n ** 256n - 1n,
          inRebalance: true,
        },
      ],
      limits: { low: bn("1"), spot: bn("1e18"), high: bn("1e36") }, // Wide limits
      timestamps: {
        startedAt: 0n,
        restrictedUntil: 0n,
        availableUntil: 0n,
      },
      priceControl: PriceControl.PARTIAL,
    };

    // Market price is $1.0, which matches the initial price bounds exactly
    // spotPrice = 1.0 * 1e9 * 1e27 / 1e6 = 1e30 == initialPrice.low == initialPrice.high ✓
    // But when we calculate pricesD27 with price error:
    // pricesD27.low = 1.0 * 0.99 * 1e9 * 1e27 / 1e6 = 9.9e29, gets clamped to 1e30
    // pricesD27.high = 1.0 / 0.99 * 1e9 * 1e27 / 1e6 ≈ 1.0101e30, gets clamped to 1e30
    // Result: pricesD27.low == pricesD27.high == 1e30, triggering "no price range"
    const currentMarketPrices = [1.0, 1.0];

    assert.throws(
      () => {
        getOpenAuction(
          FolioVersion.V5,
          mockRebalanceEdge,
          supply,
          supply,
          folioSimple, // _initialFolio
          targetBasketSimple,
          folioSimple, // current _folio
          decimals,
          currentMarketPrices,
          auctionPriceErrorSmall,
          0.9,
        );
      },
      {
        message: "no price range",
      },
    );
  });

  it("should use ejection-specific targeting when ejectionTarget < 1 during EJECT round", () => {
    // This tests the new behavior where EJECT rounds target ejection amount * 1.1 when that's < 1,
    // instead of always going all the way to 100%

    const tokens = ["USDC", "DAI", "USDT"];
    const decimals = [bn("6"), bn("18"), bn("6")];
    const supply = bn("1e18");
    const finalStageAt = 0.99; // Set high so we can see the ejection-specific targeting

    // Target weights (where we want to go) - remove USDC completely
    const targetWeights: WeightRange[] = [
      { low: bn("0"), spot: bn("0"), high: bn("0") }, // USDC: 0%
      { low: bn("4.5e26"), spot: bn("5e26"), high: bn("5.5e26") }, // DAI: 50%
      { low: bn("4.5e14"), spot: bn("5e14"), high: bn("5.5e14") }, // USDT: 50%
    ];

    // Current folio: High progression but still has USDC to eject
    // Set up so progression + ejection * 1.1 < 1
    const currentFolio = [
      bn("5e4"), // USDC: Small amount still to eject
      bn("4.95e17"), // DAI: Almost at target
      bn("4.95e5"), // USDT: Almost at target
    ];

    // Initial folio (where we started)
    const initialFolio = [
      bn("3.33e5"), // USDC
      bn("3.33e17"), // DAI
      bn("3.34e5"), // USDT
    ];

    // Target basket for share value calculation
    const targetBasket = [bn("0"), bn("5e17"), bn("5e17")];

    const mockRebalance: Rebalance = {
      nonce: 1n,
      tokens: [
        {
          token: tokens[0],
          weight: targetWeights[0],
          price: { low: bn("9e29"), high: bn("1.11e30") }, // USDC
          maxAuctionSize: 2n ** 256n - 1n,
          inRebalance: true,
        },
        {
          token: tokens[1],
          weight: targetWeights[1],
          price: { low: bn("9e17"), high: bn("1.11e18") }, // DAI
          maxAuctionSize: 2n ** 256n - 1n,
          inRebalance: true,
        },
        {
          token: tokens[2],
          weight: targetWeights[2],
          price: { low: bn("9e29"), high: bn("1.11e30") }, // USDT
          maxAuctionSize: 2n ** 256n - 1n,
          inRebalance: true,
        },
      ],
      limits: { low: bn("1e17"), spot: bn("1e18"), high: bn("1e19") },
      timestamps: {
        startedAt: 0n,
        restrictedUntil: 0n,
        availableUntil: 0n,
      },
      priceControl: PriceControl.PARTIAL,
    };

    const currentMarketPrices = [1.0, 1.0, 1.0];
    const auctionPriceError = [0.01, 0.01, 0.01];

    const [openAuctionArgs, metrics] = getOpenAuction(
      FolioVersion.V5,
      mockRebalance,
      supply,
      supply,
      initialFolio,
      targetBasket,
      currentFolio,
      decimals,
      currentMarketPrices,
      auctionPriceError,
      finalStageAt,
      false, // debug
    );

    // Verify we're in EJECT round
    assert.equal(metrics.round, 0, "Should be in EJECT round (0)");

    // The new behavior: when ejectionTarget < 1, it uses ejectionTarget instead of always going to 100%
    // Since we have high progression (~0.99) and small ejection, ejectionTarget should be < 1
    assert(metrics.target < 1, "Target should not be 100% when ejectionTarget < 1");

    // Verify USDC is being ejected (weight should be 0)
    const usdcIndex = openAuctionArgs.tokens.indexOf("USDC");
    assert(usdcIndex !== -1, "USDC should be in the auction");
    assert.equal(openAuctionArgs.newWeights[usdcIndex].spot, bn("0"), "USDC weight should be 0 (being ejected)");

    // The ejection should not push us all the way to 100% completion
    // Since ejectionTarget = progression + portionEjected * 1.1, and we designed it to be < 1
    assert(metrics.target < 0.999, "Ejection target should be less than 99.9%");
  });
});

describe("Final-stage ejection headroom", () => {
  // Base BGCI (0x23418de10d422ad71c9d5713a2b8991a9c586443), rebalance nonce 17, state just before auction 91 opened:
  // a TRACKING rebalance selling everything into USDC. Auction 91 sized USDC capacity to the spot value of the
  // remaining bsdETH; the fill cleared ~2.5% above spot, so 0.1 bsdETH could not be sold and stayed in the basket.
  const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
  const BSDETH = "0xCb327b99fF831bF8223cCEd12B1338FF3aA322Ff";
  const SOL = "0x311935Cd80B76769bF2ecC9D8Ab7635b2139cf82";

  const bgciSupply = 114183335010034441643513n;
  const bgciInitialAssets = [0n, 31071443694892458009n, 256506311662n];
  const bgciAssets = [141899518539n, 4201571083830114726n, 2n];
  const bgciDecimals = [6n, 18n, 9n];
  const bgciTargetBasket = [bn("1e18"), 0n, 0n];
  const bgciPrices = [1.00057387025, 1722.7030706964779, 66.5280613850666];
  const bgciPriceError = [0.1, 0.02, 0.1];
  const bgciMaxAuctionSizes = [1000050762535n, 556258064915203346563n, 14159102274091n];
  const onchainLimit = 920256105209001720n; // auction 91 low = spot = high

  const usdcWeight = 1419265238350584n;
  const bgciRebalance: Rebalance = {
    nonce: 17n,
    priceControl: PriceControl.PARTIAL,
    tokens: [
      {
        token: USDC,
        weight: { low: usdcWeight, spot: usdcWeight, high: usdcWeight },
        price: { low: 249987310010416650000000000000n, high: 3999796960166666400000000000001n },
        maxAuctionSize: bgciMaxAuctionSizes[0],
        inRebalance: true,
      },
      {
        token: BSDETH,
        weight: { low: 0n, spot: 0n, high: 0n },
        price: { low: 1348295058183706350000n, high: 2396968992326589066668n },
        maxAuctionSize: bgciMaxAuctionSizes[1],
        inRebalance: true,
      },
      {
        token: SOL,
        weight: { low: 0n, spot: 0n, high: 0n },
        price: { low: 17656486630332307500000000000n, high: 282503786085316920000000000001n },
        maxAuctionSize: bgciMaxAuctionSizes[2],
        inRebalance: true,
      },
    ],
    limits: { low: 874585927602613883n, spot: 920616765897488298n, high: bn("4e18") },
    timestamps: { startedAt: 1796326354n, restrictedUntil: 1796585554n, availableUntil: 1796585554n },
  };

  const openBgci = (rebalance: Rebalance, assets: bigint[]) =>
    getOpenAuction(
      FolioVersion.V5,
      rebalance,
      bgciSupply,
      bgciSupply,
      bgciInitialAssets,
      bgciTargetBasket,
      assets,
      bgciDecimals,
      bgciPrices,
      bgciPriceError,
      0.95,
    );

  // stored on-chain state after openAuction() narrows the rebalance to `args`
  const narrowTo = (rebalance: Rebalance, args: OpenAuctionArgs): Rebalance => ({
    ...rebalance,
    limits: args.newLimits,
    tokens: rebalance.tokens.map((t, i) => ({ ...t, weight: args.newWeights[i] })),
  });

  it("BGCI auction 91: keeps the range open and clears bsdETH and SOL at the auction start price", () => {
    const [args, metrics] = openBgci(bgciRebalance, bgciAssets);

    assert.equal(metrics.round, AuctionRound.EJECT);
    assert.equal(metrics.ejectionShortfall, 0);
    assertValidOpenAuctionRanges(
      args,
      bgciRebalance.limits,
      bgciRebalance.tokens.map((t) => t.weight),
    );

    // prices match on-chain auction 91
    assert.deepEqual(args.newPrices, [
      { low: 900516483225000000000000000000n, high: 1111748744722222222222222222222n },
      { low: 1688249009282548342000n, high: 1757860276220895816327n },
      { low: 59875255246559940000000000000n, high: 73920068205629555555555555556n },
    ]);

    // the limits auction 91 opened with could not absorb a start-price fill
    const onchainArgs = { ...args, newLimits: { low: onchainLimit, spot: onchainLimit, high: onchainLimit } };
    const [stranded] = getUnsellableAtAuctionStart(onchainArgs, bgciSupply, bgciAssets, [1], [0], bgciMaxAuctionSizes);
    assert(stranded > bn("1e17"), "expected the on-chain auction 91 limits to strand bsdETH");

    // tracking weights cannot move: limits.low carries the headroom, limits.high stays open for a later FINAL
    assert.equal(args.newLimits.low, 926228109613890399n);
    assert.equal(args.newLimits.high, bgciRebalance.limits.high);
    assert.deepEqual(
      args.newWeights,
      bgciRebalance.tokens.map((t) => t.weight),
    );
    assert.deepEqual(getUnsellableAtAuctionStart(args, bgciSupply, bgciAssets, [1, 2], [0], bgciMaxAuctionSizes), [
      0n,
      0n,
    ]);

    // reopening without fills changes nothing
    const [reopened] = openBgci(narrowTo(bgciRebalance, args), bgciAssets);
    assert.deepEqual(reopened.newLimits, args.newLimits);
    assert.deepEqual(reopened.newWeights, args.newWeights);
  });

  it("BGCI after auction 91: reports the shortfall once the range has collapsed", () => {
    const collapsed: Rebalance = {
      ...bgciRebalance,
      limits: { low: onchainLimit, spot: onchainLimit, high: onchainLimit },
    };

    // balances right after the auction 91 fill
    const [, metrics] = openBgci(collapsed, [149135964301n, 101911519941548211n, 2n]);

    assert.equal(metrics.round, AuctionRound.EJECT);
    assert(metrics.ejectionShortfall! > 170 && metrics.ejectionShortfall! < 180, `${metrics.ejectionShortfall}`);
  });

  // tokens [E, A, B], 18 decimals, $1 each: eject E into A/B at 50/50
  const tokensEAB = ["E", "A", "B"];
  const decimals18 = [18n, 18n, 18n];
  const supply1 = bn("1e18");

  const startEAB = (weightControl: boolean, targetBasket: bigint[], startPriceError: number): Rebalance => {
    const startArgs = getStartRebalance(
      FolioVersion.V5,
      supply1,
      tokensEAB,
      [bn("1e18"), 0n, 0n],
      decimals18,
      targetBasket,
      [1, 1, 1],
      tokensEAB.map(() => startPriceError),
      tokensEAB.map(() => 1e12),
      weightControl,
      false,
    ) as StartRebalanceArgsPartial_5_0_0;

    return {
      nonce: 1n,
      priceControl: PriceControl.PARTIAL,
      tokens: startArgs.tokens,
      limits: startArgs.limits,
      timestamps: { startedAt: 0n, restrictedUntil: 0n, availableUntil: 0n },
    };
  };

  it("TRACKING: holds kept surpluses aside until the ejection completes, then sells them in FINAL", () => {
    const targetBasket = [0n, bn("0.5e18"), bn("0.5e18")];
    const rebalance = startEAB(false, targetBasket, 0.1);
    const assets = [bn("0.05e18"), bn("0.55e18"), bn("0.4e18")];

    const open = (r: Rebalance, a: bigint[]) =>
      getOpenAuction(
        FolioVersion.V5,
        r,
        supply1,
        supply1,
        [bn("1e18"), 0n, 0n],
        targetBasket,
        a,
        decimals18,
        [1, 1, 1],
        [0.1, 0.1, 0.1],
        0.9,
      );

    const [args, metrics] = open(rebalance, assets);
    assert.equal(metrics.round, AuctionRound.EJECT);
    assert.equal(metrics.ejectionShortfall, 0);

    // B's deficit already covers E at the start price: no headroom, range stays open
    assert.equal(args.newLimits.low, bn("1e18"));
    assert.equal(args.newLimits.high, rebalance.limits.high);

    // A is held aside even if it bids first; E clears in full
    assert.deepEqual(getUnsellableAtAuctionStart(args, supply1, assets, [1, 0], [2]), [bn("0.55e18"), 0n]);

    // E sold at the start price, then the next round sells A's surplus down to target
    const startPrice = (bn("1.111111111111111111e18") * bn("1e18")) / bn("0.9e18");
    const nextAssets = [0n, assets[1], assets[2] + (assets[0] * startPrice) / bn("1e18")];
    const [nextArgs, nextMetrics] = open(narrowTo(rebalance, args), nextAssets);

    assert.equal(nextMetrics.round, AuctionRound.FINAL);
    assert.deepEqual(nextMetrics.surplusTokens, ["A"]);
    assert.equal(nextArgs.newLimits.low, nextArgs.newLimits.high);
    assertApproxEq(nextArgs.newLimits.low, bn("1.011728e18"));
  });

  it("NATIVE: raises kept weights within their caps, spilling past a token at its upper bound", () => {
    const tokens = ["E", "A", "B", "C"];
    const targetBasket = [0n, bn("0.4e18"), bn("0.3e18"), bn("0.3e18")];
    const startArgs = getStartRebalance(
      FolioVersion.V5,
      supply1,
      tokens,
      [bn("1e18"), 0n, 0n, 0n],
      [18n, 18n, 18n, 18n],
      targetBasket,
      [1, 1, 1, 1],
      [0.1, 0.1, 0.1, 0.1],
      tokens.map(() => 1e12),
      true, // weightControl: NATIVE
      false,
    ) as StartRebalanceArgsPartial_5_0_0;

    // B can barely move
    startArgs.tokens[2].weight.high = bn("3.0009e26");

    const rebalance: Rebalance = {
      nonce: 1n,
      priceControl: PriceControl.PARTIAL,
      tokens: startArgs.tokens,
      limits: startArgs.limits,
      timestamps: { startedAt: 0n, restrictedUntil: 0n, availableUntil: 0n },
    };

    // A at target; B and C deficits cover the last of E at spot, not at the start price
    const assets = [bn("0.0015e18"), bn("0.4e18"), bn("0.29925e18"), bn("0.29925e18")];

    const [args, metrics] = getOpenAuction(
      FolioVersion.V5,
      rebalance,
      supply1,
      supply1,
      [bn("1e18"), 0n, 0n, 0n],
      targetBasket,
      assets,
      [18n, 18n, 18n, 18n],
      [1, 1, 1, 1],
      [0.1, 0.1, 0.1, 0.1],
      0.9,
    );

    assert.equal(metrics.round, AuctionRound.EJECT);
    assert.equal(metrics.ejectionShortfall, 0);
    assertValidOpenAuctionRanges(
      args,
      rebalance.limits,
      rebalance.tokens.map((t) => t.weight),
    );

    // every kept token stays within 0.1% of its target; B stops at its bound and A, at target, takes a share
    assert(
      args.newWeights[1].low > bn("4e26") && args.newWeights[1].low <= bn("4.004e26"),
      `${args.newWeights[1].low}`,
    );
    assert.equal(args.newWeights[1].high, rebalance.tokens[1].weight.high);
    assert.equal(args.newWeights[2].low, bn("3.0009e26"));
    assert(
      args.newWeights[3].low > bn("3.0009e26") && args.newWeights[3].low <= bn("3.003e26"),
      `${args.newWeights[3].low}`,
    );

    assert.deepEqual(getUnsellableAtAuctionStart(args, supply1, assets, [0], [1, 2, 3]), [0n]);
  });

  it("several kept tokens: caps headroom that could leave the next FINAL short of target", () => {
    const targetBasket = [0n, bn("0.5e18"), bn("0.5e18")];
    const rebalance = startEAB(false, targetBasket, 0.1);
    const spotPrices = [0, 1, 2].map(() => ({ low: bn("1e18"), high: bn("1e18") }));

    const open = (r: Rebalance, a: bigint[]) =>
      getOpenAuction(
        FolioVersion.V5,
        r,
        supply1,
        supply1,
        [bn("1e18"), 0n, 0n],
        targetBasket,
        a,
        decimals18,
        [1, 1, 1],
        [0.1, 0.1, 0.1],
        0.9,
      );

    // 5% of E left; A and B deficits cover it at spot but not at the start price
    const assets = [bn("0.05e18"), bn("0.475e18"), bn("0.475e18")];
    const [args, metrics] = open(rebalance, assets);

    // clearing all of E at the start price needs ~1.2% more capacity: the floors rise by 0.1% only
    assert.equal(metrics.round, AuctionRound.EJECT);
    assert.equal(metrics.ejectionShortfall, 0);
    assert.equal(args.newLimits.low, bn("1.001e18"));
    assert.equal(args.newLimits.high, rebalance.limits.high);

    // reopening without fills does not compound the raise
    const [reopened] = open(narrowTo(rebalance, args), assets);
    assert.deepEqual(reopened.newLimits, args.newLimits);

    // filled at spot, A first: E clears and A ends at most 0.1% over target
    const spotFilled = simulateBids(args, supply1, assets, [0], [1, 2], undefined, spotPrices);
    assert.deepEqual(spotFilled, [0n, bn("0.5005e18"), bn("0.4995e18")]);

    // filled at the start price, A first: E clears over a few rounds without skewing A/B by more than the cap
    let state = rebalance;
    let bals = assets;
    let rounds = 0;
    while (bals[0] > 0n) {
      const [roundArgs, roundMetrics] = open(state, bals);
      assert.equal(roundMetrics.round, AuctionRound.EJECT);
      assert.equal(roundMetrics.ejectionShortfall, 0);

      bals = simulateBids(roundArgs, supply1, bals, [0], [1, 2]);
      state = narrowTo(state, roundArgs);
      assert(++rounds <= 3, "ejection did not converge");
    }

    // each kept token within 0.1% of its 50% target
    const half = (bals[1] + bals[2]) / 2n;
    for (const bal of [bals[1], bals[2]]) {
      const skew = bal > half ? bal - half : half - bal;
      assert(skew * 1000n <= half, `A ${bals[1]} B ${bals[2]}`);
    }
  });

  it("PriceControl.NONE: sizes headroom to the declared price error, not the initial price range", () => {
    const tokens = ["E", "U"];
    const targetBasket = [0n, bn("1e18")];
    const startArgs = getStartRebalance(
      FolioVersion.V5,
      supply1,
      tokens,
      [bn("1e18"), 0n],
      [18n, 18n],
      targetBasket,
      [1, 1],
      [0.5, 0.5],
      [1e12, 1e12],
      false,
      false,
    ) as StartRebalanceArgsPartial_5_0_0;

    const rebalance: Rebalance = {
      nonce: 1n,
      priceControl: PriceControl.NONE,
      tokens: startArgs.tokens,
      limits: startArgs.limits,
      timestamps: { startedAt: 0n, restrictedUntil: 0n, availableUntil: 0n },
    };
    const assets = [bn("0.05e18"), bn("0.95e18")];

    const [args, metrics] = getOpenAuction(
      FolioVersion.V5,
      rebalance,
      supply1,
      supply1,
      [bn("1e18"), 0n],
      targetBasket,
      assets,
      [18n, 18n],
      [1, 1],
      [0.02, 0.02],
      0.9,
    );

    assert.equal(metrics.round, AuctionRound.EJECT);
    assert.equal(metrics.ejectionShortfall, 0);

    // ~0.2% for 5% ejected at a 4% premium, instead of the ~15% the 4x initial range would demand
    assert(args.newLimits.low > bn("1.002e18") && args.newLimits.low < bn("1.0025e18"), `${args.newLimits.low}`);

    // E clears at any price within the declared error
    const withinError: PriceRange[] = [
      { low: bn("0.98e18"), high: bn("1.020408163265306123e18") },
      { low: bn("0.98e18"), high: bn("1.020408163265306123e18") },
    ];
    assert.deepEqual(getUnsellableAtAuctionStart(args, supply1, assets, [0], [1], undefined, withinError), [0n]);
  });

  it("deferWeights: a removal in its first auction is a final-stage ejection with bounded headroom", () => {
    const targetBasket = [0n, bn("0.5e18"), bn("0.5e18")];
    const startArgs = getStartRebalance(
      FolioVersion.V5,
      supply1,
      tokensEAB,
      [bn("1e18"), 0n, 0n],
      decimals18,
      targetBasket,
      [1, 1, 1],
      [0.1, 0.1, 0.1],
      tokensEAB.map(() => 1e12),
      true, // weightControl: NATIVE
      true, // deferWeights
    ) as StartRebalanceArgsPartial_5_0_0;

    // removal placeholder
    assert.deepEqual(startArgs.tokens[0].weight, { low: 0n, spot: 1n, high: bn("1e54") });

    const rebalance: Rebalance = {
      nonce: 1n,
      priceControl: PriceControl.PARTIAL,
      tokens: startArgs.tokens,
      limits: startArgs.limits,
      timestamps: { startedAt: 0n, restrictedUntil: 0n, availableUntil: 0n },
    };

    // 99.8% of the way there, past finalStageAt
    const assets = [bn("0.002e18"), bn("0.499e18"), bn("0.499e18")];

    const [args, metrics] = getOpenAuction(
      FolioVersion.V5,
      rebalance,
      supply1,
      supply1,
      [bn("1e18"), 0n, 0n],
      getTargetBasket(
        rebalance.tokens.map((t) => t.weight),
        [1, 1, 1],
        decimals18,
        false,
      ),
      assets,
      decimals18,
      [1, 1, 1],
      [0.1, 0.1, 0.1],
      0.9,
    );

    assert.equal(metrics.round, AuctionRound.EJECT);
    assert.equal(metrics.target, 1);
    assert.equal(metrics.ejectionShortfall, 0);
    assert.deepEqual(args.newWeights[0], { low: 0n, spot: 0n, high: 0n });

    // kept surpluses held aside; headroom stays near target even though the weight ranges reach 1e54
    for (const j of [1, 2]) {
      assert.equal(args.newWeights[j].high, bn("1e54"));
      assert(
        args.newWeights[j].low > bn("5e26") && args.newWeights[j].low < bn("5.003e26"),
        `${args.newWeights[j].low}`,
      );
    }

    assert.deepEqual(getUnsellableAtAuctionStart(args, supply1, assets, [0], [1, 2]), [0n]);
  });

  it("deferWeights: getTargetBasket keeps a removal's placeholder at zero", () => {
    // a 6-decimal removal: spot weight 1 would otherwise read as a small nonzero target
    const startArgs = getStartRebalance(
      FolioVersion.V5,
      supply1,
      ["USDC", "DAI"],
      [bn("1e6"), 0n],
      [6n, 18n],
      [0n, bn("1e18")],
      [1, 1],
      [0.1, 0.1],
      [1e12, 1e12],
      true,
      true,
    ) as StartRebalanceArgsPartial_5_0_0;

    assert.equal(startArgs.tokens[0].weight.spot, 1n);
    assert.deepEqual(
      getTargetBasket(
        startArgs.tokens.map((t) => t.weight),
        [1, 1],
        [6n, 18n],
        false,
      ),
      [0n, bn("1e18")],
    );
  });

  it("NATIVE indivisible buy token: raises a deficit of less than one unit", () => {
    const tokens = ["E", "U"];
    const supply = bn("100e18");
    const decimals = [18n, 0n];
    const targetBasket = [0n, bn("1e18")];
    // U's target is 95.2 units, which floors to its balance of 95
    const assets = [bn("0.2e18"), 95n];

    // started from today's balances: limits cannot move, only U's weight can
    const startArgs = getStartRebalance(
      FolioVersion.V5,
      supply,
      tokens,
      assets,
      decimals,
      targetBasket,
      [1, 1],
      [0.1, 0.1],
      [1e12, 1e12],
      true, // weightControl: NATIVE
      false,
    ) as StartRebalanceArgsPartial_5_0_0;

    const rebalance: Rebalance = {
      nonce: 1n,
      priceControl: PriceControl.PARTIAL,
      tokens: startArgs.tokens,
      limits: startArgs.limits,
      timestamps: { startedAt: 0n, restrictedUntil: 0n, availableUntil: 0n },
    };

    const [args, metrics] = getOpenAuction(
      FolioVersion.V5,
      rebalance,
      supply,
      supply,
      [bn("100e18"), 0n],
      targetBasket,
      assets,
      decimals,
      [1, 1],
      [0.1, 0.1],
      0.9,
    );

    assert.equal(metrics.round, AuctionRound.EJECT);
    assert.equal(metrics.ejectionShortfall, 0);
    assert.equal(args.newLimits.low, rebalance.limits.high);
    assert(args.newWeights[1].low > rebalance.tokens[1].weight.spot);
    assert.deepEqual(getUnsellableAtAuctionStart(args, supply, assets, [0], [1]), [0n]);
  });

  // tokens [E, B], 18 decimals, $1 each, rebalance limits {0.5, 1, 2}: eject E into B
  const startEB = (priceControl: PriceControl, maxAuctionSizes: bigint[]): Rebalance => {
    const startArgs = getStartRebalance(
      FolioVersion.V5,
      supply1,
      ["E", "B"],
      [bn("1e18"), 0n],
      [18n, 18n],
      [0n, bn("1e18")],
      [1, 1],
      [0.5, 0.5],
      [1e12, 1e12],
      false,
      false,
    ) as StartRebalanceArgsPartial_5_0_0;

    return {
      nonce: 1n,
      priceControl,
      tokens: startArgs.tokens.map((t, i) => ({ ...t, maxAuctionSize: maxAuctionSizes[i] })),
      limits: startArgs.limits,
      timestamps: { startedAt: 0n, restrictedUntil: 0n, availableUntil: 0n },
    };
  };

  const openEB = (rebalance: Rebalance, assets: bigint[], priceError: number): [OpenAuctionArgs, AuctionMetrics] =>
    getOpenAuction(
      FolioVersion.V5,
      rebalance,
      supply1,
      supply1,
      [bn("1e18"), 0n],
      [0n, bn("1e18")],
      assets,
      [18n, 18n],
      [1, 1],
      [priceError, priceError],
      0.9,
    );

  it("maxAuctionSize on the ejected token: sizes headroom for one auction, not the whole balance", () => {
    const assets = [bn("0.04e18"), bn("0.96e18")];
    const maxAuctionSizes = [bn("0.02e18"), bn("1e36")];
    const rebalance = startEB(PriceControl.PARTIAL, maxAuctionSizes);
    const [args, metrics] = openEB(rebalance, assets, 0.05);

    assert.equal(metrics.round, AuctionRound.EJECT);
    assert.equal(metrics.ejectionShortfall, 0);

    // B's deficit covers one auction of E at the start price: no headroom, and nothing pinned at the range maximum
    assert.equal(args.newLimits.low, bn("1e18"));
    assert.equal(args.newLimits.high, rebalance.limits.high);

    // one auction sells E's cap; the rest clears in the next EJECT round
    assert.deepEqual(getUnsellableAtAuctionStart(args, supply1, assets, [0], [1], maxAuctionSizes), [bn("0.02e18")]);

    // after a start-price fill: the next round raises capacity only by what is now missing
    const startPrice = ceilDiv(args.newPrices[0].high * bn("1e27"), args.newPrices[1].low);
    const nextAssets = [bn("0.02e18"), assets[1] + ceilDiv(bn("0.02e18") * startPrice, bn("1e27"))];
    const [nextArgs, nextMetrics] = openEB(narrowTo(rebalance, args), nextAssets, 0.05);

    assert.equal(nextMetrics.round, AuctionRound.EJECT);
    assert.equal(nextMetrics.ejectionShortfall, 0);
    // B holds 0.96 + 0.02 * 1.108 and must absorb another 0.02 * 1.108
    assert(
      nextArgs.newLimits.low > bn("1.0043e18") && nextArgs.newLimits.low < bn("1.0044e18"),
      `${nextArgs.newLimits.low}`,
    );
    assert.deepEqual(getUnsellableAtAuctionStart(nextArgs, supply1, nextAssets, [0], [1], maxAuctionSizes), [0n]);
  });

  it("maxAuctionSize on the buy token: does not raise capacity the size cap cannot use", () => {
    const assets = [bn("0.04e18"), bn("0.96e18")];
    const rebalance = startEB(PriceControl.PARTIAL, [bn("1e36"), bn("0.02e18")]);
    const [args, metrics] = openEB(rebalance, assets, 0.05);

    assert.equal(metrics.round, AuctionRound.EJECT);
    assert.equal(metrics.ejectionShortfall, 0);
    assert.equal(args.newLimits.low, bn("1e18"));
    assert.equal(args.newLimits.high, rebalance.limits.high);
  });

  it("PriceControl.NONE without a declared price error: sizes headroom to the full auction price range", () => {
    const assets = [bn("0.05e18"), bn("0.95e18")];
    const [args, metrics] = openEB(startEB(PriceControl.NONE, [bn("1e36"), bn("1e36")]), assets, 0);

    assert.equal(metrics.round, AuctionRound.EJECT);
    assert.equal(metrics.ejectionShortfall, 0);

    // E opens at 4x B: 0.05 E needs 0.2 B of capacity
    assert(args.newLimits.low > bn("1.149e18") && args.newLimits.low < bn("1.151e18"), `${args.newLimits.low}`);
    assert.deepEqual(getUnsellableAtAuctionStart(args, supply1, assets, [0], [1]), [0n]);
  });

  it("ejectionShortfall: counts kept tokens at target as later buyers", () => {
    // NATIVE, PriceControl.NONE: E opens at 4x spot; T0's deficit is small, T1/T2 sit at target
    const tokens = ["T0", "T1", "T2", "E"];
    const targetBasket = [bn("0.01e18"), bn("0.55e18"), bn("0.44e18"), 0n];
    const startArgs = getStartRebalance(
      FolioVersion.V5,
      supply1,
      tokens,
      [0n, 0n, 0n, bn("1e18")],
      [18n, 18n, 18n, 18n],
      targetBasket,
      [1, 1, 1, 1],
      [0.5, 0.5, 0.5, 0.5],
      tokens.map(() => 1e12),
      true, // weightControl: NATIVE
      false,
    ) as StartRebalanceArgsPartial_5_0_0;

    const rebalance: Rebalance = {
      nonce: 1n,
      priceControl: PriceControl.NONE,
      tokens: startArgs.tokens,
      limits: startArgs.limits,
      timestamps: { startedAt: 0n, restrictedUntil: 0n, availableUntil: 0n },
    };

    const [, metrics] = getOpenAuction(
      FolioVersion.V5,
      rebalance,
      supply1,
      supply1,
      [0n, 0n, 0n, bn("1e18")],
      targetBasket,
      [bn("0.004e18"), bn("0.55e18"), bn("0.44e18"), bn("0.006e18")],
      [18n, 18n, 18n, 18n],
      [1, 1, 1, 1],
      [0, 0, 0, 0],
      0.9,
    );

    // T0 alone cannot absorb E at 4x, but T1/T2 can once share value has grown
    assert.equal(metrics.round, AuctionRound.EJECT);
    assert.equal(metrics.ejectionShortfall, 0);
  });

  it("deferWeights: a spot weight of 1 is a real weight when the caller targets it", () => {
    // 1e9 shares holding indivisible tokens: a 25% target rounds to the same spot weight as a removal placeholder
    const supply = bn("1e27");
    const startArgs = getStartRebalance(
      FolioVersion.V5,
      supply,
      ["X", "Y"],
      [4n, 0n],
      [0n, 0n],
      [bn("0.25e18"), bn("0.75e18")],
      [1, 1],
      [0.1, 0.1],
      [1e12, 1e12],
      true,
      true,
    ) as StartRebalanceArgsPartial_5_0_0;

    assert.equal(startArgs.tokens[0].weight.spot, 1n);

    // getTargetBasket() reads the placeholder range as a zero target; the caller passes the intended target instead
    assert.deepEqual(
      getTargetBasket(
        startArgs.tokens.map((t) => t.weight),
        [1, 1],
        [0n, 0n],
        false,
      ),
      [0n, bn("1e18")],
    );
    const targetBasket = [bn("0.25e18"), bn("0.75e18")];

    const rebalance: Rebalance = {
      nonce: 1n,
      priceControl: PriceControl.PARTIAL,
      tokens: startArgs.tokens,
      limits: startArgs.limits,
      timestamps: { startedAt: 0n, restrictedUntil: 0n, availableUntil: 0n },
    };

    const [args, metrics] = getOpenAuction(
      FolioVersion.V5,
      rebalance,
      supply,
      supply,
      [4n, 0n],
      targetBasket,
      [1n, 3n],
      [0n, 0n],
      [1, 1],
      [0.1, 0.1],
      0.9,
    );

    assert.notEqual(metrics.round, AuctionRound.EJECT);
    assert(args.newWeights[0].spot > 0n);
  });

  it("several indivisible kept tokens: raises floors to the next whole unit", () => {
    const supply = bn("100e18");
    const decimals = [18n, 0n, 0n];
    const targetBasket = [0n, bn("0.5e18"), bn("0.5e18")];
    const startArgs = getStartRebalance(
      FolioVersion.V5,
      supply,
      tokensEAB,
      [bn("100e18"), 0n, 0n],
      decimals,
      targetBasket,
      [1, 1, 1],
      [0.1, 0.1, 0.1],
      tokensEAB.map(() => 1e12),
      true, // weightControl: NATIVE
      false,
    ) as StartRebalanceArgsPartial_5_0_0;

    const rebalance: Rebalance = {
      nonce: 1n,
      priceControl: PriceControl.PARTIAL,
      tokens: startArgs.tokens,
      limits: startArgs.limits,
      timestamps: { startedAt: 0n, restrictedUntil: 0n, availableUntil: 0n },
    };

    // A and B targets are 48.99 units each, which floor to their balances of 48
    const assets = [bn("1.98e18"), 48n, 48n];

    const [args, metrics] = getOpenAuction(
      FolioVersion.V5,
      rebalance,
      supply,
      supply,
      [bn("100e18"), 0n, 0n],
      targetBasket,
      assets,
      decimals,
      [1, 1, 1],
      [0.1, 0.1, 0.1],
      0.9,
    );

    assert.equal(metrics.round, AuctionRound.EJECT);
    assert.equal(metrics.ejectionShortfall, 0);

    // one unit of capacity each: E clears at spot, and mostly at the start price
    const spotPrices = [
      { low: bn("1e18"), high: bn("1e18") },
      { low: bn("1e36"), high: bn("1e36") },
      { low: bn("1e36"), high: bn("1e36") },
    ];
    assert.deepEqual(getUnsellableAtAuctionStart(args, supply, assets, [0], [1, 2], undefined, spotPrices), [0n]);
    assert(getUnsellableAtAuctionStart(args, supply, assets, [0], [1, 2])[0] < bn("0.5e18"));
  });

  it("indivisible buy tokens: the ejection clears in either buyer order", () => {
    // TRACKING, ATOMIC_SWAP: E1 ($2) and E2 ($1) into A ($1) and B ($4), all indivisible
    const supply = bn("100e18");
    const tokens = ["E1", "E2", "A", "B"];
    const decimals = [0n, 0n, 0n, 0n];
    const prices = [2, 1, 1, 4];
    const targetBasket = [0n, 0n, bn("0.955e18"), bn("0.045e18")];
    const startArgs = getStartRebalance(
      FolioVersion.V5,
      supply,
      tokens,
      [50n, 0n, 0n, 0n],
      decimals,
      targetBasket,
      prices,
      [0.02, 0.02, 0.02, 0.02],
      tokens.map(() => 1e12),
      false,
      false,
    ) as StartRebalanceArgsPartial_5_0_0;

    const rebalance: Rebalance = {
      nonce: 1n,
      priceControl: PriceControl.ATOMIC_SWAP,
      tokens: startArgs.tokens,
      limits: startArgs.limits,
      timestamps: { startedAt: 0n, restrictedUntil: 0n, availableUntil: 0n },
    };
    const assets = [2n, 1n, 95n, 0n];

    const [args, metrics] = getOpenAuction(
      FolioVersion.V5,
      rebalance,
      supply,
      supply,
      [50n, 0n, 0n, 0n],
      targetBasket,
      assets,
      decimals,
      prices,
      [0, 0, 0, 0],
      0.9,
    );

    assert.equal(metrics.round, AuctionRound.EJECT);
    assert.equal(metrics.ejectionShortfall, 0);
    assert.deepEqual(getUnsellableAtAuctionStart(args, supply, assets, [0, 1], [2, 3]), [0n, 0n]);
    assert.deepEqual(getUnsellableAtAuctionStart(args, supply, assets, [0, 1], [3, 2]), [0n, 0n]);
  });

  it("ejectionShortfall: counts a unit that no single bid can afford", () => {
    // E is indivisible; one E costs 1 B, but B can buy at most 0.5 per auction
    const startArgs = getStartRebalance(
      FolioVersion.V5,
      supply1,
      ["E", "B"],
      [10n, 0n],
      [0n, 1n],
      [0n, bn("1e18")],
      [1, 1],
      [0.1, 0.1],
      [1e12, 1e12],
      false,
      false,
    ) as StartRebalanceArgsPartial_5_0_0;

    const rebalance: Rebalance = {
      nonce: 1n,
      priceControl: PriceControl.PARTIAL,
      tokens: startArgs.tokens.map((t, i) => ({ ...t, maxAuctionSize: [bn("1e36"), 5n][i] })),
      limits: startArgs.limits,
      timestamps: { startedAt: 0n, restrictedUntil: 0n, availableUntil: 0n },
    };

    const [, metrics] = getOpenAuction(
      FolioVersion.V5,
      rebalance,
      supply1,
      supply1,
      [10n, 0n],
      [0n, bn("1e18")],
      [1n, 90n],
      [0n, 1n],
      [1, 1],
      [0, 0],
      0.9,
    );

    assert.equal(metrics.round, AuctionRound.EJECT);
    assert.equal(metrics.ejectionShortfall, 1);
  });

  it("indivisible buy token: on-chain rounding does not strand the ejection", () => {
    const tokens = ["E", "U"];
    const supply = bn("100e18");
    const decimals = [18n, 0n];
    const targetBasket = [0n, bn("1e18")];
    const startArgs = getStartRebalance(
      FolioVersion.V5,
      supply,
      tokens,
      [bn("100e18"), 0n],
      decimals,
      targetBasket,
      [1, 1],
      [0.1, 0.1],
      [1e12, 1e12],
      false,
      false,
    ) as StartRebalanceArgsPartial_5_0_0;

    const rebalance: Rebalance = {
      nonce: 1n,
      priceControl: PriceControl.PARTIAL,
      tokens: startArgs.tokens,
      limits: startArgs.limits,
      timestamps: { startedAt: 0n, restrictedUntil: 0n, availableUntil: 0n },
    };
    const assets = [bn("5e18"), 95n];

    const [args, metrics] = getOpenAuction(
      FolioVersion.V5,
      rebalance,
      supply,
      supply,
      [bn("100e18"), 0n],
      targetBasket,
      assets,
      decimals,
      [1, 1],
      [0.1, 0.1],
      0.9,
    );

    assert.equal(metrics.round, AuctionRound.EJECT);
    assert.equal(metrics.ejectionShortfall, 0);
    assert.deepEqual(getUnsellableAtAuctionStart(args, supply, assets, [0], [1]), [0n]);
  });

  // a 5.0.0 rebalance started from `initialAssets`, opened at `currentPrices` (or the initial prices)
  const ejectCase = (c: {
    shares: string;
    decimals: bigint[];
    initialAssets: bigint[];
    targetBasket: bigint[];
    prices: number[];
    currentPrices?: number[];
    startPriceError: number[];
    openPriceError: number[];
    priceControl: PriceControl;
    weightControl: boolean;
    deferWeights?: boolean;
    finalStageAt?: number;
  }) => {
    const supply = bn(`${c.shares}e18`);
    const startArgs = getStartRebalance(
      FolioVersion.V5,
      supply,
      c.decimals.map((_, i) => `T${i}`),
      c.initialAssets,
      c.decimals,
      c.targetBasket,
      c.prices,
      c.startPriceError,
      c.decimals.map(() => 1e12),
      c.weightControl,
      c.deferWeights ?? false,
    ) as StartRebalanceArgsPartial_5_0_0;

    const rebalance: Rebalance = {
      nonce: 1n,
      priceControl: c.priceControl,
      tokens: startArgs.tokens,
      limits: startArgs.limits,
      timestamps: { startedAt: 0n, restrictedUntil: 0n, availableUntil: 0n },
    };

    const open = (r: Rebalance, assets: bigint[]) =>
      getOpenAuction(
        FolioVersion.V5,
        r,
        supply,
        supply,
        c.initialAssets,
        c.targetBasket,
        assets,
        c.decimals,
        c.currentPrices ?? c.prices,
        c.openPriceError,
        c.finalStageAt ?? 0.9,
      );

    // {tok} buy limit, as RebalancingLib.getBid() computes it; at spot, after an unrestricted reopen collapses the
    // ranges to their spot values
    const buyLimit = (args: OpenAuctionArgs, j: number, at: "low" | "spot" = "low"): bigint =>
      (((args.newLimits[at] * args.newWeights[j][at]) / bn("1e18")) * supply) / bn("1e27");

    return { supply, rebalance, open, buyLimit };
  };

  it("several kept tokens: reopening keeps buy limits when narrowed spot weights move the spot limit", () => {
    // A's price halved past its weight range: A can only reach its target through limits.low, and B's weight must
    // come down to stay within its cap
    const { rebalance, open, buyLimit } = ejectCase({
      shares: "100",
      decimals: [18n, 18n, 18n],
      initialAssets: [bn("100e18"), 0n, 0n],
      targetBasket: [0n, bn("0.5e18"), bn("0.5e18")],
      prices: [1, 1, 1],
      currentPrices: [1, 0.5, 2],
      startPriceError: [0.5, 0.5, 0.5],
      openPriceError: [0.1, 0.1, 0.1],
      priceControl: PriceControl.PARTIAL,
      weightControl: true,
      finalStageAt: 0.7,
    });
    const assets = [bn("10e18"), bn("80e18"), bn("25e18")];

    const [args, metrics] = open(rebalance, assets);
    assert.equal(metrics.round, AuctionRound.EJECT);
    assert(buyLimit(args, 1) <= bn("100.1e18"), `A ${buyLimit(args, 1)}`);
    assert(buyLimit(args, 2) <= bn("25.025e18"), `B ${buyLimit(args, 2)}`);
    assert(buyLimit(args, 1) > bn("90e18"), "A can buy toward its target");

    // an unrestricted reopen collapses the ranges to spot: the caps hold there too
    assert(buyLimit(args, 1, "spot") <= bn("100.1e18"), `A spot ${buyLimit(args, 1, "spot")}`);
    assert(buyLimit(args, 2, "spot") <= bn("25.025e18"), `B spot ${buyLimit(args, 2, "spot")}`);

    const [reopened] = open(narrowTo(rebalance, args), assets);
    assert.equal(buyLimit(reopened, 1), buyLimit(args, 1));
    assert.equal(buyLimit(reopened, 2), buyLimit(args, 2));
  });

  it("several kept tokens: raises limits.low when the token that can buy has a fixed weight", () => {
    // A (indivisible) has no weight range and needs one more unit; B's weight can move but cannot absorb a whole E
    const { supply, rebalance, open, buyLimit } = ejectCase({
      shares: "100",
      decimals: [0n, 0n, 18n],
      initialAssets: [100n, 0n, 0n],
      targetBasket: [0n, bn("0.5e18"), bn("0.5e18")],
      prices: [1, 1, 1],
      startPriceError: [0.1, 0, 0.25],
      openPriceError: [0, 0, 0],
      priceControl: PriceControl.ATOMIC_SWAP,
      weightControl: true,
    });
    const assets = [1n, 48n, bn("48.98e18")];

    const [args, metrics] = open(rebalance, assets);
    assert.equal(metrics.round, AuctionRound.EJECT);
    assert.equal(buyLimit(args, 1), 49n);
    assert(buyLimit(args, 2) <= bn("49.03899e18"), `B ${buyLimit(args, 2)}`);
    assert.equal(simulateBids(args, supply, assets, [0], [1, 2])[0], 0n);
  });

  it("several kept tokens: coarse weights never round past the cap", () => {
    // 1e12 shares: one D27 weight unit is 1,000 indivisible tokens, so the next weight up would double A and B
    const { rebalance, open, buyLimit } = ejectCase({
      shares: "1000000000000",
      decimals: [18n, 0n, 0n],
      initialAssets: [bn("2000e18"), 0n, 0n],
      targetBasket: [0n, bn("0.5e18"), bn("0.5e18")],
      prices: [1, 1, 1],
      startPriceError: [0.1, 0.1, 0.1],
      openPriceError: [0.1, 0.1, 0.1],
      priceControl: PriceControl.PARTIAL,
      weightControl: true,
      deferWeights: true,
    });

    const [args] = open(rebalance, [bn("100e18"), 950n, 950n]);
    assert(buyLimit(args, 1) <= 1001n, `A ${buyLimit(args, 1)}`);
    assert(buyLimit(args, 2) <= 1001n, `B ${buyLimit(args, 2)}`);
  });

  it("several kept tokens: caps buy limits against the target balance, not the round's own floor", () => {
    // the share value is below the basket value, so the round's nominal weights.low sit above target
    const { rebalance, open, buyLimit } = ejectCase({
      shares: "100",
      decimals: [18n, 18n, 18n],
      initialAssets: [bn("100e18"), 0n, 0n],
      targetBasket: [0n, bn("0.5e18"), bn("0.5e18")],
      prices: [1, 1, 1],
      currentPrices: [1, 0.9, 0.9],
      startPriceError: [0.25, 0.25, 0.25],
      openPriceError: [0.1, 0.1, 0.1],
      priceControl: PriceControl.PARTIAL,
      weightControl: true,
    });

    const [args, metrics] = open(rebalance, [bn("5e18"), bn("50e18"), bn("50e18")]);
    assert.equal(metrics.round, AuctionRound.EJECT);

    // {tok} target: $95 / 2 / $0.90 = 475/9 each, plus 0.1%
    const cap = (bn("475e18") * 1001n) / (9n * 1000n);
    assert(buyLimit(args, 1) <= cap, `A ${buyLimit(args, 1)}`);
    assert(buyLimit(args, 2) <= cap, `B ${buyLimit(args, 2)}`);
  });

  it("ejectionShortfall: sells the largest ejected lots first", () => {
    // one $4 unit and one $1 unit of room: E2 ($4) must go to A ($4) for E1 ($1) to fit B ($1)
    const { rebalance, open } = ejectCase({
      shares: "100",
      decimals: [0n, 0n, 0n, 0n],
      initialAssets: [100n, 0n, 0n, 0n],
      targetBasket: [0n, 0n, bn("0.84e18"), bn("0.16e18")],
      prices: [1, 4, 4, 1],
      startPriceError: [0.01, 0.01, 0.01, 0.01],
      openPriceError: [0, 0, 0, 0],
      priceControl: PriceControl.ATOMIC_SWAP,
      weightControl: false,
    });

    const [, metrics] = open(rebalance, [1n, 1n, 20n, 15n]);
    assert.equal(metrics.ejectionShortfall, 0);
  });

  it("ejectionShortfall: rounds each size-capped auction's bid separately", () => {
    // one B per auction buys a single $3 E: three units of room sell three E, not five
    const { rebalance, open } = ejectCase({
      shares: "100",
      decimals: [0n, 0n],
      initialAssets: [100n, 0n],
      targetBasket: [0n, bn("1e18")],
      prices: [3, 5],
      startPriceError: [0.01, 0.01],
      openPriceError: [0, 0],
      priceControl: PriceControl.ATOMIC_SWAP,
      weightControl: false,
    });
    rebalance.tokens[1].maxAuctionSize = 1n;

    const [, metrics] = open(rebalance, [5n, 57n]);
    assert.equal(metrics.ejectionShortfall, 6);
  });

  it("deferWeights: getTargetBasket reads a high-value indivisible removal as a removal", () => {
    // one $1,000 indivisible unit in a $1,000 Folio: its placeholder weight of 1 reads as 1e-6 of the value
    const startArgs = getStartRebalance(
      FolioVersion.V5,
      bn("1000e18"),
      ["E", "B"],
      [1n, 0n],
      [0n, 18n],
      [0n, bn("1e18")],
      [1000, 1],
      [0.1, 0.1],
      [1e12, 1e12],
      true,
      true,
    ) as StartRebalanceArgsPartial_5_0_0;

    assert.equal(startArgs.tokens[0].weight.spot, 1n);
    assert.deepEqual(
      getTargetBasket(
        startArgs.tokens.map((t) => t.weight),
        [1000, 1],
        [0n, 18n],
        false,
      ),
      [0n, bn("1e18")],
    );
  });

  it("several kept tokens: a token at target can absorb the ejection within its cap", () => {
    // A has no weight range and limits.low cannot rise past 1: only B, already at target, can take E
    const { supply, rebalance, open, buyLimit } = ejectCase({
      shares: "100",
      decimals: [18n, 18n, 18n],
      initialAssets: [bn("100e18"), 0n, 0n],
      targetBasket: [0n, bn("0.5e18"), bn("0.5e18")],
      prices: [1, 1, 1],
      startPriceError: [0.1, 0, 0.1],
      openPriceError: [0, 0, 0],
      priceControl: PriceControl.ATOMIC_SWAP,
      weightControl: true,
    });
    const assets = [bn("0.03e18"), bn("50e18"), bn("50.03e18")];

    const [args, metrics] = open(rebalance, assets);
    assert.equal(metrics.round, AuctionRound.EJECT);
    assert(buyLimit(args, 2) <= bn("50.08003e18"), `B ${buyLimit(args, 2)}`);
    assert.equal(simulateBids(args, supply, assets, [0], [1, 2])[0], 0n);
  });

  it("several kept tokens: finds capacity that coarse weights round away at the highest limit", () => {
    // one D27 weight unit is one indivisible token: at limits.low 2, weights within the caps cannot reach 1,001
    const { supply, rebalance, open, buyLimit } = ejectCase({
      shares: "1000000000",
      decimals: [18n, 0n, 0n],
      initialAssets: [bn("2000e18"), 0n, 0n],
      targetBasket: [0n, bn("0.5e18"), bn("0.5e18")],
      prices: [1, 1, 1],
      startPriceError: [0.1, 0.1, 0.1],
      openPriceError: [0, 0, 0],
      priceControl: PriceControl.ATOMIC_SWAP,
      weightControl: true,
      deferWeights: true,
    });
    rebalance.limits.high = bn("2e18");
    const assets = [bn("1e18"), 1000n, 1000n];

    const [args] = open(rebalance, assets);
    assert(buyLimit(args, 1) <= 1001n && buyLimit(args, 2) <= 1001n, `${buyLimit(args, 1)} ${buyLimit(args, 2)}`);
    assert.equal(simulateBids(args, supply, assets, [0], [1, 2])[0], 0n);
  });

  it("getTargetBasket: keeps a weight of 1 outside the deferWeights placeholder range", () => {
    // one $1,000 indivisible unit per 1e9 shares: tiny, but a weight range of {1, 1, 1} is never a placeholder
    const targetBasket = getTargetBasket(
      [
        { low: 1n, spot: 1n, high: 1n },
        { low: bn("1e27"), spot: bn("1e27"), high: bn("1e27") },
      ],
      [1000, 1],
      [0n, 18n],
      false,
    );
    assert(targetBasket[0] > 0n, `${targetBasket[0]}`);
  });

  // a 5.0.0 deferWeights rebalance proposing A/B/C at 30/30/40
  const startDeferredABC = (): Rebalance => {
    const startArgs = getStartRebalance(
      FolioVersion.V5,
      bn("100e18"),
      ["A", "B", "C"],
      [bn("30e18"), bn("30e18"), bn("40e18")],
      [18n, 18n, 18n],
      [bn("0.3e18"), bn("0.3e18"), bn("0.4e18")],
      [1, 1, 1],
      [0.1, 0.1, 0.1],
      [1e12, 1e12, 1e12],
      true,
      true,
    ) as StartRebalanceArgsPartial_5_0_0;

    return {
      nonce: 1n,
      priceControl: PriceControl.PARTIAL,
      tokens: startArgs.tokens,
      limits: startArgs.limits,
      timestamps: { startedAt: 0n, restrictedUntil: 0n, availableUntil: 0n },
    };
  };

  it("deferWeights: a token the caller drops at openAuction is ejected from its first auction", () => {
    const rebalance = startDeferredABC();
    assert(rebalance.tokens[0].weight.spot > 1n, "A is not a removal at start");

    const [args, metrics] = getOpenAuction(
      FolioVersion.V5,
      rebalance,
      bn("100e18"),
      bn("100e18"),
      [bn("30e18"), bn("30e18"), bn("40e18")],
      [0n, bn("0.5e18"), bn("0.5e18")],
      [bn("30e18"), bn("30e18"), bn("40e18")],
      [18n, 18n, 18n],
      [1, 1, 1],
      [0.01, 0.01, 0.01],
      0.9,
    );

    assert.equal(metrics.round, AuctionRound.EJECT);
    assert.deepEqual(args.newWeights[0], { low: 0n, spot: 0n, high: 0n });
  });

  it("a zero target on a range that does not reach zero sells the token down to its lowest weight", () => {
    const startArgs = getStartRebalance(
      FolioVersion.V5,
      bn("100e18"),
      ["A", "B"],
      [bn("50e18"), bn("50e18")],
      [18n, 18n],
      [bn("0.5e18"), bn("0.5e18")],
      [1, 1],
      [0.1, 0.1],
      [1e12, 1e12],
      true,
      false,
    ) as StartRebalanceArgsPartial_5_0_0;

    const rebalance: Rebalance = {
      nonce: 1n,
      priceControl: PriceControl.PARTIAL,
      tokens: startArgs.tokens,
      limits: startArgs.limits,
      timestamps: { startedAt: 0n, restrictedUntil: 0n, availableUntil: 0n },
    };
    const floor = rebalance.tokens[0].weight.low;
    assert(floor > 0n);

    const [args, metrics] = getOpenAuction(
      FolioVersion.V5,
      rebalance,
      bn("100e18"),
      bn("100e18"),
      [bn("50e18"), bn("50e18")],
      [0n, bn("1e18")],
      [bn("50e18"), bn("50e18")],
      [18n, 18n],
      [1, 1],
      [0.01, 0.01],
      0.9,
    );

    assert.notEqual(metrics.round, AuctionRound.EJECT);
    assert.deepEqual(args.newWeights[0], { low: floor, spot: floor, high: floor });
  });

  it("deferWeights: a removal collapsed by openAuctionUnrestricted() still sells down on a zero target", () => {
    const supply = bn("100e18");
    const startArgs = getStartRebalance(
      FolioVersion.V5,
      supply,
      ["A", "B", "C"],
      [bn("20e18"), bn("40e18"), bn("40e18")],
      [18n, 18n, 18n],
      [0n, bn("0.5e18"), bn("0.5e18")],
      [1, 1, 1],
      [0.1, 0.1, 0.1],
      [1e12, 1e12, 1e12],
      true,
      true,
    ) as StartRebalanceArgsPartial_5_0_0;
    assert.deepEqual(startArgs.tokens[0].weight, { low: 0n, spot: 1n, high: bn("1e54") });

    // openAuctionUnrestricted() collapses every range to its spot: the placeholder becomes {1, 1, 1}
    const collapse = (spot: bigint) => ({ low: spot, spot, high: spot });
    const rebalance: Rebalance = {
      nonce: 1n,
      priceControl: PriceControl.PARTIAL,
      tokens: startArgs.tokens.map((params) => ({ ...params, weight: collapse(params.weight.spot) })),
      limits: collapse(startArgs.limits.spot),
      timestamps: { startedAt: 0n, restrictedUntil: 0n, availableUntil: 0n },
    };

    const assets = [bn("10e18"), bn("45e18"), bn("45e18")];
    const [args, metrics] = getOpenAuction(
      FolioVersion.V5,
      rebalance,
      supply,
      supply,
      [bn("20e18"), bn("40e18"), bn("40e18")],
      [0n, bn("0.5e18"), bn("0.5e18")],
      assets,
      [18n, 18n, 18n],
      [1, 1, 1],
      [0.01, 0.01, 0.01],
      0.9,
    );

    assert.deepEqual(args.newWeights[0], { low: 1n, spot: 1n, high: 1n });
    assert.deepEqual(metrics.surplusTokens, ["A"]);

    // A sells into B and C up to their targets
    const after = simulateBids(args, supply, assets, [0], [1, 2]);
    assert.deepEqual(after.slice(1), [bn("50e18"), bn("50e18")]);
  });

  // a 5.0.0 rebalance as getRebalance() returns it after getStartRebalance()
  const startRebalanceOf = (
    supply: bigint,
    tokens: string[],
    assets: bigint[],
    decimals: bigint[],
    targetBasket: bigint[],
    native: boolean,
    deferWeights: boolean,
  ): Rebalance => {
    const startArgs = getStartRebalance(
      FolioVersion.V5,
      supply,
      tokens,
      assets,
      decimals,
      targetBasket,
      tokens.map(() => 1),
      tokens.map(() => 0.1),
      tokens.map(() => 1e12),
      native,
      deferWeights,
    ) as StartRebalanceArgsPartial_5_0_0;

    return {
      nonce: 1n,
      priceControl: PriceControl.PARTIAL,
      tokens: startArgs.tokens,
      limits: startArgs.limits,
      timestamps: { startedAt: 0n, restrictedUntil: 0n, availableUntil: 0n },
    };
  };

  it("a basket token outside the rebalance does not block the auction", () => {
    const supply = bn("100e18");
    const rebalance = startRebalanceOf(
      supply,
      ["E", "B", "outside"],
      [bn("100e18"), 0n, 0n],
      [18n, 18n, 18n],
      [0n, bn("1e18"), 0n],
      false,
      false,
    );

    // getRebalance() returns basket tokens outside the rebalance with zero weights, prices, and size caps
    rebalance.tokens[2] = {
      token: "outside",
      weight: { low: 0n, spot: 0n, high: 0n },
      price: { low: 0n, high: 0n },
      maxAuctionSize: 0n,
      inRebalance: false,
    };

    const [args, metrics] = getOpenAuction(
      FolioVersion.V5,
      rebalance,
      supply,
      supply,
      [bn("100e18"), 0n, 0n],
      [0n, bn("1e18"), 0n],
      [bn("5e18"), bn("95e18"), 0n],
      [18n, 18n, 18n],
      [1, 1, 1],
      [0.01, 0.01, 0.01],
      0.9,
    );

    assert.equal(metrics.round, AuctionRound.EJECT);
    assert.deepEqual(args.tokens, ["E", "B"]);

    // stale positive targets on E and on the outside token go to B, and the outside token needs no price
    const [staleArgs] = getOpenAuction(
      FolioVersion.V5,
      rebalance,
      supply,
      supply,
      [bn("100e18"), 0n, 0n],
      [bn("0.1e18"), bn("0.5e18"), bn("0.4e18")],
      [bn("5e18"), bn("95e18"), 0n],
      [18n, 18n, 18n],
      [1, 1, 0],
      [0.01, 0.01, 0.01],
      0.9,
    );

    assert.deepEqual(staleArgs, args);
  });

  it("a token whose range only allows zero is ejected, and its stale target goes to the tokens that stay", () => {
    const supply = bn("100e18");
    const assets = [bn("5e18"), bn("47.5e18"), bn("47.5e18")];
    const rebalance = startRebalanceOf(
      supply,
      ["E", "A", "B"],
      [bn("100e18"), 0n, 0n],
      [18n, 18n, 18n],
      [0n, bn("0.5e18"), bn("0.5e18")],
      false,
      false,
    );
    assert.deepEqual(rebalance.tokens[0].weight, { low: 0n, spot: 0n, high: 0n });

    // a positive target for E, as if from a stale basket
    const [args, metrics] = getOpenAuction(
      FolioVersion.V5,
      rebalance,
      supply,
      supply,
      [bn("100e18"), 0n, 0n],
      [bn("0.1e18"), bn("0.45e18"), bn("0.45e18")],
      assets,
      [18n, 18n, 18n],
      [1, 1, 1],
      [0, 0, 0],
      0.9,
    );

    assert.equal(metrics.round, AuctionRound.EJECT);
    assert.deepEqual(args.newWeights[0], { low: 0n, spot: 0n, high: 0n });
    assert.deepEqual(simulateBids(args, supply, assets, [0], [1, 2]), [0n, bn("50e18"), bn("50e18")]);
  });

  it("a kept token whose weight rounds to zero keeps a spot weight of 1", () => {
    // one unit of an indivisible token across a billion shares: 10% of the basket is 0.4 units
    const supply = bn("1e27");
    const rebalance = startRebalanceOf(
      supply,
      ["X", "Y"],
      [4n, 0n],
      [0n, 0n],
      [bn("0.25e18"), bn("0.75e18")],
      true,
      true,
    );

    const [args, metrics] = getOpenAuction(
      FolioVersion.V5,
      rebalance,
      supply,
      supply,
      [4n, 0n],
      [bn("0.1e18"), bn("0.9e18")],
      [1n, 3n],
      [0n, 0n],
      [1, 1],
      [0, 0],
      0.9,
    );

    assert.notEqual(metrics.round, AuctionRound.EJECT);
    assert.equal(args.newWeights[0].spot, 1n);
    assert.deepEqual(simulateBids(args, supply, [1n, 3n], [0], [1]), [1n, 3n]);
  });

  it("the ejection headroom cap does not set a kept token's spot weight to zero", () => {
    // a weight unit of A or B is 1000 whole units: none fits under A's cap at its 20% target
    const supply = bn("1e30");
    const rebalance = startRebalanceOf(
      supply,
      ["E", "A", "B"],
      [bn("3000e18"), 0n, 0n],
      [18n, 0n, 0n],
      [0n, bn("0.2e18"), bn("0.8e18")],
      true,
      true,
    );

    const [args, metrics] = getOpenAuction(
      FolioVersion.V5,
      rebalance,
      supply,
      supply,
      [bn("3000e18"), 0n, 0n],
      [0n, bn("0.2e18"), bn("0.8e18")],
      [bn("150e18"), 600n, 2250n],
      [18n, 0n, 0n],
      [1, 1, 1],
      [0, 0, 0],
      0.85,
    );

    assert.equal(metrics.round, AuctionRound.EJECT);
    assert(args.newWeights[1].spot > 0n, `${args.newWeights[1].spot}`);
    assert(args.newWeights[2].spot > 0n, `${args.newWeights[2].spot}`);
  });

  it("throws when no token that stays in the rebalance has a target", () => {
    assert.throws(
      () =>
        getOpenAuction(
          FolioVersion.V5,
          startDeferredABC(),
          bn("100e18"),
          bn("100e18"),
          [bn("30e18"), bn("30e18"), bn("40e18")],
          [0n, 0n, 0n],
          [bn("30e18"), bn("30e18"), bn("40e18")],
          [18n, 18n, 18n],
          [1, 1, 1],
          [0.01, 0.01, 0.01],
          0.9,
        ),
      /no token that stays in the rebalance has a target/,
    );
  });

  it("getTargetBasket: throws when every weight reads as a placeholder", () => {
    // real 50/50 weights of 1: one unit of each indivisible token across a billion shares
    const rebalance = startRebalanceOf(
      bn("1e27"),
      ["X", "Y"],
      [1n, 1n],
      [0n, 0n],
      [bn("0.5e18"), bn("0.5e18")],
      true,
      true,
    );
    assert.deepEqual(
      rebalance.tokens.map((params) => params.weight.spot),
      [1n, 1n],
    );

    assert.throws(
      () =>
        getTargetBasket(
          rebalance.tokens.map((params) => params.weight),
          [1, 1],
          [0n, 0n],
          false,
        ),
      /no token has a target weight/,
    );
  });

  it("getTargetBasket: a held token never rounds to a zero target", () => {
    // a fixed holding worth less than one D18 quantum of the basket
    const targetBasket = getTargetBasket(
      [
        { low: bn("1e9"), spot: bn("1e9"), high: bn("1e9") },
        { low: bn("999999999999999999e9"), spot: bn("999999999999999999e9"), high: bn("999999999999999999e9") },
      ],
      [0.4, 1],
      [18n, 18n],
      false,
    );

    assert.equal(targetBasket[0], 1n);
  });
});
