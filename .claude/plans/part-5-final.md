# Part 5 plan — Final assembly: full test pass, README, live verification

## Context

Part 5 of 5 (FINAL). This part adds **no new features**. It closes the
project: it defines the final gating form of the CI workflow, the complete
README (a delivery requirement, task §5), the final live-verification
checklist, and the small touch-ups (gitignore, committed-file audit). It
records the final state of the parts already implemented in Parts 1–4 as
the single source of truth, so the repo is ready to be discussed and
modified live (task §5.4).

Upstream state at final (what Parts 1–4 deliver — treat as fixed):

- **Part 1 (Wasm)**: crate `market-wasm` in `wasm/`
  (`wasm/src/lib.rs` core `MarketGenerator` — random walk + mean reversion,
  `bid < ask`, trade price ∈ {bid, ask} — plus wasm-bindgen exports
  `createGenerator(seed, count)`, `getSymbols()`,
  `generateBatch(size) → Int32Array(size×7)` — **no handles**: the wasm
  holds a single generator replaced on each `createGenerator`); 9
  `cargo test` cases (8 seeded + 1 validation-range check);
  `wasm/Cargo.lock` committed; CI (Part 1's workflow
  edits) runs `cargo test --release`, `wasm-pack build --target web
  --release`, copies `market_wasm_bg.wasm` + `market_wasm.js` +
  `market_wasm.d.ts` into `public/wasm/`, and verifies the artifact reached
  `dist/NewProject1/browser/wasm/`. Part 1 also corrects the Wasm-artifact
  wording in `CLAUDE.md` and `README.md` (the `.wasm` is CI-built, never
  committed) — Part 5's README builds on that.
- **Part 2 (Worker + service)**: `src/app/producer/` — `market.worker.ts`
  (module worker; MIME-proof `fetch → arrayBuffer → glue init(ArrayBuffer)`;
  batch timer inside the worker; state machine), `market-producer.service.ts`
  (root singleton; `start/pause/resume/stop/retry/destroy`; signals
  `status/symbols/lastError/latestBatch`, getters `currentRunId/
  currentSettings`; `batches(): Observable<BatchEvent>` with the stale-run
  guard; `PRODUCER_WORKER_FACTORY` seam), `producer-protocol.ts` (types,
  `DEFAULT_PRODUCER_SETTINGS = {5, 100, 500}`, `UPDATE_FIELDS = 7`, and —
  added by Part 4 — `SETTINGS_RANGES`). `start()` clears
  `symbols`/`latestBatch` synchronously (the Apply-reset contract, C1).
  13 Vitest cases with a `FakeWorker`
  (9 lifecycle/stale-run/pause/init/crash/validation/payload + 4 added by
  the Part 2 review: start-race, init watchdog, `retry()` semantics,
  Apply-reset clearing `symbols`/`latestBatch` at `start()`).
- **Part 3 (Metrics + dashboard + shell)**: `src/app/metrics/`
  (`MetricsAggregator`, pure TS, run-id-keyed, resets on run-id change;
  `DashboardMetricsService`, root, per-batch synchronous aggregation + 100 ms
  publish coalescer — every batch is folded, only rendering is throttled),
  `src/app/dashboard/` (table with Symbol / Last / Spread / Volume / VWAP /
  Imbalance; Pause/Resume; error banner + Retry; `—`/`0` before data), app
  shell (`app.html` nav, `app.routes.ts` with `''` → dashboard,
  `'settings'`, `'**'` → redirect, `withHashLocation` in `app.config.ts`,
  auto-start `startWithDefaults()` guarded by `status() === 'idle'` in the
  `App` constructor — fires on any deep link, including `/#/settings`).
  4 spec files.
