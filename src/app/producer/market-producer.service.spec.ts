import { TestBed } from '@angular/core/testing';
import { MarketProducerService, PRODUCER_WORKER_FACTORY } from './market-producer.service';
import {
  UPDATE_FIELDS,
  type BatchEvent,
  type ProducerCommand,
  type ProducerEvent,
  type ProducerSettings,
} from './producer-protocol';

const VALID: ProducerSettings = { instrumentCount: 5, updatesPerBatch: 100, batchIntervalMs: 500 };

/** A well-formed Int32Array of `updatesPerBatch` 7-field updates. Fixed
 * (deterministic) values so assertions are exact. `runId` varies the price so
 * different runs' batches are distinguishable. */
function makeBatch(runId: number, updatesPerBatch: number): Int32Array {
  const updates = new Int32Array(updatesPerBatch * UPDATE_FIELDS);
  for (let i = 0; i < updatesPerBatch; i++) {
    const o = i * UPDATE_FIELDS;
    updates[o] = 0; // symbolIndex
    updates[o + 1] = 10200 + runId; // priceCents
    updates[o + 2] = 10; // tradeQuantity
    updates[o + 3] = 10190 + runId; // bidCents
    updates[o + 4] = 10210 + runId; // askCents
    updates[o + 5] = 50; // bidQuantity
    updates[o + 6] = 40; // askQuantity
  }
  return updates;
}

type OnCommand = (cmd: ProducerCommand, fake: FakeWorker) => void;

/** A test double implementing just the Worker surface the service uses
 * (postMessage/terminate/onmessage/onerror). Scriptable via `onCommand` so
 * tests simulate worker-side behavior deterministically (no real timers, wasm,
 * or network). */
class FakeWorker {
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onerror: ((ev: { message: string }) => void) | null = null;
  terminated = false;
  readonly commands: ProducerCommand[] = [];
  onCommand: OnCommand | null = null;
  private latestRunId: number | null = null;
  private latestSettings: ProducerSettings | null = null;

  postMessage(cmd: ProducerCommand): void {
    this.commands.push(cmd);
    if (cmd.type === 'start') {
      this.latestRunId = cmd.runId;
      this.latestSettings = cmd.settings;
    }
    this.onCommand?.(cmd, this);
  }

  terminate(): void {
    this.terminated = true;
  }

  // --- test helpers -------------------------------------------------------
  emit(event: ProducerEvent): void {
    this.onmessage?.({ data: event });
  }

  crash(message: string): void {
    this.onerror?.({ message });
  }

  /** Emit a `ready` for the latest start, with N symbols (default N=instrumentCount). */
  emitReady(symbols?: string[]): void {
    if (this.latestRunId === null || !this.latestSettings) return;
    const n = this.latestSettings.instrumentCount;
    const list = symbols ?? Array.from({ length: n }, (_, i) => `SYM${i + 1}`);
    this.emit({ type: 'ready', symbols: list, runId: this.latestRunId });
  }

  /** Emit a well-formed batch tagged with the given runId (default latest). */
  emitBatch(runId?: number): void {
    const rid = runId ?? this.latestRunId;
    const n = this.latestSettings?.updatesPerBatch ?? 100;
    if (rid === null) return;
    this.emit({ type: 'batch', runId: rid, updates: makeBatch(rid, n), updatesPerBatch: n });
  }
}

/** Happy-path default: a `start` immediately emits `ready`. */
const autoReady: OnCommand = (cmd, fake) => {
  if (cmd.type === 'start') fake.emitReady();
};

/** Build a fresh TestBed with the service wired to a controllable FakeWorker.
 * Called exactly once per `it` (TestBed auto-resets between tests). */
function setup(onCommand: OnCommand = autoReady): {
  service: MarketProducerService;
  fake: FakeWorker;
  factoryCalls: () => number;
} {
  const fake = new FakeWorker();
  fake.onCommand = onCommand;
  let calls = 0;
  TestBed.configureTestingModule({
    providers: [
      {
        provide: PRODUCER_WORKER_FACTORY,
        useValue: () => {
          calls++;
          return fake;
        },
      },
    ],
  });
  const service = TestBed.inject(MarketProducerService);
  return { service, fake, factoryCalls: () => calls };
}

