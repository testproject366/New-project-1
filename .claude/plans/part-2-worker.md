# Part 2 plan — Web Worker + `MarketProducerService`

## Context

Part 2 of 5. Deliverable: a module worker that loads and runs the Wasm
generator (Part 1) **inside the worker**, plus a root-injected
`MarketProducerService` that owns the worker's lifecycle, commands
start/pause/resume/stop, and delivers tagged batches to the UI. The UI never
calls Wasm on the main thread (hard requirement, task §3).

Upstream contract (from `part-1-wasm.md` — treat as fixed):

- Artifacts served as static assets (Part 1 copies them into `public/wasm/`,
  CI guarantees they reach `dist/.../browser/wasm/` and are publicly
  reachable):
  - `public/wasm/market_wasm.js` — `--target web` glue, ES module, exports
    `createGenerator`, `getSymbols`, `generateBatch` and default `init`.
  - `public/wasm/market_wasm_bg.wasm` — the compiled module.
  - `public/wasm/market_wasm.d.ts` — TS types (not imported; informational).
- Wasm JS API (exact names from glue — **no handles**; the wasm holds at most
  one generator, replaced on every `createGenerator`; per-run state reset is
  achieved by the new generator, the wasm *module* is shared/reused):
  - `createGenerator(seed: u64, instrumentCount: u32) -> Result<void, JsValue>`
    — replaces the current generator (fresh per-instrument state = fresh run);
    `Err` if `instrumentCount` out of range.
  - `getSymbols() -> Result<string[], JsValue>` — symbols of the current
    generator; `Err` if not yet created.
  - `generateBatch(batchSize: number) -> Result<Int32Array, JsValue>`
    — length exactly `batchSize * 7`; `Err` if no generator or size out of range.
- One market update = 7 flat i32, little-endian, order:
  `symbolIndex, priceCents, tradeQuantity, bidCents, askCents, bidQuantity,
  askQuantity`.
- Batch = `Int32Array` of length `batchSize * 7`, worker→main via
  `postMessage` with transfer list `[buffer]` (zero-copy).
- Symbols: `string[]`, returned **once per run** at start (not per batch).
- GitHub Pages may serve `.wasm` with a MIME that breaks
  `instantiateStreaming` → the worker **must** load the wasm via
  `fetch → arrayBuffer → WebAssembly.instantiate` (MIME-proof). Fixed decision
  for this part.

Fixed cross-part decisions (do not re-litigate):

- Transport is flat arrays (above). No JSON batches.
- **Batch timer lives INSIDE the worker.** Main thread only sends commands.
  This makes pause a clean stop of generation (no in-flight main-thread
  *generation* timers to cancel, no backfill on resume). The *one*
  main-thread timer is the init watchdog (§I2) — a liveness backstop that
  never touches generation, so it does not change this decision.
- **Run id / stale-run rejection**: the service assigns a run id on every
  `start(settings)`; every batch event carries it; results tagged with an
  older run id must never overwrite current state (enforced in Part 3; this
  part guarantees the tag is present and monotonically increasing).
- **One producer instance**: root injector + lazy creation → navigation never
  spawns extra workers.
- Cleanup: terminate the worker, clear timers when the producer is replaced
  or destroyed.
- **Meaningful initialization errors** (task §3): missing `.wasm`, corrupt
  file, instantiate failure → surfaced to the UI as a readable error state
  (not silence, not NaN). A *hung* init (fetch never resolves, instantiate
  stalls, worker wedged) is covered by the init watchdog (§I2), which turns
  a stuck `initializing` into a readable `error` within 10 s — so "meaningful
  errors" holds even when no error event ever arrives.
- **Auto-start**: the app starts a run with defaults
  (`instrumentCount: 5, updatesPerBatch: 100, batchIntervalMs: 500`) on load.
  This part's service exposes `startWithDefaults()`; Part 3/4 decide the
  exact trigger point (app init or dashboard init) — see "Integration with
  Parts 3/4".
- Metrics are computed in TS (Part 3). This part only generates (in Wasm),
  delivers batches, manages lifecycle, and stamps run ids.

Current state (verified):

- `src/app/` is scaffold-only: `app.ts` (root component with `RouterOutlet`),
  `app.config.ts` (has `provideRouter(routes)`,
  `provideBrowserGlobalErrorListeners()`), `app.routes.ts`
  (`export const routes: Routes = []`), `app.spec.ts` (placeholder, asserts a
  template string that Parts 3/4 replace). **No services, no worker.**
- `angular.json` assets = `{ glob: '**/*', input: 'public' }` → anything in
  `public/` is copied to the dist root. Test builder is
  `@angular/build:unit-test` with no options; verified in
  `node_modules/@angular/build/src/builders/unit-test/` that when no browser
  is specified, Vitest runs in a **DOM environment** (jsdom installed, so
  `jsdom` is used). `tsconfig.spec.json` includes `vitest/globals` types.
