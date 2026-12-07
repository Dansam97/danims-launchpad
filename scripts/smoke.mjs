/**
 * Read-only smoke + Config readiness scan for Danims Launchpad.
 * Plain node, no keys: attests the auto-route deployment, verifies the V4 core,
 * enumerates every registered Config on Registry 0x6d043014972b87406C4757a5f2d655A24e0b0aF9,
 * applies the graduation-readiness invariants from
 * https://docs.ammora.org/ai/launchpad-graduation-safety.md, and exercises
 * LaunchCreated log discovery + one live curve state read.
 *
 * Usage: node scripts/smoke.mjs
 */
import { createPublicClient, custom, defineChain, http } from "viem";
import {
  giwaSepoliaAutoRouteDeployment,
  giwaSepoliaAutoRoute,
  resolveAmmoraFinalizedHead,
  verifyAmmoraV4CoreAtBlock,
  checkContractVerification,
  getAmmoraV4NextConfigId,
  getAmmoraV4ConfigAtBlock,
  ammoraLaunchFactoryV4Abi,
  AmmoraV4LaunchCurveClient,
  maxBaseOutput,
  concentratedAmountsForLiquidity,
} from "@ammora-protocol/sdk";

const RPC_URL = "https://sepolia-rpc.giwa.io/";
const CHAIN_ID = 91342;
const QUARANTINED_CONFIG_ID = 6n;
const QUARANTINED_HASH = "0x6048908774397e0691bb0e19f72dabb790eb0d892d6081d3622b39e7f738e667";

/** Serialize RPC calls (pattern from the official examples) to respect the public RPC. */
const pacedHttp = (url, intervalMs = 150) => {
  let tail = Promise.resolve();
  let nextStart = 0;
  return (parameters) => {
    const base = http(url, { retryCount: 2, timeout: 60_000 })(parameters);
    return custom({
      request: (args) => {
        const result = tail.then(async () => {
          await new Promise((r) => setTimeout(r, Math.max(0, nextStart - Date.now())));
          try { return await base.request(args); }
          finally { nextStart = Date.now() + intervalMs; }
        });
        tail = result.catch(() => undefined);
        return result;
      },
    }, { retryCount: 0 })(parameters);
  };
};

const deployment = giwaSepoliaAutoRouteDeployment;
const launch = deployment.contracts.launch;
const chain = defineChain({
  id: CHAIN_ID,
  name: deployment.chain.name,
  nativeCurrency: deployment.chain.nativeCurrency,
  rpcUrls: { default: { http: [RPC_URL] } },
});
const client = createPublicClient({ chain, transport: pacedHttp(RPC_URL) });

console.log("== deployment ==");
console.log("slot:", deployment.slot, "| sourceCommit:", deployment.sourceCommit);
console.log("registry:", launch.configRegistry, "| factory:", launch.factory);
if ((await client.getChainId()) !== CHAIN_ID) throw new Error("RPC chain mismatch");

console.log("\n== attestation (guide auto-route path: core binding + explorer source verification) ==");
const blockNumber = await resolveAmmoraFinalizedHead([client], giwaSepoliaAutoRoute.finality);
console.log("finalized head:", blockNumber.toString());

await verifyAmmoraV4CoreAtBlock(client, {
  configRegistry: launch.configRegistry,
  launchFactory: launch.factory,
  graduationAdapter: launch.graduationAdapter,
  feePolicy: launch.feePolicy,
}, blockNumber);
console.log("verifyAmmoraV4CoreAtBlock: PASS");

const implAbi = (name) => [{ type: "function", name, stateMutability: "view", inputs: [], outputs: [{ type: "address" }] }];
const explorerTargets = {
  factory: launch.factory,
  registry: launch.configRegistry,
  tokenImplementation: await client.readContract({ address: launch.factory, abi: implAbi("tokenImplementation"), functionName: "tokenImplementation", blockNumber }),
  curveImplementation: await client.readContract({ address: launch.factory, abi: implAbi("curveImplementation"), functionName: "curveImplementation", blockNumber }),
};
for (const [name, address] of Object.entries(explorerTargets)) {
  const status = await checkContractVerification(address);
  if (!status.isIndexed || !status.isContract || !status.isVerified) {
    throw new Error(`${name} ${address} is not source verified in Explorer`);
  }
  console.log(`explorer verified: ${name} ${address} (${status.contractName})`);
}

