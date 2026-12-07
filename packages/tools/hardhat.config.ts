import hardhatEthers from "@nomicfoundation/hardhat-ethers";
import hardhatMocha from "@nomicfoundation/hardhat-mocha";
import hardhatNetworkHelpers from "@nomicfoundation/hardhat-network-helpers";
import * as dotenv from "dotenv";
import { fileURLToPath } from "node:url";
import { defineConfig } from "hardhat/config";

import { simulate } from "./hardhat/simulate.js";

// fork RPC URLs (see .env.example at the repo root); already-exported variables take precedence
dotenv.config({ path: fileURLToPath(new URL("../../.env", import.meta.url)) });

export default defineConfig({
  plugins: [hardhatEthers, hardhatMocha, hardhatNetworkHelpers],
  tasks: [simulate],
  solidity: {
    version: "0.8.28",
    npmFilesToBuild: ["@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol"],
  },
  chainDescriptors: {
    8453: {
      name: "Base",
      chainType: "op",
      // Base mainnet's OP upgrades supported by this version of EDR (through Isthmus).
      // https://github.com/ethereum-optimism/superchain-registry/blob/720185c32b0599fa31b14f101cbc990ec39c0a36/superchain/configs/mainnet/base.toml
      hardforkHistory: {
        bedrock: { blockNumber: 0 },
        regolith: { timestamp: 1686789347 },
        canyon: { timestamp: 1704992401 },
        ecotone: { timestamp: 1710374401 },
        fjord: { timestamp: 1720627201 },
        granite: { timestamp: 1726070401 },
        holocene: { timestamp: 1736445601 },
        isthmus: { timestamp: 1746806401 },
      },
    },
    56: {
      name: "Binance Smart Chain",
      chainType: "generic",
      // EVM hardfork activations from BSCChainConfig.
      // https://github.com/bnb-chain/bsc/blob/master/params/config.go
      hardforkHistory: {
        muirGlacier: { blockNumber: 0 },
        london: { blockNumber: 31302048 },
        shanghai: { timestamp: 1705996800 },
        cancun: { timestamp: 1718863500 },
        prague: { timestamp: 1742436600 },
        osaka: { timestamp: 1777343400 },
      },
    },
  },
  networks: {
    fork: { type: "edr-simulated" },
  },
});