describe('MarketProducerService', () => {
  it('lifecycle: reuses a single worker across three runs (one producer instance)', () => {
    const { service, fake, factoryCalls } = setup();

    service.start(VALID);
    service.start(VALID);
    service.start(VALID);

    expect(factoryCalls()).toBe(1); // one worker for three runs
    const starts = fake.commands.filter((c) => c.type === 'start');
    expect(starts.length).toBe(3); // the same fake received every start
    // re-injecting in the same injector returns the same root singleton
    expect(TestBed.inject(MarketProducerService)).toBe(service);
  });

  it('stop keeps the worker alive; destroy terminates it and resets state', () => {
    const { service, fake } = setup();
    service.start(VALID);
    service.pause();
    service.resume();
    service.stop();
    expect(service.status()).toBe('idle');
    expect(fake.terminated).toBe(false); // stop does not kill the worker

    service.destroy();
    expect(fake.terminated).toBe(true);
    expect(service.status()).toBe('idle');
    expect(service.symbols()).toBeNull();
    expect(service.latestBatch()).toBeNull();
    expect(service.lastError()).toBeNull();
  });

  it('stop during initializing: a late ready/batch of the stopped run cannot resurrect it', () => {
    const { service, fake } = setup(() => {
      // ready is deferred — the wasm load is still in flight (slow init).
    });

    const run1 = service.start(VALID);
    expect(service.status()).toBe('initializing');

    // The user stops while initialization is still pending.
    service.stop();
    expect(service.status()).toBe('idle');

    // The in-flight load finally resolves and posts ready(run1). The stopped
    // run's identity was dropped, so the run-id guard must swallow it — no
    // resurrection to 'running'.
    fake.emit({ type: 'ready', symbols: ['LATE'], runId: run1 });
    expect(service.status()).toBe('idle');
    expect(service.symbols()).toBeNull();

    // A batch tagged with the stopped run is likewise dropped.
    const seen: BatchEvent[] = [];
    service.batches().subscribe((b) => seen.push(b));
    fake.emitBatch(run1);
    expect(seen.length).toBe(0);

    // retry() is a no-op after a stop: no run/error to act on.
    service.retry();
    expect(service.status()).toBe('idle');
    expect(fake.commands.filter((c) => c.type === 'stop').length).toBe(1);
  });

  it('pause/resume: commands, status, batch delivery, and stale-run drop', () => {
    const { service, fake } = setup();

    const run1 = service.start(VALID);
    expect(service.status()).toBe('running');

    const seen: BatchEvent[] = [];
    service.batches().subscribe((b) => seen.push(b));

    fake.emitBatch(run1);
    expect(seen.length).toBe(1);

    service.pause();
    expect(fake.commands.some((c) => c.type === 'pause')).toBe(true);
    expect(service.status()).toBe('paused');

    service.resume();
    expect(fake.commands.some((c) => c.type === 'resume')).toBe(true);
    expect(service.status()).toBe('running');

    // a run1 batch still tagged with the current run is delivered
    fake.emitBatch(run1);
    expect(seen.length).toBe(2);

    // start run 2; the SAME subscriber now only sees run2's batches. A batch
    // still tagged run1 races in after run2 started → must be dropped.
    const run2 = service.start(VALID);
    fake.emitReady();
    expect(run2).toBe(2);
    fake.emitBatch(run1);
    expect(seen.length).toBe(2); // dropped
  });

  it("stale-run rejection: a superseded run's batch is never delivered", () => {
    // run 1's ready is immediate; run 2's ready is DEFERRED (driven manually)
    // so the stale run-1 batch can race in while run 2 is still 'initializing'.
    const { service, fake } = setup((cmd, f) => {
      if (cmd.type === 'start' && service.currentRunId === 1) f.emitReady();
    });

    const run1 = service.start(VALID);
    expect(service.status()).toBe('running');

    const seen: BatchEvent[] = [];
    service.batches().subscribe((b) => seen.push(b));

    fake.emitBatch(run1);
    fake.emitBatch(run1);
    expect(seen.length).toBe(2);

    const run2 = service.start(VALID);
    expect(run2).toBe(2);
    expect(service.currentRunId).toBe(2);
    expect(service.status()).toBe('initializing');

    // the superseded run's last batch, still in flight: never delivered
    fake.emitBatch(run1);
    expect(seen.length).toBe(2); // unchanged — dropped
    expect(service.latestBatch()).toBeNull(); // cleared on start

    // run 2 becomes live and its batch is delivered
    fake.emitReady();
    expect(service.status()).toBe('running');
    fake.emitBatch(run2);
    expect(seen.length).toBe(3);
    expect(service.currentRunId).toBe(2);
  });

  it('start while paused starts a new run (Apply-while-paused)', () => {
    const { service } = setup();

    service.start(VALID);
    expect(service.status()).toBe('running');
    service.pause();
    expect(service.status()).toBe('paused');

    const run2 = service.start(VALID);
    expect(run2).toBe(2);
    expect(service.currentRunId).toBe(2);
    expect(service.status()).toBe('running'); // not 'paused'
  });

  it('init error (wasm-fetch-failed): status error, lastError set, a new start clears it', () => {
    let errored = false; // only the first start fails; the retry's start does not
    const { service, fake } = setup((cmd, f) => {
      if (cmd.type === 'start' && !errored) {
        errored = true;
        f.emit({
          type: 'error',
          error: {
            kind: 'wasm-fetch-failed',
            message: 'Could not load market_wasm_bg.wasm (HTTP 404).',
          },
          runId: service.currentRunId,
        });
      }
    });

    service.start(VALID);
    expect(service.status()).toBe('error');
    expect(service.lastError()?.kind).toBe('wasm-fetch-failed');
    expect(service.symbols()).toBeNull();

    const seen: BatchEvent[] = [];
    service.batches().subscribe((b) => seen.push(b));
    expect(seen.length).toBe(0);

    // retry path: a fresh start clears lastError and re-enters initializing
    service.start(VALID);
    expect(service.status()).toBe('initializing');
    expect(service.lastError()).toBeNull();
    expect(fake.commands.filter((c) => c.type === 'start').length).toBe(2);
  });

  it('worker crash: status error, lastError kind worker-crashed, message propagated', () => {
    const { service, fake } = setup();
    service.start(VALID);
    fake.crash('boom');
    expect(service.status()).toBe('error');
    expect(service.lastError()?.kind).toBe('worker-crashed');
    expect(service.lastError()?.message).toContain('boom');
  });

  it('a crashed worker is terminated and replaced on the next start (worker-crashed recovery)', () => {
    // Each factory call yields a DISTINCT worker so a re-start after a crash
    // must create a fresh one rather than reuse the dead worker. Each worker
    // emits `ready` when it receives its `start` (happy path).
    const workers: FakeWorker[] = [];
    TestBed.configureTestingModule({
      providers: [
        {
          provide: PRODUCER_WORKER_FACTORY,
          useValue: () => {
            const w = new FakeWorker();
            w.onCommand = (cmd, f) => {
              if (cmd.type === 'start') f.emitReady();
            };
            workers.push(w);
            return w;
          },
        },
      ],
    });
    const service = TestBed.inject(MarketProducerService);

    // run 1 comes up, then the worker crashes.
    service.start(VALID);
    const dead = workers[0];
    expect(service.status()).toBe('running');
    dead.crash('oom');
    expect(service.lastError()?.kind).toBe('worker-crashed');

    // a new start must NOT post to the dead worker — a postMessage to a dead
    // worker is a no-op, so the run would hang in 'initializing' until the
    // watchdog mislabels it. Instead the corpse is terminated and a fresh
    // worker is created.
    const run2 = service.start(VALID);
    expect(dead.terminated).toBe(true); // the crashed worker was cleaned up
    expect(workers.length).toBe(2); // a new worker was created
    const fresh = workers[1];
    expect(run2).toBe(2);
    // the new start command reached the fresh worker, not the dead one
    expect(fresh.commands.some((c) => c.type === 'start')).toBe(true);
    expect(dead.commands.filter((c) => c.type === 'start').length).toBe(1); // only run 1
    expect(service.status()).toBe('running');
  });

  it('settings validation: invalid settings throw synchronously; valid pass unchanged', () => {
    const { service, fake } = setup();

    expect(() =>
      service.start({ instrumentCount: 0, updatesPerBatch: 100, batchIntervalMs: 500 }),
    ).toThrow(RangeError);
    expect(() =>
      service.start({ instrumentCount: 5, updatesPerBatch: 100000, batchIntervalMs: 500 }),
    ).toThrow(RangeError);
    expect(() =>
      service.start({ instrumentCount: 5, updatesPerBatch: 100, batchIntervalMs: 1 }),
    ).toThrow(RangeError);

    service.start(VALID);
    const start = fake.commands.find((c) => c.type === 'start') as Extract<
      ProducerCommand,
      { type: 'start' }
    >;
    expect(start.settings).toEqual(VALID);
    expect(start.wasmBase).toMatch(/\/wasm\/$/);
    expect(service.currentRunId).toBe(1); // invalid starts did not advance the counter
  });

  it('batch payload integrity: a genuine Int32Array of length updatesPerBatch * 7', () => {
    const { service, fake } = setup();
    service.start(VALID);
    const seen: BatchEvent[] = [];
    service.batches().subscribe((b) => seen.push(b));
    fake.emitBatch(1);
    expect(seen.length).toBe(1);
    const b = seen[0];
    expect(b.updates).toBeInstanceOf(Int32Array);
    expect(b.updates.length).toBe(VALID.updatesPerBatch * UPDATE_FIELDS);
    expect(b.updatesPerBatch).toBe(VALID.updatesPerBatch);
  });

  it("start race: a superseded run's ready cannot clobber the active run (S2a)", () => {
    const { service, fake } = setup(() => {
      // ready is deferred in both starts; the test drives it manually.
    });

    service.start(VALID); // run 1, stays initializing
    service.start(VALID); // run 2
    expect(service.currentRunId).toBe(2);

    // the stray ready(run1) is dropped by the run-id guard
    fake.emit({ type: 'ready', symbols: ['A1', 'B1'], runId: 1 });
    expect(service.symbols()).toBeNull();
    expect(service.status()).toBe('initializing');

    // ready(run2) → running with run2's symbols
    fake.emit({ type: 'ready', symbols: ['A2', 'B2', 'C2', 'D2', 'E2'], runId: 2 });
    expect(service.status()).toBe('running');
    expect(service.symbols()).toEqual(['A2', 'B2', 'C2', 'D2', 'E2']);
  });

  it('init watchdog: a hung initializing becomes a readable error (S2b)', () => {
    vi.useFakeTimers();
    const { service } = setup(() => {
      // emit neither ready nor error — a hung fetch/instantiate
    });
    service.start(VALID);
    expect(service.status()).toBe('initializing');

    vi.advanceTimersByTime(10_000);
    expect(service.status()).toBe('error');
    expect(service.lastError()?.kind).toBe('wasm-instantiate-failed');
    expect(service.lastError()?.message).toMatch(/did not finish initializing within 10 s/i);
    vi.useRealTimers();
  });

  it('init watchdog: ready cancels it, so it never fires (S2b)', () => {
    vi.useFakeTimers();
    const { service, fake } = setup(() => {
      // ready is deferred; the test emits it after a partial wait.
    });
    const runId = service.start(VALID);
    vi.advanceTimersByTime(3_000);
    fake.emit({ type: 'ready', symbols: ['X'], runId });
    vi.advanceTimersByTime(10_000);
    expect(service.status()).toBe('running'); // watchdog did not fire
    vi.useRealTimers();
  });

  it('retry(): init-kind error re-sends start with a fresh run id (S3a)', () => {
    let errored = false; // only the first start fails; the retry's start does not
    const { service, fake } = setup((cmd, f) => {
      if (cmd.type === 'start' && !errored) {
        errored = true;
        f.emit({
          type: 'error',
          error: { kind: 'wasm-fetch-failed', message: 'nope' },
          runId: service.currentRunId,
        });
      }
    });
    service.start(VALID);
    expect(service.status()).toBe('error');
    const before = service.currentRunId;
    service.retry();
    expect(service.status()).toBe('initializing');
    expect(service.currentRunId).toBe(before! + 1);
    expect(fake.commands.filter((c) => c.type === 'start').length).toBe(2);
  });

  it('retry(): generation-failed is a no-op (S3b)', () => {
    const { service, fake } = setup((cmd, f) => {
      if (cmd.type === 'start') {
        f.emitReady();
        f.emit({
          type: 'error',
          error: { kind: 'generation-failed', message: 'mid-run fatal' },
          runId: service.currentRunId,
        });
      }
    });
    service.start(VALID);
    expect(service.status()).toBe('error');
    const before = service.currentRunId;
    const cmdsBefore = fake.commands.length;
    service.retry();
    expect(service.status()).toBe('error'); // unchanged
    expect(service.currentRunId).toBe(before); // unchanged
    expect(fake.commands.length).toBe(cmdsBefore); // no new command
  });

  it('retry(): status not error is a no-op (S3c)', () => {
    const { service, fake } = setup();
    service.start(VALID);
    expect(service.status()).toBe('running');
    const cmdsBefore = fake.commands.length;
    service.retry();
    expect(service.status()).toBe('running');
    expect(fake.commands.length).toBe(cmdsBefore);
  });

  it("apply reset: start() clears the previous run's symbols/latestBatch synchronously (C1)", () => {
    const { service, fake } = setup(() => {
      // ready is deferred; the test drives it.
    });

    service.start(VALID);
    fake.emit({ type: 'ready', symbols: ['ALFA', 'BETA'], runId: 1 });
    expect(service.status()).toBe('running');
    fake.emitBatch(1);
    expect(service.latestBatch()).not.toBeNull();
    expect(service.symbols()).toEqual(['ALFA', 'BETA']);

    // start run 2 (ready deferred) — previous run's rows are gone immediately
    service.start(VALID);
    expect(service.symbols()).toBeNull();
    expect(service.latestBatch()).toBeNull();
    expect(service.status()).toBe('initializing');

    // run 2 becomes live
    fake.emit({ type: 'ready', symbols: ['GAMMA', 'DELTA'], runId: 2 });
    expect(service.symbols()).toEqual(['GAMMA', 'DELTA']);
    fake.emitBatch(2);
    expect(service.latestBatch()).not.toBeNull();
  });
});