- RxJS 7.8 present; Angular 22, TypeScript **without `strict: true`** —
  `tsconfig.json` enables only the individual flags
  `noImplicitOverride` / `noPropertyAccessFromIndexSignature` /
  `noImplicitReturns` / `noFallthroughCasesInSwitch` plus `isolatedModules`
  (target ES2022, `module: 'preserve'`). The `strictInjectionParameters` /
  `strictInputAccessModifiers` entries live under `angularCompilerOptions`
  (Angular's ng-strict) and are **not** TS `strict`. Enabling full
  `strict: true` is a separate hygiene decision, deliberately **not** in this
  part (see Part 5 / a follow-up). This part's new code is written
  `strict`-clean regardless, so that later decision is low-friction.
- `public/wasm/` does not exist locally (built only in CI) — the app MUST
  build and run-test without it.
- Live demo base path: `/<repo-name>/` (GitHub Pages), repo name
  `New-project-1`.

## Files

### 1. `src/app/producer/producer-protocol.ts` (new) — types & protocol

Single source of truth for the message protocol and constants shared by the
worker and the service. Everything here is `import type`-safe and has no
runtime dependency except the constants.

```ts
/** One market update is 7 i32 (see Part 1 contract). */
export const UPDATE_FIELDS = 7 as const;

export interface ProducerSettings {
  instrumentCount: number;  // 1..50
  updatesPerBatch: number;  // 1..1000 (total across all instruments)
  batchIntervalMs: number;  // 50..2000
}

export const DEFAULT_PRODUCER_SETTINGS: ProducerSettings = {
  instrumentCount: 5,
  updatesPerBatch: 100,
  batchIntervalMs: 500,
};

export type ProducerStatus =
  | 'idle'        // no run yet
  | 'initializing'// worker created / wasm loading, start requested
  | 'running'
  | 'paused'
  | 'error';      // init or fatal worker error; lastError is set

export type ProducerError =
  | { kind: 'worker-creation-failed'; message: string }
  | { kind: 'wasm-fetch-failed'; message: string }
  | { kind: 'wasm-instantiate-failed'; message: string }
  | { kind: 'generator-creation-failed'; message: string }
  | { kind: 'generation-failed'; message: string } // fatal batch error, run stopped
  | { kind: 'worker-crashed'; message: string };
```

Message protocol (exact shapes). All messages are plain objects except the
batch payload, which is an `Int32Array` sent with a transfer list.

Main → worker (commands, `type` discriminator; the worker ignores any
command that does not fit its current state instead of crashing — see state
machine below):

```ts
export type ProducerCommand =
  | { type: 'start'; runId: number; settings: ProducerSettings; seed: number; wasmBase: string }
  | { type: 'pause' }
  | { type: 'resume' }
  | { type: 'stop' };
```

Notes:

- `start` is always a **new run**: the worker calls `createGenerator` which
  **replaces** the wasm's single generator (fresh per-instrument state, so
  totals reset matches "Apply starts a new run" — no handle to drop; the old
  generator's wasm memory is reclaimed inside the wasm), re-reads nothing,
  and restarts the batch timer with the new settings. `seed` is supplied by
  the service (see seeding below) so the same seed is reproducible in
  demos/tests of the wasm layer, but run id is what makes stale-run rejection
  deterministic.
- `pause`/`resume`/`stop` carry no payload. `pause` clears the worker's
  `setInterval`/timer and stops posting; the generator state (Rust side) is
  untouched, so resume continues prices/book from where they were — exactly
  "resume preserves current values … no backfill". `stop` clears the timer
  and flags `generatorCreated = false` (the worker becomes idle; the next
  `start` calls `createGenerator` again, replacing the wasm generator). The
  wasm generator itself is not freed on `stop` (it stays in the wasm module
  memory until the next `createGenerator` replaces it) — that is fine: at
  most one generator object lives in wasm linear memory at any time.

Worker → main (events):

```ts
export type ProducerEvent =
  | { type: 'ready'; symbols: string[]; runId: number }
  | { type: 'batch'; runId: number; updates: Int32Array; updatesPerBatch: number }
  | { type: 'paused'; runId: number }
  | { type: 'resumed'; runId: number }
  | { type: 'stopped' }
  | { type: 'error'; error: ProducerError; runId: number | null };
```

The service's public batch type (consumed by Parts 3/4) — also lives in
this file:

```ts
export interface BatchEvent {
  runId: number;
  updates: Int32Array;   // length = updatesPerBatch * UPDATE_FIELDS
  updatesPerBatch: number;
}
```

Notes:

- `ready` is emitted once per run, right after `createGenerator` succeeds and
  `getSymbols()` returns, and **before** the first batch timer tick. UI uses
  `symbols` to build the table rows; `symbols.length` equals
  `settings.instrumentCount` for that run. Because `start` is async
  (wasm may be loading), `ready` is the only moment the UI knows the run is
  actually live — status transitions to `running` on `ready`, not on the
  `start()` call.
- `batch.updates` is the exact `Int32Array` returned by `generateBatch`
  (length `updatesPerBatch * 7`), transferred (detached in the worker,
  valid in main). `updatesPerBatch` is repeated in the event so a consumer
  can validate `updates.length === updatesPerBatch * 7` defensively (Part 1
  guarantees it; cheap check).
- `error` is emitted for init failures (before a run is live, `runId` is the
  run id that was requested) and for fatal worker-side failures (e.g. the
  timer callback throws — should not happen, but the worker wraps
  `generateBatch` in try/catch and reports rather than silently dying).
- **No other events.** The worker must not send heartbeats; main knows state
  from the command it sent + these events.

The worker file imports **type-only** from this protocol file (types are
erased at compile time, so the worker bundle gets zero runtime code from
it — and crucially never pulls in `@angular/core`). The worker-factory seam
(injectable `PRODUCER_WORKER_FACTORY` + `new Worker(...)`) lives in the
service file, **not** here — see §4.

### 2. `src/app/producer/market.worker.ts` (new) — the Web Worker

A module worker. Responsibilities: (a) load wasm once (fetch +
`WebAssembly.instantiate`, MIME-proof), (b) track whether the wasm's single
generator exists (`generatorCreated`) + the current run id + settings,
(c) own the batch timer, (d) post events. It never talks to the UI except
via `postMessage`.

Structure (single file; ~150 lines):

```ts
/// <reference lib="webworker" />
declare const self: DedicatedWorkerGlobalScope;

import type {
  ProducerCommand,
  ProducerEvent,
  ProducerSettings,
} from './producer-protocol';
```

The protocol import is **types only** (`import type` — erased at compile
time), so the worker bundle gets zero runtime code from the protocol file
and never pulls in `@angular/core`. The `new Worker(...)` construction
lives on the main thread in the service (§4) — the worker file itself
contains no `Worker` construction.

**Wasm URL strategy (base-href safe) — decided.** Inside a dedicated
worker, `self.location` is the **worker script's own URL**, not the page's
(e.g. `https://host/<repo>/assets/worker-CHUNK.js` with hashed name); the
worker has no `document`, so `document.baseURI` is unavailable, and
deriving the site base from the worker URL is fragile (hashed names,
`assets/` nesting varies by build configuration). Therefore:

1. In the **service** (main thread) compute
   `const wasmBase = new URL('wasm/', location.baseHref).href;` —
   `location.baseHref` is the resolved `<base href>`, which includes the
   `--base-href /<repo>/` from CI, so this yields
   `https://testproject366.github.io/New-project-1/wasm/` in production
   and `https://localhost:4200/wasm/` in dev. **Pass `wasmBase` inside
   the `start` command** (page context delivered with each run start;
   already in the protocol type above — `start` carries it because the
   worker cannot derive the document base).
2. In the worker, on `start`:
   ```ts
   const glueUrl = new URL('market_wasm.js', cmd.wasmBase).href;
   const wasmUrl = new URL('market_wasm_bg.wasm', cmd.wasmBase).href;
   ```

This is the ONLY place a page-relative URL enters the worker; the worker
never touches `self.location` for asset paths.

**Wasm loading — MIME-proof, load-once.** The `--target web` glue exports
a default `init(module_or_path)` that internally prefers
`instantiateStreaming`, which is the MIME-sensitive path GitHub Pages can
break. We bypass it by **fetching the `.wasm` bytes ourselves and passing
the `ArrayBuffer` to the glue's `init`** — wasm-bindgen's `--target web`
glue `init` accepts a `Response`, an `ArrayBuffer`, or a URL string, and
an `ArrayBuffer` forces plain `WebAssembly.instantiate(bytes)` (no MIME
check). This keeps us on the typed glue (JS wrappers, `Result` handling,
correct `Int32Array` conversion) while being MIME-proof.

Sketch (implement in the worker):

```ts
// NOTE: the glue is NOT imported by the bundler — it is a runtime dynamic
// import of a same-origin URL string, which Vite/the application builder
// must not touch (hence `@vite-ignore`; see Risks #5). Typed as `any` in
// this sketch; the exact glue surface is confirmed at implementation time
// (checkpoint below). `new URL(file, wasmBase)` normalizes the join, so it
// is correct with or without a trailing slash on `wasmBase`.
type WasmGlue = { default: (input: ArrayBuffer) => Promise<unknown> } & Record<string, unknown>;
let gluePromise: Promise<WasmGlue> | null = null;

// Local error type so the `start` handler can classify fetch failures
// (kind 'wasm-fetch-failed') separately from instantiate failures
// (kind 'wasm-instantiate-failed').
class WasmFetchError extends Error {}

async function loadGlue(wasmBase: string): Promise<WasmGlue> {
  if (gluePromise) return gluePromise;
  gluePromise = (async () => {
    const glueRes = await fetch(new URL('market_wasm.js', wasmBase).href);
    if (!glueRes.ok) {
      throw new WasmFetchError(
        `Could not load market_wasm.js (HTTP ${glueRes.status}) from ${glueRes.url}`,
      );
    }
    const glueModule = (await import(/* @vite-ignore */ glueRes.url)) as WasmGlue;
    const wasmRes = await fetch(new URL('market_wasm_bg.wasm', wasmBase).href);
    if (!wasmRes.ok) {
      throw new WasmFetchError(
        `Could not load market_wasm_bg.wasm (HTTP ${wasmRes.status}) from ${wasmRes.url}`,
      );
    }
    const bytes = await wasmRes.arrayBuffer();
    await glueModule.default(bytes); // ArrayBuffer → plain WebAssembly.instantiate
    return glueModule;
  })().catch((err) => {
    gluePromise = null; // failed load: allow the next start to retry
    throw err;
  });
  return gluePromise;
}
```

Verification checkpoint (implementation time): the generated glue is not
in the repo until CI produces it; on the first build **read
`public/wasm/market_wasm.js`** and confirm (a) `init` accepts an
`ArrayBuffer` and (b) `createGenerator`/`getSymbols`/`generateBatch` are
named exports with the signatures from the Part 1 contract. If the glue
shape differs (e.g. `init` requires a `Response`), pass the `Response`
object instead — `Response` from our own `fetch` carries the bytes we
control; but the **`ArrayBuffer` path is the primary decision** (it is the
only one immune to MIME on `instantiateStreaming`). A raw-exports fallback
(`WebAssembly.instantiate` on bytes + manual import objects) is rejected:
it duplicates what the glue does and drifts from Part 1's API.

Load-once semantics: `gluePromise` caches the instantiated module for the
worker's lifetime; a failed load resets the cache so the next `start`
retries. Subsequent `start`s reuse the cached module — the wasm module is
instantiated once, but `createGenerator` is called **per run** (it replaces
the wasm's single generator), so per-run state reset is per-run while the
wasm module is shared. Errors map to `error` events:

- `fetch` of glue or wasm fails (404, network) → `{ kind: 'wasm-fetch-failed', message: 'Could not load market_wasm from <url> (status NNN). ...' }`
- `instantiate`/glue init throws → `{ kind: 'wasm-instantiate-failed', message: '...corrupt or incompatible Wasm module: <err.message>' }`
- `createGenerator` returns/throws Err → `{ kind: 'generator-creation-failed', message }`

The worker posts `{ type: 'error', error, runId }` and **stays alive in an
idle state** (it does not exit) so the service can retry with a new `start`
(e.g. user re-applies settings, or a "retry" button Part 3 may add).

**State machine (worker side).** Fields: `generatorCreated: boolean` (whether
the wasm's single generator exists — it is a module-level slot inside the wasm
and is **replaced** on every `createGenerator`, so no handle is tracked here),
`currentRunId: number | null`, `settings: ProducerSettings | null`,
`timerId: number | null`, `phase: 'idle' | 'running' | 'paused'`, and
`startSeq: number` (see the `start`-race guard below).

- `start` — **the handler is `async` (it awaits wasm load, `createGenerator`),
  so two `start`s can interleave.** Concrete race: `start(run1)` is awaiting
  the wasm `fetch`, the service sends `start(run2)` (double-click Apply, or
  Apply while init is still in flight — both legitimate); both handlers run
  to completion on the worker's event loop, and *both* reach `setInterval` →
  **two live timers**, the generator left by the *loser*, and a `ready(run1)`
  that the service's run-id guard correctly drops — but the loser's timer
  keeps ticking with the wrong generator and the UI stalls in
  running/initializing with no data. The service run-id guard does **not**
  fix this (it lives inside the worker). Guard:
  ```ts
  const seq = ++startSeq; // synchronous, at the very top of the handler
  ```
  then **after every `await`** re-check `if (seq !== startSeq) return;` — i.e.
  a `start` only proceeds to *replace the generator / post ready / start the
  timer* if no newer `start` has since arrived. A superseded handler exits
  before touching `createGenerator`/the timer, so the loser neither replaces
  the generator nor starts a second timer; only the latest `start` owns the
  generator and the single timer. (A superseded handler that is *still
  awaiting the wasm fetch* is harmless: the fetch is cached/shared via
  `gluePromise`, and the post-`await` check aborts it before it does
  anything.) Also clear any pre-existing `timerId` at the top (synchronous) so
  a `start` arriving while the old run's timer is live can't leave two timers
  even in the non-racy case.
- `tick()`: try `const batch = generateBatch(settings.updatesPerBatch)`;
  `self.postMessage({ type: 'batch', runId, updates: batch, updatesPerBatch }, [batch.buffer])`.
  On exception: clear the timer, set `phase = 'idle'`, and post
  `{ type: 'error', error: { kind: 'generation-failed', message: '...' }, runId }`
  — generation errors are fatal-run events (the run stops; a new `start`
  is the recovery path). Init-only kinds (`wasm-fetch-failed`, etc.) are
  used exclusively before a run is live; `generation-failed` is the only
  mid-run error kind.
- `pause`: if `phase !== 'running'` ignore; clear timer; `phase = 'paused'`;
  post `paused`.
- `resume`: if `phase !== 'paused'` ignore; `phase = 'running'`; restart
  timer at the same interval; post `resumed`. (No batch is generated for
  the paused interval — the timer simply starts fresh.)
- `stop`: clear timer; `generatorCreated = false; currentRunId = null;
  phase = 'idle'`; post `stopped`.
- Unknown/`null` state handling: every handler no-ops safely (e.g. `pause`
  while idle does nothing) — this is what makes main-side state and
  worker-side state convergent without extra ack traffic beyond the events
  above.

The worker also installs `self.addEventListener('error')` to post
`{ type: 'error', error: { kind: 'worker-crashed', message: 'Worker script error: ' + e.message }, runId: currentRunId }`
as a last-resort signal. **Duplicate handling (intended):** on an actual
crash the service's worker `onerror` *and* this worker-posted `error` can
both map to `{ kind: 'worker-crashed' }` — two events, one crash. That is
deliberate belt-and-braces and is **benign**: the service's error handling is
idempotent in status (`status.set('error')` twice is a no-op) and only the
second write clobbers `lastError` with an equivalent message, so state ends
correct. No dedup is needed; note it in the worker comment so a reviewer
doesn't mistake it for a double-report bug.

Worker is ~150 lines; no RxJS, no Angular imports (workers must stay
Angular-free so the test fake is trivial).

### 3. `src/app/producer/market-producer.service.ts` (new) — the service

Root-injected singleton that owns the worker. File layout: imports, then
the factory seam (see §4), then the class.

```ts
import { Injectable, inject, signal, type OnDestroy } from '@angular/core';
import { Subject } from 'rxjs';
import { filter } from 'rxjs/operators';
import {
  DEFAULT_PRODUCER_SETTINGS,
  UPDATE_FIELDS,
  type BatchEvent,
  type ProducerError,
  type ProducerEvent,
  type ProducerSettings,
  type ProducerStatus,
} from './producer-protocol';

@Injectable({ providedIn: 'root' })
export class MarketProducerService implements OnDestroy {
  /** Monotonic run id, starts at 1. Exposed for UI/tests to assert on. */
  get currentRunId(): number | null;

  /** Latest known settings of the active run (null before first start). */
  get currentSettings(): ProducerSettings | null;

  /** Symbols of the active run (null until 'ready'). Length = instrumentCount. */
  readonly symbols: ReadonlySignal<string[] | null>;

  /** 'idle' | 'initializing' | 'running' | 'paused' | 'error' */
  readonly status: ReadonlySignal<ProducerStatus>;

  /** Human-readable error, null unless status === 'error'. Never NaN/empty. */
  readonly lastError: ReadonlySignal<ProducerError | null>;

  /**
   * Latest batch for the CURRENT run, or null. Consumers (Part 3) fold each
   * batch into running aggregates. Because the service updates this signal
   * synchronously per batch and Angular signals are synchronous, every
   * batch is delivered exactly once in order — no history buffer needed
   * (task: do not retain full event history).
   */
  readonly latestBatch: ReadonlySignal<BatchEvent | null>;

  /**
   * Push subscription of batches for the CURRENT run only. Emits for every
   * generated batch (100 updates each, at the configured rate); the
   * Observable completes when the service is destroyed. The runId guard is
   * inside this method, so a consumer never sees stale-run batches.
   */
  batches(): Observable<BatchEvent>;

  /**
   * Start a NEW run (Apply semantics): new run id, clears lastError AND
   * symbols/latestBatch (synchronously — the UI drops the previous
   * run's rows immediately, without waiting for the new run's `ready`),
   * transitions 'initializing' → 'running' on worker 'ready'. Starts
   * generation even if a previous run was paused (the worker's `start`
   * command does not consult prior phase).
   */
  start(settings: ProducerSettings): number; // returns the new run id

  startWithDefaults(): number; // start(DEFAULT_PRODUCER_SETTINGS)

  pause(): void;   // no-op unless status === 'running'
  resume(): void;  // no-op unless status === 'paused'
  stop(): void;    // stops the run; status → 'idle'; worker kept alive
  /**
   * Retry — ONLY for init failures. Re-sends the last `start` (same run id is
   * NOT reused — a fresh run id is minted, exactly as a normal `start`) when:
   *   status === 'error'  AND  lastError.kind ∈ init-kinds.
   * init-kinds = the kinds that occur before a run is live:
   * 'worker-creation-failed' | 'wasm-fetch-failed' | 'wasm-instantiate-failed'
   * | 'generator-creation-failed'.
   *
   * Explicitly NOT retryable (retry() is a no-op, no command sent):
   *   - 'generation-failed' (mid-run/fatal) — the run was already live and
   *     stopped; the recovery path is a NEW `start()` from the Settings page,
   *     not `retry()`. (The task: "generation-failed is the only mid-run error
   *     kind"; it is therefore not an init-kind.)
   *   - 'worker-crashed' — the worker may be dead; `retry()` cannot assume it
   *     is still alive to accept a re-send, so the user's path is a fresh
   *     `start()` (which reuses the worker if it is alive, or is a no-op-safe
   *     command the service re-issues). Keep `retry()` to init-kinds only.
   * If `status !== 'error'` → no-op (nothing to retry).
   */
  retry(): void;

  /** Test/teardown hook: terminates the worker and resets all state. */
  destroy(): void; // also wired to OnDestroy (defensive; root provider
                   // lives for app lifetime, so this mainly serves tests)
}
```

Implementation details:

- **One worker, lazily.** `private worker: Worker | null = null;
  private ensureWorker(): Worker { if (!this.worker) this.worker = this.createWorker(); ... }`
  — `createWorker` calls the injected `ProducerWorkerFactory`. The worker is
  created on the first `start()` (not at construction), so app bootstrap is
  cheap and the first `startWithDefaults()` (triggered by Part 3/4) creates
  exactly one worker. Navigation never re-creates: the service instance is
  the root singleton; components only *inject* it.
- **Worker event wiring.** `worker.onmessage` dispatches on
  `event.data.type`; every event carrying a `runId` (`ready`, `batch`,
  `paused`, `resumed`) is dropped if `runId !== this.currentRunId` — the
  same stale-run guard applied uniformly, not only to batches:
  - `ready` → `symbols.set(...)`, `status.set('running')`, remember
    `currentSettings`.
  - `batch` → **stale-run guard at the door**: if
    `event.data.runId !== this.currentRunId` → drop the message silently
    (log at debug). This is defense in depth: the worker only posts the
    current run's batches (it changes `currentRunId` before posting), but
    a batch posted just before a `start` command lands could theoretically
    carry the old run id if the worker was mid-tick. Dropping here
    guarantees "results from a previous (superseded) run must never
    overwrite the current run's state" even if the worker protocol ever
    gets a race. Then `latestBatch.set(...)` and push to the internal
    `Subject<BatchEvent>`.
  - `paused` → `status.set('paused')`; `resumed` → `'running'`;
    `stopped` → `'idle'`, `symbols.set(null)`, `latestBatch.set(null)`.
  - `error` → `status.set('error')`, `lastError.set(event.data.error)`,
    `lastError` is also rendered by Part 3. (Keep the worker alive;
    `start()` again is a valid recovery path.)
  - `worker.onerror` → same as an `error` event with
    `{ kind: 'worker-crashed', message: ... }` and status `'error'`.
- **Status transitions.** `start()` → `'initializing'` (worker may still be
  loading wasm); `ready` → `'running'`; init `error` → `'error'`. `pause()`
  sends the command and optimistically sets `'paused'` (the worker's
  `paused` event confirms; if the worker is dead, `onerror`/`error`
  corrects it). Setting it optimistically keeps the Pause button responsive;
  the event is authoritative for the truth of *generation*, but the UI
  state we expose is the service's, which tracks commands + confirmations.
- **Init watchdog (bounds `initializing`).** A hung wasm `fetch`, a stuck
  `instantiate`, or a silently-wedged worker would otherwise leave status in
  `'initializing'` forever — no `ready`, no `error`, no `onerror` — which
  violates "meaningful initialization errors" (an eternal spinner is neither
  nor that). So on `start()` (the only transition *into* `'initializing'`)
  the service arms a **main-thread** watchdog: `const watchdog =
  setTimeout(() => { if (this.status() === 'initializing') {
  this.status.set('error'); this.lastError.set({ kind:
  'wasm-instantiate-failed', message: 'The Wasm generator did not finish
  initializing within ' + (INIT_WATCHDOG_MS / 1000) + ' s. Check the network
  / worker in DevTools and retry.' }); } }, INIT_WATCHDOG_MS)`, where
  `INIT_WATCHDOG_MS = 10_000` is a single named module constant (do not
  scatter the literal; see Risks #9 if it needs tuning). **Cancel it on the
  terminal events for that run — `ready` (success) and `error` (failure) and
  `worker.onerror`** — i.e. `clearTimeout` in the `ready`/`error`/`onerror`
  handlers before acting.
  This is the **one documented exception** to "the batch timer lives in the
  worker": it is a *watchdog*, not a generation timer, and it must never
  touch generation. Label it `initWatchdog` in code with a comment marking
  it as a liveness backstop, so it is not mistaken for a production timer
  and is not confused with the worker-owned batch timer. If a *new*
  `start()` arrives while one is pending, cancel the old one and re-arm with
  the new run's (so a superseded run's watchdog can't fire after a newer
  run has started).
- **Run id.** `private runIdCounter = 0;` → `start()` does
  `this.currentRunId = ++this.runIdCounter`. Never reset except in
  `destroy()`. Monotonic increase is the invariant Part 3 relies on
  (`newer runId > older runId`).
- **Apply reset — `symbols`/`latestBatch` cleared at `start()`.** The
  *previous* run's `ready` is the only thing that populated `symbols`;
  until the *new* run's `ready` arrives (up to one `batchIntervalMs` +
  wasm load at the slowest settings), the old array would still be
  visible. Part 3's dashboard maps rows over `symbols`, so Apply would
  keep showing the old run's rows (with their old aggregates until the
  first run-2 batch folds) — and Part 3's republish trigger can't fire
  if the symbol names are unchanged. `start()` therefore clears
  **synchronously, before any await**:
  `this.symbols.set(null); this.latestBatch.set(null);` (alongside the
  existing `lastError.set(null)`). The `ready` handler repopulates
  `symbols` for the new run; `stopped` already clears both. This is the
  contract Part 3's "no stale previous-run row survives > 100 ms after
  Apply" invariant relies on (Part 3 additionally keys its republish on
  `currentRunId` — see Part 3's dashboard-metrics service — so the bound
  holds even when symbol names are identical across runs).
