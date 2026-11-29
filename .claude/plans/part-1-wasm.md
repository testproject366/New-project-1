# Part 1 plan — Wasm library (Rust + wasm-pack)

## Context

Part 1 of 5. Deliverable: a Rust crate in `wasm/` that generates simulated
market updates (trade + bid/ask snapshot) and is compiled to Wasm for use in a
Web Worker (Part 2). Metrics stay in TS (Parts 2–4); Wasm only produces raw
updates.

Why this design (fixed decisions from the user, do not re-litigate):

- Language/toolchain: **Rust + wasm-pack**, crate at `wasm/`, built with
  `wasm-pack build wasm --target web`.
- **Compiled `.wasm` is NOT committed.** Git holds only Rust sources:
  `wasm/src/lib.rs`, `wasm/Cargo.toml`, `wasm/Cargo.lock`. No Rust toolchain on
  the dev machine — **all Rust (tests and build) runs in CI** (GitHub Actions).
- Generator tests: **`cargo test`** (host-side, seeded RNG, deterministic, no
  browser, no real-time waits).
- The randomness and price generation MUST run inside Rust/Wasm (task §3:
  a TS wrapper around a trivial Wasm call is not acceptable).

Fixed cross-part contract (other parts plan against this — keep exact):

- One market update = **7 flat i32, little-endian**, in this order:
  `symbolIndex, priceCents, tradeQuantity, bidCents, askCents, bidQuantity,
  askQuantity`.
- A batch = flat `Int32Array` of length `batchSize × 7`, sent worker→main via
  `postMessage` with a transfer list (zero-copy).
- Symbols: separate `string[]`, index `symbolIndex` → symbol (e.g. `ALFA`,
  `BETA`), returned once per run, not per batch.
- **Wasm JS API** (exact `js_name`s Part 2 imports — no handles; the wasm
  holds at most ONE generator, replaced on every `createGenerator`):
  - `createGenerator(seed: u64, instrumentCount: u32) → Result<void, JsValue>`
    — validation failure (`instrumentCount` out of `1..=5000`, per
    `validate_instrument_count`) → `Err` with a readable message. Success
    replaces the current generator (fresh per-instrument state = fresh run)
    and resolves/returns `undefined`; Part 2 ignores the success value and
    only catches the `Err` (try/catch around the call).
  - `getSymbols() → Result<string[], JsValue>` — symbols of the current
    generator; `Err` if `createGenerator` has not succeeded yet.
  - `generateBatch(batchSize: u32) → Result<Int32Array, JsValue>` — exactly
    `batchSize × 7` i32; `Err` if no generator exists or `batchSize` is out
    of `1..=100_000`.
- Invariants the generator MUST guarantee on every update:
  `priceCents > 0`, `bidCents > 0`, `askCents > 0` (integer cents,
  `10200 = $102.00`); `bidCents < askCents`; `tradeQuantity > 0` (integer);
  `bidQuantity >= 0`, `askQuantity >= 0` (integers); trade price equals **that
  update's bid or ask** (simplified model).
- Prices **evolve** from the instrument's previous values (random walk /
  mean-reverting), not fresh independent randoms per update.
- Generator keeps **per-instrument state between `generate` calls**;
  `instrumentCount` is fixed at construction; `generate(batchSize)` returns
  exactly `batchSize` updates total across all instruments (an instrument may
  appear several times in a batch).

Current state (verified):

- `wasm/` does not exist — created from scratch by this part.
- `public/` contains only `favicon.ico`; `angular.json` assets = `public/**`,
  so anything placed in `public/wasm/` lands in `dist/NewProject1/browser/wasm/`.
  Budgets are per-JS-chunk, Wasm static files don't affect them.
- `.github/workflows/deploy.yml` already installs Rust + wasm-pack 0.13.1 and
  runs `wasm-pack build wasm --target web` (steps at lines ~27–39), but: no
  `cargo test`, no artifact copy into app assets, no hard check that the
  `.wasm` reached `dist/NewProject1/browser/`. This plan fixes all three.
- `deploy.yml` `test:` job is non-gating by design; the Wasm artifact is
  produced in the `build-and-deploy` job, so `cargo test` must live there too
  (a broken generator would break the live demo exactly like a broken app).
