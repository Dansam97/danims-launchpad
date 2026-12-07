import {
  createPublicClient,
  encodeFunctionData,
  erc20Abi,
  http,
  type Address,
  type PublicClient,
} from 'viem'
import {
  AMMORA_FEE_POLICY_VERSION,
  AmmoraV4LaunchCurveClient,
  ammoraLaunchFactoryV4Abi,
  ammoraLaunchPoolV4Abi,
  classifyAmmoraV4ExactInputFill,
  getAmmoraV4ConfigAtBlock,
  getAmmoraV4NextConfigId,
  giwaSepoliaAutoRoute,
  resolveAmmoraFinalizedHead,
  verifyAmmoraV4CoreAtBlock,
  type AmmoraV4ConfigSnapshot,
  type AmmoraV4ExactInputFill,
  type AmmoraV4ExactInputQuote,
  type AmmoraV4LaunchCurveState,
} from '@ammora-protocol/sdk'
import { CORE, FACTORY, RPC_URL, giwaSepolia } from './chain'

let _client: PublicClient | undefined
export function publicClient(): PublicClient {
  if (!_client) {
    _client = createPublicClient({
      chain: giwaSepolia,
      transport: http(RPC_URL, { retryCount: 2, timeout: 60_000 }),
    })
  }
  return _client
}

/** Reviewed confirmation-depth snapshot head used for all display reads (per the guide). */
export async function finalizedBlock(): Promise<bigint> {
  return resolveAmmoraFinalizedHead([publicClient()], giwaSepoliaAutoRoute.finality)
}

const verifiedBlocks = new Set<string>()
export async function verifyCore(blockNumber: bigint): Promise<void> {
  const key = blockNumber.toString()
  if (verifiedBlocks.has(key)) return
  await verifyAmmoraV4CoreAtBlock(publicClient(), CORE, blockNumber)
  verifiedBlocks.add(key)
}

export function curveClient(curve: Address): AmmoraV4LaunchCurveClient {
  return new AmmoraV4LaunchCurveClient(publicClient(), curve, {
    launchFactory: CORE.launchFactory,
    feePolicy: CORE.feePolicy,
  })
}

export interface TokenMeta {
  name: string
  symbol: string
  decimals: number
}

export async function tokenMeta(token: Address, blockNumber?: bigint): Promise<TokenMeta> {
  const client = publicClient()
  const [name, symbol, decimals] = await Promise.all([
    client.readContract({ address: token, abi: erc20Abi, functionName: 'name', blockNumber }),
    client.readContract({ address: token, abi: erc20Abi, functionName: 'symbol', blockNumber }),
    client.readContract({ address: token, abi: erc20Abi, functionName: 'decimals', blockNumber }),
  ])
  return { name, symbol, decimals }
}

/* ---------------------------------- discovery ---------------------------------- */

export interface LaunchRecord {
  token: Address
  curve: Address
  creator: Address
  configId: string
  blockNumber: string
  txHash: string
}

const CACHE_KEY = 'danims-launchpad:discovery:v1'
const SCAN_CHUNK = 8_000n
const SCAN_MAX_SPAN = 240_000n
const SCAN_TARGET = 48

interface DiscoveryCache {
  launches: LaunchRecord[]
  headScanned: string
}

function loadCache(): DiscoveryCache | null {
  try {
    const raw = localStorage.getItem(CACHE_KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw) as DiscoveryCache
    if (!Array.isArray(parsed.launches) || typeof parsed.headScanned !== 'string') return null
    return parsed
  } catch {
    return null
  }
}

function saveCache(cache: DiscoveryCache) {
  try {
    localStorage.setItem(CACHE_KEY, JSON.stringify(cache))
  } catch {
    /* storage full/blocked — discovery still works uncached */
  }
}

const launchCreatedEvent = ammoraLaunchFactoryV4Abi.find(
  (x) => x.type === 'event' && x.name === 'LaunchCreated',
)!

async function scanRange(fromBlock: bigint, toBlock: bigint): Promise<LaunchRecord[]> {
  const client = publicClient()
  const out: LaunchRecord[] = []
  let to = toBlock
  while (to >= fromBlock) {
    const from = to - SCAN_CHUNK + 1n > fromBlock ? to - SCAN_CHUNK + 1n : fromBlock
    const logs = await client.getLogs({
      address: FACTORY,
      event: launchCreatedEvent,
      fromBlock: from,
      toBlock: to,
    })
    for (const log of logs) {
      if (!log.args.token || !log.args.curve || !log.args.creator) continue
      out.push({
        token: log.args.token,
        curve: log.args.curve,
        creator: log.args.creator,
        configId: (log.args.configId ?? 0n).toString(),
        blockNumber: (log.blockNumber ?? 0n).toString(),
        txHash: log.transactionHash ?? '',
      })
    }
    if (from === fromBlock) break
    to = from - 1n
  }
  return out
}

function mergeLaunches(existing: LaunchRecord[], fresh: LaunchRecord[]): LaunchRecord[] {
  const byCurve = new Map<string, LaunchRecord>()
  for (const l of [...existing, ...fresh]) byCurve.set(l.curve.toLowerCase(), l)
  return [...byCurve.values()].sort((a, b) => Number(BigInt(b.blockNumber) - BigInt(a.blockNumber)))
}

