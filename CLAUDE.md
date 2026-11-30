# CLAUDE.md

Project-specific instructions for Claude Code. This file is loaded at the start of
every session, so keep it accurate and high-signal. The full task lives in
`.claude/tasks/main_task.md` — refer to it when detail is needed.

## What this is

A small **Angular** app with two pages:
1. **Live market dashboard** — a table with one row per fictional instrument.
2. **Data-producer settings** — a validated form that starts a new run.

A **Wasm library** generates simulated financial data and runs inside a **Web
Worker**. The Angular UI consumes the stream and renders metrics.

## Commands

```bash
npm start          # = ng serve — dev server at http://localhost:4200
npm run build      # = ng build — production build to dist/
npm test           # = ng test — unit tests (Vitest; --watch is ON by default in a TTY)
npm test -- --filter=<nameRegex>   # run tests whose suite/test NAME matches a regex
npm test -- --include=<pathOrGlob> # run a single test FILE (or a glob of files)
npm test -- --watch=false          # one-shot run (disable watch)
ng generate component <name>       # scaffold a component

# Wasm lib — the .wasm is built in CI (no local Rust toolchain needed).
# If Rust is ever available locally, a rebuild is:
wasm-pack build wasm --target web --release
# ...then copy the 3 artifact files (gitignored) into the app assets:
#   cp wasm/pkg/market_wasm_bg.wasm wasm/pkg/market_wasm.js wasm/pkg/market_wasm.d.ts public/wasm/
```

`filter`, `watch`, `coverage`, `include`, `listTests`, … are declared builder
options of `@angular/build:unit-test` (Vitest is the default runner), so the
Angular CLI accepts them directly on `ng test`; the `--` in `npm test -- …`
only gets the flags past `npm`. `--filter` matches a regex against test
suite/test **names**; use `--include` to target files by path/glob.

## Stack

- Angular 22, TypeScript (strict-family flags like `noImplicitReturns` /
  `noImplicitOverride` — not the blanket `strict` flag, see `tsconfig.json`,
  `isolatedModules`, target ES2022)
- Testing: **Vitest** (via `@angular/build:unit-test`)
- Formatting: **Prettier** — 100-col width, single quotes; HTML uses the `angular` parser
- Package manager: npm
- **Wasm**: language/toolchain is **Rust + `wasm-pack`** (decided). The generator
  is written in Rust and compiled to a `.wasm` module.
  - Build the Wasm lib with `wasm-pack build wasm --target web` (see `wasm/`).
    `crate-type = ["cdylib", "rlib"]`; the package emits `market_wasm_bg.wasm`
    + `market_wasm.js` + `.d.ts`.
  - **The compiled `.wasm` is NOT committed — CI builds it.** Git holds only the
    Rust sources (`wasm/src/lib.rs`, `wasm/Cargo.toml`, `wasm/Cargo.lock`).
    `.gitignore` excludes `/wasm/target`, `/wasm/pkg`, `/public/wasm/`.
    `.github/workflows/deploy.yml` runs `cargo test` → `wasm-pack build` →
    copies the 3 files into `public/wasm/` before `ng build`, then hard-checks
    they reached `dist/.../browser/wasm/`. There is no local Rust toolchain on
    the dev machine; all Rust runs in CI.
  - The Worker fetches the artifact at runtime (`public/wasm/` is served as a
    static asset, not imported by the bundler). See `angular.json` `assets`.
  - Keep Wasm source under a top-level `wasm/` dir with its own `Cargo.toml`;
    record how to (re)generate the artifact in the README (top-level, §8).
  - The randomness and price-generation logic lives **inside this Rust code**
    (see the "not a trivial Wasm call" rule below).
  - Prereq toolchain (CI only): Rust (cargo) + `wasm-pack` +
    the `wasm32-unknown-unknown` target. Use the `rand` crate inside the Wasm
    module for the seeded RNG.

## Architecture & hard constraints

