import { useEffect, useMemo, useState } from 'react'
import {
  erc20Abi,
  formatUnits,
  parseUnits,
  type Address,
} from 'viem'
import {
  ammoraLaunchPoolV4Abi,
  buildCreateAmmoraV4Launch,
  parseAmmoraV4LaunchCreatedReceipt,
  parseAmmoraV4SwapReceipt,
  type AmmoraV4ConfigSnapshot,
} from '@ammora-protocol/sdk'
import {
  fetchConfig,
  finalizedBlock,
  nextConfigId,
  publicClient,
  quoteTrade,
  tokenMeta,
  verifyCore,
} from '../lib/ammora'
import { assessConfig, type ConfigAssessment } from '../lib/readiness'
import { ensureGiwaChain, walletClient } from '../lib/wallet'
import { FACTORY, explorerAddress, explorerTx } from '../lib/chain'
import { fmtUnits, shortAddress } from '../lib/format'

/**
 * Default launch Config, pinned after a full on-chain enumeration + graduation-readiness
 * audit of every registered Config (see README "Config path" and
 * docs/graduation-policy-coverage.json). The Create flow re-validates the selected
 * Config at a fresh snapshot block before sending, and the quarantined identity
 * (Config 6 / affected template hash) is hard-blocked in assessConfig.
 */
export const PINNED_CONFIG_ID = 67n

interface Candidate {
  entry: AmmoraV4ConfigSnapshot
  assessment: ConfigAssessment
  quoteSymbol: string
  quoteDecimals: number
}

interface Props {
  account: Address | null
  onConnect: () => Promise<void>
}

