import { useCallback, useEffect, useMemo, useState } from 'react'
import {
  erc20Abi,
  formatUnits,
  parseUnits,
  type Address,
  type WalletClient,
} from 'viem'
import {
  ammoraLaunchPoolV4Abi,
  parseAmmoraV4SwapReceipt,
  type AmmoraV4LaunchCurveState,
} from '@ammora-protocol/sdk'
import {
  curveDetail,
  publicClient,
  quoteTrade,
  type CurveDetail,
  type TradeQuote,
} from '../lib/ammora'
import { finalizedBlock } from '../lib/ammora'
import { ensureGiwaChain, walletClient } from '../lib/wallet'
import { explorerAddress, explorerTx } from '../lib/chain'
import { fmtPercent, fmtSpotPrice, fmtUnits, shortAddress } from '../lib/format'

const STATUS_LABEL: Record<number, string> = {
  0: 'Uninitialized — trading unavailable',
  1: 'Active',
  2: 'ReadyToMigrate — final buy complete, awaiting migration',
  3: 'Migrated — trade on the graduated pool',
}

const wethDepositAbi = [
  { type: 'function', name: 'deposit', stateMutability: 'payable', inputs: [], outputs: [] },
] as const

interface Props {
  curve: Address
  account: Address | null
  onConnect: () => Promise<void>
}

export default function TokenPage({ curve, account, onConnect }: Props) {
  const [detail, setDetail] = useState<CurveDetail | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [refreshing, setRefreshing] = useState(false)

  const load = useCallback(async () => {
    setRefreshing(true)
    try {
      const block = await finalizedBlock()
      setDetail(await curveDetail(curve, block))
      setError(null)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setRefreshing(false)
    }
  }, [curve])

  useEffect(() => {
    void load()
  }, [load])

  if (error && !detail) return <main className="page"><p className="error">Failed to load curve: {error}</p></main>
  if (!detail) return <main className="page"><p className="muted">Loading curve state…</p></main>

  const { state, baseMeta, quoteMeta } = detail
  return (
    <main className="page">
      <p><a href="#/">← All tokens</a></p>
      <h1>{baseMeta.name} <span className="muted">({baseMeta.symbol})</span></h1>
      <p className="muted">
        Curve <a href={explorerAddress(curve)} target="_blank" rel="noreferrer">{curve}</a>
        {' · '}Token <a href={explorerAddress(state.baseToken)} target="_blank" rel="noreferrer">{shortAddress(state.baseToken)}</a>
        {' · '}Config #{state.configId.toString()}
        {' · '}Creator {shortAddress(state.creator)}
      </p>
      {!detail.bindingOk && (
        <p className="error">Binding check failed: {detail.bindingError} Trading is disabled for unverified curves.</p>
      )}
      <div className="stat-grid">
        <div className="stat"><span>Status</span><strong>{STATUS_LABEL[state.status] ?? state.status}</strong></div>
        <div className="stat"><span>Spot price</span><strong>{fmtSpotPrice(state.sqrtPrice, baseMeta.decimals, quoteMeta.decimals)} {quoteMeta.symbol}</strong></div>
        <div className="stat"><span>Quote raised</span><strong>{fmtUnits(state.quoteReserve, quoteMeta.decimals)} / {fmtUnits(state.migrationQuoteThreshold, quoteMeta.decimals)} {quoteMeta.symbol}</strong></div>
        <div className="stat"><span>Graduation progress</span><strong>{fmtPercent(state.quoteReserve, state.migrationQuoteThreshold)}%</strong></div>
        <div className="stat"><span>Base reserve</span><strong>{fmtUnits(state.baseReserve, baseMeta.decimals)} {baseMeta.symbol}</strong></div>
        <div className="stat"><span>Current fee</span><strong>{(state.currentFeeBps / 100).toFixed(2)}%</strong></div>
        {state.status === 3 && (
          <div className="stat"><span>Canonical pool</span><strong><a href={explorerAddress(state.canonicalPool)} target="_blank" rel="noreferrer">{shortAddress(state.canonicalPool)}</a></strong></div>
        )}
      </div>
      <div className="progress big">
        <div className="progress-fill" style={{ width: `${Math.min(100, Number((state.quoteReserve * 10_000n) / (state.migrationQuoteThreshold || 1n)) / 100)}%` }} />
      </div>

      {state.status === 1 && detail.bindingOk ? (
        <TradePanel curve={curve} state={state} detail={detail} account={account} onConnect={onConnect} onTraded={load} />
      ) : (
        <p className="muted">
          {state.status === 2 && 'The graduation target was reached. Migration is a separate transaction; once migrated, trading continues on the ARL pool.'}
          {state.status === 3 && 'This token has graduated. Its canonical ARL pool is linked above.'}
          {state.status === 0 && 'This curve is not initialized yet.'}
        </p>
      )}
      <button className="ghost" onClick={() => void load()} disabled={refreshing}>
        {refreshing ? 'Refreshing…' : 'Refresh state'}
      </button>
    </main>
  )
}

