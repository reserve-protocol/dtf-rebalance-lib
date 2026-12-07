// Builds the pinned reserve-index-dtf contracts for the fork tests into
// node_modules/@reserve-protocol/reserve-index-dtf/out, using the Solidity dependencies that
// package installs for itself (e.g. its own @openzeppelin 5.1.0).
//
// Every path is taken from the real install location: pnpm keeps these dependencies out of the
// root node_modules, and forge treats a symlinked path and its target as different sources.
import { execFileSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";

const DEPS = [
  "@openzeppelin/contracts",
  "@openzeppelin/contracts-upgradeable",
  "@prb/math",
  "@reserve-protocol/trusted-fillers",
  "@reserve-protocol/reserve-governor",
];

// the repo's own remappings, relative to its contracts directory
const LOCAL = {
  "@src": "",
  "@utils": "utils",
  "@interfaces": "interfaces",
  "@folio": "folio",
  "@gov": "governance",
  "@deployer": "deployer",
  "@periphery": "periphery",
};

const dtf = realpathSync("node_modules/@reserve-protocol/reserve-index-dtf");
const contracts = join(dtf, "contracts");
const searchPaths = createRequire(join(dtf, "package.json")).resolve.paths("") ?? [];

const remappings = [
  ...DEPS.map((dep) => {
    const dir = searchPaths.map((p) => join(p, dep)).find((d) => existsSync(join(d, "package.json")));
    if (!dir) throw new Error(`${dep} is not installed for @reserve-protocol/reserve-index-dtf`);
    return `${dep}/=${realpathSync(dir)}/`;
  }),
  ...Object.entries(LOCAL).map(([prefix, sub]) => `${prefix}/=${join(contracts, sub)}/`),
];

execFileSync(
  "forge",
  [
    "build",
    "--skip",
    "script",
    "--skip",
    "test",
    "--contracts",
    contracts,
    "--out",
    join(dtf, "out"),
    ...remappings.flatMap((r) => ["--remappings", r]),
  ],
  { stdio: "inherit", env: { ...process.env, FOUNDRY_PROFILE: "reserve-index-dtf" } },
);
