# dtf-rebalance-lib

Rebalancing library for DTFs in typescript. Computes the parameters needed to rebalance a DTF portfolio through a series of on-chain auctions, converging from its current composition toward a target basket.

For detailed formulas and worked examples, see [docs/auction-algorithm.md](docs/auction-algorithm.md).

## Repository layout

The root package, `@reserve-protocol/dtf-rebalance-lib`, is the SDK-independent core and the only package released from this repository. It stays deterministic and does not depend on `@reserve-protocol/sdk`, RPCs, subgraphs, Reserve API, Hardhat, or deployed DTF metadata.

Internal SDK-aware operational code lives under `packages/tools`. It is a private workspace used by repo-local scripts, fork tests, and Hardhat task adapters. It is not published to npm and is not part of the `@reserve-protocol/dtf-rebalance-lib` release artifact.

## How rebalancing works

Rebalancing is a two-phase process:

1. **Start** -- Call `getStartRebalance()` once to open a new rebalance. It computes initial weight ranges, price ranges, limits, and per-token auction size caps based on the current portfolio, target basket, and market prices.

2. **Auction rounds** -- Call `getOpenAuction()` repeatedly (once per round) to produce tightening parameters that progressively move the portfolio toward its target. Each round narrows the weight/price bounds and advances a _progression_ metric from 0 toward 1.

## Key concepts

**Weights and limits.** Each token's expected balance per share is `weight * limit`. Weights describe _how much_ of each token a basket unit contains; limits describe _how many_ basket units a share is worth.

**Low/high bounds.** Every weight and limit has a low, spot, and high value. The low bound defines what you buy _up to_ and the high bound defines what you sell _down to_, creating a corridor within which the auction clears.

**Progression.** A 0-to-1 metric measuring how close the portfolio is to its target composition. Each auction round advances progression by a controlled step, and the final round pushes it to 1.

**maxAuctionSize.** Caps the USD value each token can trade in a single auction round, limiting market impact. Set per-token in `getStartRebalance()`.

## Auction rounds

Each call to `getOpenAuction()` produces one of three round types:

- **EJECT** -- Sells tokens that are being dropped from the basket entirely (weight target is zero). Runs first if applicable, and continues past `finalStageAt` until the ejection completes. Kept-token surpluses are held aside so ejected tokens fill the deficits first. In the final stage, buy capacity is raised just enough for the remaining ejected balance to clear in full at the auction start price; with several kept tokens, by at most 0.1% (or up to the next whole unit of an indivisible token) per kept token per round, which bounds how far bidders can overfill one kept token at another's expense; FINAL cannot sell a token below a floor that is already committed. With about 1e9 or more shares and tokens with few or no decimals, one weight unit can span whole tokens and these bounds are best effort (see `docs/auction-algorithm.md`).
- **PROGRESS** -- The main phase. Moves the portfolio toward the target in controlled steps, with each step bounded by `maxAuctionSize` and a progression target.
- **FINAL** -- Once progression crosses the `finalStageAt` threshold and no ejection remains, tightens bounds to zero spread and finishes the rebalance.

## Tracking vs Native

**Tracking rebalances** (`weightControl = false`) keep weights fixed and move only the limits. This changes the _scale_ of the portfolio -- how many basket units each share represents -- without changing composition. The target basket is computed from current market prices.

**Native rebalances** (`weightControl = true`) keep limits fixed and move only the weights. This changes the _composition_ of the portfolio -- which tokens and in what proportions -- without changing scale. The target basket is computed from the prices at rebalance start.

## Parameters

### `getStartRebalance()`

| Parameter | Type | Description |
| --- | --- | --- |
| `version` | `FolioVersion` | Protocol version (`V4`, `V5`, or `V6`) |
| `_supply` | `bigint` | Current total share supply |
| `tokens` | `string[]` | Token addresses in the basket |
| `_assets` | `bigint[]` | Current token balances |
| `decimals` | `bigint[]` | Decimals for each token |
| `_targetBasket` | `bigint[]` | D18 ideal basket proportions |
| `_prices` | `number[]` | USD price per whole token |
| `_priceError` | `number[]` | Price error fraction per token |
| `_maxAuctionSizes` | `number[]` | Max USD auction size per token (`V5`/`V6`; ignored by `V4`) |
| `weightControl` | `boolean` | `false` = tracking, `true` = native |
| `deferWeights` | `boolean` | Use full weight range (native only) |
| `debug` | `boolean?` | Log debug output |

