import { createEnvironmentInjector, EnvironmentInjector, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Subject, filter, type Observable } from 'rxjs';
import { MarketProducerService } from '../producer/market-producer.service';
import type { BatchEvent, ProducerError, ProducerStatus } from '../producer/producer-protocol';
import { DashboardMetricsService } from './dashboard-metrics.service';

// Minimal fake producer — mirrors Part 2's public surface the service
// consumes (signals + a batches() Subject the spec emits into). Keeps the
// spec honest about the C1 Apply-reset contract: start() bumps currentRunId
// and clears symbols synchronously.
class FakeProducer {
  status = signal<ProducerStatus>('running');
  symbols = signal<string[] | null>(['ALFA', 'BETA']);
  lastError = signal<ProducerError | null>(null);
  private _currentRunId = 1;
  get currentRunId(): number | null {
    return this._currentRunId;
  }
  private readonly subject = new Subject<BatchEvent>();
  /** Mirrors the real service's stale-run guard: a consumer never sees a
   *  batch whose runId is not the current one (Part 2, market-producer
   *  .batches()). Without this filter the "stale run rejection" test below
   *  would be vacuous — the aggregator's own run-id keying would mask the
   *  guard's absence. */
  batches(): Observable<BatchEvent> {
    return this.subject.asObservable().pipe(
      filter((b) => b.runId === this._currentRunId),
    );
  }
  pause() {}
  resume() {}
  stop() {}
  retry() {}
  startWithDefaults(): number {
    return this.start();
  }
  start(): number {
    this._currentRunId += 1;
    this.symbols.set(null);
    return this._currentRunId;
  }
  /** spec helper: simulate the worker's `ready` for the current run */
  ready(symbols: string[]): void {
    this.symbols.set(symbols);
  }
  /** spec helper: emit a batch through the same path the real service uses */
  emitBatch(runId: number, updates: Int32Array, n: number): void {
    this.subject.next({ runId, updates, updatesPerBatch: n });
  }
}

/** One 7-field update: [symIdx, price, qty, bid, ask, bidQty, askQty]. */
function update(
  symIdx: number,
  price: number,
  qty: number,
  bid: number,
  ask: number,
  bidQty: number,
  askQty: number,
): Int32Array {
  return new Int32Array([symIdx, price, qty, bid, ask, bidQty, askQty]);
}

