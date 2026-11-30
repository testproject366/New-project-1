import {
  Injectable,
  InjectionToken,
  inject,
  signal,
  type OnDestroy,
  type WritableSignal,
} from '@angular/core';
import { Subject } from 'rxjs';
import { filter, type Observable } from 'rxjs';
import {
  DEFAULT_PRODUCER_SETTINGS,
  INIT_WATCHDOG_MS,
  SETTINGS_RANGES,
  UPDATE_FIELDS,
  type BatchEvent,
  type ProducerError,
  type ProducerEvent,
  type ProducerSettings,
  type ProducerStatus,
} from './producer-protocol';

export type ProducerWorkerFactory = () => Worker;

export const PRODUCER_WORKER_FACTORY = new InjectionToken<ProducerWorkerFactory>(
  'PRODUCER_WORKER_FACTORY',
);

/** Grep gate (Plan Part 2, Risk #3): the Worker-constructor call below must
 * be the ONLY one in `src/` — the "one producer instance" guarantee. The
 * literal grep token is deliberately NOT written in this comment so a strict
 * search for it finds exactly one hit. */
const defaultProducerWorkerFactory: ProducerWorkerFactory = () =>
  new Worker(new URL('./market.worker.ts', import.meta.url), { type: 'module' });

@Injectable({ providedIn: 'root' })
export class MarketProducerService implements OnDestroy {
  private readonly createWorker: ProducerWorkerFactory =
    inject(PRODUCER_WORKER_FACTORY, { optional: true }) ?? defaultProducerWorkerFactory;

  private worker: Worker | null = null;

  /** Monotonic run id counter. Never reset except in destroy(). Monotonic
   * increase is the invariant stale-run rejection relies on. */
  private runIdCounter = 0;

  private currentRunIdValue: number | null = null;

  private currentSettingsValue: ProducerSettings | null = null;

  private batchSubject = new Subject<BatchEvent>();

  /** The one main-thread timer: a liveness backstop for a hung
   * fetch/instantiate. NOT a generation timer — the batch timer lives in
   * the worker. It must never touch generation. */
  private initWatchdog: ReturnType<typeof setTimeout> | null = null;

  /** Symbols of the active run (null until 'ready'). Length = instrumentCount.
   * WritableSignal (the plan's ReadonlySignal is not an Angular 22 export): the
   * `readonly` modifier forbids reassigning the field; the value is only ever
   * set inside this service. */
  readonly symbols: WritableSignal<string[] | null> = signal<string[] | null>(null);

  /** 'idle' | 'initializing' | 'running' | 'paused' | 'error' */
  readonly status: WritableSignal<ProducerStatus> = signal<ProducerStatus>('idle');

  /** Human-readable error, null unless status === 'error'. Never NaN/empty. */
  readonly lastError: WritableSignal<ProducerError | null> = signal<ProducerError | null>(null);

  /**
   * Latest batch for the CURRENT run, or null (before the first batch and
   * after start/stop/destroy). This is a synchronous "current value" accessor
   * — NOT the delivery path. The metrics service folds batches via the
   * batches() push subscription, not by polling this signal; it is kept so the
   * current batch is inspectable (UI/tests) and stays consistent with what the
   * stream most recently emitted. No history is retained (task: do not retain
   * the full event history).
   */
  readonly latestBatch: WritableSignal<BatchEvent | null> = signal<BatchEvent | null>(null);

  /** Monotonic run id, starts at 1. Exposed for UI/tests to assert on. */
  get currentRunId(): number | null {
    return this.currentRunIdValue;
  }

  /** Latest known settings of the active run (null before first start). */
  get currentSettings(): ProducerSettings | null {
    return this.currentSettingsValue;
  }

  /**
   * Push subscription of batches for the CURRENT run only. Emits for every
   * generated batch (100 updates each at the configured rate); completes
   * when the service is destroyed. The runId guard is inside this method,
   * so a consumer never sees stale-run batches.
   *
   * No replay (intended): this is a bare Subject view, so a subscriber joining
   * after a batch was emitted does NOT receive that batch. A long-lived consumer
   * (the metrics service) subscribes eagerly at construction, so it misses no
   * batch in practice; it does NOT read latestBatch for catch-up.
   */
  batches(): Observable<BatchEvent> {
    return this.batchSubject.asObservable().pipe(filter((b) => b.runId === this.currentRunId));
  }