function TradePanel({
  curve,
  state,
  detail,
  account,
  onConnect,
  onTraded,
}: {
  curve: Address
  state: AmmoraV4LaunchCurveState
  detail: CurveDetail
  account: Address | null
  onConnect: () => Promise<void>
  onTraded: () => Promise<void>
}) {
  const { baseMeta, quoteMeta } = detail
  const [direction, setDirection] = useState<'buy' | 'sell'>('buy')
  const [amount, setAmount] = useState('')
  const [slippagePct, setSlippagePct] = useState('0.5')
  const [quote, setQuote] = useState<TradeQuote | null>(null)
  const [quoteError, setQuoteError] = useState<string | null>(null)
  const [quoting, setQuoting] = useState(false)
  const [step, setStep] = useState<string | null>(null)
  const [lastTx, setLastTx] = useState<{ hash: string; received: string; symbol: string } | null>(null)
  const [balances, setBalances] = useState<{ base: bigint; quote: bigint; native: bigint } | null>(null)

  const baseForQuote = direction === 'sell'
  const inMeta = baseForQuote ? baseMeta : quoteMeta
  const outMeta = baseForQuote ? quoteMeta : baseMeta
  const tokenIn = baseForQuote ? state.baseToken : state.quoteToken

  const amountIn = useMemo(() => {
    try {
      if (!amount || !/^\d+(\.\d+)?$/.test(amount)) return null
      const v = parseUnits(amount, inMeta.decimals)
      return v > 0n ? v : null
    } catch {
      return null
    }
  }, [amount, inMeta.decimals])

  const slippageBps = useMemo(() => {
    const n = Number(slippagePct)
    if (!Number.isFinite(n) || n < 0 || n > 10) return null
    return Math.round(n * 100)
  }, [slippagePct])

  const loadBalances = useCallback(async () => {
    if (!account) return setBalances(null)
    const client = publicClient()
    const [base, quoteBal, native] = await Promise.all([
      client.readContract({ address: state.baseToken, abi: erc20Abi, functionName: 'balanceOf', args: [account] }),
      client.readContract({ address: state.quoteToken, abi: erc20Abi, functionName: 'balanceOf', args: [account] }),
      client.getBalance({ address: account }),
    ])
    setBalances({ base, quote: quoteBal, native })
  }, [account, state.baseToken, state.quoteToken])

  useEffect(() => {
    void loadBalances()
  }, [loadBalances])

  useEffect(() => {
    setQuote(null)
    setQuoteError(null)
    if (!amountIn || slippageBps === null) return
    setQuoting(true)
    const t = setTimeout(() => {
      quoteTrade(curve, amountIn, baseForQuote, slippageBps)
        .then((q) => {
          setQuote(q)
          setQuoteError(null)
        })
        .catch((e) => setQuoteError(e instanceof Error ? e.message : String(e)))
        .finally(() => setQuoting(false))
    }, 600)
    return () => clearTimeout(t)
  }, [curve, amountIn, baseForQuote, slippageBps])

  const needsWrap =
    direction === 'buy' &&
    balances !== null &&
    amountIn !== null &&
    balances.quote < amountIn &&
    state.quoteToken.toLowerCase() === '0x4200000000000000000000000000000000000006'

  async function wrapShortfall(wallet: WalletClient) {
    if (!account || !amountIn || !balances) return
    const shortfall = amountIn - balances.quote
    if (shortfall <= 0n) return
    setStep(`Wrapping ${formatUnits(shortfall, 18)} ETH to ${quoteMeta.symbol}…`)
    const hash = await wallet.writeContract({
      account,
      chain: wallet.chain,
      address: state.quoteToken,
      abi: wethDepositAbi,
      functionName: 'deposit',
      value: shortfall,
    })
    await publicClient().waitForTransactionReceipt({ hash, confirmations: 1 })
    await loadBalances()
  }

  async function execute() {
    if (!account || !quote || !amountIn || slippageBps === null) return
    const fill = quote.fill
    const boundary = fill.kind === 'graduation-boundary'
    if (fill.kind !== 'full' && !boundary) {
      setQuoteError(`This quote is a ${fill.kind} fill and cannot be executed as an ordinary trade.`)
      return
    }
    try {
      const wallet = walletClient()
      await ensureGiwaChain(wallet)
      if (needsWrap) await wrapShortfall(wallet)

      const client = publicClient()
      const allowance = await client.readContract({
        address: tokenIn,
        abi: erc20Abi,
        functionName: 'allowance',
        args: [account, curve],
      })
      if (allowance < amountIn) {
        setStep(`Approving ${inMeta.symbol} for the curve…`)
        const approveHash = await wallet.writeContract({
          account,
          chain: wallet.chain,
          address: tokenIn,
          abi: erc20Abi,
          functionName: 'approve',
          args: [curve, amountIn],
        })
        await client.waitForTransactionReceipt({ hash: approveHash, confirmations: 1 })
      }

      setStep('Confirm the swap in your wallet…')
      const latest = await client.getBlock()
      const deadline = latest.timestamp + 20n * 60n
      const hash = await wallet.writeContract({
        account,
        chain: wallet.chain,
        address: curve,
        abi: ammoraLaunchPoolV4Abi,
        functionName: 'swapExactInput',
        args: [amountIn, quote.minimumAmountOut, baseForQuote, boundary, account, deadline],
      })
      setStep('Waiting for confirmation…')
      const receipt = await client.waitForTransactionReceipt({ hash, confirmations: 1 })
      if (receipt.status !== 'success') throw new Error('Swap transaction reverted.')
      const parsed = parseAmmoraV4SwapReceipt(receipt, curve)
      setLastTx({
        hash,
        received: fmtUnits(parsed.amountOut, outMeta.decimals),
        symbol: outMeta.symbol,
      })
      setStep(null)
      await loadBalances()
      await onTraded()
    } catch (e) {
      setStep(null)
      setQuoteError(e instanceof Error ? e.message : String(e))
    }
  }

  return (
    <section className="panel">
      <h2>Trade</h2>
      <div className="toggle">
        <button className={direction === 'buy' ? 'active' : ''} onClick={() => setDirection('buy')}>Buy {baseMeta.symbol}</button>
        <button className={direction === 'sell' ? 'active' : ''} onClick={() => setDirection('sell')}>Sell {baseMeta.symbol}</button>
      </div>
      <label>
        You pay ({inMeta.symbol})
        <input value={amount} onChange={(e) => setAmount(e.target.value)} placeholder="0.0" inputMode="decimal" />
      </label>
      {account && balances && (
        <p className="muted small">
          Balance: {fmtUnits(baseForQuote ? balances.base : balances.quote, inMeta.decimals)} {inMeta.symbol}
          {' · '}{fmtUnits(balances.native, 18)} ETH
          {needsWrap && amountIn ? ` · ${(balances.quote < amountIn) ? `shortfall will be wrapped from ETH (${fmtUnits(amountIn - balances.quote, 18)} ETH)` : ''}` : ''}
        </p>
      )}
      <label>
        Slippage tolerance (%)
        <input value={slippagePct} onChange={(e) => setSlippagePct(e.target.value)} inputMode="decimal" />
      </label>
      {quoting && <p className="muted">Quoting…</p>}
      {quote && (
        <div className="quote-box">
          <p>You receive ≈ <strong>{fmtUnits(quote.quote.amountOut, outMeta.decimals)} {outMeta.symbol}</strong></p>
          <p className="muted small">
            Minimum received {fmtUnits(quote.minimumAmountOut, outMeta.decimals)} {outMeta.symbol}
            {' · '}Fee {fmtUnits(quote.quote.fee, inMeta.decimals)} {inMeta.symbol}
            {' · '}Quote at block {quote.blockNumber.toString()}
          </p>
          {quote.fill.kind === 'graduation-boundary' && (
            <p className="warn">
              This buy reaches the graduation boundary: only {fmtUnits(quote.fill.consumedAmountIn, inMeta.decimals)} {inMeta.symbol} will be
              consumed; the remaining {fmtUnits(quote.fill.refundableAmountIn, inMeta.decimals)} {inMeta.symbol} stays in your wallet.
              The curve then becomes ReadyToMigrate; migration is a separate transaction.
            </p>
          )}
          {quote.fill.kind !== 'full' && quote.fill.kind !== 'graduation-boundary' && (
            <p className="error">Quote classification: {quote.fill.kind}. Ordinary trades must fill in full — execution is blocked.</p>
          )}
        </div>
      )}
      {quoteError && <p className="error">{quoteError}</p>}
      {step && <p className="muted">{step}</p>}
      {lastTx && (
        <p className="success">
          Swap confirmed: received {lastTx.received} {lastTx.symbol}.{' '}
          <a href={explorerTx(lastTx.hash)} target="_blank" rel="noreferrer">View transaction</a>
        </p>
      )}
      {!account ? (
        <button className="cta" onClick={() => void onConnect()}>Connect wallet to trade</button>
      ) : (
        <button
          className="cta"
          disabled={!quote || quoting || !!step || (quote.fill.kind !== 'full' && quote.fill.kind !== 'graduation-boundary')}
          onClick={() => void execute()}
        >
          {direction === 'buy' ? `Buy ${baseMeta.symbol}` : `Sell ${baseMeta.symbol}`}
        </button>
      )}
    </section>
  )
}
