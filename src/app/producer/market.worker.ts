/// <reference lib="webworker" />
declare const self: DedicatedWorkerGlobalScope;

import type {
  ProducerCommand,
  ProducerError,
  ProducerEvent,
  ProducerSettings,
} from './producer-protocol';

/**
 * Market-data Web Worker (Part 2).
 *
 * Responsibilities: (a) load the wasm generator once (MIME-proof: fetch the
 * .wasm bytes ourselves and hand the ArrayBuffer to the glue's init — never
 * instantiateStreaming), (b) track whether the wasm's single generator exists
 * plus the current run id / settings, (c) own the batch timer, (d) post
 * events. It never talks to the UI except via postMessage.
 *
 * No Angular imports: this file must stay Angular-free (the `import type`
 * above is erased at compile time, so the worker bundle gets zero runtime
 * code from the protocol file).
 *
 * NOTE (intended duplicate error reporting): on an actual crash BOTH the
 * service's worker `onerror` AND the `error` event posted from the
 * `error` listener below can map to `{ kind: 'worker-crashed' }` — two
 * events, one crash. That is deliberate belt-and-braces and benign: the
 * service's error handling is idempotent in status (`status.set('error')`
 * twice is a no-op) and only the second write clobbers `lastError` with an
 * equivalent message, so state ends correct. Do not "dedup" this.
 */

/** The typed surface of the wasm-bindgen `--target web` glue, verified
 * against the generated `public/wasm/market_wasm.js` (CI artifact):
 * `default` (= `__wbg_init`) accepts an ArrayBuffer and runs plain
 * `WebAssembly.instantiate` on it; `createGenerator` takes the seed as a
 * bigint (wasm u64) and THROWS on Err; `getSymbols` returns `string[]`;
 * `generateBatch` returns a fresh `Int32Array` (safe to transfer). */
interface WasmGlue {
  createGenerator(seed: bigint, instrumentCount: number): void;
  getSymbols(): string[];
  generateBatch(batchSize: number): Int32Array;
}

type GlueModule = WasmGlue & { default: (input: ArrayBuffer) => Promise<unknown> };

let gluePromise: Promise<GlueModule> | null = null;

/** Local error type so the `start` handler can classify fetch failures
 * (kind 'wasm-fetch-failed') separately from instantiate failures
 * (kind 'wasm-instantiate-failed'). */
class WasmFetchError extends Error {}

async function loadGlue(wasmBase: string): Promise<GlueModule> {
  if (gluePromise) return gluePromise;
  gluePromise = (async () => {
    const glueRes = await fetch(new URL('market_wasm.js', wasmBase).href);
    if (!glueRes.ok) {
      throw new WasmFetchError(
        `Could not load market_wasm.js (HTTP ${glueRes.status}) from ${glueRes.url}. ` +
          'The demo asset is missing — try redeploying or check the network tab.',
      );
    }
    // The glue is a same-origin URL string at runtime — the application
    // builder must not try to bundle it (hence @vite-ignore).
    const glueModule = (await import(/* @vite-ignore */ glueRes.url)) as GlueModule;
    const wasmRes = await fetch(new URL('market_wasm_bg.wasm', wasmBase).href);
    if (!wasmRes.ok) {
      throw new WasmFetchError(
        `Could not load market_wasm_bg.wasm (HTTP ${wasmRes.status}) from ${wasmRes.url}. ` +
          'The demo asset is missing — try redeploying or check the network tab.',
      );
    }
    // ArrayBuffer (not a URL or Response) → the glue runs plain
    // WebAssembly.instantiate, immune to a wrong Content-Type on GitHub Pages.
    const bytes = await wasmRes.arrayBuffer();
    await glueModule.default(bytes);
    return glueModule;
  })().catch((err) => {
    gluePromise = null; // failed load: allow the next start to retry
    throw err;
  });
  return gluePromise;
}

// --- Worker-side state machine fields -------------------------------------
// `generatorCreated`: whether the wasm's single generator exists. It is a
// module-level slot inside the wasm, REPLACED on every createGenerator — no
// handle is tracked here.
let generatorCreated = false;
let currentRunId: number | null = null;
let settings: ProducerSettings | null = null;
let timerId: number | null = null;
let phase: 'idle' | 'running' | 'paused' = 'idle';
// Monotonic guard for interleaved `start` handlers: the handler is async
// (it awaits the wasm load), so two starts can interleave. A superseded
// handler must not replace the generator nor start a second timer.
let startSeq = 0;
// Resolved glue, set once before the timer starts; `tick` is synchronous.
let glue: WasmGlue | null = null;

function post(event: ProducerEvent): void {
  self.postMessage(event);
}

function postError(error: ProducerError): void {
  post({ type: 'error', error, runId: currentRunId });
}

function clearTimer(): void {
  if (timerId !== null) {
    clearInterval(timerId);
    timerId = null;
  }
}

