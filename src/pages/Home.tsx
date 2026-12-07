import { useEffect, useState } from 'react'
import type { Address } from 'viem'
import {
  curveClient,
  discoverLaunches,
  finalizedBlock,
  tokenMeta,
  verifyCore,
  type LaunchRecord,
  type TokenMeta,
} from '../lib/ammora'
import { fmtPercent, fmtSpotPrice, fmtUnits, shortAddress } from '../lib/format'
import type { AmmoraV4LaunchCurveState } from '@ammora-protocol/sdk'

interface EnrichedLaunch extends LaunchRecord {
  meta?: TokenMeta
  quoteMeta?: TokenMeta
  state?: AmmoraV4LaunchCurveState
  error?: string
}

const STATUS_LABEL: Record<number, string> = {
  0: 'Uninitialized',
  1: 'Active',
  2: 'Ready to migrate',
  3: 'Graduated',
}

export default function Home() {
  const [launches, setLaunches] = useState<EnrichedLaunch[]>([])
  const [phase, setPhase] = useState('Scanning factory events…')
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let cancelled = false
    ;(async () => {
      try {
        const found = await discoverLaunches((n) => {
          if (!cancelled) setPhase(`Scanning factory events… ${n} launches found`)
        })
        if (cancelled) return
        setLaunches(found)
        setPhase('Loading curve states…')
        const block = await finalizedBlock()
        await verifyCore(block)
        const enriched: EnrichedLaunch[] = [...found]
        const batchSize = 4
        for (let i = 0; i < enriched.length; i += batchSize) {
          if (cancelled) return
          const batch = enriched.slice(i, i + batchSize)
          await Promise.all(
            batch.map(async (item, j) => {
              try {
                const sdk = curveClient(item.curve as Address)
                const [meta, state] = await Promise.all([
                  tokenMeta(item.token as Address, block),
                  sdk.getStateAtBlock(block),
                ])
                const quoteMeta = await tokenMeta(state.quoteToken, block)
                enriched[i + j] = { ...item, meta, state, quoteMeta }
              } catch (e) {
                enriched[i + j] = { ...item, error: e instanceof Error ? e.message : String(e) }
              }
            }),
          )
          if (!cancelled) setLaunches([...enriched])
        }
        if (!cancelled) setPhase('')
      } catch (e) {
        if (!cancelled) setError(e instanceof Error ? e.message : String(e))
      }
    })()
    return () => {
      cancelled = true
    }
  }, [])

  return (
    <main className="page">
      <section className="hero">
        <h1>Danims Launchpad</h1>
        <p>
          Launch and trade tokens on Ammora Launch Curves (ALC) — GIWA Sepolia testnet.
          Every token below was issued through the Ammora V4 factory and trades on its
          bonding curve until graduation.
        </p>
        <a className="cta" href="#/create">Launch a token</a>
      </section>

      <h2>Launched tokens</h2>
      {phase && <p className="muted">{phase}</p>}
      {error && <p className="error">Discovery failed: {error}</p>}
      {!phase && !error && launches.length === 0 && (
        <p className="muted">No launches found in the scanned block range.</p>
      )}
      <div className="grid">
        {launches.map((l) => (
          <a key={l.curve} className="card" href={`#/token/${l.curve}`}>
            <div className="card-head">
              <strong>{l.meta ? `${l.meta.name} (${l.meta.symbol})` : shortAddress(l.token)}</strong>
              {l.state && <span className={`badge status-${l.state.status}`}>{STATUS_LABEL[l.state.status] ?? `Status ${l.state.status}`}</span>}
            </div>
            {l.state && l.meta && l.quoteMeta ? (
              <>
                <div className="progress-row">
                  <div className="progress">
                    <div
                      className="progress-fill"
                      style={{ width: `${Math.min(100, Number((l.state.quoteReserve * 10_000n) / (l.state.migrationQuoteThreshold || 1n)) / 100)}%` }}
                    />
                  </div>
                  <span>{fmtPercent(l.state.quoteReserve, l.state.migrationQuoteThreshold)}% to graduation</span>
                </div>
                <p className="muted small">
                  Price {fmtSpotPrice(l.state.sqrtPrice, l.meta.decimals, l.quoteMeta.decimals)} {l.quoteMeta.symbol}
                  {' · '}Raised {fmtUnits(l.state.quoteReserve, l.quoteMeta.decimals)} / {fmtUnits(l.state.migrationQuoteThreshold, l.quoteMeta.decimals)} {l.quoteMeta.symbol}
                </p>
              </>
            ) : (
              <p className="muted small">{l.error ? `State unavailable: ${l.error}` : 'Loading state…'}</p>
            )}
            <p className="muted small">Config #{l.configId} · Curve {shortAddress(l.curve)}</p>
          </a>
        ))}
      </div>
    </main>
  )
}