/** Graduation-readiness assessment, implementing the safety doc invariants in raw integers. */
export const assessConfig = (entry) => {
  const c = entry.config;
  const reasons = [];
  if (entry.configId === QUARANTINED_CONFIG_ID || entry.configHash.toLowerCase() === QUARANTINED_HASH) {
    reasons.push("QUARANTINED identity (Registry Config 6 / affected template hash) — blocked for new launches");
  }
  if (!entry.enabled) reasons.push("config disabled");
  if (c.migrationMode !== 0) reasons.push(`migrationMode=${c.migrationMode} (this checker verifies Concentrated=0 only)`);
  const worstCaseSold = maxBaseOutput(entry.segments, c.startSqrtPrice);
  const lockedBase = c.lockedBaseVesting.cliffUnlockAmount
    + c.lockedBaseVesting.amountPerPeriod * BigInt(c.lockedBaseVesting.numberOfPeriods);
  const last = entry.segments[entry.segments.length - 1];
  const migrationSqrtPrice = last ? last.upperSqrtPrice : 0n;
  let dest = { baseAmount: 0n, quoteAmount: 0n };
  try {
    dest = concentratedAmountsForLiquidity(
      { sqrtPriceX64: migrationSqrtPrice, sqrtMinPriceX64: c.postMigrationSqrtMinPrice, sqrtMaxPriceX64: c.postMigrationSqrtMaxPrice },
      c.postMigrationLiquidity,
      true,
    );
  } catch (e) {
    reasons.push(`destination math failed: ${e.message}`);
  }
  const requiredBase = dest.baseAmount > c.migrationBaseThreshold ? dest.baseAmount : c.migrationBaseThreshold;
  const supplyNeeded = worstCaseSold + requiredBase + lockedBase;
  if (c.totalSupply < supplyNeeded) {
    reasons.push(`totalSupply ${c.totalSupply} < worstCaseSold ${worstCaseSold} + migrationBaseRequired ${requiredBase} + lockedBase ${lockedBase} = ${supplyNeeded}`);
  }
  const quoteFee = c.migrationQuoteThreshold * BigInt(c.migrationQuoteFeeBps) / 10_000n;
  const quoteAfterFee = c.migrationQuoteThreshold - quoteFee;
  if (quoteAfterFee < dest.quoteAmount) {
    reasons.push(`quoteAfterFee ${quoteAfterFee} < grossMigrationQuoteRequired ${dest.quoteAmount}`);
  }
  if (dest.baseAmount <= 0n) reasons.push("derived grossMigrationBaseRequired is zero");
  if (c.postMigrationLiquidity <= 0n) reasons.push("postMigrationLiquidity is zero");
  return {
    qualified: reasons.length === 0,
    reasons,
    worstCaseSold, lockedBase, requiredBase,
    derivedBase: dest.baseAmount, derivedQuote: dest.quoteAmount,
    quoteAfterFee, supplyNeeded, migrationSqrtPrice,
  };
};

console.log("\n== configs ==");
const nextConfigId = await getAmmoraV4NextConfigId(client, launch.configRegistry, blockNumber);
const total = Number(nextConfigId - 1n);
console.log("registered configs:", total);
const results = [];
for (let id = 1; id <= total; id++) {
  const entry = await getAmmoraV4ConfigAtBlock(client, launch.configRegistry, BigInt(id), blockNumber);
  const a = assessConfig(entry);
  results.push({ id, entry, a });
  console.log(`#${id} enabled=${entry.enabled} mode=${entry.config.migrationMode} quote=${entry.config.quoteToken} threshold=${entry.config.migrationQuoteThreshold} baseThr=${entry.config.migrationBaseThreshold} supply=${entry.config.totalSupply} -> ${a.qualified ? "QUALIFIED" : "NOT QUALIFIED: " + a.reasons.join("; ")}`);
}
const qualified = results.filter((r) => r.a.qualified);
console.log("\nqualified config ids:", qualified.map((r) => r.id).join(", ") || "(none)");

console.log("\n== discovery (LaunchCreated, backwards scan) ==");
const event = ammoraLaunchFactoryV4Abi.find((x) => x.type === "event" && x.name === "LaunchCreated");
const CHUNK = 8_000n;
const MAX_SPAN = 240_000n;
const found = [];
let to = blockNumber;
const floor = blockNumber > MAX_SPAN ? blockNumber - MAX_SPAN : 0n;
while (to > floor && found.length < 60) {
  const from = to - CHUNK + 1n > floor ? to - CHUNK + 1n : floor;
  const logs = await client.getLogs({ address: launch.factory, event, fromBlock: from, toBlock: to });
  found.push(...logs);
  to = from - 1n;
}
found.sort((a, b) => Number(b.blockNumber - a.blockNumber));
console.log(`scanned to block ${to.toString()}; launches found: ${found.length}`);
for (const log of found.slice(0, 8)) {
  console.log(` block ${log.blockNumber} token ${log.args.token} curve ${log.args.curve} config ${log.args.configId}`);
}

if (found.length) {
  const first = found[0];
  console.log("\n== curve state (newest launch) ==");
  const core = { configRegistry: launch.configRegistry, launchFactory: launch.factory, graduationAdapter: launch.graduationAdapter, feePolicy: launch.feePolicy };
  const curveClient = new AmmoraV4LaunchCurveClient(client, first.args.curve, core);
  const state = await curveClient.getStateAtBlock(blockNumber);
  console.log(JSON.stringify({
    curve: first.args.curve,
    configId: state.configId.toString(),
    baseToken: state.baseToken,
    quoteToken: state.quoteToken,
    status: state.status,
    sqrtPrice: state.sqrtPrice.toString(),
    baseReserve: state.baseReserve.toString(),
    quoteReserve: state.quoteReserve.toString(),
    migrationQuoteThreshold: state.migrationQuoteThreshold.toString(),
    migrationBaseThreshold: state.migrationBaseThreshold.toString(),
    migrationSqrtPrice: state.migrationSqrtPrice.toString(),
    canonicalPool: state.canonicalPool,
  }, null, 2));
  // Cross-check: derived migration price for this curve's config vs on-chain migrationSqrtPrice.
  const cfg = results.find((r) => BigInt(r.id) === state.configId);
  if (cfg) {
    console.log("derived migrationSqrtPrice (last segment upper):", cfg.a.migrationSqrtPrice.toString());
    console.log("match:", cfg.a.migrationSqrtPrice === state.migrationSqrtPrice);
  }
}
console.log("\nSMOKE OK");