- **Seed.** `start()` picks `seed = (Date.now() ^ (this.runIdCounter * 0x9e3779b9)) >>> 0`.
  Determinism of the *demo* does not require a fixed seed (task requires
  seeded RNG inside wasm, not a fixed app seed); a time+run mix avoids
  identical sequences across consecutive runs. Tests of the service use
  fakes, so seed is irrelevant there; wasm determinism is tested in Part 1
  (cargo test) — keep the seed expression simple and document it.
- **RxJS vs Signal for `batches()` — chosen: Signal for state + Observable
  for the batch stream.** Rationale: (1) batch delivery is a *stream of
  events* (200/s at defaults), not a *state snapshot* — an Observable
  subject is the natural fit and matches "UI subscribes to batches"; a
  signal would require every consumer to diff "latest" and can't
  represent "process each batch exactly once" if a consumer's effect runs
  coalesced. (2) `latestBatch` signal still exists for cheap
  "is there a new batch" checks in templates if Part 3 wants to use
  `effect`; (3) state (status, symbols, lastError, currentRunId) is
  classic signal state. (4) `batches()` returns a **filtered Subject view**:
  ```ts
  batches(): Observable<BatchEvent> {
    return this.batchSubject.asObservable().pipe(
      filter((b) => b.runId === this.currentRunId)
    );
  }
  ```
  plus an internal `onRunChange` path: when a new `start()` happens, the
  subject receives no replay (subjects don't replay), and the service also
  calls `this.latestBatch.set(null)` on `start()` so template consumers
  reset. **Backpressure/throttling (task: "Keep the UI usable as the update
  rate grows")** is Part 3's concern (it will `pipe` its own
  `sampleTime`/`auditTime`); the service delivers faithfully. NOTE to Part 3:
  "every generated trade must still contribute to volume and VWAP" is
  achieved by folding *every* batch on the main thread (cheap: 100×7 int
  additions) even if *rendering* is throttled — the service makes this
  possible because `batches()` emits per batch, not per frame. **No replay
  (intended):** `batchSubject` is a bare `Subject`, so a subscriber that
  subscribes *after* a batch was emitted will **not** receive that batch —
  it only gets batches emitted while it is subscribed (plus whatever a
  later `start` triggers). Part 3 must NOT expect `batches()` to catch up
  on history; "is there a new batch to fold" is answered by the
  `latestBatch` signal (read on subscribe) + folding each batch `batches()`
  emits while subscribed. This is deliberate: the task forbids retaining
  full event history, and a replay buffer would be exactly that.
- **Cleanup / `destroy()`**: `clearTimeout(initWatchdog); worker?.terminate();
  worker = null; batchSubject.complete();` reset signals to idle/null
  (`status` → `'idle'`, `symbols`/`latestBatch`/`lastError` → null).
  `ngOnDestroy` calls it. Root-injected services outlive components, so the practical trigger
  is test teardown + future "app-level reset"; the key guarantee is that
  **nothing leaks across runs** and `start()` after `stop()` reuses the
  still-alive worker (worker is not terminated on `stop()` — only on
  `destroy()`). Rationale: `stop()` here means "stop the run" (the
  protocol's `stop` command), not "kill the producer"; Part 1's
  "clean up producer resources when it is replaced or no longer needed"
  is satisfied by `destroy()` (terminates the worker, so the wasm module and
  its generator are garbage-collected) + the per-run `createGenerator`
  call (which replaces the wasm's single generator, reclaiming the old one
  inside the wasm) + the timer cleared in the worker on every
  `start`/`pause`/`stop`. **Document this distinction in code comments** so
  a reviewer doesn't think `stop()` should terminate the worker.
- **Error surfacing.** `lastError.message` is built in the worker with
  actionable text ("The Wasm module could not be loaded from
  <url> (HTTP 404). The demo asset is missing — try redeploying or check
  the network tab."). The service never swallows: `status === 'error'` +
  non-null `lastError` is the contract Part 3 renders (a banner, not a
  crash, no NaN).
- **Validation of settings.** The service validates (no clamping — a
  silently-clamped value would diverge from what the form displayed):
  `instrumentCount` 1..50, `updatesPerBatch` 1..1000,
  `batchIntervalMs` 50..2000, each checked with `Number.isInteger` + range;
  a violation throws `RangeError('invalid settings: ...')` **synchronously
  from `start()`** — the run does not start, no state changes, status
  unchanged. Part 4 validates in the form; this is defense in depth at the
  protocol boundary (a bad value must not reach wasm). Documented as a
  service-level invariant.

### 4. Worker-factory seam (top of `market-producer.service.ts`)

```ts
export type ProducerWorkerFactory = () => Worker;

export const PRODUCER_WORKER_FACTORY =
  new InjectionToken<ProducerWorkerFactory>('PRODUCER_WORKER_FACTORY');

const defaultProducerWorkerFactory: ProducerWorkerFactory = () =>
  new Worker(new URL('./market.worker.ts', import.meta.url), { type: 'module' });
```

Placed in the **service file** (not the protocol file) so the worker
module's dependency graph stays Angular-free: the worker imports only
`import type` from the protocol, and the token/factory are main-thread
only.

**Chosen wiring:** the service reads the factory with a fallback —

```ts
private readonly createWorker: ProducerWorkerFactory =
  inject(PRODUCER_WORKER_FACTORY, { optional: true }) ?? defaultProducerWorkerFactory;
```

- Production: the token is never provided; the fallback IS the real
  factory. **No `app.config.ts` change in this part** (Parts 3/4 own that
  file; nothing needs it here).
- Tests: `TestBed.configureTestingModule({ providers: [{ provide:
  PRODUCER_WORKER_FACTORY, useValue: fakeFactory }] })` swaps in a fake
  (see Tests). The `new Worker(` string appears exactly once in `src/` —
  the default factory. Grep gate.

### 5. `tsconfig.spec.json` / build config — no changes expected

- No `angular.json` change: the worker is emitted from `src/` by
  `@angular/build:application` (worker entries referenced via
  `new URL(..., import.meta.url)` are picked up automatically);
  `public/wasm/` flows through the existing `assets` glob.
- `tsconfig.app.json` / `tsconfig.spec.json` as-is. The worker file uses
  `/// <reference lib="webworker" />`; if TS complains about
  `DedicatedWorkerGlobalScope` under the app tsconfig, the reference line
  handles it. If the builder's worker compilation rejects a file with the
  `.ts` extension passed to `new URL` (it does not — Vite-style handling),
  no config change is needed. **If** a type error appears for
  `self.postMessage`/`location` in the worker file, the reference-lib
  line is the fix, not a tsconfig edit.
- The dynamic `import(/* @vite-ignore */ url)` of the glue: the
  application builder (Vite-based) must NOT try to bundle a runtime
  variable URL. The `@vite-ignore` comment is the standard escape hatch;
  during implementation, verify the emitted worker chunk does not
  reference the glue at bundle time and that the worker still works when
  the URL is fetched at runtime. (This is the one build-integration risk;
  see Risks.)

## Integration with Parts 3/4 (API surface this part exposes)

- **Part 3 (Dashboard)** injects `MarketProducerService` and uses:
  `status`, `symbols`, `lastError`, `currentRunId`, `currentSettings`,
  `batches()` (fold every batch into running aggregates; throttle only
  *rendering*, never aggregation — see the backpressure note above),
  `pause()`, `resume()`, `startWithDefaults()` (auto-start trigger — Part 3
  or 4 calls this once, e.g. in the dashboard's `ngOnInit` guarded by
  `status() === 'idle'`, or at app init; either works because the service
  is a singleton and `start` is idempotent-safe via run-id tagging),
  `stop()` (optional; "Stop" is not a task requirement).
- **Part 4 (Settings)** calls `start(formValue)` on Apply — that single
  call IS the "new run, clear totals" behavior; Part 3's aggregates reset
  on run-id change (it must key its state by run id; the service never
  pushes a "reset" — the run-id change is the reset signal).
- Parts 3/4 never touch the worker, the factory token, or the protocol
  types except `ProducerSettings` / `ProducerStatus` / `BatchEvent`.

## Tests

`src/app/producer/market-producer.service.spec.ts` (Vitest, jsdom env via
the builder). The seam is the worker factory: tests provide a
**`FakeWorker`** implementing just enough of the `Worker` surface the
service uses — `postMessage(cmd)`, `terminate()`, `onmessage`, `onerror`,
`readyState` — with a tiny scriptable controller so tests simulate
worker-side behavior deterministically (no real timers, no real wasm, no
network).

Fake design (in the spec file, ~80 lines):

```ts
class FakeWorker {
  onmessage: ((ev: { data: ProducerEvent }) => void) | null = null;
  onerror: ((ev: { message: string }) => void) | null = null;
  terminated = false;
  readonly commands: ProducerCommand[] = [];
  constructor(private readonly behavior: FakeBehavior) {}
  postMessage(cmd: ProducerCommand) {
    this.commands.push(cmd);
    this.behavior.onCommand?.(cmd);
  }
  terminate() { this.terminated = true; }
  // test helpers:
  emit(event: ProducerEvent) { this.onmessage?.({ data: event }); }
  crash(message: string) { this.onerror?.({ message }); }
}
type FakeBehavior = { onCommand?: (cmd: ProducerCommand) => void };
```

Default `behavior.onCommand` helper: a ready-to-use "happy path" fake that,
on `start`, emits `ready` with N symbols (matching
`cmd.settings.instrumentCount`), and on `start` records the run id so a
`emitBatch(runId, n)` test helper can post well-formed
`Int32Array(runId, updatesPerBatch)` batches with correct 7-field layout.
All batches are **fixed** (deterministic values), so assertions are
exact.

Test cases (suite name contains "MarketProducerService" so
`--filter` works):

1. **Lifecycle — one worker.** Call `start` 3 times (three runs); assert
   `fakeFactory` was invoked **exactly once** (`factorySpy.calls.count()`)
   and the same `FakeWorker` instance received all `start` commands. This
   is the "navigation must not spawn extra workers" unit-level proof:
   re-injecting the service in the same injector returns the same
   instance (test: `testBed.inject` twice → `toBe`), and repeated
   `start`/`stop` cycles never re-create the worker.
2. **`stop` keeps the worker; `destroy` terminates.** After `stop()`,
   `worker.terminated === false`; after `destroy()`,
   `worker.terminated === true` and status is `'idle'`, signals null.
3. **Pause/resume.** `start` → `ready` → status `running`; `pause()` →
   fake receives `{type:'pause'}` command; test emits `paused` → status
   `paused`; `resume()` → `{type:'resume'}` command; `resumed` → status
   `running`; batches emitted before and after the pause cycle ARE
   delivered to `batches()` subscribers. Guard check inside this case:
   while paused the fake emits one batch tagged with a **superseded** run
   id (start a 2nd run first, then emit the stale one) → dropped.
   Clarifying the guard's semantics: delivery is decided by **runId
   only**, never by status — a batch with the current run id that races
   in during `paused` (worker posted it before processing `pause`) is
   legitimate data and MUST be delivered (every generated trade must
   count toward volume/VWAP; task §3). No fake timer is needed *for this
   case*: the only main-thread timer the service owns is the init watchdog
   (§I2), and this case's `start` reaches `ready`, which **cancels the
   watchdog** before the assertions — so nothing fires mid-test. (The
   batch timer is in the worker; the fake just emits batches when told.)
   The watchdog itself is covered separately in test 11 (fake timers).
4. **Stale-run rejection.** Start run 1 → `ready`; fake emits 2 batches
   with `runId: 1`. Call `start(settings2)` → run id 2, status
   `initializing`; the fake still "in flight" emits one more
   `runId: 1` batch (the superseded run's last batch) → `batches()`
   subscribers receive it **never** (guard drops it), `latestBatch`
   stays null for run 2 until a `runId: 2` batch arrives. Then fake
   emits `ready` (run 2) + a `runId: 2` batch → delivered. Assert
   `currentRunId === 2` throughout.
5. **Start while paused starts a new run.** (Apply-while-paused
   semantics.) Start → ready → pause → `paused`; then `start(s)` → fake
   receives a fresh `start` command with a new run id even though the
   previous run was paused; after `ready`, status is `running` (not
   `paused`).
6. **Init error — wasm fetch failed.** Fake's `onCommand` for `start`
   emits `{ type: 'error', error: { kind: 'wasm-fetch-failed', message:
   '...' }, runId: 1 }` instead of `ready`. Assert: status `'error'`,
   `lastError()` non-null with the kind, `batches()` emits nothing,
   `symbols()` null. Then `start()` again (retry path) → fake receives
   the new `start` → status back to `'initializing'`, `lastError`
   cleared.
7. **Worker crash.** `worker.crash('boom')` → status `'error'`,
   `lastError().kind === 'worker-crashed'`, message contains 'boom'.
8. **Settings validation.** `start({ instrumentCount: 0, ... })` throws
   (or is rejected per implementation choice — **decision: throws
   `RangeError` synchronously**; the settings page prevents it, the throw
   is the safety net and is testable synchronously); valid defaults pass
   through to the worker command unchanged (assert the fake's recorded
   `start` command `settings` deep-equals the input and
   `wasmBase` is an absolute URL ending in `/wasm/`).
9. **Batch payload integrity (service level).** Fake emits a batch whose
   `updates` is a genuine `Int32Array`; subscriber receives an
   `Int32Array` of length `updatesPerBatch * 7` and `updatesPerBatch`
   matching — guards the transfer-list path end-to-end at the service
   boundary (in jsdom, `postMessage` with transfer is not real; the fake
   passes the typed array directly, which is exactly what the service
   must handle — a regression that wrapped/JSON-serialized the batch
   would break this test).
10. **Start race — a superseded `start` must not clobber the active run (S2a).**
    The worker-side `startSeq` guard (I1) is the real fix for the double
    timer; at the service boundary this test pins the observable outcome.
    Use a fake whose `start` handler **defers `ready`** (run 1 stays
    `initializing`). Send `start()` (run 1), then immediately `start()`
    (run 2) *without* emitting `ready(run1)`. Assert `currentRunId === 2`.
    Now emit the stray `ready(run1)` (the loser) → the service's run-id
    guard **drops it**: status stays whatever run 2 dictates, and
    `symbols`/`currentSettings` are run 2's, not run 1's. Then emit
    `ready(run2)` → status `running` with run 2's symbols. This proves a
    superseded run's `ready` cannot overwrite the active run's state.
    (The "only one `setInterval`" guarantee lives inside the worker; the
    fake can't run the real worker, so a *true* single-timer assertion
    would need the worker's `start` sequencing extracted into a pure,
    host-testable function — if the implementer does that, add a
    worker-side unit test asserting a superseded `start` neither calls
    `createGenerator` nor `setInterval`.)
11. **Init watchdog — bounded `initializing` (S2b).** Use
    `vi.useFakeTimers()`. `start()` with a fake that emits **neither**
    `ready` nor `error` (a hung fetch/instantiate). Assert status
    `'initializing'` at `t=0`; `vi.advanceTimersByTime(10_000)`; assert
    status is now `'error'` and `lastError()` is non-null with
    `kind === 'wasm-instantiate-failed'` and a readable message. Cancel
    path: fresh `start()`, advance `3_000`, then emit `ready`; advance a
    further `10_000` → status stays `'running'` (`ready` cancelled the
    watchdog, so it never fires). A controlled (fake) timer is used, **not**
    a real 10 s wait — satisfying task §4 (no long real-time waits).
    `vi.useRealTimers()` in `afterEach`.
12. **`retry()` semantics (S3).** One fresh `TestBed` per sub-case:
    (a) **init-kind → re-sends start.** Drive status to `'error'` with
    `lastError.kind === 'wasm-fetch-failed'` (fake `onCommand` emits that
    error); call `retry()`; assert the fake received a **new** `start`
    (fresh run id — `currentRunId` advanced) and status is `'initializing'`.
    (b) **`generation-failed` → no-op.** Drive to `'error'` with
    `lastError.kind === 'generation-failed'`; `retry()`; assert the fake
    received **no** new command, status stays `'error'`, `currentRunId`
    unchanged (recovery for a mid-run fatal is a fresh `start()`, not
    `retry()`).
    (c) **status ≠ 'error' → no-op.** While `running`, `retry()`; assert no
    command sent, status unchanged.
13. **Apply reset — `start()` clears the previous run's `symbols`/
    `latestBatch` synchronously (C1).** Start run 1 → `ready` (symbols
    `['ALFA', …]`, `latestBatch` null); fake emits a run-1 batch →
    `latestBatch` non-null. Now `start()` run 2 (fake defers `ready`);
    **immediately** (before emitting run-2's `ready`) assert
    `symbols() === null` and `latestBatch() === null` and status
    `'initializing'` — the previous run's rows are gone *synchronously*,
    not when run 2 becomes live. Then emit `ready(run2)` + a run-2 batch
    → `symbols` repopulated with run 2's list. This pins the contract
    Part 3's dashboard relies on for "no stale previous-run row survives
    > 100 ms after Apply" (a symbols-only republish trigger would miss
    the reset when symbol names are identical across runs).

No worker-side unit tests in Vitest (the worker runs real wasm +
timers; its logic is validated by the fake-driven service tests for
protocol correctness and by the live check below). Generator behavior
tests (batch sizes, invariants) are Part 1's `cargo test` — out of scope
here.

Run command: `npm test -- --filter=MarketProducerService --watch=false`.

## Verification

Local (no Rust; `public/wasm/` absent — this is the normal local state):

1. `npm run build` succeeds (production). The worker chunk is emitted
   (check `dist/NewProject1/browser/` for a worker file — its exact name
   is builder-generated); `public/` assets copied. Build succeeds even
   though the wasm asset is absent (it is a runtime fetch, not a build
   input).
2. `npm test -- --watch=false` green (service suite above + others).
3. `npm start`, open http://localhost:4200: with no `public/wasm/`, the
   dashboard shows the **meaningful init error banner**
   ("market_wasm_bg.wasm could not be loaded (HTTP 404)…"), status
   "error" — NOT a blank page, NOT NaN. This is the intended local
   behavior and the fastest proof the error path works. (If you have
   Rust locally, run the Part 1 build + copy so the app goes live instead.)
4. Dev-server smoke with wasm present (if Rust is available, or copy the
   CI-produced artifact into `public/wasm/` manually): dashboard fills in
   with 5 instruments (ALFA… from Part 1 naming), Pause stops the numbers,
   Resume continues, and DevTools → Application → Service Workers/Workers
   shows **exactly one** worker; navigating dashboard↔settings keeps it.

CI / live (the real gate):

1. Push → `build-and-deploy` job: wasm steps green (Part 1), `ng build`
   green, "Verify Wasm artifact reached dist" green (Part 1's check),
   worker file present in dist (visible in the build log / artifact).
   Non-gating `test:` job green.
2. After deploy: `curl -I
   https://testproject366.github.io/New-project-1/wasm/market_wasm_bg.wasm`
   → 200 (same for `market_wasm.js`). **Check the `Content-Type` header** —
   this is the direct observation of the MIME risk: whatever it is
   (`application/wasm`, `application/octet-stream`, or empty), the
   arrayBuffer path must work, which step 3 proves.
3. Open the live demo: dashboard runs. **This is the concrete
   "worker really loads wasm from the live demo" check** — it exercises,
   in one shot: base-href-correct worker URL, base-href-correct `wasmBase`
   passed via `start`, glue dynamic import at runtime, arrayBuffer
   instantiate under GitHub Pages' actual MIME, the timer, batch
   delivery, and run-id tagging. If the dashboard shows the init-error
   banner instead, the banner's URL tells you which fetch 404'd (worker
   URL or wasm URL) — that distinguishes a base-href/emit problem (worker
   404) from an asset problem (wasm 404).
4. During the interview flow: push a trivial change, watch the demo
   update — auto-deploy requirement (Part 5's concern, but this is where
   it gets observed).

## Risks

1. **MIME of `.wasm` on GitHub Pages** — mitigated by the fixed
   arrayBuffer decision (no `instantiateStreaming` anywhere; the glue
   `init(ArrayBuffer)` path is verified at implementation time by
   reading the generated glue, and end-to-end by the live-demo check).
   Worst case observed: banner with exact URL; fix is on the Part 1/CI
   side (e.g. a `.wasm` served differently), not a protocol change.
2. **base-href path correctness** — two URL joins must both be
   base-href-correct: (a) the worker script URL emitted by the builder
   (handled by the builder via `new URL(..., import.meta.url)` — standard,
   low risk), and (b) the wasm asset URL (handled by passing `wasmBase`
   computed from `location.baseHref` in the main thread — no worker-side
   guesswork). Dev + prod both verified in the Verification section; a
   404 in either case is self-diagnosing via the error banner.
3. **"One worker" regressions** — enforced structurally: single
   root-injected service + lazy `ensureWorker()` + factory seam; the
   lifecycle test asserts the factory is called exactly once across
   multiple runs. Residual risk: a future part accidentally constructs
   its own worker — mitigated by the grep gate (`new Worker(` exactly once
   in `src/`), worth adding as a comment near the factory.
4. **Cleanup / leaks** — worker timer cleared on every `start`/`pause`/
   `stop` (worker-side, single owner); the wasm holds at most **one**
   generator and `createGenerator` replaces it on each `start`, so the old
   generator is reclaimed inside the wasm (no per-run accumulation in the
   worker or the wasm — bounded to a single generator object). `destroy()`
   terminates the worker, **clears the init watchdog** (`clearTimeout`), and
   completes the subject. The only main-thread timer is that watchdog (a
   liveness backstop, §I2); it is cancelled on `ready`/`error` and on
   `destroy`, so it never leaks either.
5. **Dynamic `import(/* @vite-ignore */ url)` in the worker chunk** —
   the one real build-integration unknown: the application builder must
   emit the worker such that the runtime variable-URL import survives
   unbundled. Verified at implementation time by inspecting the emitted
   worker JS (it must contain the `import(url)` call, not a resolved
   chunk id) and by the dev-server + live checks. Fallback if the
   builder inlines/rewrites it: `fetch` the glue source and
   `new Function('return import(...)(code)')` — rejected as ugly; only
   if needed.
6. **Stale-run race window** — a batch posted by the worker just as `start`
   lands could carry the old run id. Handled at both ends: the worker
   switches `currentRunId` before any further tick (ticks are serialized
   on the worker's event loop; a `start` command handler runs to
   completion before the next timer callback), AND the service drops any
   `batch` whose `runId !== currentRunId` (test 4 covers this directly).
7. **jsdom lacks real `Worker`/transfer semantics** — tests never touch a
   real worker (factory seam) and the fake passes typed arrays directly,
   so all service logic is covered without platform gaps. The transfer
   list path itself (`[batch.buffer]`) is exercised only in the live
   check (step 3) — acceptable: its correctness is a two-line
   `postMessage` call, and a wrong transfer list would manifest as
   detached-array crashes immediately in the live demo.
8. **Scope creep into metrics** — this part must NOT compute
   spread/volume/VWAP/imbalance (Part 3); the service's `batches()` emits
   raw updates and the dashboard does the math. If a reviewer asks "where
   are the metrics?", the answer is Part 3 by design (task: "Metric
   calculation happens in the app (TS), fed by Wasm updates" — the feed
   point is this service).
9. **Watchdog false-positive (arbitrary 10 s).** The 10 s threshold is a
   heuristic, not a measurement: on a genuinely slow but healthy connection
   the wasm fetch + instantiate could legitimately exceed 10 s, and the
   watchdog would report `error` even though the worker is fine. Accepted
   trade-off: a real 404/network failure is fast, so 10 s is far above any
   *normal* load of a few-KB wasm, yet short enough that a truly hung init
   is diagnosable rather than an eternal spinner. Mitigations: the message
   says "check the network / worker … and retry" (invites retry, which is a
   clean re-`start`), and `retry()`/`start()` remain available regardless.
   If live checks show false positives, raise the constant (it is a single
   named `INIT_WATCHDOG_MS` — do not scatter the 10_000 literal); it is not
   a protocol or correctness concern. The watchdog's *cancel-on-`ready`*
   path (test 11, second scenario) is what keeps it from firing on the
   happy path at all.