- **Part 4 (Settings)**: `src/app/settings/` — Reactive Form, 3 integer
  fields (defaults 5 / 100 / 500; ranges 1–50 / 1–1000 / 50–2000; inline
  `notInteger` / `outOfRange` errors; Apply disabled while invalid);
  Apply = one `producer.start(formValue)` (a new run; totals reset
  automatically via the aggregator's run-id change — no separate reset call
  exists); no live-edit; applied-settings summary line
  (`currentSettings`); one route entry; `settings-placeholder/` deleted;
  `app.spec.ts` selector updated to `app-settings`. 12 Vitest cases.

Current working tree (verified at planning time): still the raw scaffold —
`src/app/` holds only `app.ts/app.html/app.config.ts/app.routes.ts/
app.css/app.spec.ts` (scaffold spec asserting `'Hello, test auto deploy'`);
no `wasm/`, no `src/app/{producer,metrics,dashboard,settings}`. Parts 1–4
land in later commits; this plan targets the tree **after** they have.
`public/` contains only `favicon.ico`. The GitHub remote is
`testproject366/New-project-1`; the live demo base path is
`/New-project-1/`.

Fixed cross-part decisions this plan inherits (do not re-litigate):

- Stack: Angular 22, TypeScript (no `strict: true` — see Part 2's I3;
  `isolatedModules` on, ES2022), Vitest via `@angular/build:unit-test`;
  Rust + wasm-pack (`--target web`) in `wasm/`; Web Worker; GitHub Pages
  autodeploy (first-party workflow: `configure-pages` /
  `upload-pages-artifact` / `deploy-pages`).
- **No local Rust.** All Rust work (`cargo test`, `wasm-pack build`) runs in
  CI. Local commands: `npm start` / `npm run build` /
  `npm test -- --watch=false`. Locally `public/wasm/` is absent and the app
  shows a meaningful init-error banner — expected behavior, not a defect.
- Git holds `wasm/src/lib.rs`, `wasm/Cargo.toml`, `wasm/Cargo.lock` only;
  `.gitignore` covers `/wasm/target`, `/wasm/pkg`, `/public/wasm/`.
- UI: native Angular + scoped CSS, **zero npm dependencies** added by any
  part.
- Deploy: `https://testproject366.github.io/New-project-1/` (repo
  `New-project-1`, user `testproject366`); CI passes `--base-href
  /New-project-1/` (derived from `github.event.repository.name`).
- Generator tests: `cargo test` (9 cases from Part 1: 8 seeded + 1
  validation-range check). TS tests: Vitest.

Fixed decision this plan makes:

1. **The CI `test` job becomes GATING** — see the "Final `deploy.yml`"
   section for the decision record and the exact mechanism (a second
   job is the cheapest correct way to gate without duplicating the
   wasm-pack build/copy steps of the deploy job).
2. **README.md is rewritten in full** (the existing scaffold-era file
   documents a non-working "once the wasm/ directory exists" flow and is
   missing architecture, settings, metrics, and test coverage) — complete
   draft in the Files section.
3. **README and all code/comments mention no interview context.** The
   project is presented as a standalone demo; "senior frontend developer
   interview" (and any paraphrase) must appear nowhere — in the README,
   in source comments, in commit messages. Grep gate below.

## Files

Files touched in this part (summary):

| File | Action |
|---|---|
| `README.md` | **rewrite** (full content below — §A) |
| `.github/workflows/deploy.yml` | **replace** with the final form (§B) — the single source of truth for the final workflow state; Part 1's rust step edits are folded into this final form, no separate intermediate state |
| `.gitignore` | verify the Part 1 block is present and correct (§C) — likely zero changes if Part 1 landed as planned |
| (no `src/` changes) | — the full-suite green run + grep gates are the touch-up mechanism; anything found is a one-line fix in the part that owns it, committed as `fix: …` |

### A. `README.md` — full final content (draft)

Replace the whole file. Tone: standalone demo project. Facts to state
exactly (each pinned by a part above — do not invent different numbers):
defaults 5 / 100 / 500; ranges 1–50 / 1–1000 / 50–2000; 7-field update
layout; 100 ms render cap; demo URL; repo URL. The draft below is the
intended final text (implementer may polish wording, not facts).

