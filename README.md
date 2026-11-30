# Realtime Fintech Dashboard

A small Angular app with two pages — a **live market dashboard** and a
**data-producer settings** page — fed by a **WebAssembly market-data
producer** that runs inside a **Web Worker**. The Wasm library (written in
Rust) simulates a market: every update is one trade plus a bid/ask
snapshot. The app computes and renders five per-instrument metrics in real
time.

- **Live demo:** <https://testproject366.github.io/New-project-1/>
- **Repository:** <https://github.com/testproject366/New-project-1>

## How it works

    Wasm (Rust) generator
        |  runs in a Web Worker (never on the main thread)
        |  per batch: flat Int32Array, batchSize x 7 ints, transferred
        v
    market.worker.ts  --batch(runId, updates)-->  main thread
        |
        v
    MarketProducerService (root singleton)
        |  tags every event with a monotonically increasing run id;
        |  drops any event whose run id is not the current one
        v
    MetricsAggregator (pure TS, run-id-keyed running totals)
        |  folds EVERY batch synchronously; republishes at most every
        |  100 ms (rendering is throttled, aggregation is not)
        v
    Dashboard table  (Last / Spread / Volume / VWAP / Imbalance)

- **Wasm does the randomness and price generation** (random walk with mean
  reversion, seeded RNG). The UI never calls Wasm on the main thread.
- **Metrics are computed in TypeScript** from the raw updates: prices,
  volume, and VWAP are cumulative since run start; the aggregator keeps
  only running totals — no event history is retained.
- **Flat `Int32Array` transport (7 ints per update)** instead of JSON
  objects: one typed array per batch, sent with a `postMessage` transfer
  list, so no structured-clone of object graphs at 200 updates/s.
- **Stale-run rejection:** every run gets a run id; results of a
  superseded run (e.g. a batch in flight when Apply starts a new run) are
  dropped, so old data can never overwrite the new run.
- **Single producer:** one root-injected service owns the only worker;
  navigating between pages preserves the active run and its
  running/paused state and never spawns extra workers.

### Settings

Three producer settings, all integers, edited on the Settings page.
Editing the form has no effect until **Apply** is pressed:

| Setting           | Meaning                                             | Default |    Range |
| ----------------- | --------------------------------------------------- | ------: | -------: |
| Instrument count  | number of instruments                               |       5 |     1–50 |
| Updates per batch | total updates in each batch, across all instruments |     100 |  1–1,000 |
| Batch interval    | ms between batches                                  |     500 | 50–2,000 |

**Apply starts a new run** with the form's values: it clears the
previous run's values and totals and begins generation even if the
previous run was paused. The form is the primary validation gate; the
service's own range check (which throws `RangeError`) is the safety net.
The app starts with the defaults; settings do not persist across reload.

### Metrics

Computed per instrument since the current run started (cumulative, not
rolling):

| Metric               | Formula                                                          |
| -------------------- | ---------------------------------------------------------------- |
| Last traded price    | price of the latest trade                                        |
| Bid–ask spread       | `askPrice − bidPrice` (latest snapshot)                          |
| Trading volume       | sum of trade quantities (book quantities excluded)               |
| VWAP                 | `sum(price × qty) / sum(qty)` since run start                    |
| Order-book imbalance | `(bidQty − askQty) / (bidQty + askQty)`, −1…+1 (latest snapshot) |

Worked example: an instrument receives 10 units at $100.00 and 30 units
at $102.00, with a current bid of $101.96 / ask of $102.00 and book
quantities 600 / 400 →

- Last traded price: **$102.00**
- Volume: **40**
- VWAP: `(100 × 10 + 102 × 30) / 40 = $101.50`
- Spread: **$0.04**
- Imbalance: `(600 − 400) / (600 + 400) = +0.20`

Before the first update (or on a zero denominator, e.g. an empty order
book) the metric shows "unavailable" and volume shows `0` — never
`NaN`/`Infinity`. Prices are integer cents internally and are formatted
as currency only at render time.

**Pause/Resume:** pausing stops generation; resuming continues with the
current values and totals and does not backfill the paused interval.

## Stack

- Angular 22 (standalone components, signals, zoneless); TypeScript
  (`isolatedModules`, ES2022, the scaffold's strict-family compiler
  options — full `strict: true` intentionally not enabled); no UI
  frameworks or third-party runtime libraries.
