import { Contract } from "ethers";
import type { HardhatEthersSigner } from "@nomicfoundation/hardhat-ethers/types";

import { FolioVersion } from "../../../src/types.js";

export interface FolioConfig {
  version: FolioVersion;
  name: string;
  chainId: number;
  folio: string;
  proxyAdmin: string;
  basketGovernor?: string;
  nonBasketGovernor?: string;
}

export interface RebalanceContracts {
  folio: Contract;
  folioLensTyped: Contract;
}

export interface RebalanceSigners {
  admin: HardhatEthersSigner;
  bidder: HardhatEthersSigner;
  rebalanceManager: HardhatEthersSigner;
  auctionLauncher: HardhatEthersSigner;
}