  /**
   * Start a NEW run (Apply semantics): new run id, clears lastError AND
   * symbols/latestBatch synchronously (the UI drops the previous run's rows
   * immediately, without waiting for the new run's `ready`), and transitions
   * 'initializing' → 'running' on the worker's 'ready'. Starts generation
   * even if a previous run was paused (the worker's `start` command does not
   * consult the prior phase).
   *
   * Throws RangeError synchronously on invalid settings: the run does not
   * start and no state changes.
   */
  start(settings: ProducerSettings): number {
    this.validateSettings(settings);

    // A crashed worker is dead: postMessage to it is a no-op, so the new run
    // would sit in 'initializing' until the watchdog mislabels it as
    // wasm-instantiate-failed. Terminate the corpse so ensureWorker creates a
    // fresh one (task: clean up producer resources when they are replaced).
    if (this.lastError()?.kind === 'worker-crashed') {
      this.worker?.terminate();
      this.worker = null;
    }

    // One worker, lazily: created on the first start only. Navigation never
    // re-creates because this service is the root singleton.
    const worker = this.ensureWorker();

    // Apply reset — clear the previous run's visible state SYNCHRONOUSLY,
    // before any await (Plan Part 2 "Apply reset").
    this.currentRunIdValue = ++this.runIdCounter;
    this.currentSettingsValue = settings;
    this.lastError.set(null);
    this.symbols.set(null);
    this.latestBatch.set(null);
    this.status.set('initializing');

    // Seed: time+run mix avoids identical sequences across consecutive runs
    // (the task requires a seeded RNG inside wasm, not a fixed app seed).
    const seed = (Date.now() ^ (this.runIdCounter * 0x9e3779b9)) >>> 0;

    // wasmBase is base-href-safe: document.baseURI is the resolved <base href>
    // (includes the --base-href /<repo>/ from CI), as an absolute URL. The
    // worker cannot derive the document base (its own self.location is the
    // worker script URL), so it is passed with the command.
    const wasmBase = new URL('wasm/', document.baseURI).href;

    worker.postMessage({ type: 'start', runId: this.currentRunIdValue, settings, seed, wasmBase });
    this.armInitWatchdog();
    return this.currentRunIdValue;
  }

  /** start with the default settings (auto-start; Part 3/4 trigger it). */
  startWithDefaults(): number {
    return this.start(DEFAULT_PRODUCER_SETTINGS);
  }

  pause(): void {
    if (this.status() !== 'running' || !this.worker) return;
    this.worker.postMessage({ type: 'pause' });
    // Optimistic: keeps the Pause button responsive; the worker's `paused`
    // event confirms, and onerror/error corrects it if the worker is dead.
    this.status.set('paused');
  }

  resume(): void {
    if (this.status() !== 'paused' || !this.worker) return;
    this.worker.postMessage({ type: 'resume' });
    this.status.set('running');
  }

  /**
   * Stops the RUN (protocol `stop`), not the producer: status → 'idle', the
   * worker stays alive for the next start. Only destroy() terminates the
   * worker. (Documented so a reviewer does not think stop() should kill it.)
   */
  stop(): void {
    if (this.worker) {
      this.worker.postMessage({ type: 'stop' });
    }
    this.clearInitWatchdog();
    // Drop run identity: a `ready`/`batch` from the run we just stopped (e.g.
    // its wasm load resolving AFTER stop) must fail the run-id guard in
    // onWorkerEvent, and retry() must become a no-op (no settings to resend).
    // Mirrors the worker-side `startSeq` bump on stop (reviewer bug fix).
    this.currentRunIdValue = null;
    this.currentSettingsValue = null;
    this.status.set('idle');
    this.symbols.set(null);
    this.latestBatch.set(null);
  }

  /**
   * Retry — ONLY for init failures. Re-sends a fresh `start` (new run id,
   * exactly as a normal start) when status === 'error' AND lastError.kind is
   * an init-kind: 'worker-creation-failed' | 'wasm-fetch-failed' |
   * 'wasm-instantiate-failed' | 'generator-creation-failed'.
   *
   * NOT retryable (no-op): 'generation-failed' (mid-run/fatal — recovery is a
   * new start()) and 'worker-crashed' (the worker may be dead; a fresh
   * start() is the user's path). status !== 'error' → no-op.
   */
  retry(): void {
    if (this.status() !== 'error') return;
    const error = this.lastError();
    if (!error) return;
    const initKinds: ReadonlySet<ProducerError['kind']> = new Set([
      'worker-creation-failed',
      'wasm-fetch-failed',
      'wasm-instantiate-failed',
      'generator-creation-failed',
    ]);
    if (!initKinds.has(error.kind)) return;
    if (this.currentSettingsValue === null) return; // nothing to re-send
    this.start(this.currentSettingsValue);
  }

  /** Test/teardown hook: terminates the worker and resets all state. */
  destroy(): void {
    this.clearInitWatchdog();
    this.worker?.terminate();
    this.worker = null;
    this.batchSubject.complete();
    this.runIdCounter = 0;
    this.currentRunIdValue = null;
    this.currentSettingsValue = null;
    this.status.set('idle');
    this.symbols.set(null);
    this.latestBatch.set(null);
    this.lastError.set(null);
  }

