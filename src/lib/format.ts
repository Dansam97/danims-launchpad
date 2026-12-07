import { formatUnits } from 'viem'

export const shortAddress = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`

/** Human decimal string for a raw bigint amount. Display only — never used for execution. */
export function fmtUnits(raw: bigint, decimals: number, maxFrac = 6): string {
  const s = formatUnits(raw, decimals)
  const [int, frac = ''] = s.split('.')
  if (!frac) return int
  const trimmed = frac.slice(0, maxFrac).replace(/0+$/, '')
  return trimmed ? `${int}.${trimmed}` : int
}

/** Spot price (quote per 1 base token, human units) from a Q64.64 sqrt price, bigint-only. */
export function fmtSpotPrice(sqrtPrice: bigint, baseDecimals: number, quoteDecimals: number): string {
  // priceX128 = (sqrtPrice / 2^64)^2 * 2^128 = sqrtPrice^2 / 2^0 -> sqrtPrice^2 is Q128.128
  const priceX128 = sqrtPrice * sqrtPrice
  const scaled = (priceX128 * 10n ** BigInt(baseDecimals)) / 10n ** BigInt(quoteDecimals)
  return fmtUnits(scaled, 128, 10)
}

/** Percentage with 2 decimals from a bigint ratio, as a string like "37.42". */
export function fmtPercent(part: bigint, whole: bigint): string {
  if (whole <= 0n) return '0.00'
  const bps = (part * 10_000n) / whole
  const int = bps / 100n
  const frac = (bps % 100n).toString().padStart(2, '0')
  return `${int}.${frac}`
}