- **Two routed pages** (dashboard, settings). Both consume the same producer run.
- **Wasm producer + Web Worker**: the Wasm module generates *market updates*
  (one simulated trade + a bid/ask snapshot), not pre-computed dashboard metrics.
  - The **randomness and price-generation logic must actually run in Wasm.**
    A TypeScript generator behind a trivial Wasm call is not acceptable.
  - The generator **retains per-instrument state between calls** and returns
    batches of a requested size.
  - It runs in a **Web Worker**; the UI never calls Wasm on the main thread.
  - Each update carries: `instrument` (symbol), `priceCents`, `tradeQuantity`,
    `bidCents`, `askCents`, `bidQuantity`, `askQuantity`. The task's JSON is only
    illustrative — a different transport format (e.g. binary) is fine.
  - **Prices evolve** from an instrument's previous values, not random on each
    update.
  - Every update must be valid: prices **positive**, **bid below ask**, trade
    quantities **positive**, book quantities **nonnegative**.
  - Each trade's price is chosen from that update's **bid or ask** (simplified
    model). No realistic exchange model or order-matching algorithm is required.
- **Prices are integer cents** (e.g. `10200` = $102.00). Round to a display
  currency only at render time.
- **Metric calculation happens in the app (TS)**, fed by Wasm updates. Compute:
  | Metric | Definition |
  |---|---|
  | Last traded price | price of the latest generated trade |
  | Bid–ask spread | `askPrice − bidPrice` |
  | Trading volume | sum of trade quantities since run start (cumulative) |
  | VWAP | `sum(price × qty) / sum(qty)` since run start |
  | Order-book imbalance | `(bidQty − askQty) / (bidQty + askQty)` → range −1…+1 |
- **Cumulative, not rolling windows.** Count every trade exactly once. Bid/ask
  book quantities do *not* count toward trading volume.
- **Zero denominators / no data yet** → show an "unavailable" value and zero
  volume; never `NaN`/`Infinity`.
- **Pause/Resume**: pausing stops generation; resuming keeps current values and
  totals and does **not** backfill data for the paused interval.
- **Apply (settings)** starts a *new run*: clears previous values/totals and
  begins generation even if the prior run was paused.
- **Single producer instance.** Navigating between pages must preserve the
  active run and its running/paused state and must **not** spawn extra workers.
- **Stale-run rejection**: results from a previous (superseded) run must never
  overwrite the current run's state. Tag results by run id/sequence.
- **Do not retain full event history** — keep only running aggregates. The UI
  may refresh less often than data is produced, but every generated trade must
  still contribute to volume and VWAP.
- **Show meaningful initialization errors**; clean up producer resources
  (terminate the worker, stop timers) when it is replaced or no longer needed.
  Keep the UI usable as the update rate grows (batched/throttled rendering).

## Settings form

Validated, all values **integers**, with an **Apply** button (no live-edit):

| Setting | Default | Range |
|---|---:|---:|
| Instrument count | 5 | 1–50 |
| Updates per batch | 100 | 1–1000 |
| Batch interval (ms) | 500 | 50–2000 |

"Updates per batch" is the total across **all** instruments (an instrument may
appear more than once in a batch). Settings do **not** need to persist across
reload. App starts with defaults.

## Unit tests — required

Meaningful unit tests (no e2e) covering:
- **Metrics**: the worked example from the task, zero-denominator cases, and
  isolation between instruments.
- **Settings**: validation ranges + the reset-on-Apply behavior.
- **Pause/resume** and rejection of results from a previous run.
- **Generator**: requested batch sizes and valid generated values.

Tests must use **fixed inputs or controllable dependencies** and must **not**
depend on long real-time waits. Generator tests may run the compiled Wasm module
or the source-language test framework.

## Deployment (part of delivery)

- Push to a **GitHub** repo (app, Wasm source, tests, README with build/run/test).
- **Automatic deployment on every push** (e.g. Cloudflare Pages, Vercel, or
  GitHub Pages) — no manual deploy step, since the live demo must update during
  the interview.
- Keep development commit history rather than a single final commit.
- **Provide links to the repo and the live demo** to the interviewers (both must
  be accessible).
