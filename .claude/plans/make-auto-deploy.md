# Make auto deploy

## Goal

Fulfill the task item: *"Create a GitHub repository … and a README with build, run, and
test instructions"* + *"Set up automatic deployment … Each push to the repository must
automatically build and redeploy the application, without manual deployment steps."*

Chosen host (confirmed): **GitHub Pages**. The repo already exists
(`testproject366/New-project-1`) and is connected. This plan wires a CI workflow so every
push to `main` builds and deploys the app automatically.

## Current facts (verified)

- Node v22.23.4 locally; `@angular/build:application` is the builder (needs Node
  `^20.19 || ^22.12`).
- `ng build` production output for this builder lands in **`dist/NewProject1/browser`**
  (the app) — confirm on the first build; the deploy path in CI uses this.
- `src/app/app.routes.ts` is empty; the two routed pages (dashboard, settings) arrive
  with the app implementation. Deployment correctness depends on the routing strategy,
  so this plan bakes in a routing choice that is safe on a static host.
- The Wasm lib (`wasm/`) does not exist yet. The workflow must therefore build it
  **only if present** today, and keep working unchanged when it lands later.
- `.claude/settings.json` denies mutating git commands to the assistant — pushing is done
  by the user. The plan lists git steps for the user to run (or approve).

## Key decisions

1. **Routing: use `withHashLocation` (hash location strategy).**
   GitHub Pages is static — there is no server to rewrite `/settings` → `index.html`, so
   path-based deep links 404 on refresh. Hash routing (`/#/settings`) works on any static
   host, and because the `#/settings` fragment is never sent to the server, the browser
   only ever requests the site root — deep links + refresh always resolve.
   - **Companion: emit a `.nojekyll` file into the published build.** GitHub Pages runs
     Jekyll over the deployed files; a built SPA's asset tree can otherwise be
     post-processed/dropped. Writing an empty `.nojekyll` disables Jekyll. This is an
     asset-integrity step, *not* a routing fix (routing is handled by hash strategy).
   - Alternative (not chosen): keep path strategy and add a 404-fallback page; more moving
     parts on a free static host.

2. **`--base-href` set only in CI, derived from the repo name.**
   The project site is `https://testproject366.github.io/New-project-1/`, so assets must
   be rooted at `/New-project-1/`. CI passes `--base-href /${{ github.event.repository.name }}/`
   so the asset root always matches the repo's site path. Local dev keeps the default `/`
   base-href. **Owner of the coupling:** if the repo is renamed, GitHub Pages redirects the
   old site URL to the new one and `base-href` tracks the new name automatically, so the
   app keeps working; the only manual step is updating the *links in the README* and the
   URL in this plan. (Documented rather than hardcoded, to avoid a stale value on rename.)

3. **Wasm step is conditional** on the presence of the source, detected with
   `if: ${{ hashFiles('wasm/Cargo.toml') != '' }}`. (Note: there is **no**
   `directory-exists(...)` expression in GitHub Actions — the conditional must use
   `hashFiles`.) This keeps the workflow valid before the Wasm lib exists and needs no
   edit when it lands. Target is **`--target web`** (see decision 3a), not `bundler`, to
   match CLAUDE.md's model of the Worker fetching the `.wasm` as a static asset.

   3a. **`--target web` (aligned with CLAUDE.md).** CLAUDE.md specifies the Worker loads
   the `.wasm` (and its JS glue) by *fetching static assets* from the served site, not via
   bundler imports. `--target web` produces exactly that shape (glue + a
   `instantiateStreaming` path from a static URL). If the later Wasm/Worker integration
   instead needs a bundler-friendly module, the plan will switch to `--target bundler`
   **and** update CLAUDE.md to match — the two must not diverge.
   - **Mandatory check when the step is finalized:** after copying the generated package
     into the build, assert the artifact actually exists in `dist/NewProject1/browser/`
     (e.g. `test -f <…>.wasm`) so a broken/missing copy **fails the build** instead of
     shipping an app whose Worker can't find its `.wasm`.