  ngOnDestroy(): void {
    this.destroy();
  }

  // --- internals ------------------------------------------------------------

  private ensureWorker(): Worker {
    if (this.worker) return this.worker;
    let worker: Worker;
    try {
      worker = this.createWorker();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.status.set('error');
      this.lastError.set({
        kind: 'worker-creation-failed',
        message: `Could not create the worker: ${message}`,
      });
      throw err;
    }
    this.worker = worker;
    worker.onmessage = (event: MessageEvent<ProducerEvent>) => this.onWorkerEvent(event.data);
    worker.onerror = (event: ErrorEvent) => {
      this.clearInitWatchdog();
      this.status.set('error');
      this.lastError.set({
        kind: 'worker-crashed',
        message: `Worker crashed: ${event.message || 'unknown worker error'}`,
      });
    };
    return worker;
  }

  private onWorkerEvent(data: ProducerEvent): void {
    switch (data.type) {
      case 'ready': {
        // Stale-run guard at the door: a superseded run's `ready` (e.g. a
        // loser of the start race) must never overwrite the active run.
        if (data.runId !== this.currentRunId) return;
        this.clearInitWatchdog();
        this.symbols.set(data.symbols);
        this.status.set('running');
        break;
      }
      case 'batch': {
        // Defense in depth: the worker only posts the current run's batches,
        // but a batch posted just before a `start` lands could carry the old
        // run id. Dropping here guarantees "results from a previous
        // (superseded) run must never overwrite the current run's state".
        if (data.runId !== this.currentRunId) return;
        const batch: BatchEvent = {
          runId: data.runId,
          updates: data.updates,
          updatesPerBatch: data.updatesPerBatch,
        };
        // Validate defensively (Part 1 guarantees the length).
        if (batch.updates.length !== batch.updatesPerBatch * UPDATE_FIELDS) {
          this.status.set('error');
          this.lastError.set({
            kind: 'generation-failed',
            message: `Malformed batch: expected ${batch.updatesPerBatch * UPDATE_FIELDS} i32, got ${batch.updates.length}.`,
          });
          return;
        }
        this.latestBatch.set(batch);
        this.batchSubject.next(batch);
        break;
      }
      case 'paused':
        if (data.runId !== this.currentRunId) return;
        this.status.set('paused');
        break;
      case 'resumed':
        if (data.runId !== this.currentRunId) return;
        this.status.set('running');
        break;
      case 'stopped':
        // No runId on `stopped` by protocol; it is authoritative only when
        // we are not mid-init for a newer run.
        if (this.status() === 'initializing') return;
        this.status.set('idle');
        this.symbols.set(null);
        this.latestBatch.set(null);
        break;
      case 'error': {
        if (data.runId !== null && data.runId !== this.currentRunId) return;
        this.clearInitWatchdog();
        this.status.set('error');
        this.lastError.set(data.error);
        break;
      }
    }
  }

  /** Arms the init watchdog for the newest start; cancels any pending one
   * from a superseded run so it cannot fire after a newer run has started. */
  private armInitWatchdog(): void {
    this.clearInitWatchdog();
    // Liveness backstop: a hung fetch/instantiate/silently-wedged worker
    // would otherwise leave status 'initializing' forever (an eternal
    // spinner is neither a readable error nor meaningful).
    this.initWatchdog = setTimeout(() => {
      this.initWatchdog = null;
      if (this.status() === 'initializing') {
        this.status.set('error');
        this.lastError.set({
          kind: 'wasm-instantiate-failed',
          message:
            `The Wasm generator did not finish initializing within ${INIT_WATCHDOG_MS / 1000} s. ` +
            'Check the network / worker in DevTools and retry.',
        });
      }
    }, INIT_WATCHDOG_MS);
  }

  private clearInitWatchdog(): void {
    if (this.initWatchdog !== null) {
      clearTimeout(this.initWatchdog);
      this.initWatchdog = null;
    }
  }

  /** Defense in depth at the protocol boundary (the settings form validates
   * too; a bad value must not reach wasm). No clamping: a silently-clamped
   * value would diverge from what the form displayed. Throws RangeError
   * synchronously. Ranges come from SETTINGS_RANGES (single source of truth)
   * so the form and the producer cannot drift. */
  private validateSettings(s: ProducerSettings): void {
    const keys = Object.keys(SETTINGS_RANGES) as Array<keyof typeof SETTINGS_RANGES>;
    for (const key of keys) {
      const value = s[key];
      const { min, max } = SETTINGS_RANGES[key];
      if (!Number.isInteger(value) || value < min || value > max) {
        throw new RangeError(
          `invalid settings: ${key} must be an integer in ${min}..${max} (got ${value})`,
        );
      }
    }
  }
}
