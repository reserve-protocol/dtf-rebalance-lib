import { describe, it, beforeEach } from "node:test";
import { strict as assert } from "node:assert";

import { bn } from "../../src/numbers";

import { AuctionRound, FolioVersion, PriceControl, PriceRange, RebalanceLimits, WeightRange } from "../../src/types";
import { Rebalance, StartRebalanceArgsPartial as StartRebalanceArgsPartial_5_0_0 } from "../../src/5.0.0/types";

import { getBasketDistribution } from "../../src/utils";

import { getOpenAuction } from "../../src/open-auction";
import { getStartRebalance } from "../../src/start-rebalance";

import {
  assertApproxEq,
  assertPricesEqual,
  assertRangesEqual,
  assertRebalanceLimitsEqual,
  assertOpenAuctionArgsEqual,
  assertValidOpenAuctionRanges,
  getUnsellableAtAuctionStart,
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
      // but getOpenAuction computes appropriate weights for the auction
      assertOpenAuctionArgsEqual(openAuctionArgs, {
        rebalanceNonce: 1n,
        tokens: tokens,
        newWeights: [
          { low: 0n, spot: 0n, high: 0n }, // USDC: target is 0, so all zeros
          {
            low: bn("500000000000000500000000000"),
            spot: bn("500000000000000500000000000"),
            high: bn("549999999999999950000000000"),
          },
          {
            low: bn("500000000000001"),
            spot: bn("500000000000001"),
            high: bn("550000000000000"),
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
            high: bn("500000000000000000000000000"),
          },
          {
            low: bn("500000000000000"),
            spot: bn("500000000000000"),
            high: bn("500000000000000"),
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
      // With high progression and negligible ejection, this is still EJECT round with delta=0
      // All inRebalance tokens are now returned regardless of surpluses/deficits
      assertOpenAuctionArgsEqual(openAuctionArgs, {
        rebalanceNonce: 1n,
        tokens: tokens, // All tokens are returned
        newWeights: [
          initialWeightsS1[0], // USDC: unchanged (still 0)
          {
            low: bn("500000000000000000000000000"),
            spot: bn("500000000000000000000000000"),
            high: bn("500000000000000000000000000"),
          },
          {
            low: bn("500000000000000"),
            spot: bn("500000000000000"),
            high: bn("500000000000000"),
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
            high: bn("1000000000000000"),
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
          { low: bn("1000000000000000"), spot: bn("1000000000000000"), high: bn("1000000000000000") },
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

describe("FINAL round buy headroom for ejections", () => {
  // Base BGCI (0x23418de10d422ad71c9d5713a2b8991a9c586443), rebalance nonce 17, state just before auction 91 opened:
  // a TRACKING rebalance selling everything into USDC. Auction 91 sized USDC capacity to the spot value of the
  // remaining bsdETH; the fill cleared ~2.5% above spot, so 0.1 bsdETH could not be sold and stayed in the basket.
  const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
  const BSDETH = "0xCb327b99fF831bF8223cCEd12B1338FF3aA322Ff";
  const SOL = "0x311935Cd80B76769bF2ecC9D8Ab7635b2139cf82";

  const supply = 114183335010034441643513n;
  const initialAssets = [0n, 31071443694892458009n, 256506311662n];
  const assets = [141899518539n, 4201571083830114726n, 2n];
  const decimals = [6n, 18n, 9n];
  const targetBasket = [bn("1e18"), 0n, 0n];
  const prices = [1.00057387025, 1722.7030706964779, 66.5280613850666];
  const priceError = [0.1, 0.02, 0.1];

  const usdcWeight = 1419265238350584n;
  const rebalance: Rebalance = {
    nonce: 17n,
    priceControl: PriceControl.PARTIAL,
    tokens: [
      {
        token: USDC,
        weight: { low: usdcWeight, spot: usdcWeight, high: usdcWeight },
        price: { low: 249987310010416650000000000000n, high: 3999796960166666400000000000001n },
        maxAuctionSize: 1000050762535n,
        inRebalance: true,
      },
      {
        token: BSDETH,
        weight: { low: 0n, spot: 0n, high: 0n },
        price: { low: 1348295058183706350000n, high: 2396968992326589066668n },
        maxAuctionSize: 556258064915203346563n,
        inRebalance: true,
      },
      {
        token: SOL,
        weight: { low: 0n, spot: 0n, high: 0n },
        price: { low: 17656486630332307500000000000n, high: 282503786085316920000000000001n },
        maxAuctionSize: 14159102274091n,
        inRebalance: true,
      },
    ],
    limits: { low: 874585927602613883n, spot: 920616765897488298n, high: bn("4e18") },
    timestamps: { startedAt: 1796326354n, restrictedUntil: 1796585554n, availableUntil: 1796585554n },
  };

  it("BGCI auction 91: USDC capacity covers the remaining bsdETH and SOL at the auction start price", () => {
    const [args, metrics] = getOpenAuction(
      FolioVersion.V5,
      rebalance,
      supply,
      supply,
      initialAssets,
      targetBasket,
      assets,
      decimals,
      prices,
      priceError,
      0.95,
    );

    assert.equal(metrics.round, AuctionRound.FINAL);
    assertValidOpenAuctionRanges(
      args,
      rebalance.limits,
      rebalance.tokens.map((t) => t.weight),
    );

    // prices match on-chain auction 91
    assert.deepEqual(args.newPrices, [
      { low: 900516483225000000000000000000n, high: 1111748744722222222222222222222n },
      { low: 1688249009282548342000n, high: 1757860276220895816327n },
      { low: 59875255246559940000000000000n, high: 73920068205629555555555555556n },
    ]);

    // the limits auction 91 opened with could not absorb a start-price fill
    const onchainLimit = 920256105209001720n;
    const onchainArgs = { ...args, newLimits: { low: onchainLimit, spot: onchainLimit, high: onchainLimit } };
    const [stranded] = getUnsellableAtAuctionStart(onchainArgs, supply, assets, [1], [0]);
    assert(stranded > bn("1e17"), "expected the on-chain auction 91 limits to strand bsdETH");

    // tracking weights cannot move, so the limits carry the headroom
    assert(args.newLimits.low > onchainLimit);
    assert.deepEqual(args.newWeights, [
      { low: usdcWeight, spot: usdcWeight, high: usdcWeight },
      { low: 0n, spot: 0n, high: 0n },
      { low: 0n, spot: 0n, high: 0n },
    ]);
    assert.deepEqual(getUnsellableAtAuctionStart(args, supply, assets, [1, 2], [0]), [0n, 0n]);
  });

  it("NATIVE: raises the weights of kept tokens when the limits cannot move", () => {
    const tokens = ["USDC", "DAI", "USDT"];
    const nativeDecimals = [6n, 18n, 6n];
    const nativeSupply = bn("1e18");
    const nativeTargetBasket = [0n, bn("0.5e18"), bn("0.5e18")];

    const startArgs = getStartRebalance(
      FolioVersion.V5,
      nativeSupply,
      tokens,
      [bn("1e6"), 0n, 0n],
      nativeDecimals,
      nativeTargetBasket,
      [1, 1, 1],
      [0.1, 0.1, 0.1],
      tokens.map(() => 1e12),
      true, // weightControl: NATIVE
      false, // deferWeights
    ) as StartRebalanceArgsPartial_5_0_0;

    const nativeRebalance: Rebalance = {
      nonce: 1n,
      priceControl: PriceControl.PARTIAL,
      tokens: startArgs.tokens,
      limits: startArgs.limits,
      timestamps: { startedAt: 0n, restrictedUntil: 0n, availableUntil: 0n },
    };

    // 5% USDC left to eject, past finalStageAt
    const nativeAssets = [bn("0.05e6"), bn("0.475e18"), bn("0.475e6")];

    const [args, metrics] = getOpenAuction(
      FolioVersion.V5,
      nativeRebalance,
      nativeSupply,
      nativeSupply,
      [bn("1e6"), 0n, 0n],
      nativeTargetBasket,
      nativeAssets,
      nativeDecimals,
      [1, 1, 1],
      [0.05, 0.05, 0.05],
      0.9,
    );

    assert.equal(metrics.round, AuctionRound.FINAL);
    assertValidOpenAuctionRanges(
      args,
      nativeRebalance.limits,
      nativeRebalance.tokens.map((t) => t.weight),
    );

    // NATIVE limits cannot rise above 1e18, so the weights carry the headroom
    assert.deepEqual(args.newLimits, { low: bn("1e18"), spot: bn("1e18"), high: bn("1e18") });
    assert.deepEqual(args.newWeights[0], { low: 0n, spot: 0n, high: 0n });
    assert(args.newWeights[1].low > bn("5e26"));
    assert(args.newWeights[2].low > bn("5e14"));
    assert.deepEqual(getUnsellableAtAuctionStart(args, nativeSupply, nativeAssets, [0], [1, 2]), [0n]);
  });
});
