import {
  createWalletClient,
  custom,
  type Address,
  type EIP1193Provider,
  type WalletClient,
} from 'viem'
import { CHAIN_ID, giwaSepolia } from './chain'

/**
 * Wallet access goes exclusively through the visitor's injected browser wallet.
 * This app never sees, stores, or transmits a private key; every transaction is
 * signed and sent by the connected wallet via a viem WalletClient.
 */

export function injectedProvider(): EIP1193Provider {
  const eth = (window as unknown as { ethereum?: EIP1193Provider }).ethereum
  if (!eth) {
    throw new Error('No injected wallet found. Open this page in a browser with a wallet extension (e.g. MetaMask) or a wallet browser.')
  }
  return eth
}

export function walletClient(): WalletClient {
  return createWalletClient({ chain: giwaSepolia, transport: custom(injectedProvider()) })
}

export async function connectWallet(): Promise<Address> {
  const client = walletClient()
  const [address] = await client.requestAddresses()
  if (!address) throw new Error('Wallet returned no account.')
  await ensureGiwaChain(client)
  return address
}

/** Prompt the wallet to switch to GIWA Sepolia, adding the chain first if unknown. */
export async function ensureGiwaChain(client: WalletClient = walletClient()): Promise<void> {
  const current = await client.getChainId()
  if (current === CHAIN_ID) return
  try {
    await client.switchChain({ id: CHAIN_ID })
  } catch {
    await client.addChain({ chain: giwaSepolia })
    await client.switchChain({ id: CHAIN_ID })
  }
}

export async function currentAccount(): Promise<Address | null> {
  try {
    const client = walletClient()
    const accounts = await client.getAddresses()
    return accounts[0] ?? null
  } catch {
    return null
  }
}

export function onWalletEvents(handler: () => void): () => void {
  const eth = (window as unknown as { ethereum?: EIP1193Provider }).ethereum
  if (!eth || typeof eth.on !== 'function') return () => {}
  const listener = () => handler()
  eth.on('accountsChanged', listener)
  eth.on('chainChanged', listener)
  return () => {
    eth.removeListener?.('accountsChanged', listener)
    eth.removeListener?.('chainChanged', listener)
  }
}
