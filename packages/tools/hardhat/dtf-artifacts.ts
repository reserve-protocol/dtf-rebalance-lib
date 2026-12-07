import { readFileSync } from "node:fs";
import type { Abi } from "hardhat/types/artifacts";

export function loadDtfArtifact(name: string): { abi: Abi; bytecode: { object: string } } {
  const path = new URL(`../node_modules/@reserve-protocol/reserve-index-dtf/out/${name}.json`, import.meta.url);
  return JSON.parse(readFileSync(path, "utf8"));
}