- Live demo base path: `/<repo-name>/` (GitHub Pages), e.g.
  `https://testproject366.github.io/New-project-1/` → the deployed wasm asset
  must be reachable at `https://…/wasm/market_wasm_bg.wasm`.

## Files

### 1. `wasm/Cargo.toml` (new)

```toml
[package]
name = "market-wasm"
version = "0.1.0"
edition = "2021"

[lib]
crate-type = ["cdylib", "rlib"]

[dependencies]
wasm-bindgen = "0.2"
rand = "0.8"

[profile.release]
opt-level = "s"
```

- **Crate name is `market-wasm`** — this fixes the artifact filenames:
  wasm-pack `--target web` emits `pkg/market_wasm_bg.wasm` +
  `pkg/market_wasm.js` (+ `.d.ts`). Part 2 (Worker) fetches
  `wasm/market_wasm.js` and `wasm/market_wasm_bg.wasm` at a base-relative URL.
- `crate-type = ["cdylib", "rlib"]` is mandatory: `cdylib` for Wasm,
  `rlib` so `cargo test` links the crate as a library on the host target.
- `rand = "0.8"` (not 0.9): the fixed, well-known seeded API
  (`ThreadRng`/`StdRng`, `gen_range` with `a..b` bounds) — keep the exact
  `rand 0.8.x` line in `Cargo.lock` so CI output is reproducible.
- No `wasm-bindgen-test`: tests are plain `#[test]` via `cargo test` on the
  host; the code must therefore be 100% target-independent (no `wasm_bindgen`
  API used inside generator logic, only on export wrappers).
- `opt-level = "s"` (small binary); `lto = true` optional. Batch sizes up to
  1000 × 7 ints are trivially cheap; don't over-engineer.

### 2. `wasm/src/lib.rs` (new) — the only source file

Single file is deliberate (small, reviewable crate). Two layers:

#### 2a. Core generator — plain Rust, no wasm_bindgen (testable on host)

```rust
pub const UPDATE_SIZE: usize = 7; // symbolIndex, priceCents, tradeQuantity,
                                  // bidCents, askCents, bidQuantity, askQuantity

/// Application-level limit on instruments (settings range is 1..=50; the
/// Wasm layer enforces a looser 1..=5000 ceiling — validation is host-testable).
pub const MAX_INSTRUMENTS: u32 = 5000;

/// Host-testable validation for the wasm wrappers (they cannot be unit-tested
/// directly: `#[wasm_bindgen]` does not compile on the host target).
pub fn validate_instrument_count(n: u32) -> Result<(), &'static str> {
    if n < 1 || n > MAX_INSTRUMENTS {
        Err("instrument_count out of range (1..=5000)");
    } else {
        Ok(())
    }
}

pub fn validate_batch_size(n: u32) -> Result<(), &'static str> {
    if n < 1 || n > 100_000 {
        Err("batch_size out of range (1..=100000)");
    } else {
        Ok(())
    }
}

/// Max absolute change of the MID price between two consecutive updates of
/// the same instrument: one walk step `h = max(1, mid / 200)` on each side.
/// (Tests use this, plus the half-spread delta, to bound consecutive
/// bid/ask differences — see test 3.)
pub const fn max_mid_step(mid_cents: i32) -> i32 {
    (mid_cents / 200).max(1)
}

#[derive(Clone, Copy)]
struct InstrumentState {
    mid_cents: i32,        // last mid price
    spread_half_cents: i32, // half-spread (>= 1) so ask = mid + half, bid = mid - half
    vol: i32,              // current trade-quantity scale (random-walks slowly)
    book_bid: i32,         // current best bid size
    book_ask: i32,         // current best ask size
}

pub struct MarketGenerator {
    rng: StdRng,
    instruments: Vec<InstrumentState>,
}
```

Constructor:

```rust
impl MarketGenerator {
    pub fn new(seed: u64, instrument_count: usize) -> Self {
        let mut rng = StdRng::seed_from_u64(seed);
        // instrument_count >= 1; caller (Part 2) validates 1..=50
        let instruments = (0..instrument_count).map(|i| {
            let base = (5000 + i as i32 * 500) * 10;      // $500, $550, ... (cents×10 for headroom)
            let mid = base + rng.gen_range(-base/20..base/20); // deterministic-ish start
            InstrumentState {
                mid_cents: mid.max(1000),                 // never near zero
                spread_half_cents: rng.gen_range(1..11),  // half-spread 1..10 cents
                vol: rng.gen_range(5..=50),
                book_bid: rng.gen_range(100..=1000),
                book_ask: rng.gen_range(100..=1000),
            }
        }).collect();
        Self { rng, instruments }
    }