- Rust + `wasm-pack` (`--target web`) for the Wasm generator.
- Vitest via `@angular/build:unit-test` (jsdom).
- GitHub Actions → GitHub Pages for automatic deployment.

## Build, run, test

Prerequisites: **Node 22** + npm. The Rust toolchain (`cargo`,
`wasm-pack`, target `wasm32-unknown-unknown`) is **only** needed to
(re)generate the Wasm library; the CI pipeline does this itself, so the
app builds and runs without Rust.

```bash
npm install

# Wasm (only if you have Rust and want to (re)generate it locally —
# CI does this on every push; the compiled .wasm is not committed):
cargo test --manifest-path wasm/Cargo.toml --release
wasm-pack build wasm --target web --release
mkdir -p public/wasm
cp wasm/pkg/market_wasm_bg.wasm wasm/pkg/market_wasm.js wasm/pkg/market_wasm.d.ts public/wasm/

npm start              # dev server -> http://localhost:4200
npm run build          # production build -> dist/NewProject1/browser
```

Note: without a locally generated `public/wasm/`, the app still runs and
shows a meaningful error banner on the dashboard ("Could not load
market_wasm_bg.wasm (HTTP 404)…") — the error path is part of the design.

```bash
npm test -- --watch=false                # all unit tests, one-shot
npm test -- --filter=<nameRegex>         # suites/tests by name
npm test -- --include=<pathOrGlob>       # a single test file
```

## Tests

Unit tests only (no e2e), all with fixed inputs / controllable
dependencies — no real-time waits, no real Wasm in the JS suite:

- **Metrics** (`metrics-aggregator.spec.ts`, `dashboard-metrics.service.spec.ts`,
  `dashboard.spec.ts`): the worked example above with exact values,
  zero-denominator cases (empty book → unavailable, one-sided book → ±1),
  isolation between instruments, cumulative accounting (every trade
  exactly once; book quantities excluded), reset on run change, the
  **Apply-reset clear** (`adopt(runId)` drops a strictly older run's
  aggregates so the table shows `—`/`0` — not the previous run's numbers —
  between Apply and the first new-run batch; race-safe no-op once the new
  run's batch has landed — C1), throttle renders but never drops a trade,
  "unavailable"/`0` before data.
- **Settings** (`settings.spec.ts`): validation ranges (inclusive
  bounds, below/above min/max, non-integer/NaN/empty), prefill behavior,
  no live-edit (edits are inert until Apply), Apply calls `start()`
  exactly once with the exact integers (reset-on-Apply is the new run),
  `RangeError` safety-net handling, status indicator.
- **Pause/resume + stale-run rejection** (`market-producer.service.spec.ts`):
  one worker across multiple runs, pause/resume command flow, batches of
  a superseded run id are dropped, Apply while paused starts a new
  running run, init errors and worker crashes surface as readable
  errors, settings validation at the service boundary.
- **Generator** (`wasm/src/lib.rs` `#[cfg(test)]`, via `cargo test`):
  exact batch sizes (1/7/100/1000 × 7 ints), all invariants on every
  update (positive prices, `bid < ask`, trade price ∈ {bid, ask},
  positive trade quantity, nonnegative book quantities), prices evolve
  (bounded random-walk steps, not independent randoms), deterministic
  for a given seed, per-instrument state retained between calls, symbol
  stability.

## Deployment

Automatic: **every push to `main`** builds and redeploys via GitHub
Actions (`.github/workflows/deploy.yml`): the Wasm tests and build run
first (`cargo test`, `wasm-pack build`), then the Angular tests gate the
deploy, then the production build (with `--base-href /<repo-name>/`) is
verified to contain the Wasm artifact and deployed to GitHub Pages.
There is no manual deployment step.

- Live demo: <https://testproject366.github.io/New-project-1/>
- Repository: <https://github.com/testproject366/New-project-1>

Notes:

- The CI test job is **gating**: if tests fail, the deploy does not run
  (the last good deployment stays live).
- CI passes `--base-href /<repo-name>/` derived from the repository
  name; if the repo is renamed, the next push rebuilds with the new
  asset root (and Pages redirects the old URL). Update the links above
  when that happens.
- The compiled `.wasm` and its JS glue are build artifacts produced in
  CI into `public/wasm/` (gitignored); git tracks the Rust sources
  (`wasm/src/lib.rs`, `wasm/Cargo.toml`, `wasm/Cargo.lock`) so the
  artifact is always reproducible.
