import { defineChain, type Address } from 'viem'
import { giwaSepoliaAutoRouteDeployment } from '@ammora-protocol/sdk'

/**
 * Danims Launchpad targets exactly one deployment: Ammora V4 "auto-route"
 * on GIWA Sepolia (chain ID 91342), selected explicitly from the SDK catalog.
 * Legacy-generation registries/configs are never mixed in.
 * Chain 9134 (a fake "GIWA mainnet") is never referenced anywhere in this app.
 */
export const deployment = giwaSepoliaAutoRouteDeployment
export const launch = deployment.contracts.launch

export const CHAIN_ID = 91342
export const RPC_URL = 'https://sepolia-rpc.giwa.io/'
export const EXPLORER_URL = 'https://sepolia-explorer.giwa.io'

export const REGISTRY: Address = launch.configRegistry
export const FACTORY: Address = launch.factory

export const giwaSepolia = defineChain({
  id: CHAIN_ID,
  name: 'GIWA Sepolia',
  nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
  rpcUrls: { default: { http: [RPC_URL] } },
  blockExplorers: { default: { name: 'GIWA Sepolia Explorer', url: EXPLORER_URL } },
})

export const CORE = {
  configRegistry: launch.configRegistry,
  launchFactory: launch.factory,
  graduationAdapter: launch.graduationAdapter,
  feePolicy: launch.feePolicy,
} as const

export const explorerTx = (hash: string) => `${EXPLORER_URL}/tx/${hash}`
export const explorerAddress = (address: string) => `${EXPLORER_URL}/address/${address}`