    pub fn symbols(&self) -> Vec<String> { ... } // "ALFA", "BETA", ... (see 2b)

    /// Returns exactly `batch_size` updates, flat, 7 i32 each (i32::LE order
    /// in memory; caller reads as Int32Array on x86/ARM, both little-endian).
    pub fn generate_into(&mut self, batch_size: usize, out: &mut [i32]) {
        // assert!(out.len() == batch_size * 7);
        for chunk in out.chunks_exact(UPDATE_SIZE) { ... } // or a loop with &mut out[i..i+7]
    }
}
```

Generation algorithm per update (this is where the invariants are enforced —
implement with `dbg_assert`-style `debug_assert!` on each invariant, plus
construction that makes them structurally true):

1. Pick instrument `k`: uniform `0..n` via `rng.gen_range` (each update
   independent → an instrument can repeat within a batch; expected
   `batch_size/n` appearances, that's fine and matches "total across all
   instruments").
2. **Price evolution (random walk with mean reversion + half-spread walk):**
   - `mid_cents` ← `mid_cents + step` where `step = rng.gen_range(-h..=h)`,
     `h = max(1, mid_cents / 200)` (≈ ±0.5% step, so prices drift and stay
     close to the recent level, not independent randoms).
   - Mean-reversion kick (optional, keep): with probability 1/20 pull mid
     0.5% toward the initial base price for that index.
   - Clamp: `mid_cents = mid_cents.max(1000).min(10_000_000)` (positive,
     sane upper bound; keeps i32 safe).
   - `spread_half_cents` random-walks in `[1, 50]`:
     `h + rng.gen_range(-1..=2).clamp(1, 50)` — occasionally widens/narrows.
   - `bid_cents = mid_cents - spread_half`, `ask_cents = mid_cents +
     spread_half`. Since `spread_half >= 1` and `mid >= 1000`, both are
     `> 0` and `bid < ask` **by construction**.
3. **Trade quantity:** random-walk the instrument's `vol` scale:
   `vol = (vol + rng.gen_range(-vol/10..=vol/10)).clamp(1, 5000)`; then
   `trade_qty = rng.gen_range(1..=vol.max(1)).max(1)` → always `>= 1`.
4. **Book quantities:** random-walk each side:
   `book_bid = (book_bid + rng.gen_range(-100..=100)).clamp(0, 50_000)`
   (same for `book_ask`) → always `>= 0`, occasionally hits 0 (exercises the
   app's zero-denominator imbalance path — Part 3 handles that; the Wasm
   side is valid either way).
5. **Trade price from bid or ask** (task requirement, simplified model):
   `price = if rng.gen_bool(0.5) { bid_cents } else { ask_cents }`.
6. Write the 7 i32 into the output slice in the contract order.

Perf note: `generate_into` writes into a caller-provided `Vec<i32>`/`&mut
[i32]` (allocated once per call inside the Wasm export). ~1000 iterations of
integer arithmetic is microseconds; no precomputation needed.

#### 2b. `symbols()` and symbol names

`fn symbol_name(i: usize) -> String` generates deterministic names from a
fixed letter/number table so 50 instruments get distinct, stable symbols:
`"ALFA"`, `"BETA"`, `"GAMMA"`, `"DELTA"`… up to ~20 greek names, then fall
back to `format!("INST{}", i + 1)`. `symbols()` returns
`(0..n).map(symbol_name).collect()`. Names are static (not random) so the
UI table is stable across runs.

#### 2c. wasm-bindgen exports (thin wrappers around 2a)

No `extern "C" { ... }` block — the crate exposes no external JS. The Wasm
module holds **at most one generator** — the Worker owns it for the life of
the run, and each new run calls `createGenerator`, which *replaces* it. No
handles: an opaque handle index would either leak a `Vec` entry per run
(a stale-generation hazard with no benefit here, since there is never more
than one live generator) or require a `freeGenerator` API the app never
needs. Rejected alternatives: (A) `Vec<MarketGenerator>` + handle index —
rejected, unbounded growth, no second live generator ever exists; (B)
`#[wasm_bindgen]` JS class with `new`/methods — more natural OOP but ties a
GC'd JS object to a Rust `RefCell`; not worth it for one worker-owned
instance.