export default function CreatePage({ account, onConnect }: Props) {
  const [candidates, setCandidates] = useState<Candidate[]>([])
  const [selectedId, setSelectedId] = useState<bigint>(PINNED_CONFIG_ID)
  const [manualId, setManualId] = useState('')
  const [phase, setPhase] = useState('Loading configs…')
  const [error, setError] = useState<string | null>(null)

  const [name, setName] = useState('')
  const [symbol, setSymbol] = useState('')
  const [metadataURI, setMetadataURI] = useState('')
  const [initialBuy, setInitialBuy] = useState('')
  const [step, setStep] = useState<string | null>(null)
  const [result, setResult] = useState<{ token: Address; curve: Address; txHash: string; buyTxHash?: string } | null>(null)
  const [createError, setCreateError] = useState<string | null>(null)

  async function loadCandidate(id: bigint, block: bigint): Promise<Candidate | null> {
    try {
      const entry = await fetchConfig(id, block)
      const assessment = assessConfig(entry)
      let quoteSymbol = shortAddress(entry.config.quoteToken)
      let quoteDecimals = 18
      try {
        const meta = await tokenMeta(entry.config.quoteToken, block)
        quoteSymbol = meta.symbol
        quoteDecimals = meta.decimals
      } catch { /* keep fallback */ }
      return { entry, assessment, quoteSymbol, quoteDecimals }
    } catch {
      return null
    }
  }

  useEffect(() => {
    let cancelled = false
    ;(async () => {
      try {
        const block = await finalizedBlock()
        await verifyCore(block)
        const next = await nextConfigId(block)
        const ids = new Set<bigint>([PINNED_CONFIG_ID])
        for (let id = next - 1n; id >= (next - 30n > 0n ? next - 30n : 1n); id--) ids.add(id)
        const loaded: Candidate[] = []
        const idList = [...ids]
        for (let i = 0; i < idList.length; i += 3) {
          const part = await Promise.all(idList.slice(i, i + 3).map((id) => loadCandidate(id, block)))
          for (const c of part) if (c) loaded.push(c)
          if (!cancelled) setCandidates([...loaded].sort((a, b) => Number(a.entry.configId - b.entry.configId)))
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

  const selected = useMemo(
    () => candidates.find((c) => c.entry.configId === selectedId) ?? null,
    [candidates, selectedId],
  )

  async function checkManual() {
    if (!/^\d+$/.test(manualId)) return
    const id = BigInt(manualId)
    if (candidates.some((c) => c.entry.configId === id)) {
      setSelectedId(id)
      return
    }
    setPhase(`Checking Config #${id}…`)
    try {
      const block = await finalizedBlock()
      const c = await loadCandidate(id, block)
      if (c) {
        setCandidates((prev) => [...prev, c].sort((a, b) => Number(a.entry.configId - b.entry.configId)))
        setSelectedId(id)
      } else {
        setError(`Config #${id} could not be read.`)
      }
    } finally {
      setPhase('')
    }
  }

  async function create() {
    if (!account || !selected) return
    const sender: Address = account
    setCreateError(null)
    setResult(null)
    try {
      // Re-validate the selected Config at a fresh snapshot block, in the live Create path.
      const block = await finalizedBlock()
      await verifyCore(block)
      const fresh = await fetchConfig(selected.entry.configId, block)
      const freshAssessment = assessConfig(fresh)
      if (!freshAssessment.qualified) {
        throw new Error(`Config #${fresh.configId} no longer passes readiness: ${freshAssessment.reasons.join(' ')}`)
      }
      if (fresh.configHash !== selected.entry.configHash) {
        throw new Error('Config hash changed since selection — review the new Config before launching.')
      }
      const cfg = fresh.config
      const built = buildCreateAmmoraV4Launch(
        {
          name: name.trim(),
          symbol: symbol.trim().toUpperCase(),
          metadataURI: metadataURI.trim(),
          creatorMetadataURI: metadataURI.trim(),
          tokenDecimals: cfg.tokenDecimals,
        },
        fresh.configId,
        cfg.poolCreationFee,
      )

      const wallet = walletClient()
      await ensureGiwaChain(wallet)
      setStep(`Confirm the launch in your wallet (creation fee ${formatUnits(cfg.poolCreationFee, 18)} ETH)…`)
      const hash = await wallet.sendTransaction({
        account,
        chain: wallet.chain,
        to: FACTORY,
        data: built.data,
        value: built.value,
      })
      setStep('Waiting for the launch transaction…')
      const client = publicClient()
      const receipt = await client.waitForTransactionReceipt({ hash, confirmations: 1 })
      if (receipt.status !== 'success') throw new Error('Create transaction reverted.')
      const created = parseAmmoraV4LaunchCreatedReceipt(receipt, FACTORY)
      if (created.configId !== fresh.configId || created.configHash !== fresh.configHash) {
        throw new Error('Receipt Config identity does not match the selected Config.')
      }
      let buyTxHash: `0x${string}` | undefined
      if (initialBuy && /^\d+(\.\d+)?$/.test(initialBuy)) {
        const buyAmount = parseUnits(initialBuy, selected.quoteDecimals)
        if (buyAmount > 0n) {
          setStep('Launch confirmed. Preparing your initial buy…')
          const q = await quoteTrade(created.curve, buyAmount, false, 100)
          if (q.fill.kind !== 'full' && q.fill.kind !== 'graduation-boundary') {
            throw new Error(`Initial buy quote is a ${q.fill.kind} fill; launch succeeded but the buy was skipped. Buy from the token page instead.`)
          }
          const allowance = await client.readContract({
            address: cfg.quoteToken as Address,
            abi: erc20Abi,
            functionName: 'allowance',
            args: [sender, created.curve],
          })
          if (allowance < buyAmount) {
            setStep(`Approving ${selected.quoteSymbol} for the initial buy…`)
            const approveHash = await wallet.writeContract({
              account,
              chain: wallet.chain,
              address: cfg.quoteToken as Address,
              abi: erc20Abi,
              functionName: 'approve',
              args: [created.curve, buyAmount],
            })
            await client.waitForTransactionReceipt({ hash: approveHash, confirmations: 1 })
          }
          setStep('Confirm the initial buy in your wallet…')
          const latest = await client.getBlock()
          buyTxHash = await wallet.writeContract({
            account,
            chain: wallet.chain,
            address: created.curve,
            abi: ammoraLaunchPoolV4Abi,
            functionName: 'swapExactInput',
            args: [buyAmount, q.minimumAmountOut, false, q.fill.kind === 'graduation-boundary', sender, latest.timestamp + 20n * 60n],
          })
          const buyReceipt = await client.waitForTransactionReceipt({ hash: buyTxHash, confirmations: 1 })
          if (buyReceipt.status !== 'success') throw new Error('Initial buy reverted (the launch itself succeeded).')
          parseAmmoraV4SwapReceipt(buyReceipt, created.curve)
        }
      }
      setResult({ token: created.token, curve: created.curve, txHash: hash, buyTxHash })
      setStep(null)
    } catch (e) {
      setStep(null)
      setCreateError(e instanceof Error ? e.message : String(e))
    }
  }

  const formValid =
    name.trim().length >= 1 &&
    /^[A-Za-z0-9]{1,12}$/.test(symbol.trim()) &&
    selected?.assessment.qualified === true

  return (
    <main className="page">
      <h1>Launch a token</h1>
      <p className="muted">
        Launches are created through an existing Registry Config on the Ammora V4 auto-route
        deployment. Every candidate below was checked live against the Ammora
        graduation-readiness invariants (derived migration reserves, locked base, quote
        threshold). The quarantined Config 6 identity is hard-blocked.
      </p>

      {phase && <p className="muted">{phase}</p>}
      {error && <p className="error">{error}</p>}

      <h2>1. Choose a qualified Config</h2>
      <div className="config-list">
        {candidates.map((c) => (
          <label key={c.entry.configId.toString()} className={`config-row ${c.assessment.quarantined ? 'blocked' : ''}`}>
            <input
              type="radio"
              name="config"
              disabled={!c.assessment.qualified}
              checked={selectedId === c.entry.configId}
              onChange={() => setSelectedId(c.entry.configId)}
            />
            <span>
              <strong>Config #{c.entry.configId.toString()}</strong>
              {c.entry.configId === PINNED_CONFIG_ID && <span className="badge">default</span>}
              {c.assessment.qualified ? (
                <span className="badge ok">readiness ✓</span>
              ) : (
                <span className="badge bad">{c.assessment.quarantined ? 'quarantined' : 'not qualified'}</span>
              )}
              <span className="muted small">
                {' '}Supply {fmtUnits(c.entry.config.totalSupply, c.entry.config.tokenDecimals)} · Graduation at{' '}
                {fmtUnits(c.entry.config.migrationQuoteThreshold, c.quoteDecimals)} {c.quoteSymbol} · Creation fee{' '}
                {formatUnits(c.entry.config.poolCreationFee, 18)} ETH
              </span>
              {!c.assessment.qualified && (
                <span className="error small block">{c.assessment.reasons.join(' ')}</span>
              )}
            </span>
          </label>
        ))}
      </div>
      <div className="inline-form">
        <input value={manualId} onChange={(e) => setManualId(e.target.value)} placeholder="Config ID" inputMode="numeric" />
        <button className="ghost" onClick={() => void checkManual()}>Check another Config</button>
      </div>

      <h2>2. Token details</h2>
      <div className="form">
        <label>
          Name
          <input value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. Danims Coin" maxLength={64} />
        </label>
        <label>
          Symbol (1–12 letters/numbers)
          <input value={symbol} onChange={(e) => setSymbol(e.target.value)} placeholder="e.g. DANI" maxLength={12} />
        </label>
        <label>
          Metadata URI (optional)
          <input value={metadataURI} onChange={(e) => setMetadataURI(e.target.value)} placeholder="ipfs://… or https://…" />
        </label>
        <label>
          Initial buy in {selected?.quoteSymbol ?? 'quote token'} (optional)
          <input value={initialBuy} onChange={(e) => setInitialBuy(e.target.value)} placeholder="0.0" inputMode="decimal" />
        </label>
      </div>
      {selected && (
        <p className="muted small">
          Token decimals {selected.entry.config.tokenDecimals} (fixed by Config #{selected.entry.configId.toString()}).
          The initial buy runs as a separate approve + swap right after creation and needs{' '}
          {selected.quoteSymbol} in your wallet — on this deployment the quote asset is WETH, so wrap ETH first if needed
          (the token page offers one-click wrapping).
        </p>
      )}

      {createError && <p className="error">{createError}</p>}
      {step && <p className="muted">{step}</p>}
      {result && (
        <div className="success-box">
          <p>
            <strong>Token launched!</strong>{' '}
            <a href={explorerAddress(result.token)} target="_blank" rel="noreferrer">{shortAddress(result.token)}</a>
            {' · '}<a href={explorerTx(result.txHash)} target="_blank" rel="noreferrer">Launch transaction</a>
            {result.buyTxHash && (
              <> {' · '}<a href={explorerTx(result.buyTxHash)} target="_blank" rel="noreferrer">Initial buy transaction</a></>
            )}
          </p>
          <a className="cta" href={`#/token/${result.curve}`}>Open the token page</a>
        </div>
      )}

      {!account ? (
        <button className="cta" onClick={() => void onConnect()}>Connect wallet to launch</button>
      ) : (
        <button className="cta" disabled={!formValid || !!step} onClick={() => void create()}>
          Launch token
        </button>
      )}
      {!formValid && account && (
        <p className="muted small">Pick a readiness-qualified Config and fill in name + symbol to enable launching.</p>
      )}
    </main>
  )
}