Build/run section note: the draft's "Build, run, test" section is the
**expansion** of the one-line Build section that Part 1 lands in the
scaffold README (Part 1 replaces the stale "once the wasm/ directory
exists" paragraph with a minimal CI-only note; Part 5 replaces the whole
file with the full version below). The two are consistent: local
`npm install && npm run build` needs no Rust; the optional local
Rust block (`cargo test` + `wasm-pack build` + copy into `public/wasm/`)
is documented as CI-automatic; the error-banner-without-`public/wasm/`
behavior is stated as intended. If Part 1 lands differently, Part 5's
full file wins — it is the final state.

```markdown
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

| Setting | Meaning | Default | Range |
|---|---|---:|---:|
| Instrument count | number of instruments | 5 | 1–50 |
| Updates per batch | total updates in each batch, across all instruments | 100 | 1–1,000 |
| Batch interval | ms between batches | 500 | 50–2,000 |

**Apply starts a new run** with the form's values: it clears the
previous run's values and totals and begins generation even if the
previous run was paused. The form is the primary validation gate; the
service's own range check (which throws `RangeError`) is the safety net.
The app starts with the defaults; settings do not persist across reload.

### Metrics

Computed per instrument since the current run started (cumulative, not
rolling):

| Metric | Formula |
|---|---|
| Last traded price | price of the latest trade |
| Bid–ask spread | `askPrice − bidPrice` (latest snapshot) |
| Trading volume | sum of trade quantities (book quantities excluded) |
| VWAP | `sum(price × qty) / sum(qty)` since run start |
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
```

README rules (enforced by the grep gates in Verification):

- No mention of an interview, hiring, "senior frontend", candidates, or
  the task file — the project stands on its own.
- The "Worked example" numbers and the settings table must match
  `main_task.md` §1/§2 verbatim in value (they will be covered by the
  tests anyway, but the README is the only human-facing copy).
- The architecture diagram is plain text (as above) — no image assets.

### B. `.github/workflows/deploy.yml` — FINAL form (single source of truth)

Replace the whole file with this. It is the union of the current
scaffold workflow and Part 1's rust-step edits, plus Part 5's gating
decision. Comments in the file are part of the deliverable (the workflow
is a reviewed artifact).

