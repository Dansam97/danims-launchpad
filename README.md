# Danims Launchpad

A token launchpad built with the **Ammora SDK** for the Ammora Builder Mission.
Launch tokens on Ammora Launch Curves (ALC), discover every token issued through
the V4 factory, and trade them on their bonding curves until graduation — all on
**GIWA Sepolia testnet**.

**Live site:** https://dansam97.github.io/danims-launchpad/

## What it does

- **Discover** — the home page lists tokens launched through the Ammora V4 factory,
  with name/symbol, curve status, spot price, and graduation progress
  (quote reserve vs. migration threshold).
- **Trade** — each token page reads live curve state through the SDK, quotes
  exact-input buys/sells, classifies the fill (full / graduation-boundary /
  partial / terminal-dust), handles ERC-20 approvals and WETH wrapping, and sends
  `swapExactInput` through the visitor's connected wallet. Ordinary trades are
  only executed on full fills; a graduation-boundary buy is flagged explicitly
  before signing.
- **Launch** — the create page launches a new token through an existing Registry
  Config that passes the Ammora graduation-readiness invariants (see below),
  with an optional initial buy executed as a follow-up approve + swap.
- **Safety gates everywhere** — the V4 core contracts are verified against the
  deployment at a finalized snapshot block before state is trusted; every curve
  is bound-checked against the reviewed factory and fee policy before trading is
  enabled; the selected Config is re-validated at a fresh block in the live
  Create path before any launch transaction is built.

No private keys exist anywhere in this project. All reads use a public client;
all sends are signed and broadcast by the visitor's own injected browser wallet
via a viem `WalletClient`. Execution amounts stay raw `bigint` values taken from
SDK quote fields end to end — no floating-point math ever touches an amount.

## Ammora SDK surfaces used

From `@ammora-protocol/sdk@0.3.9` (math via `@ammora-protocol/math@0.3.0`):

- **Deployment**: `giwaSepoliaAutoRouteDeployment` / `giwaSepoliaAutoRoute`
  (auto-route generation, selected explicitly — legacy registries/configs are
  never mixed in), `resolveAmmoraFinalizedHead` for snapshot reads.
- **Verification**: `verifyAmmoraV4CoreAtBlock`, `checkContractVerification`.
- **ALC reads**: `AmmoraV4LaunchCurveClient` (`getStateAtBlock`,
  `quoteExactInputAtBlock`), `getAmmoraV4ConfigAtBlock`,
  `getAmmoraV4NextConfigId`, factory `tokenForCurve` binding check,
  `LaunchCreated` event-log discovery.
- **ALC writes (via the visitor's wallet)**: `buildCreateAmmoraV4Launch`,
  `parseAmmoraV4LaunchCreatedReceipt`, pool `swapExactInput`,
  `classifyAmmoraV4ExactInputFill`, `parseAmmoraV4SwapReceipt`.
- **Readiness math**: `maxBaseOutput`, `concentratedAmountsForLiquidity`
  (re-exported from `@ammora-protocol/math`).

## Chain

| | |
| --- | --- |
| Network | GIWA Sepolia |
| Chain ID | 91342 |
| Public RPC | https://sepolia-rpc.giwa.io/ |
| Explorer | https://sepolia-explorer.giwa.io |
| Factory (V4 auto-route) | `0x35353a2Dab7426EcCAe6f5FB267702a542ab68fA` |
| Config Registry | `0x6d043014972b87406C4757a5f2d655A24e0b0aF9` |
| Quote asset | WETH `0x4200000000000000000000000000000000000006` |

Testnet only. This app never references chain 9134 (a fake "GIWA mainnet").

## Token discovery

There is no indexer: the app scans the factory's `LaunchCreated` events
backwards from the current head in 8,000-block chunks (bounded at 240,000
blocks / ~48–60 launches), caches the result in `localStorage`, and on later
visits only scans the delta since the cached head. Each launch is enriched with
ERC-20 metadata and its curve state at a finalized snapshot block.

## Config path (creation)

Launches are created through a **qualified existing Config** (no new Config is
registered). A full enumeration of all 168 registered Configs was run with the
readiness invariants from the Ammora graduation-safety policy
(`totalSupply >= worstCaseCurveBaseSold + grossMigrationBaseRequired +
lockedBaseTotal`, quote reserve after fees covering the derived gross migration
quote, with the registry `migrationBaseThreshold` reconciled against the
*derived* concentrated destination amount — never assumed zero). 146 Configs
qualified; 22 did not (under-supplied concentrated configs, disabled configs,
and Compounding-mode configs, which this checker intentionally does not
verify). Full evidence: [`docs/graduation-policy-coverage.json`](docs/graduation-policy-coverage.json),
reproducible with `node scripts/smoke.mjs`.

**Default Config: #67** — enabled, Concentrated mode, 0.05 WETH graduation
threshold, zero pool-creation fee, 9 token decimals. It passes every invariant
with exact equality (registry threshold `62500000001232215` == derived
destination base; totalSupply `562500000001232215` == worst-case sale +
migration base + locked base), and its derived migration price matches the
on-chain `migrationSqrtPrice` of its live launch (curve
`0xf373681b71a8d422d23F48B3472135577247dEC0`). The create page also lists other
recent qualified Configs and can check any Config ID live; the selection is
re-validated at a fresh finalized block before every launch.

**Quarantine:** Config 6 / template hash
`0x6048908774397e0691bb0e19f72dabb790eb0d892d6081d3622b39e7f738e667` on this
Registry is hard-blocked in the live Create path (it is disabled and
under-supplied: supply 1.0e18 < required 1.333…e18), per the Ammora
graduation-readiness notice.

### Note on deployment attestation

`attestAmmoraDeployment()` against the SDK catalog source fails for this
deployment slot with `MISSING_RUNTIME_HASH` (the catalog entry ships no
production runtime hashes). Deployment verification therefore follows the
launchpad guide's auto-route stack: `verifyAmmoraV4CoreAtBlock` at a finalized
head (PASS) plus explorer source verification of the factory
(`ALCSegmentedFactoryV4`), registry (`ALCSegmentedConfigRegistryV4`), token
implementation (`ALCToken`), and curve implementation
(`ALCSegmentedPoolV4`) — all verified. The smoke script performs both checks.

## Local development

```bash
npm install
npm run dev      # local dev server
npm run build    # production build (base /danims-launchpad/)
node scripts/smoke.mjs   # read-only smoke + full Config readiness scan (~10 min, paced RPC)
```

Routing is hash-based (`#/`, `#/token/<curve>`, `#/create`) so the static
GitHub Pages build works without rewrites.

## Deployment

The live site is served by GitHub Pages from the `gh-pages` branch, which
contains the production build (`npm run build` output plus a `.nojekyll`
file). To redeploy: run `npm run build` and push the contents of `dist/` to
`gh-pages`. A GitHub Actions workflow doing the same build was prepared but
could not be pushed: the `gh` OAuth token available in the build environment
lacks the `workflow` scope, and GitHub rejects workflow files without it.
After `gh auth refresh -s workflow`, a standard "build Vite app → deploy
Pages artifact" workflow on pushes to `main` can replace the branch deploy.

## License

MIT