describe('DashboardMetricsService', () => {
  let fake: FakeProducer;
  let service: DashboardMetricsService;

  beforeEach(() => {
    fake = new FakeProducer();
    vi.useFakeTimers();
    TestBed.configureTestingModule({
      providers: [DashboardMetricsService, { provide: MarketProducerService, useValue: fake }],
    });
    service = TestBed.inject(DashboardMetricsService);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('1. aggregates every batch into the signal across publishes', () => {
    // batch A: ALFA 10 @ 10000
    fake.emitBatch(1, update(0, 10000, 10, 9996, 10000, 500, 400), 1);
    vi.advanceTimersByTime(100);
    expect(service.metrics()[0].volume).toBe(10);
    expect(service.metrics()[0].lastPriceCents).toBe(10000);

    // batch B: ALFA 30 @ 10200
    fake.emitBatch(1, update(0, 10200, 30, 10196, 10200, 600, 400), 1);
    vi.advanceTimersByTime(100);
    expect(service.metrics()[0].volume).toBe(40);
    expect(service.metrics()[0].vwapCents).toBeCloseTo(10150, 6);
  });

  it('2. throttles publishes but aggregates every batch (no lost trades)', () => {
    // Count publishes: the throttle must coalesce the 5 batches into a single
    // set() on the next 100 ms tick (throttling renders, not aggregation).
    const setSpy = vi.spyOn(service.metrics, 'set');
    // 5 batches in one interval (no timer advance): 50 trades total
    for (let i = 0; i < 5; i++) {
      fake.emitBatch(1, update(0, 10000, 10, 9996, 10000, 500, 400), 1);
    }
    expect(service.metrics().length).toBe(0); // no republish mid-interval (still [])
    vi.advanceTimersByTime(100);
    expect(setSpy).toHaveBeenCalledTimes(1); // one publish
    expect(service.metrics()[0].volume).toBe(50); // all 5 batches aggregated
  });

  it('3. reflects a run change in the published signal', () => {
    // (a) C1 Apply-reset window: run-1 totals, then start() clears symbols
    fake.emitBatch(1, update(0, 10000, 10, 9996, 10000, 500, 400), 1);
    vi.advanceTimersByTime(100);
    expect(service.metrics()[0].volume).toBe(10);

    fake.start(); // run id -> 2, symbols cleared synchronously
    expect(fake.symbols()).toBeNull();
    vi.advanceTimersByTime(100);
    expect(service.metrics()).toEqual([]); // empty/zero rows, no stale row survives

    // (b) identical symbol list after ready (the adopt path): run id now 2
    fake.ready(['ALFA', 'BETA']);
    vi.advanceTimersByTime(100);
    // adopt(2) cleared run-1 aggregates -> zero rows before any run-2 batch
    expect(service.metrics()[0].volume).toBe(0);
    expect(service.metrics()[0].vwapCents).toBeNull();
    expect(service.metrics()[1].volume).toBe(0);

    // then a run-2 batch lands: only run 2 reflected
    fake.emitBatch(2, update(0, 11000, 7, 10996, 11000, 100, 100), 1);
    vi.advanceTimersByTime(100);
    expect(service.metrics()[0].volume).toBe(7);
    expect(service.metrics()[0].lastPriceCents).toBe(11000);
  });

  it('4. pause/resume freezes the aggregator (no batches -> no change)', () => {
    fake.emitBatch(1, update(0, 10000, 40, 9996, 10000, 500, 400), 1);
    vi.advanceTimersByTime(100);
    expect(service.metrics()[0].volume).toBe(40);

    // paused: no batches, several ticks -> totals freeze
    fake.status.set('paused');
    vi.advanceTimersByTime(400);
    expect(service.metrics()[0].volume).toBe(40);

    // resume: next run-1 batch continues from 40
    fake.status.set('running');
    fake.emitBatch(1, update(0, 10200, 30, 10196, 10200, 600, 400), 1);
    vi.advanceTimersByTime(100);
    expect(service.metrics()[0].volume).toBe(70);
  });

  it('5. a stale batch (foreign run id) does not corrupt the published metrics', () => {
    // run-1 state published
    fake.emitBatch(1, update(0, 10000, 10, 9996, 10000, 500, 400), 1);
    vi.advanceTimersByTime(100);
    const before = service.metrics()[0].volume;

    // A foreign (older) run-id batch. The producer's stale-run guard (mirrored
    // in the fake's batches() filter, as in the real service) drops it, so it
    // never reaches the aggregator: batchCount does not bump, the republish key
    // is unchanged, and run-1's published row is untouched.
    fake.emitBatch(0, update(0, 1, 1, 1, 2, 1, 1), 1);
    vi.advanceTimersByTime(100);
    // Volume must be EXACTLY run-1's 10 — not merged with the foreign batch's
    // 1, and not reset to it. `toBe(before)` fails if the guard is removed
    // (an unfiltered stream would let the stale batch reach the aggregator,
    // whose run-id keying would reset the row to the foreign run's value).
    expect(service.metrics()[0].volume).toBe(before);
  });

  it('6. destroy clears the interval (no leak)', () => {
    const fake2 = new FakeProducer();
    const env: EnvironmentInjector = createEnvironmentInjector(
      [DashboardMetricsService, { provide: MarketProducerService, useValue: fake2 }],
      TestBed.inject(EnvironmentInjector),
    );
    const svc = env.get(DashboardMetricsService);
    expect(svc).toBeInstanceOf(DashboardMetricsService);

    fake2.emitBatch(1, update(0, 10000, 10, 9996, 10000, 500, 400), 1);
    vi.advanceTimersByTime(100);
    expect(svc.metrics()[0].volume).toBe(10);

    // Destroy the service's owning injector -> DestroyRef fires clearInterval
    env.destroy();

    // A later batch folds (subscription alive) but the cleared interval must
    // NOT republish.
    fake2.emitBatch(1, update(0, 10200, 10, 10196, 10200, 600, 400), 1);
    vi.advanceTimersByTime(10_000);
    expect(svc.metrics()[0].volume).toBe(10); // not 20 -> interval cleared
  });
});