```yaml
name: deploy

on:
  push:
    branches: [main]
  # Manual re-deploy trigger (recovery / on-demand).
  workflow_dispatch:

permissions:
  pages: write
  id-token: write
  contents: read

# Queue rather than cancel: with `true`, a rapid bad push would cancel a
# good commit's in-flight deploy and drop it; `false` lets good commits
# always land.
concurrency:
  group: pages
  cancel-in-progress: false

jobs:
  # GATE: runs the test suites. The deploy job only runs if this passes,
  # so a broken app or generator can never reach the live demo; the last
  # good deployment stays live in the meantime.
  test:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4

      # Rust toolchain for cargo test. The test job needs cargo but NOT
      # wasm-pack (it never builds the .wasm) — each GH Actions job
      # installs its own toolchain; the two jobs are independent.
      - name: Setup Rust toolchain (cargo only, no wasm-pack)
        if: ${{ hashFiles('wasm/Cargo.toml') != '' }}
        run: |
          curl https://sh.rustup.rs -sSf | sh -s -- -y --profile minimal
          source "$HOME/.cargo/env"
          rustup target add wasm32-unknown-unknown

      - name: Wasm unit tests (cargo test)
        if: ${{ hashFiles('wasm/Cargo.toml') != '' }}
        run: |
          source "$HOME/.cargo/env"
          cargo test --manifest-path wasm/Cargo.toml --release

      - uses: actions/setup-node@v4
        with:
          node-version: 22
          cache: npm

      - name: Install dependencies
        run: npm ci

      - name: Unit tests (Vitest)
        run: npm test -- --watch=false

  build-and-deploy:
    runs-on: ubuntu-latest
    environment: github-pages
    needs: test
    steps:
      - uses: actions/checkout@v4

      - name: Setup Rust + wasm-pack
        if: ${{ hashFiles('wasm/Cargo.toml') != '' }}
        run: |
          curl https://sh.rustup.rs -sSf | sh -s -- -y --profile minimal
          source "$HOME/.cargo/env"
          rustup target add wasm32-unknown-unknown
          cargo install wasm-pack --locked --version 0.13.1

      - name: Wasm unit tests (cargo test)
        if: ${{ hashFiles('wasm/Cargo.toml') != '' }}
        run: |
          source "$HOME/.cargo/env"
          cargo test --manifest-path wasm/Cargo.toml --release

      - name: Build Wasm library
        if: ${{ hashFiles('wasm/Cargo.toml') != '' }}
        run: |
          source "$HOME/.cargo/env"
          wasm-pack build wasm --target web --release
          ls -la wasm/pkg

      - name: Copy Wasm artifact into app static assets
        if: ${{ hashFiles('wasm/Cargo.toml') != '' }}
        run: |
          rm -rf public/wasm
          mkdir -p public/wasm
          cp wasm/pkg/market_wasm_bg.wasm public/wasm/
          cp wasm/pkg/market_wasm.js public/wasm/
          cp wasm/pkg/market_wasm.d.ts public/wasm/
          ls -la public/wasm

      - uses: actions/setup-node@v4
        with:
          node-version: 22
          cache: npm

      - name: Install dependencies
        run: npm ci

      - name: Build app
        # Production build -> dist/NewProject1/browser.
        # base-href must match the site path /<repo-name>/. Derived from
        # the repo name: if the repo is renamed, Pages redirects the old
        # URL and this tracks it automatically; update the links in
        # README.md.
        run: npm run build -- --base-href /${{ github.event.repository.name }}/

      - name: Verify Wasm artifact reached dist
        if: ${{ hashFiles('wasm/Cargo.toml') != '' }}
        run: |
          test -s dist/NewProject1/browser/wasm/market_wasm_bg.wasm
          test -s dist/NewProject1/browser/wasm/market_wasm.js
          echo "Wasm artifact present in dist/NewProject1/browser/wasm"

      - name: Disable Jekyll on the published site
        run: echo "" > dist/NewProject1/browser/.nojekyll

      - name: Configure Pages
        uses: actions/configure-pages@v5

      - name: Upload artifact
        uses: actions/upload-pages-artifact@v4
        with:
          path: dist/NewProject1/browser

      - name: Deploy to GitHub Pages
        uses: actions/deploy-pages@v4
```

**Gating decision record.** Requirement: "tests must pass before deploy"
(the task's delivery section demands the live demo track the repo;
shipping a broken build would violate it — a failed build job already
blocks the deploy because the deploy step only runs after a successful
`ng build`). The options:

- **Chosen: two jobs, `test` (gating) → `build-and-deploy` (`needs:
  test`).** Rationale: (1) `needs: test` is the only GitHub Actions
  primitive that *skips* a job when its dependency fails — a red `test`
  job means the deploy job never runs, and the last good deploy stays
  live. (2) A separate job is the *non-duplicating* option: gating the
  deploy job with `if: success()` after running the tests in the same
  job would abort mid-job *after* the wasm build/copy already ran —
  wasteful and it conflates "tests failed" with "build failed" in one
  log. (3) Shared steps / composite actions are overkill for one pair of
  steps (`npm ci` + `npm test`); a matrix would run the same suite
  twice. (4) The `test` job runs `cargo test` too, so a broken
  *generator* is also caught before the deploy job even sets up
  wasm-pack — the deploy job keeps its own `cargo test` (Part 1's
  placement) so a push that touches only `wasm/` still fails fast in the
  gate. The slight duplication of the rust setup between jobs is
  deliberate: jobs stay independent, and `cargo test` is seconds.