Storage: `thread_local! { static GENERATOR: Cell<Option<MarketGenerator>> }`
or a `std::cell::RefCell<Option<MarketGenerator>>` behind the single-threaded
Wasm export (the Worker is single-threaded; `Cell`/`RefCell` is safe here).
`MarketGenerator` does not implement `Send`, which is fine for a cdylib
targeting one worker; if `cargo test` (host, multi-threaded) ever trips on
that, make the accessor functions `#[wasm_bindgen]`-local and keep the
core tests on `MarketGenerator` directly.

Concrete export surface (exact names Part 2 imports — matches the
cross-part contract in Context):

```rust
#[wasm_bindgen(js_name = "createGenerator")]
pub fn create_generator(seed: u64, instrument_count: u32) -> Result<(), JsValue>;
// validate_instrument_count(instrument_count) => Err(message) on < 1 / > 5000.
// On success: REPLACES the current generator (old one dropped, memory
// reclaimed immediately) and returns Ok(()) — no handle to track.

#[wasm_bindgen(js_name = "getSymbols")]
pub fn get_symbols() -> Result<Vec<String>, JsValue>;
// Err if create_generator has not succeeded yet.

#[wasm_bindgen(js_name = "generateBatch")]
pub fn generate_batch(batch_size: u32) -> Result<Vec<i32>, JsValue>;
// validate_batch_size(batch_size) => Err on < 1 / > 100_000.
// Err if no generator exists yet. On success allocates
// `let mut out = vec![0; batch_size as usize * 7];`, calls
// `generator.generate_into(batch_size, &mut out)`, and returns it —
// wasm-bindgen converts `Vec<i32>` to a JS `Int32Array` (a copy into JS
// memory; the Worker then `postMessage`s it with `array.buffer` in the
// transfer list — Part 2). Length is exactly batch_size * 7.
```

- `js_name` gives stable, readable JS API names independent of Rust naming
  conventions; keep both names in the `.d.ts` (wasm-pack generates it).
- Keep the wrappers **dumb**: all logic in `MarketGenerator` so `cargo test`
  exercises the real behavior without wasm-bindgen.
- End the file with `#[cfg(test)] mod tests` (see `## Tests`) and unit tests
  calling the core `MarketGenerator` directly (not the `#[wasm_bindgen]`
  wrappers).

### 3. `wasm/Cargo.lock` (new — committed)

Generated by any `cargo` invocation (CI, or locally if the machine ever gets
Rust). Must be committed (reproducible CI builds, and the task says git holds
`wasm/src/lib.rs`, `wasm/Cargo.toml`, `Cargo.lock`). Implementation note:
since there is no local Rust, the lockfile first appears in CI — that's fine
as long as `cargo` is run there (it is, by `cargo test`). If the implementer
has Rust available, generate it locally with `cargo generate-lockfile` and
commit it; otherwise the first CI run creates it — in that case **commit the
lockfile that CI produced** (fetch from the workflow run / re-run locally)
so subsequent builds are pinned. Document this in the plan output, not in
code.

### 4. `.gitignore` (modify — append a Rust/Wasm block at the end)

```
# Rust / Wasm (compiled artifacts are built in CI, never committed)
/wasm/target
/wasm/pkg
```

That is the only change. The `.wasm` itself lands under `public/wasm/` —
**`public/` is NOT ignored**: it is a normal project directory, and the
artifact is a build-time copy into it, not committed. To keep the working
tree clean locally, the implementer does not build at all locally; CI
materializes `public/wasm/`. (If someone ever does have Rust locally, the
copy step would create untracked `public/wasm/` files — add
`/public/wasm/` to `.gitignore` in that case. Decision: **add
`/public/wasm/` to `.gitignore` now** as well, so a stray local build can
never be accidentally committed, since the artifact is always produced by CI
into the checkout.)

Final added block:

```
# Rust / Wasm (compiled artifacts are built in CI, never committed)
/wasm/target
/wasm/pkg
/public/wasm/
```

### 5. `.github/workflows/deploy.yml` (modify the `build-and-deploy` job)