**Returns** `StartRebalanceArgsPartial` -- contains `tokens` (with weight ranges, price ranges, and max auction sizes per token for `V5`/`V6`) and `limits` (low/spot/high). Folio `V6` additionally requires the caller to pass the expected rebalance nonce and a deadline to the on-chain `startRebalance()` call.

### `getOpenAuction()`

| Parameter | Type | Description |
| --- | --- | --- |
| `version` | `FolioVersion` | Protocol version |
| `_rebalance` | `Rebalance` | On-chain rebalance state |
| `_supply` | `bigint` | Current total share supply |
| `_initialSupply` | `bigint` | Supply at rebalance start |
| `_initialAssets` | `bigint[]` | Token balances at rebalance start |
| `_targetBasket` | `bigint[]` | D18 ideal basket proportions; from `V5`, a zero entry ejects the token, or sells it down to its lowest weight if its range does not reach zero |
| `_assets` | `bigint[]` | Current token balances |
| `_decimals` | `bigint[]` | Token decimals |
| `_prices` | `number[]` | Current USD prices per whole token |
| `_priceError` | `number[]` | Price error fraction per token |
| `_finalStageAt` | `number` | Progression threshold to enter FINAL (e.g. 0.9) |
| `debug` | `boolean?` | Log debug output |
| `_auctionLength` | `bigint?` | Required for `V6`; omitted for `V4`/`V5` |

**Returns** `[OpenAuctionArgs, AuctionMetrics]` -- the on-chain call arguments and a metrics object describing the round type, progression, and per-token surplus/deficit sizes. For `V6`, `OpenAuctionArgs.auctionLength` is included and must be supplied to the on-chain `openAuction()` call.

## Version Notes

The default exported `Rebalance` and `StartRebalanceArgsPartial` types match the `V5` shape for compatibility. Version-specific aliases are also exported: `RebalanceV4`, `RebalanceV5`, `RebalanceV6`, `StartRebalanceArgsPartialV4`, `StartRebalanceArgsPartialV5`, and `StartRebalanceArgsPartialV6`.

Folio `V6` uses the same rebalance math as `V5`, plus protocol ABI differences: `startRebalance()` requires an expected nonce and deadline, and `openAuction()` requires `auctionLength`.

## Utility functions

- **`getTargetBasket(weights, prices, decimals)`** -- Computes the D18 target basket proportions from initial weights and prices. A 5.0.0 `deferWeights` removal placeholder (`{0, 1, MAX_WEIGHT}`) reads as a zero target, so real weights of 1 are indistinguishable from it, and it throws if every token reads that way; with `deferWeights`, pass the intended target to `getOpenAuction()` instead where it differs. A token with a nonzero weight never rounds to a zero target, so a tiny weight stays in the basket rather than being ejected.
- **`getBasketDistribution(balances, prices, decimals)`** -- Returns the D18 value distribution across tokens given current balances and prices.
- **`getBasketAccuracy(balances, prices, decimals, weights)`** -- Returns a 0-to-1 score measuring how closely current balances match the target weights.

## Development

The repo uses [pnpm](https://pnpm.io) (pinned in `packageManager`; run `corepack enable pnpm` once) and Node 24.

```sh
pnpm install
pnpm build       # compile the published library into dist/
pnpm test:unit   # unit tests
pnpm test:e2e    # fork tests; needs Foundry and the RPC URLs from .env.example
```

## Releasing

Releases are published manually by a maintainer; CI never publishes. Bump `version` in `package.json` in a PR, merge it, then from an up-to-date `main` checkout:

```sh
git switch main && git pull --ff-only
pnpm install --frozen-lockfile
pnpm test:unit
pnpm publish   # builds dist/ first; asks for your npm 2FA
```

`pnpm publish` refuses to run off `main`, with uncommitted or untracked files, or when `main` is behind `origin`.
