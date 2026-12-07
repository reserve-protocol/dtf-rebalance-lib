# dtf-rebalance-tools

Private, repo-internal SDK-aware operational helpers for DTF rebalance simulations.

The core package, `@reserve-protocol/dtf-rebalance-lib`, stays deterministic and SDK-independent. This workspace is allowed to depend on `@reserve-protocol/sdk` for Reserve API access and higher-level DTF context.

This workspace is marked `private: true` and must not be published. It exists only for repo-local scripts, fork tests, and Hardhat task adapters.

This workspace is the Hardhat 3 project. `contracts/` contains the Solidity test fixtures, `hardhat/` contains the fork helpers and simulation task, and `test/` contains the Mocha fork tests. `pnpm build:tools` from the root compiles the SDK-backed helpers in `src/`.

Put the RPC URLs for the chains you intend to fork in the root `.env` (see `.env.example`), or export them. Run `pnpm test:e2e` from the root to build the pinned DTF artifacts with Foundry and run the fork tests.

For a proposal simulation, run these commands from the root:

```sh
pnpm compile:dtf-artifacts
pnpm compile
pnpm --filter @reserve-protocol/dtf-rebalance-tools exec hardhat simulate --help
```

Pass `--id` and `--symbol` to `simulate`. Use `--block` to fork at a specific block.