- Rejected: `if: ${{ success() && needs.test.result == 'success' }}` on
  the deploy job without `needs` — `needs` is required for `needs.test`
  to exist, so this collapses to the chosen design.
- Rejected: keeping `test` non-gating (the scaffold's design) — violates
  "tests must pass before deploy".
- Consequence to document: with gating, a red test suite *freezes* the
  live demo at the last green commit. That is the intended semantics
  (the demo must never show broken code); the `workflow_dispatch`
  trigger is the manual escape hatch, and it re-runs the same gate
  (dispatch runs the workflow normally).

**`concurrency: cancel-in-progress: false`** — unchanged from the
scaffold: queueing (not cancelling) means a good in-flight deploy is not
dropped by a rapid follow-up push.

**`.nojekyll`** — the `Disable Jekyll` step already exists in the
scaffold workflow and is kept verbatim (Part 5 confirms it; no change).
It must run *before* `Upload artifact` (it does — step order above),
because `upload-pages-artifact` ships whatever is in the directory at
upload time.

**`environment: github-pages`** + the three `actions/*-pages` steps —
unchanged (the repo's Pages source is already "GitHub Actions", set up
during the scaffold phase; if a new repository ever needs it: Settings →
Pages → Source = "GitHub Actions").

**What is deliberately NOT in this file:** no caching of the Rust
toolchain (`actions/cache` for `~/.cargo`) — the wasm build is small and
the extra indirection is not worth it; no coverage upload; no release
steps.

### C. `.gitignore` — verify the final block

The file must end with exactly (added by Part 1):

```
# Rust / Wasm (compiled artifacts are built in CI, never committed)
/wasm/target
/wasm/pkg
/public/wasm/
```

Checks (Verification): the block is present; `git check-ignore -v
wasm/pkg/market_wasm_bg.wasm public/wasm/market_wasm.js wasm/target/debug`
reports all three as ignored; `/dist` (scaffold) and `/node_modules`
cover the other generated output; `wasm/Cargo.lock` is **not** ignored
(any pattern matching it → remove it). If Part 1 landed as planned this
is zero-change; it is listed here so the final audit is explicit.

## Tests

This part adds **no new test code**. Its test obligation is the **final
gate**: the complete suite from Parts 1–4 passes, locally and in CI, and
the CI wiring makes that a precondition of every deploy. What "the full
suite" concretely is (the checklist a reviewer can run):

- **Wasm (Rust)** — `cargo test --manifest-path wasm/Cargo.toml --release`
  (9 cases, Part 1: 8 seeded + 1 validation-range check): batch sizes
  1/7/100/1000 → exactly `size × 7` ints; all invariants on every update
  (`priceCents > 0`, `bid < ask`, `priceCents ∈ {bidCents, askCents}`,
  `tradeQuantity > 0`, `bidQuantity/askQuantity >= 0`); prices evolve
  within the random-walk bound (not independent randoms); deterministic
  for a fixed seed; per-instrument state retained across `generate`
  calls; symbols stable and count-correct; validation fns reject
  out-of-range instrument counts (0, 5001) and batch sizes (0, 100_001).
- **Metrics (TS)** — `MetricsAggregator` (Part 3): the task's worked
  example with exact values ($100/$102 → Last $102.00, Volume 40, VWAP
  $101.50, Spread $0.04, Imbalance +0.20); zero denominators (empty book
  → unavailable, one-sided book → ±1, never `NaN`); isolation between
  instruments; cumulative "every trade exactly once"; book quantities
  excluded from volume; reset on run-id change; stale (older-run) batch
  does not corrupt the new run.
- **Render path (TS)** — `DashboardMetricsService` (Part 3): aggregates
  every batch (throttle coalesces renders, not data); reset on run
  change republishes clean rows; destroy clears the interval.
- **Settings (TS)** — Part 4: validation ranges (inclusive bounds;
  out-of-range below/above; non-integer/NaN/empty), prefill from
  `currentSettings` / defaults, Apply dispatches `start()` exactly once
  with the exact integers (reset-on-Apply = new run), no live-edit
  (edits inert until Apply), `RangeError` safety net, status indicator.
- **Pause/resume + stale-run rejection (TS)** — Part 2
  `MarketProducerService` (with the `FakeWorker`, 13 cases): one worker
  across multiple runs (no worker multiplication); pause/resume command
  flow and status transitions; batches tagged with a superseded run id are
  dropped; Apply while paused starts a fresh *running* run; init-error and
  worker-crash surfacing; settings validation at the service boundary
  (`RangeError`); **plus four added by the Part 2 review** — a superseded
  `start`'s `ready` cannot clobber the active run (start-race), the init
  watchdog bounds `initializing` to 10 s and is cancelled on `ready`
  (fake-timer driven), `retry()` re-sends `start` only for init-kinds
  (no-op for `generation-failed` and for non-error status), and `start()`
  clears `symbols`/`latestBatch` synchronously so the previous run's rows
  are gone before the new run's `ready` (the Apply-reset contract, C1).
- **Generator values** — covered by the Wasm suite above; the TS service
  suite additionally pins batch-payload integrity (a real
  `Int32Array` of length `updatesPerBatch × 7` reaches the subscriber).

All TS tests use **fixed inputs or controllable dependencies**
(`FakeWorker`, fake producer signals, scripted `Int32Array` batches,
fake timers for the 100 ms render publish *and* for the service's 10 s
init watchdog) and **never depend on long real-time waits** — satisfying
task §4. The full local run is
`npm test -- --watch=false`; the Wasm suite runs only in CI (no local
Rust).

The gate this part enforces: **local `npm test -- --watch=false` green +
CI `test` job (Vitest + `cargo test`) green → deploy allowed.** Any red
in a part's suite blocks the final sign-off and the push.

## Verification

Run in this order. Steps marked *(CI/live)* cannot be done locally
without Rust — they are the real gate and are observed after the final
push.

**Local (no Rust, `public/wasm/` absent — the normal local state):**

1. `npm run build` succeeds (production). The worker chunk is emitted
   under `dist/NewProject1/browser/` and `public/` assets are copied. The
   build passes even though the wasm asset is absent (it is a runtime
   fetch, not a build input).
2. `npm test -- --watch=false` — **the entire suite green** (Part 2
   `MarketProducerService`, Part 3 metrics/dashboard/app-shell, Part 4
   settings, and the rewritten `app.spec.ts`). This is the final test
   gate; record the pass count. If any suite is red, fix it in the
   owning part before pushing — do not land a red suite.
3. `npm start` → http://localhost:4200: with no `public/wasm/` the
   dashboard shows the **meaningful init-error banner**
   ("Could not load market_wasm_bg.wasm (HTTP 404)…") with status
   `error` and a working **Retry** button — NOT a blank page, NOT NaN.
   This is the intended local behavior and the fastest proof the error
   path works. (If Rust is available, build the wasm into
   `public/wasm/` and the app goes live instead — see README §Build.)
4. Grep gates (each must return the stated result in the final tree):
   - `settings-placeholder` → **0 hits** in `src/` (Part 4 deleted the
     directory and swapped the route).
   - `new Worker(` → **exactly 1 hit** in `src/` (the default factory in
     `market-producer.service.ts`).
   - The `app.spec.ts` `/settings` route test asserts
     `app-settings` (not the placeholder selector) — Part 4's one-line
     update is present.
   - `interview` / `senior frontend` / `candidate` / `hiring` → **0 hits** in
     `README.md`, `src/`, and `.github/workflows/deploy.yml` (the
     no-interview-context rule). Note the *scaffold* `deploy.yml` carries
     such a reference in its `test` job ("…fast redeploy during the
     interview") — the §B final form replaces the whole file with clean
     wording, so this gate confirms the replacement landed. (The
     `.claude/` plans and task file keep the context; they are local
     tooling, not shipped content — see Risk 7.)
5. `git status` clean of generated output: **no** `wasm/pkg/`,
   `wasm/target/`, `public/wasm/`, `dist/` tracked; `wasm/Cargo.lock`
   **is** tracked; the Wasm block in `.gitignore` is present (§C).

**CI / live (the real gate, after the final push):**

1. Push → both jobs run. The **`test` job** (now gating) shows
   `cargo test` green and the Vitest suite green. The
   **`build-and-deploy` job** then runs (proving the gate passed) and
   shows, in order: `cargo test` green, `wasm-pack build` green, the
   copy step listing the 3 files in `public/wasm/`, `ng build` green,
   "Verify Wasm artifact reached dist" green (both `.wasm` and `.js`
   present and non-empty in `dist/NewProject1/browser/wasm/`), the
   `.nojekyll` step, upload + deploy.
   - *Negative gate check (do this deliberately):* temporarily break a
     trivial test (or `wasm` source), push, and confirm the
     `build-and-deploy` job is **skipped** (not run) while `test` is
     red — proving the gate actually gates. Revert and push again.
2. `curl -I` on both deployed artifacts → **200**, and inspect the
   `Content-Type` header (the Part 2 MIME risk):
   `curl -I https://testproject366.github.io/New-project-1/wasm/market_wasm_bg.wasm`
   and `…/wasm/market_wasm.js`. Whatever the type is
   (`application/wasm`, `application/octet-stream`, or empty), the
   arrayBuffer instantiate path must work — step 3 proves it end-to-end.
   A 404 means the artifact didn't reach dist (re-check the
   "Verify Wasm artifact reached dist" step and the copy paths).
3. **Live demo functional checks** (open
   `https://testproject366.github.io/New-project-1/`):
   - 5 instruments (ALFA, BETA, …) tick in the table; metrics populate.
   - **Pause** stops the numbers; **Resume** continues from the frozen
     totals with no jump/backfill in volume/VWAP.
   - DevTools → Application → Workers: **exactly one** worker; navigating
     dashboard ↔ settings keeps it at one and keeps the same running
     totals (no reset on navigation).
   - **Settings → Apply:** change `instrumentCount` (e.g. 5 → 8) and
     Apply → navigate to the dashboard → the table now has **8 rows** and
     the totals are **reset** (volume `0`, price/spread/VWAP `—`) until
     the first batch of the new run arrives; the old run's values never
     reappear (stale-run rejection end-to-end).
   - **Apply while paused:** pause on the dashboard, go to Settings,
     Apply → the new run is **running** (Apply starts generation even
     when the previous run was paused).
   - **Deep links** from any host: `…/#/settings` opens the settings page
     with the run active in the background (one worker), and `…/#/`
     opens the dashboard; a fresh load auto-starts the run with defaults
     on either entry.
4. **Autodeploy-on-push proof (interview scenario):** push a trivial
   change (e.g. a comment or a label), watch the `deploy` workflow go
   green, and confirm the live demo reflects the change **without any
   manual step** (hard-refresh; the hashed asset names change). This is
   the concrete demonstration that "every push redeploys" — the delivery
   requirement the whole pipeline exists to satisfy.

**Recovery / diagnostics (if a live check fails):**

- The dashboard **error banner carries the failing URL** — a
  `…/wasm/market_wasm_bg.wasm` 404 is an asset/copy problem (check the
  copy step + dist-check); a 404 on a `…/assets/worker-*.js` or a worker
  `onerror` is a worker-URL/base-href problem. The banner distinguishes
  the two.
- CI logs: expand the failing job; the `ls -la public/wasm` and
  "Verify Wasm artifact reached dist" steps show exactly what landed.
- A green build but a broken demo at the same commit almost always means
  the Pages deploy lagged (GitHub Pages deploys can trail the build by a
  minute or two) — wait and hard-refresh before re-diagnosing.

## Risks

Risks specific to *assembling* the parts into a shippable final state
(the per-part risks are in their own plans):

1. **Selector/spec drift across parts.** The scaffold `app.spec.ts`
   asserted `'Hello, test auto deploy'`; Part 3 rewrote it and Part 4
   swapped the `/settings` selector to `app-settings`. If either landed
   incompletely, the full-suite run is red at exactly that assertion.
   The local `npm test -- --watch=false` gate (Verification step 2) plus
   the grep gate on the selector (step 4) catch it before push. Fix is a
   one-line edit in the owning spec.
2. **Gating test job changes the deploy semantics.** Previously a red
   test never blocked the demo; now it does (and freezes the last green
   deploy). That is the intended behavior, but during final assembly a
   flaky or newly-failing suite would *hold the demo hostage*.
   Mitigation: run the full suite locally several times before the final
   push; the negative gate check (Verification step 1) confirms gating
   works; `workflow_dispatch` is the manual escape hatch. Do NOT land a
   known-flaky test.
3. **base-href coupling.** The live demo depends on CI's
   `--base-href /<repo-name>/` matching the served path. A repo rename
   breaks asset/worker/wasm URLs until the next push rebuilds (Pages
   redirects the old *page* URL, but the old build's *assets* 404 until
   redeployed). This is documented in the README and the workflow
   comment; it is a known, accepted property of deriving the base-href
   from the repo name, not a bug to fix here.
4. **Wasm artifact filename coupling.** `market_wasm_bg.wasm` /
   `market_wasm.js` are hardcoded in the copy step, the dist-check, the
   worker's fetch URLs (Part 2), and the README. A crate rename would
   silently break the copy (the `test -s dist/...` check would then fail
   — good) but only if all four sites are updated together. The final
   grep gate does not cover this (it is cross-file); the "Verify Wasm
   artifact reached dist" CI step is the guard.
5. **`cargo test` in two jobs.** The `test` job and the `build-and-deploy`
   job both run `cargo test` (the deploy job retains Part 1's placement).
   This doubles ~seconds of wall-clock. Accepted: it keeps the deploy job
   self-contained and makes a `wasm/`-only push fail fast in the gate.
   Not a correctness risk.
6. **README drift from code.** The README states numbers (defaults,
   ranges, demo URL, the "100 ms" render cap, the 7-field layout) that
   must match the code. Since Part 5 adds no new code, the README is
   written *after* Parts 1–4 are final, and its numbers are cross-checked
   against `DEFAULT_PRODUCER_SETTINGS` / `SETTINGS_RANGES` /
   `UPDATE_FIELDS` in `producer-protocol.ts` before the push. A future
   code change must update the README in the same commit.
7. **No-interview-context leakage.** The task, CLAUDE.md, and plan files
   mention the interview context; the *shipped* README, source, and
   comments must not. The grep gate (Verification step 4) enforces it.
   The `.claude/` directory (plans, task) is local tooling and is **not**
   shipped — but confirm it is not committed as project content that a
   reviewer would read (it currently sits at repo root; if it must be
   committed for the workflow, its contents are internal and the
   "no interview" rule applies to README/src only).
8. **Local build without wasm can mask a broken copy path.** Locally,
   `public/wasm/` is absent and the app "works" (shows the error banner),
   so a botched CI copy step is invisible until the live `curl -I` check.
   The "Verify Wasm artifact reached dist" step (in the deploy job, before
   upload) is the backstop: a broken copy fails the build before deploy.

## Out of scope (done in other parts)

- Wasm generator, its Rust tests, the wasm CI steps — **Part 1**.
- Worker, producer service, run-id/stale-run handling, pause/resume —
  **Part 2**.
- Metrics, dashboard, app shell, auto-start, routing — **Part 3**.
- Settings form, validation, Apply — **Part 4**.
- This part only: final `deploy.yml` (gating + folded rust steps), the
  full README, the local/CI/live verification checklist, gitignore
  confirmation, and the grep gates. No `src/` feature code is added.
