import { useCallback, useEffect, useState } from 'react'
import type { Address } from 'viem'
import Home from './pages/Home'
import TokenPage from './pages/TokenPage'
import CreatePage from './pages/CreatePage'
import { connectWallet, currentAccount, onWalletEvents } from './lib/wallet'
import { shortAddress } from './lib/format'

type Route =
  | { name: 'home' }
  | { name: 'create' }
  | { name: 'token'; curve: Address }

function parseRoute(): Route {
  const hash = window.location.hash.replace(/^#/, '')
  const tokenMatch = hash.match(/^\/token\/(0x[0-9a-fA-F]{40})$/)
  if (tokenMatch) return { name: 'token', curve: tokenMatch[1] as Address }
  if (hash === '/create') return { name: 'create' }
  return { name: 'home' }
}

export default function App() {
  const [route, setRoute] = useState<Route>(parseRoute)
  const [account, setAccount] = useState<Address | null>(null)
  const [connectError, setConnectError] = useState<string | null>(null)

  useEffect(() => {
    const onHash = () => setRoute(parseRoute())
    window.addEventListener('hashchange', onHash)
    return () => window.removeEventListener('hashchange', onHash)
  }, [])

  const refreshAccount = useCallback(async () => {
    setAccount(await currentAccount())
  }, [])

  useEffect(() => {
    void refreshAccount()
    return onWalletEvents(() => void refreshAccount())
  }, [refreshAccount])

  const handleConnect = useCallback(async () => {
    setConnectError(null)
    try {
      const address = await connectWallet()
      setAccount(address)
    } catch (e) {
      setConnectError(e instanceof Error ? e.message : String(e))
    }
  }, [])

  return (
    <div className="app">
      <header className="header">
        <a className="brand" href="#/">Danims Launchpad</a>
        <nav>
          <a href="#/" className={route.name !== 'create' ? 'nav-active' : ''}>Tokens</a>
          <a href="#/create" className={route.name === 'create' ? 'nav-active' : ''}>Launch</a>
        </nav>
        <div className="wallet">
          {account ? (
            <span className="account" title={account}>
              <span className="dot" /> {shortAddress(account)} · GIWA Sepolia
            </span>
          ) : (
            <button className="cta small" onClick={() => void handleConnect()}>Connect wallet</button>
          )}
        </div>
      </header>
      {connectError && <p className="error banner">{connectError}</p>}

      {route.name === 'home' && <Home />}
      {route.name === 'create' && <CreatePage account={account} onConnect={handleConnect} />}
      {route.name === 'token' && (
        <TokenPage curve={route.curve} account={account} onConnect={handleConnect} />
      )}

      <footer className="footer">
        <p>Built with the Ammora SDK · GIWA Sepolia testnet — testnet assets have no real value.</p>
      </footer>
    </div>
  )
}
