import type { ChainType, NetworkConnection } from "hardhat/types/network";
import { Contract } from "ethers";

import { whileImpersonating } from "./utils.js";
import { deployFolioLens } from "./setup.js";
import { FolioConfig } from "./types.js";

import { loadDtfArtifact } from "./dtf-artifacts.js";

// EIP-1967 implementation slot
const IMPLEMENTATION_SLOT = "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc";

/**
 * Post-check: verify the Folio proxy is still upgradeable.
 * Deploys a new Folio implementation, upgrades via ProxyAdmin, and verifies
 * the implementation changed and the folio still works.
 *
 * @returns new folioLensTyped (redeployed after upgrade)
 */
export async function validateUpgrade(
  connection: NetworkConnection<ChainType>,
  folio: Contract,
  folioConfig: FolioConfig,
): Promise<Contract> {
  console.log(`\n🧪 Validation upgrade check...`);

  const folioAddress = await folio.getAddress();

  // Read implementation slot before upgrade
  const implBefore = await connection.ethers.provider.getStorage(folioAddress, IMPLEMENTATION_SLOT);

  // Deploy RebalancingLib
  const RebalancingLibArtifact = loadDtfArtifact("RebalancingLib.sol/RebalancingLib");
  const RebalancingLibFactory = await connection.ethers.getContractFactory(
    RebalancingLibArtifact.abi,
    RebalancingLibArtifact.bytecode.object,
  );
  const rebalancingLib = await RebalancingLibFactory.deploy();
  await rebalancingLib.waitForDeployment();

  // Deploy new Folio implementation with linked library
  const FolioArtifact = loadDtfArtifact("Folio.sol/Folio");
  const FolioFactory = await connection.ethers.getContractFactory(
    FolioArtifact.abi,
    FolioArtifact.bytecode.object.replace(/__\$[a-fA-F0-9]+\$__/g, (await rebalancingLib.getAddress()).slice(2)),
  );
  const newFolioImpl = await FolioFactory.deploy();
  await newFolioImpl.waitForDeployment();

  // Upgrade by impersonating the FolioProxyAdmin contract and calling
  // upgradeToAndCall directly on the proxy. The FolioProxy's _fallback
  // accepts upgradeToAndCall from msg.sender == admin (the ProxyAdmin address).
  const iface = new connection.ethers.Interface(["function upgradeToAndCall(address implementation, bytes data)"]);
  const upgradeCalldata = iface.encodeFunctionData("upgradeToAndCall", [await newFolioImpl.getAddress(), "0x"]);

  await whileImpersonating(connection, folioConfig.proxyAdmin, async (proxyAdminSigner) => {
    const tx = await proxyAdminSigner.sendTransaction({
      to: folioAddress,
      data: upgradeCalldata,
    });
    await tx.wait();
  });

  // Read implementation slot after upgrade — must have changed
  const implAfter = await connection.ethers.provider.getStorage(folioAddress, IMPLEMENTATION_SLOT);
  if (implBefore === implAfter) {
    throw new Error(
      `Upgrade failed: implementation slot did not change.\n` + `Before: ${implBefore}\n` + `After:  ${implAfter}`,
    );
  }
  console.log(`   ✅ Implementation slot changed`);

  // Verify folio still works after upgrade
  const version = await folio.version();
  if (version[0] !== "5") {
    throw new Error(`Folio version after upgrade is ${version}, expected 5.x.x`);
  }
  console.log(`   ✅ Version: ${version}`);

  const [tokens, assets] = await folio.totalAssets();
  if (tokens.length === 0) {
    throw new Error("totalAssets() returned empty after upgrade");
  }
  console.log(`   ✅ totalAssets: ${tokens.length} tokens`);

  // Redeploy FolioLens to match upgraded implementation
  const folioLensTyped = await deployFolioLens(connection);
  console.log(`   ✅ FolioLens redeployed`);

  console.log(`   ✅ Validation upgrade completed successfully`);
  return folioLensTyped;
}