/**
 * Discover launches through the V4 factory's LaunchCreated events.
 * First visit: bounded backwards scan from the current head. Later visits:
 * incremental forward scan from the cached head. Results cached in localStorage.
 */
export async function discoverLaunches(onProgress?: (found: number) => void): Promise<LaunchRecord[]> {
  const client = publicClient()
  const head = await client.getBlockNumber()
  const cache = loadCache()
  let launches: LaunchRecord[] = cache?.launches ?? []

  if (cache && BigInt(cache.headScanned) < head) {
    const fresh = await scanRange(BigInt(cache.headScanned) + 1n, head)
    launches = mergeLaunches(launches, fresh)
  } else if (!cache) {
    const floor = head > SCAN_MAX_SPAN ? head - SCAN_MAX_SPAN : 0n
    let to = head
    const collected: LaunchRecord[] = []
    while (to > floor && collected.length < SCAN_TARGET) {
      const from = to - SCAN_CHUNK + 1n > floor ? to - SCAN_CHUNK + 1n : floor
      const part = await scanRange(from, to)
      collected.push(...part)
      onProgress?.(collected.length)
      if (from === floor) break
      to = from - 1n
    }
    launches = mergeLaunches([], collected)
  }

  saveCache({ launches, headScanned: head.toString() })
  return launches
}

/* ---------------------------------- curve reads ---------------------------------- */

export interface CurveDetail {
  state: AmmoraV4LaunchCurveState
  baseMeta: TokenMeta
  quoteMeta: TokenMeta
  bindingOk: boolean
  bindingError?: string
}

export async function curveDetail(curve: Address, blockNumber: bigint): Promise<CurveDetail> {
  const client = publicClient()
  await verifyCore(blockNumber)
  const sdk = curveClient(curve)
  const state = await sdk.getStateAtBlock(blockNumber)
  let bindingOk = true
  let bindingError: string | undefined
  try {
    const factoryToken = await client.readContract({
      address: FACTORY,
      abi: ammoraLaunchFactoryV4Abi,
      functionName: 'tokenForCurve',
      args: [curve],
      blockNumber,
    })
    if (
      factoryToken.toLowerCase() !== state.baseToken.toLowerCase() ||
      state.feePolicy.toLowerCase() !== CORE.feePolicy.toLowerCase() ||
      state.feePolicyVersion !== AMMORA_FEE_POLICY_VERSION
    ) {
      bindingOk = false
      bindingError = 'Curve is not bound to the reviewed V4 factory and fee policy.'
    }
  } catch (e) {
    bindingOk = false
    bindingError = e instanceof Error ? e.message : String(e)
  }
  const [baseMeta, quoteMeta] = await Promise.all([
    tokenMeta(state.baseToken, blockNumber),
    tokenMeta(state.quoteToken, blockNumber),
  ])
  return { state, baseMeta, quoteMeta, bindingOk, bindingError }
}

export interface TradeQuote {
  state: AmmoraV4LaunchCurveState
  quote: AmmoraV4ExactInputQuote
  fill: AmmoraV4ExactInputFill
  minimumAmountOut: bigint
  blockNumber: bigint
}

export async function quoteTrade(
  curve: Address,
  amountIn: bigint,
  baseForQuote: boolean,
  slippageBps: number,
): Promise<TradeQuote> {
  const blockNumber = await finalizedBlock()
  await verifyCore(blockNumber)
  const sdk = curveClient(curve)
  const state = await sdk.getStateAtBlock(blockNumber)
  if (state.status !== 1) {
    throw new Error(`Curve status ${state.status} is not Active; trading is unavailable.`)
  }
  const quote = await sdk.quoteExactInputAtBlock(amountIn, baseForQuote, blockNumber)
  const fill = classifyAmmoraV4ExactInputFill(quote, baseForQuote)
  const minimumAmountOut = (quote.amountOut * BigInt(10_000 - slippageBps)) / 10_000n
  return { state, quote, fill, minimumAmountOut, blockNumber }
}

/** Build the swapExactInput calldata for a wallet send (amounts stay raw bigint end to end). */
export function buildSwapTx(
  curve: Address,
  amountIn: bigint,
  minimumAmountOut: bigint,
  baseForQuote: boolean,
  graduationBoundary: boolean,
  recipient: Address,
  deadline: bigint,
) {
  return {
    to: curve,
    data: encodeFunctionData({
      abi: ammoraLaunchPoolV4Abi,
      functionName: 'swapExactInput',
      args: [amountIn, minimumAmountOut, baseForQuote, graduationBoundary, recipient, deadline],
    }),
  }
}

/* ---------------------------------- configs ---------------------------------- */

export async function fetchConfig(configId: bigint, blockNumber: bigint): Promise<AmmoraV4ConfigSnapshot> {
  return getAmmoraV4ConfigAtBlock(publicClient(), CORE.configRegistry, configId, blockNumber)
}

export async function nextConfigId(blockNumber: bigint): Promise<bigint> {
  return getAmmoraV4NextConfigId(publicClient(), CORE.configRegistry, blockNumber)
}
