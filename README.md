# NewProject1

Realtime fintech dashboard: an Angular app with a live market dashboard and
data-producer settings. A WebAssembly library (Rust) generates simulated
market updates inside a Web Worker; the Angular UI consumes the stream and
renders per-instrument metrics.

## Prerequisites

- **Node 22** and npm.
- **Rust** toolchain + **wasm-pack** + the `wasm32-unknown-unknown` target —
  only needed to (re)generate the Wasm library from `wasm/`.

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

## Run

```bash
npm start              # dev server -> http://localhost:4200
```

## Test

```bash
npm test                               # all unit tests (Vitest)
npm test -- --filter=<regex>           # subset by test suite/test name
npm test -- --include=<glob>           # subset by file path/glob
npm test -- --watch=false              # one-shot run (no watch mode)
```

## Deploy

Automatic: every push to `main` runs a GitHub Actions workflow that builds the
app and redeploys it to GitHub Pages — no manual deployment steps.

Live demo: <https://testproject366.github.io/New-project-1/>

Notes:

- Deploys run from the `main` branch (a broken feature branch would otherwise
  overwrite the live demo).
- The CI build passes `--base-href /<repo-name>/` derived from the repository
  name. If the repository is renamed, a fresh push rebuilds with the new asset
  root and GitHub Pages redirects the old site URL to the new one. (The old
  build would 404 its assets until that re-deploy.) Update the links in this
  README accordingly.
- The CI `test` job runs the unit tests on every push in parallel with the
  deploy and is non-gating by design: a failing test is visible in CI but does
  not block the live demo from updating.