function tick(): void {
  if (timerId === null || !glue || !settings || currentRunId === null) return;
  try {
    const batch = glue.generateBatch(settings.updatesPerBatch);
    self.postMessage(
      {
        type: 'batch',
        runId: currentRunId,
        updates: batch,
        updatesPerBatch: settings.updatesPerBatch,
      },
      [batch.buffer],
    );
  } catch (err) {
    // Generation errors are fatal-run events: the run stops; a new `start`
    // is the recovery path. `generation-failed` is the only mid-run kind.
    const message = err instanceof Error ? err.message : String(err);
    clearTimer();
    phase = 'idle';
    postError({ kind: 'generation-failed', message: `Batch generation failed: ${message}` });
  }
}

self.onmessage = (event: MessageEvent<ProducerCommand>) => {
  const cmd = event.data;
  if (!cmd || typeof cmd !== 'object' || typeof cmd.type !== 'string') return;
  switch (cmd.type) {
    case 'start':
      void onStart(cmd);
      break;
    case 'pause':
      // No-op unless running: convergent with the main-side state without
      // extra ack traffic beyond the events above. (currentRunId is set
      // before phase ever becomes 'running', so the extra null check below
      // only narrows the type — it never fires in practice.)
      if (phase !== 'running') return;
      if (currentRunId === null) return;
      clearTimer();
      phase = 'paused';
      post({ type: 'paused', runId: currentRunId });
      break;
    case 'resume':
      // No batch is generated for the paused interval — the timer simply
      // starts fresh at the same interval. (currentRunId is set before
      // phase ever becomes 'paused', so the null check only narrows the
      // type — it never fires in practice.)
      if (phase !== 'paused' || !settings || currentRunId === null) return;
      phase = 'running';
      timerId = setInterval(tick, settings.batchIntervalMs);
      post({ type: 'resumed', runId: currentRunId });
      break;
    case 'stop':
      // Stop the RUN, not the worker: clear the timer and go idle. The
      // worker stays alive so the next `start` reuses it (it calls
      // createGenerator again, which replaces the wasm generator).
      //
      // Bump startSeq: a `start` may be suspended mid-`await loadGlue`. Stop
      // invalidates it so that, when the load later resolves, its continuation
      // folds at the `seq !== startSeq` guard — it must not post `ready` or
      // start a timer for a run the user already stopped (reviewer bug: stop
      // during `initializing` could otherwise resurrect the run).
      startSeq++;
      clearTimer();
      generatorCreated = false;
      currentRunId = null;
      phase = 'idle';
      post({ type: 'stopped' });
      break;
    default:
      // Unknown command: safe no-op.
      break;
  }
};

async function onStart(cmd: Extract<ProducerCommand, { type: 'start' }>): Promise<void> {
  const seq = ++startSeq; // synchronous, at the very top of the handler
  // Clear any pre-existing timer so a start arriving while the old run's
  // timer is live cannot leave two timers even in the non-racy case.
  clearTimer();
  currentRunId = cmd.runId;
  settings = cmd.settings;
  try {
    const module = await loadGlue(cmd.wasmBase);
    if (seq !== startSeq) return; // a newer start owns everything from here
    glue = module;
    let symbols: string[];
    try {
      module.createGenerator(BigInt(cmd.seed), cmd.settings.instrumentCount);
      generatorCreated = true;
      symbols = module.getSymbols();
    } catch (err) {
      generatorCreated = false;
      const message = err instanceof Error ? err.message : String(err);
      phase = 'idle';
      postError({
        kind: 'generator-creation-failed',
        message: `createGenerator/getSymbols failed: ${message}`,
      });
      return;
    }
    if (seq !== startSeq) return; // superseded after the sync block above
    // `ready` is emitted before the first timer tick: this is the only
    // moment the UI knows the run is actually live.
    phase = 'running';
    post({ type: 'ready', symbols, runId: cmd.runId });
    timerId = setInterval(tick, cmd.settings.batchIntervalMs);
  } catch (err) {
    if (seq !== startSeq) return; // the newer start handles the outcome
    phase = 'idle';
    // Stay alive in an idle state (do NOT exit) so the service can retry
    // with a new start.
    if (err instanceof WasmFetchError) {
      postError({ kind: 'wasm-fetch-failed', message: err.message });
    } else {
      const message = err instanceof Error ? err.message : String(err);
      postError({
        kind: 'wasm-instantiate-failed',
        message: `Wasm generator failed to initialize (corrupt or incompatible Wasm module): ${message}`,
      });
    }
  }
}

// Last-resort crash signal. Intentionally duplicates the service's
// `worker.onerror` mapping on a real crash (see the file header note).
self.addEventListener('error', (event: ErrorEvent) => {
  post({
    type: 'error',
    error: { kind: 'worker-crashed', message: 'Worker script error: ' + event.message },
    runId: currentRunId,
  });
});