4. **Deployment uses GitHub's first-party Pages workflow** (no third-party action, no
   manual "Settings → Pages" step):
   - `actions/configure-pages@v5` — correctly **enables** GitHub Pages on the first run
     (a `gh api PUT /pages` call would 404 on a repo where Pages is not yet enabled, so
     we do not use it), and on later runs just confirms the setting.
   - `actions/upload-pages-artifact@v4` — uploads the built app to the deploy artifact.
   - `actions/deploy-pages@v4` — publishes the artifact. This also satisfies the task's
     "without manual deployment steps".
   - Requires repo-level `permissions: pages: write` and `id-token: write`, plus the
     Pages source set to "GitHub Actions" (done once, idempotently, by
     `actions/configure-pages`). No `gh-pages` branch is created or managed.

5. **Trigger is `push` to `main` only.** The task says "each push to the repository must
   automatically build and redeploy". Deploying from every branch would let a broken
   feature branch overwrite the live demo built from `main`, which is unsafe. So the
   live demo is (re)deployed on every push to `main` — the branch that holds the current
   app — and this is documented in the README. (Deploying from arbitrary branches is a
   separate task if ever wanted.)

6. **Development history is preserved** (task: "Keeping the development commit history is
   encouraged, rather than uploading only the final version"). We commit incrementally
   (already done: scaffold, `.gitignore`/`.vscode`, this deploy work as separate commits)
   and push regularly, rather than squashing to one final commit.

7. **A `test` CI job runs unit tests on every push (parallel, non-gating).** A separate
   `test` job runs `npm test` alongside the deploy. It is deliberately **non-gating**
   (deploy does not wait on it) because the task's priority is fast live updates during
   the interview — a red test must not hold back the demo — but a failing test is still
   visible in CI. This job only exercises the *test runner* (`ng test`); the actual test
   suite remains a separate work item.

## Implementation

### 1. `.github/workflows/deploy.yml` (new)

Two jobs — `build-and-deploy` (the live demo) and `test` (non-gating) — triggered on every
push to `main`:

```yaml
name: deploy

on:
  push:
    branches: [main]

permissions:
  pages: write
  id-token: write
  contents: read

concurrency:
  group: pages
  cancel-in-progress: true   # a newer push supersedes an in-flight deploy

jobs:
  build-and-deploy:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4

      # --- Wasm lib (only when its source exists) ---
      - name: Build Wasm library
        if: ${{ hashFiles('wasm/Cargo.toml') != '' }}
        run: |
          curl https://sh.rustup.rs -sSf | sh -s -- -y
          source "$HOME/.cargo/env"
          rustup target add wasm32-unknown-unknown
          cargo install wasm-pack --locked
          wasm-pack build wasm --target web
          # (copy the generated package into the app's static-asset dir, then assert
          #  the .wasm exists in dist/ once the Wasm/Worker integration lands)

      # --- Node + app ---
      - uses: actions/setup-node@v4
        with:
          node-version: 22
          cache: npm
      - run: npm ci
      - name: Build app
        run: npm run build -- --base-href /${{ github.event.repository.name }}/
        # production build → dist/NewProject1/browser
      - name: Disable Jekyll on the published site
        run: echo "" > dist/NewProject1/browser/.nojekyll

      # --- Publish to GitHub Pages (first-party flow) ---
      - uses: actions/configure-pages@v5
      - uses: actions/upload-pages-artifact@v4
        with:
          path: dist/NewProject1/browser
      - uses: actions/deploy-pages@v4

  test:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: 22
          cache: npm
      - run: npm ci
      - run: npm test -- --watch=false
```

Notes:
- `cache: npm` uses the committed `package-lock.json` for fast, reproducible installs.
- `concurrency: { group: pages, cancel-in-progress: true }` — the documented Pages
  pattern, so overlapping pushes don't race on the live site.
- The Wasm step installs the Rust toolchain only when the source is present (no-op until
  `wasm/` exists). Once present, cache it (e.g. `Swatinem/rust-cache` /
  `dtolnay/rust-toolchain`) to avoid the ~1–2 min install every run. The exact copy
  target + the artifact-existence check are finalized with the Wasm/Worker work.
- The `test` job is independent of `build-and-deploy` (neither is `needs:` the other), so
  it reports test results without gating the deploy.

### 2. `src/app/app.config.ts` (edit, when routes exist)

Provide the hash location strategy so static-host deep links resolve:

```ts
import { provideRouter, withHashLocation } from '@angular/router';
...
provideRouter(routes, withHashLocation()),
```

This is the one app-code change the deployment depends on. It is listed here (not yet
applied) because `app.routes.ts` is still empty; apply it together with/after the two
pages so routing is present when the provider takes effect.

### 3. `README.md` (edit)

Replace the Angular CLI boilerplate with a project-specific README covering:
- **What it is** (one line): realtime fintech dashboard (Angular + Wasm generator in a
  Web Worker).
- **Prereqs**: Node 22, npm; Rust + `wasm-pack` (only to (re)generate the Wasm lib).
- **Build**: `npm install`, `wasm-pack build wasm --target web` (once `wasm/`
  exists), `npm run build`.
- **Run**: `npm start` → http://localhost:4200.
- **Test**: `npm test`; run a subset with `npm test -- --filter=<regex>` (by test name)
  or `npm test -- --include=<glob>` (by file).
- **Deploy**: automatic on every push to `main` →
  `https://testproject366.github.io/New-project-1/`. Deploys run from `main`. If the repo
  is renamed, update these links (the asset root in CI tracks the repo name
  automatically).

### 4. `angular.json` (edit, only if needed)

If the production build fails the size budgets once real components/styles land, raise
or split the `initial`/`anyComponentStyle` budgets. No change needed yet.

## What is NOT in this plan

- The actual dashboard/settings pages, the Wasm generator, the Worker, and the unit-test
  suite — those are separate work items (the CI `test` job only runs the existing runner).
  This plan only guarantees the **build → auto-deploy** pipeline, the README, the routing
  tweak, and the `.nojekyll` asset-integrity step that keep the deploy working.

## Execution posture (doubt-driven-development)

- **`app.config.ts` hash-routing change is deferred** until real routes exist. The
  current scaffold has a single root component and no navigation, so path vs hash
  routing is moot and the deploy pipeline is safe to set up now. Re-apply the
  `withHashLocation` tweak together with the two pages (already flagged in
  "Implementation §2").
- The **`deploy.yml` is a production-deploy artifact** (it publishes to GitHub Pages on
  every push — irreversible blast radius). Per the doubt-driven posture, before it stands
  I run **one fresh-context adversarial review** on the concrete YAML (passing ARTIFACT +
  CONTRACT, not my conclusion) and **offer a cross-model second opinion** (mandatory in an
  interactive session; you decide). The README rewrite is checked in the same pass.
- The plan itself already went through an external-model (cross-model) review, so that
  artifact is not re-doubted here — only the newly-concretized `deploy.yml`/`README`.
- Git commit + push are done by **you** (assistant git is read-only per
  `.claude/settings.json`), so the live deploy happens only on your push.

## Verification

1. **Local build sanity**: `npm run build` (dev, `/` base-href) compiles and emits
   `dist/NewProject1/browser`.
2. **CI pipeline**: push a change to `main` (user runs `git push`). On GitHub, both jobs
   run green: `build-and-deploy` (Wasm step skipped while `wasm/` is absent, `npm ci`,
   production build, `.nojekyll`, `configure-pages` → `upload-pages-artifact` →
   `deploy-pages`) and `test` (`npm test`).
3. **Live site**: open `https://testproject366.github.io/New-project-1/` — app loads.
4. **Routing/deep link**: with hash routing, reload the page and open `/#/settings` (once
   the page exists) — no 404.
5. **Idempotency / "each push redeploys"**: a second push to `main` redeploys cleanly (no
   "already deployed" errors), proving the automatic build+redeploy requirement.

## Git steps (for the user — assistant git is read-only by `.claude/settings.json`)

- Commit the new/changed files: `.github/workflows/deploy.yml`, `README.md`, and
  `src/app/app.config.ts` when routing is wired.
- `git push` to `main` to trigger the first auto-deploy.