Replace the existing "Build Wasm library" step (lines ~27–39) and insert new
steps. The `test:` job stays as-is (non-gating, Angular-side only).

**Intermediate state — Part 5 finalizes the file.** This part's workflow edit
is the state *after Part 1 only*. Part 5 later replaces `deploy.yml` in full
with the final form (a gating `test` job that runs both suites, plus these
rust steps folded in) — Part 5 §B is the single source of truth for the
final workflow. Do not treat this section as the end state.

New sequence inside `build-and-deploy` (after `actions/checkout@v4`):

```yaml
      - name: Setup Rust + wasm-pack
        if: ${{ hashFiles('wasm/Cargo.toml') != '' }}
        run: |
          curl https://sh.rustup.rs -sSf | sh -s -- -y --profile minimal
          source "$HOME/.cargo/env"
          rustup target add wasm32-unknown-unknown
          cargo install wasm-pack --locked --version 0.13.1

      - name: Run Wasm unit tests (cargo test)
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
```

Notes on these steps:

- `--release` on both `cargo test` and `wasm-pack build`: release-mode Wasm
  is what ships (debug builds are several MB and slow); testing release code
  matches what deploys. `cargo test --release` compiles the lib once.
- Copy exactly the three files the `--target web` Worker needs: the `.wasm`,
  the glue `.js` (which the Worker `import()`s or `fetch`+`new Function`s —
  Part 2 decides; with `--target web` the glue expects a `module_or_path`
  argument, which Part 2 supplies as a URL relative to the page), and the
  `.d.ts` (TypeScript types for Part 2 — harmless static file). Do NOT copy
  the whole `pkg/` dir (it contains `package.json`, `README.md` noise).
- The `--target web` glue JS is an ES module importing a relative path to
  the `_bg.wasm` via `import.meta`/`new URL` only in `bundler`/`web` target
  variants — verify during implementation: with `--target web` the glue
  takes `init(module_or_path)` and loads the wasm with
  `new URL(...)`-free explicit fetching, which is exactly what works inside
  a classic/module Worker on GitHub Pages. If the implementer finds the
  glue cannot load the wasm by URL, the fallback is
  `wasm-pack build --target bundler` — but then the copy step must also
  handle the bundler layout (single `market_wasm.js` that does a relative
  `import('./market_wasm_bg.wasm')`, which breaks under a `<script>` fetch;
  `bundler` is generally fine when the Worker loads the glue as a module).
  **Default to `--target web`; only switch to `bundler` if the web-target
  glue proves unusable from the Worker, and keep the three-file copy.**
- Everything is gated on `hashFiles('wasm/Cargo.toml') != ''` so the steps
  are no-ops until `wasm/` lands (they land in the same commit, so the first
  push with this file executes them).
- Rust install moved into its own step so its cache/log is separate; the
  `source "$HOME/.cargo/env"` is needed in each later step because each
  `run:` is a fresh shell.

After `npm run build`, add the **hard artifact check** (before "Upload
artifact"):

```yaml
      - name: Verify Wasm artifact reached dist
        if: ${{ hashFiles('wasm/Cargo.toml') != '' }}
        run: |
          test -s dist/NewProject1/browser/wasm/market_wasm_bg.wasm
          test -s dist/NewProject1/browser/wasm/market_wasm.js
          echo "Wasm artifact present in dist/NewProject1/browser/wasm"
```

This makes a broken copy fail the build before it can deploy a demo whose
Worker 404s on the wasm (meaningful init error would mask it otherwise).

No changes to: `test:` job, `configure-pages`, upload/deploy steps,
`concurrency`, permissions. The `.nojekyll` step already runs and
`dist/NewProject1/browser/wasm/*` is just static content — GitHub Pages
serves `.wasm` with a neutral content-type; a Worker fetching it with
`WebAssembly.instantiateStreaming` strictly requires
`application/wasm` (browsers accept `application/octet-stream`/empty in
practice for `instantiate`, but `instantiateStreaming` can reject wrong
MIME). **Mitigation (decided): Part 2's Worker uses the `--target web` glue
which uses `instantiateStreaming` with a fallback, or fetches the wasm as an
arrayBuffer and calls `WebAssembly.instantiate` directly** — the plan for
Part 2 must use the arrayBuffer path to be MIME-proof on GitHub Pages. This
plan just notes it; the fetch happens in Part 2.

### 6. `wasm/README.md` (optional, small — only if the implementer wants it)

One paragraph: crate purpose, `cargo test`, `wasm-pack build wasm --target
web`, and "the .wasm is NOT committed — CI copies the artifact into
`public/wasm/` before `ng build`". Optional; the top-level README is updated
by §8 below, so keep this minimal (or skip it). Do not let this become scope
creep.

### 7. `CLAUDE.md` (modify — correct the Wasm artifact bullet)

**Why:** CLAUDE.md currently says "Ship the compiled `.wasm` (and its glue
JS) as a static asset … add it under `public/` (or `src/assets/`) so it's
served and fetched by the Worker, not imported by the bundler." That reads as
"commit the artifact under `public/`". This part's decision is the opposite
and is already load-bearing in git history (commits that build wasm in CI)
and in `.gitignore` (`/public/wasm/` is ignored). CLAUDE.md is loaded every
session and OVERRIDES defaults, so it must not contradict the plan or the
next session will implement a committed artifact.

