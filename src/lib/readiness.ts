import {
  concentratedAmountsForLiquidity,
  maxBaseOutput,
  type AmmoraV4ConfigSnapshot,
} from '@ammora-protocol/sdk'

/**
 * Graduation-readiness checks for launch Configs, implementing the invariants in
 * https://docs.ammora.org/ai/launchpad-graduation-safety.md with exact raw integers:
 *
 *   totalSupply >= worstCaseCurveBaseSold + grossMigrationBaseRequired + lockedBaseTotal
 *   quoteReserveAfterSurplusAndMigrationFees >= grossMigrationQuoteRequired
 *
 * grossMigrationBaseRequired is the DERIVED destination amount from the config's own
 * concentrated range/liquidity at the migration price (never zero when
 * migrationBaseThreshold = 0); a nonzero registry threshold is reconciled against it
 * by taking the maximum the two mechanisms can require.
 *
 * The affected identity — chain 91342, Registry
 * 0x6d043014972b87406C4757a5f2d655A24e0b0aF9, Config 6, template hash
 * 0x6048908774397e0691bb0e19f72dabb790eb0d892d6081d3622b39e7f738e667 — is hard-blocked
 * here, in the live Create path, not just in the picker.
 */
export const QUARANTINED_CONFIG_ID = 6n
export const QUARANTINED_HASH =
  '0x6048908774397e0691bb0e19f72dabb790eb0d892d6081d3622b39e7f738e667'

export interface ConfigAssessment {
  configId: bigint
  qualified: boolean
  quarantined: boolean
  reasons: string[]
  worstCaseSold: bigint
  lockedBase: bigint
  derivedMigrationBase: bigint
  derivedMigrationQuote: bigint
  requiredMigrationBase: bigint
  supplyNeeded: bigint
  quoteAfterFee: bigint
  migrationSqrtPrice: bigint
}

export function assessConfig(entry: AmmoraV4ConfigSnapshot): ConfigAssessment {
  const c = entry.config
  const reasons: string[] = []
  const quarantined =
    entry.configId === QUARANTINED_CONFIG_ID ||
    entry.configHash.toLowerCase() === QUARANTINED_HASH
  if (quarantined) {
    reasons.push(
      'QUARANTINED identity (Registry Config 6 / affected template hash) — blocked for new launches by the Ammora graduation-readiness notice.',
    )
  }
  if (!entry.enabled) reasons.push('Config is disabled in the Registry.')
  if (c.migrationMode !== 0) {
    reasons.push(
      `Migration mode ${c.migrationMode} is not Concentrated (0); this app verifies the concentrated destination only.`,
    )
  }

  const worstCaseSold = maxBaseOutput(entry.segments, c.startSqrtPrice)
  const lockedBase =
    c.lockedBaseVesting.cliffUnlockAmount +
    c.lockedBaseVesting.amountPerPeriod * BigInt(c.lockedBaseVesting.numberOfPeriods)
  const last = entry.segments[entry.segments.length - 1]
  const migrationSqrtPrice = last ? last.upperSqrtPrice : 0n

  let dest = { baseAmount: 0n, quoteAmount: 0n }
  try {
    dest = concentratedAmountsForLiquidity(
      {
        sqrtPriceX64: migrationSqrtPrice,
        sqrtMinPriceX64: c.postMigrationSqrtMinPrice,
        sqrtMaxPriceX64: c.postMigrationSqrtMaxPrice,
      },
      c.postMigrationLiquidity,
      true,
    )
  } catch (e) {
    reasons.push(`Destination math failed: ${e instanceof Error ? e.message : String(e)}`)
  }

  const requiredMigrationBase =
    dest.baseAmount > c.migrationBaseThreshold ? dest.baseAmount : c.migrationBaseThreshold
  const supplyNeeded = worstCaseSold + requiredMigrationBase + lockedBase
  if (c.totalSupply < supplyNeeded) {
    reasons.push(
      `totalSupply ${c.totalSupply} < worst-case curve sale ${worstCaseSold} + migration base required ${requiredMigrationBase} + locked base ${lockedBase} = ${supplyNeeded}. The curve could sell inventory that graduation needs.`,
    )
  }
  const quoteFee = (c.migrationQuoteThreshold * BigInt(c.migrationQuoteFeeBps)) / 10_000n
  const quoteAfterFee = c.migrationQuoteThreshold - quoteFee
  if (quoteAfterFee < dest.quoteAmount) {
    reasons.push(
      `Quote reserve after migration fees ${quoteAfterFee} < gross migration quote required ${dest.quoteAmount}.`,
    )
  }
  if (dest.baseAmount <= 0n) reasons.push('Derived gross migration base required is zero.')
  if (c.postMigrationLiquidity <= 0n) reasons.push('postMigrationLiquidity is zero.')

  return {
    configId: entry.configId,
    qualified: reasons.length === 0,
    quarantined,
    reasons,
    worstCaseSold,
    lockedBase,
    derivedMigrationBase: dest.baseAmount,
    derivedMigrationQuote: dest.quoteAmount,
    requiredMigrationBase,
    supplyNeeded,
    quoteAfterFee,
    migrationSqrtPrice,
  }
}
