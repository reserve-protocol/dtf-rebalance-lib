import type { ChainType, NetworkConnection, NetworkManager } from "hardhat/types/network";
import type { HardhatEthersSigner } from "@nomicfoundation/hardhat-ethers/types";
import { FolioConfig } from "./types.js";
import { whileImpersonating } from "./utils.js";
import { loadSdk } from "../src/sdk.js";

import { loadDtfArtifact } from "./dtf-artifacts.js";

const FORK_CHAINS: Record<number, { rpcEnv: string; chainType: ChainType }> = {
  1: { rpcEnv: "MAINNET_RPC_URL", chainType: "l1" },
  8453: { rpcEnv: "BASE_RPC_URL", chainType: "op" },
  56: { rpcEnv: "BSC_RPC_URL", chainType: "generic" },
};

export async function initializeChainState(network: NetworkManager, folioConfig: FolioConfig, blockNumber?: number) {
  const chain = FORK_CHAINS[folioConfig.chainId];
  if (!chain) {
    throw new Error(`Unsupported fork chain: ${folioConfig.chainId}`);
  }

  const url = process.env[chain.rpcEnv];
  if (!url) {
    throw new Error(`Set ${chain.rpcEnv} to fork chain ${folioConfig.chainId}`);
  }

  const connection = await network.create({
    network: "fork",
    chainType: chain.chainType,
    override: { forking: { url, blockNumber } },
  });
  try {
    await connection.provider.request({ method: "evm_mine", params: [] }); // Mine a new block to ensure RPC works
    return connection;
  } catch (error) {
    await connection.close();
    throw error;
  }
}

export async function deployFolioLens(connection: NetworkConnection<ChainType>) {
  const FolioLensArtifact = loadDtfArtifact("FolioLens.sol/FolioLens");
  const factory = await connection.ethers.getContractFactory(FolioLensArtifact.abi, FolioLensArtifact.bytecode.object);
  const lens = await factory.deploy();
  await lens.waitForDeployment();
  return await connection.ethers.getContractAt(FolioLensArtifact.abi, await lens.getAddress());
}

export async function setupContractsAndSigners(connection: NetworkConnection<ChainType>, folioConfig: FolioConfig) {
  let bidder: HardhatEthersSigner;
  let admin: HardhatEthersSigner;
  let rebalanceManager: HardhatEthersSigner;
  let auctionLauncher: HardhatEthersSigner;

  [bidder] = await connection.ethers.getSigners();

  const { dtfIndexAbi } = await loadSdk();
  const folio = await connection.ethers.getContractAt(dtfIndexAbi as any, folioConfig.folio);

  admin = await connection.ethers.getSigner(
    await folio.getRoleMember("0x0000000000000000000000000000000000000000000000000000000000000000", 0),
  );

  rebalanceManager = await connection.ethers.getSigner(
    await folio.getRoleMember("0x4ff6ae4d6a29e79ca45c6441bdc89b93878ac6118485b33c8baa3749fc3cb130", 0), // REBALANCE_MANAGER
  );
  auctionLauncher = await connection.ethers.getSigner(
    await folio.getRoleMember("0x13ff1b2625181b311f257c723b5e6d366eb318b212d9dd694c48fcf227659df5", 0), // AUCTION_LAUNCHER
  );

  const folioLensTyped = await deployFolioLens(connection);

  return { folio, folioLensTyped, bidder, admin, rebalanceManager, auctionLauncher };
}

export async function deployCommonContracts(connection: NetworkConnection<ChainType>, folioConfig: FolioConfig) {
  let bidder: HardhatEthersSigner;
  let admin: HardhatEthersSigner;
  let rebalanceManager: HardhatEthersSigner;
  let auctionLauncher: HardhatEthersSigner;

  const signers = await connection.ethers.getSigners();
  [bidder, admin, rebalanceManager, auctionLauncher] = signers;

  const FolioArtifact = loadDtfArtifact("Folio.sol/Folio");
  const RebalancingLibArtifact = loadDtfArtifact("RebalancingLib.sol/RebalancingLib");
  const ProxyAdminArtifact = loadDtfArtifact("FolioProxy.sol/FolioProxyAdmin");

  const folio = await connection.ethers.getContractAt(FolioArtifact.abi, folioConfig.folio);

  const RebalancingLibFactory = await connection.ethers.getContractFactory(
    RebalancingLibArtifact.abi,
    RebalancingLibArtifact.bytecode.object,
  );
  const rebalancingLib = await RebalancingLibFactory.deploy();
  await rebalancingLib.waitForDeployment();

  const proxyAdmin = await connection.ethers.getContractAt(ProxyAdminArtifact.abi, folioConfig.proxyAdmin);

  const proxyAdminOwner = await proxyAdmin.owner();

  const FolioFactory = await connection.ethers.getContractFactory(
    FolioArtifact.abi,
    FolioArtifact.bytecode.object.replace(/__\$[a-fA-F0-9]+\$__/g, (await rebalancingLib.getAddress()).slice(2)),
  );
  const newFolioImp = await FolioFactory.deploy();
  await newFolioImp.waitForDeployment();

  const implementationUpgradeCalldata = proxyAdmin.interface.encodeFunctionData("upgradeAndCall", [
    folioConfig.folio,
    await newFolioImp.getAddress(),
    "0x",
  ]);

  await whileImpersonating(connection, proxyAdminOwner, async (ownerSigner: HardhatEthersSigner) => {
    const tx = await ownerSigner.sendTransaction({
      to: await proxyAdmin.getAddress(),
      data: implementationUpgradeCalldata,
    });
    await tx.wait();
  });

  const folioLensTyped = await deployFolioLens(connection);

  return { admin, bidder, folio, folioLensTyped, rebalanceManager, auctionLauncher, proxyAdmin };
}