Replace the "Ship the compiled `.wasm`…" bullet with:

```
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
```

Also update the command block comment near the top (currently
`# Wasm lib (once wasm/ exists) — regenerate the .wasm artifact:` /
`wasm-pack build wasm --target web --out-dir wasm/pkg`) to note the artifact
is built in CI, and that a local rebuild (if Rust is ever available) must then
copy `wasm/pkg/{market_wasm_bg.wasm,market_wasm.js,market_wasm.d.ts}` into
`public/wasm/` (gitignored) — see §8 for the matching README wording.

### 8. `README.md` (modify — document the local artifact step)

**Why:** the current Build section stops at
`wasm-pack build wasm --target web` → `npm run build` and never says where the
artifact goes (no "copy into `public/wasm/`", no "CI does this for you"). A
local build following the README is therefore incomplete (pre-existing gap).
This is a one-line fix; keep it tight.

Replace the Build section with:

````markdown
## Build

```bash
npm install
# Production build (the .wasm is built in CI and copied into public/wasm/
# automatically — you do not need a Rust toolchain to build the app):
npm run build          # production build -> dist/NewProject1/browser
```

Regenerating the Wasm library (only if you have Rust + wasm-pack locally;
CI does this on every push, and the `.wasm` is never committed):

```bash
cargo test --manifest-path wasm/Cargo.toml --release
wasm-pack build wasm --target web --release
cp wasm/pkg/market_wasm_bg.wasm wasm/pkg/market_wasm.js \
   wasm/pkg/market_wasm.d.ts public/wasm/   # public/wasm/ is gitignored
```
````

Do not add a long Wasm architecture section here — that is Part 5 (final
README). This change only closes the "where does the artifact go" gap.

## Tests (`#[cfg(test)] mod tests` in `wasm/src/lib.rs`)

All tests use the core `MarketGenerator` (no wasm-bindgen, no browser, no
time). Fixed `seed` everywhere; fixed `instrument_count` and `batch_size`.
They mirror the task's "Generator: requested batch sizes and valid generated
values."

1. **`generate_returns_exact_batch_size`** — for `batch_size` in
   `{1, 7, 100, 1000}`, call `generate_into(batch_size, &mut out)` and assert
   the output length is exactly `batch_size * 7`. Also assert the last 7
   elements form a valid update so we know the whole array was written, not
   just its length.
2. **`updates_satisfy_invariants`** — with `instrument_count = 10`,
   `batch_size = 1000`, iterate all updates and assert per the contract:
   `symbolIndex in 0..n`; `priceCents > 0`, `bidCents > 0`, `askCents > 0`;
   `bidCents < askCents`; `tradeQuantity > 0`; `bidQuantity >= 0`,
   `askQuantity >= 0`; and `priceCents == bidCents || priceCents ==
   askCents` (the "trade price chosen from bid or ask" rule). This is the
   single most valuable test — it encodes the whole cross-part contract.
3. **`prices_evolve_not_independent`** — with `instrument_count = 1`,
   `batch_size = 200`. Assert on the **mid**, not the bid: (a) not all mids
   are identical (the price moves), and (b) for every consecutive pair
   `(mid[i-1], mid[i])`,
   `|mid[i] - mid[i-1]| <= 2 * max_mid_step(mid[i-1])`.
   Because the tests live in the same module (`mod tests` in `lib.rs`), they
   can read `gen.instruments[0].mid_cents` directly — no need to reconstruct
   mid from the emitted bid (which is `mid - half` and would add up to 2
   cents of half-spread walk, muddying the bound). Using `max_mid_step`
   (defined above) keeps the bound exact and independent of a hardcoded
   constant. This proves a bounded-step random walk, not a fresh independent
   uniform random each update. (If we ever bound on the *bid* instead, the
   correct bound is `2 * max_mid_step(mid) + 2` — the extra 2 for the
   half-spread walk `gen_range(-1..=2)`.)
4. **`deterministic_for_same_seed`** — two `MarketGenerator`s with the same
   `seed` and `n`; generate the same `batch_size` several times; assert the
   full `Vec<i32>` outputs are byte-for-byte equal. Also assert a
   **different seed produces a different sequence** (first mismatch within
   a few hundred updates) to prove the seed actually drives the RNG.
5. **`symbols_are_stable_and_count_matches`** — `symbols()` length ==
   `instrument_count`; symbols are unique and deterministic (same seed and
   `n` → same list). Check the first two are `"ALFA"`, `"BETA"` given the
   naming table.
6. **`per_instrument_state_retained_between_calls`** — `instrument_count =
   1`; generate a batch, note the last `bidCents`; generate again and assert
   the first update of the second batch is within the walk bound of the
   previous batch's last value — proving state carried across calls (the
   task's "retains per-instrument state between calls").
7. **`all_instruments_appear_in_a_large_batch`** — `n = 5`, batch 5000,
   assert every `symbolIndex 0..5` appears at least once. With a uniform
   random pick and a fixed seed this is stable; it guards against an
   off-by-one in the symbol-index range that would silently drop an
   instrument. **NOTE (intentional):** 5000 exceeds the *application*
   settings limit (`updatesPerBatch` 1..1000) — this is a deliberate
   core-stress size to exercise the core generator far beyond what the UI
   will ever request; the app limit is a settings constraint (Parts 2/4),
   not a core constraint (the wasm layer accepts `batchSize` up to 100_000).
   Add this rationale as a comment in the test.
8. **`book_quantities_stay_nonnegative`** — explicit assertion over a large
   batch that `bidQuantity`/`askQuantity` never go negative, exercising the
   `clamp(0, …)` path that lets them reach exactly 0 (the app's
   zero-denominator imbalance path is handled in Part 3).
9. **`validation_rejects_out_of_range`** — the wasm wrappers
   (`createGenerator`/`generateBatch`) cannot be unit-tested on the host
   (`#[wasm_bindgen]` does not compile there), so their range checks live in
   the host-callable `validate_instrument_count` / `validate_batch_size`
   helpers (defined in 2a). Assert: `validate_instrument_count` is `Ok` for
   `1` and `5000`, `Err` for `0` and `5001`; `validate_batch_size` is `Ok`
   for `1` and `100_000`, `Err` for `0` and `100_001`. Cheap (two
   comparisons each) and keeps the guard logic covered even though the
   wrappers themselves are not host-testable.

Keep total test runtime trivial: integer arithmetic only, no I/O, no
`Thread::sleep`. `cargo test --release` should finish in a few seconds — it
runs on every push in the deploy job.

## Verification

Local (no Rust, no Wasm) — confirms the app still builds without the
artifact:

1. `npm run build` succeeds (production) — with `wasm/` absent the new
   `deploy.yml` steps are all no-ops via `hashFiles`; with `wasm/` present
   but not built, `ng build` still succeeds because `public/wasm/` simply
   does not exist locally. The app would only 404 the wasm at *runtime* in
   the Worker (Part 2 surfaces a meaningful init error). So: **local
   `npm run build` must pass with or without `public/wasm/` populated.**
2. `npm test -- --watch=false` passes (Angular-side; unaffected by Part 1).
3. `git status` shows only: `wasm/Cargo.toml`, `wasm/src/lib.rs`,
   `wasm/Cargo.lock` (if generated), `.gitignore`, `.github/workflows/
   deploy.yml` — and **no** `wasm/pkg/`, `wasm/target/`, or `public/wasm/`
   (all gitignored). `git check-ignore -v wasm/pkg/market_wasm_bg.wasm
   public/wasm/market_wasm.js` should report both as ignored.

CI (the real gate — there is no local Rust):

1. Push the commit; the `build-and-deploy` job must show, in order:
   `cargo test` green (all tests above pass), `wasm-pack build` green, the
   copy step listing the 3 files in `public/wasm/`, `ng build` green, and
   the "Verify Wasm artifact reached dist" step green (both `.wasm` and
   `.js` present and non-empty in `dist/NewProject1/browser/wasm/`).
2. After deploy, the live demo serves the wasm:
   `curl -I https://testproject366.github.io/New-project-1/wasm/market_wasm_bg.wasm`
   returns `200` (same for `market_wasm.js`). This is the concrete
   "artifact landed in dist and is publicly reachable" check.
3. In this commit's intermediate state the `test:` job still runs the
   Angular suite independently (non-gating). Part 5's final `deploy.yml`
   replaces the file: `test` becomes the gating job running both suites —
   verify the final form there, not here.

End-to-end smoke (executed once Part 2 lands): with the demo deployed, the
Worker loads the wasm and the dashboard starts receiving updates — Part 2's
verification, but the ultimate proof Part 1's artifact is correct and
reachable.

## Risks

1. **`--target web` glue vs. Worker + GitHub Pages MIME.** The `--target web`
   glue is an ES module that loads the wasm via `instantiateStreaming` /
   explicit `fetch`, which requires a `application/wasm` (or acceptable)
   content type. GitHub Pages serves `.wasm` with an appropriate type, so
   this should work — but if it MIME-rejects, Part 2 must fall back to
   `fetch → arrayBuffer → WebAssembly.instantiate` (MIME-proof). Most likely
   real-world break, and it straddles Part 1/2.
2. **First CI run generates `Cargo.lock`** (no local Rust to pre-generate
   it). Mitigation: accept the first-run lockfile, then **commit it** so
   later builds are pinned; or generate it locally with
   `cargo generate-lockfile` if Rust is ever available.
3. **`rand` version churn** — pinning `rand = "0.8"` keeps the deterministic
   `gen_range` semantics and API stable. A future `cargo update` to rand 0.9
   would break the API and could change the RNG stream (invalidating
   determinism expectations). Keep `Cargo.lock` committed; avoid unnecessary
   `cargo update`.
4. **`i32` range** — prices clamped to `[1000, 10_000_000]` and quantities to
   small ranges, so `i32` is safe (the contract is flat `i32`; no `u64`
   price is ever needed). Re-check the clamp only if a future change raises
   the price bound.
5. **Artifact filename coupling** — crate name `market-wasm` →
   `market_wasm_bg.wasm` / `market_wasm.js`. The `deploy.yml` copy step and
   dist-check hardcode these names, and Part 2's Worker fetches them. If the
   crate is renamed, update the copy step, dist-check, and Worker URLs
   together.
6. **`cargo test` blocks the deploy.** In this commit's intermediate state
   `build-and-deploy` is effectively the only gate (no preceding `test` job),
   so `cargo test` inside it blocks deploy when the generator is broken
   (correct: a broken generator breaks the live demo). Part 5's final form
   adds a gating `test` job that *also* runs `cargo test`; keeping it in
   `build-and-deploy` too is Part 5's deliberate decision (self-contained
   deploy job, fail-fast on `wasm/`-only pushes) — not a leftover to clean
   up here.
7. **`hashFiles` gating skips Rust steps until `wasm/` exists.** In the same
   commit the `deploy.yml` edit and `wasm/` land, so the first push executes
   the Rust steps. If the `deploy.yml` change is ever pushed *before*
   `wasm/` exists, the steps silently no-op (fine); the reverse is exactly
   the current state this plan fixes.

## Out of scope (other parts)

- Web Worker, `postMessage`/transfer list, the producer service, run-id /
  stale-run rejection, pause/resume, and worker cleanup — **Part 2**.
- Dashboard metrics, rendering, zero-denominator display — **Part 3**.
- Settings form and validation — **Part 4**.
- README final polish / repo + demo links / architecture section — **Part 5**
  (this part adds the optional `wasm/README.md` and makes the two
  minimal README/CLAUDE.md corrections in §7–§8 so the Wasm-artifact story is
  internally consistent; Part 5 then writes the full README on top).
