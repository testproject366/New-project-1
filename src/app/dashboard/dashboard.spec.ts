import { signal } from '@angular/core';
import { TestBed, type ComponentFixture } from '@angular/core/testing';
import { Subject, filter, type Observable } from 'rxjs';
import { MarketProducerService } from '../producer/market-producer.service';
import type { BatchEvent, ProducerError, ProducerStatus } from '../producer/producer-protocol';
import { DashboardMetricsService } from '../metrics/dashboard-metrics.service';
import { DashboardComponent } from './dashboard';

// Fake producer (same double as the service spec) wired through the REAL
// DashboardMetricsService so the component consumes the real signal path.
class FakeProducer {
  status = signal<ProducerStatus>('running');
  symbols = signal<string[] | null>(['ALFA', 'BETA']);
  lastError = signal<ProducerError | null>(null);
  private _currentRunId = 1;
  get currentRunId(): number | null {
    return this._currentRunId;
  }
  private readonly subject = new Subject<BatchEvent>();
  /** Mirrors the real service's stale-run guard (batches() filters to the
   *  current run id) so the double stays honest with Part 2's contract. */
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
  ready(symbols: string[]): void {
    this.symbols.set(symbols);
  }
  emitBatch(runId: number, updates: Int32Array, n: number): void {
    this.subject.next({ runId, updates, updatesPerBatch: n });
  }
}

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

const UNAVAILABLE = '—';

/** Zoneless: a signal write from the 100 ms publish does NOT auto-run CD,
 *  so the DOM only reflects a publish after an explicit detectChanges. */
function render(fixture: ComponentFixture<DashboardComponent>): void {
  fixture.detectChanges();
}

function buttonByLabel(root: HTMLElement, label: string): HTMLButtonElement | undefined {
  return Array.from(root.querySelectorAll('button')).find(
    (b) => b.textContent?.trim() === label,
  );
}

describe('DashboardComponent', () => {
  let fake: FakeProducer;

  beforeEach(() => {
    fake = new FakeProducer();
    vi.useFakeTimers();
    TestBed.configureTestingModule({
      imports: [DashboardComponent],
      providers: [{ provide: MarketProducerService, useValue: fake }],
    });
    // Root-injected, so the component consumes the real signal path.
    TestBed.inject(DashboardMetricsService);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  function create(): {
    fixture: ComponentFixture<DashboardComponent>;
    el: HTMLElement;
    component: DashboardComponent;
  } {
    const fixture = TestBed.createComponent(DashboardComponent);
    fixture.detectChanges();
    return { fixture, el: fixture.nativeElement as HTMLElement, component: fixture.componentInstance };
  }

  it('1. renders "unavailable" before any batches (glyph —, volume 0)', () => {
    const { fixture, el } = create();
    vi.advanceTimersByTime(100);
    render(fixture);
    const rows = Array.from(el.querySelectorAll('tbody tr'));
    expect(rows.length).toBe(2);
    for (const tr of rows) {
      const cells = Array.from(tr.querySelectorAll('td')).map((td) => td.textContent?.trim());
      // [symbol, last, spread, volume, vwap, imbalance]
      expect(cells[1]).toBe(UNAVAILABLE); // last
      expect(cells[2]).toBe(UNAVAILABLE); // spread
      expect(cells[3]).toBe('0'); // volume renders 0, never the glyph
      expect(cells[4]).toBe(UNAVAILABLE); // vwap
      expect(cells[5]).toBe(UNAVAILABLE); // imbalance
    }
  });

  it('2. rows correspond 1:1 to the service symbols; empty state when symbols null', () => {
    const { fixture, el } = create();
    // after one batch, rows mirror symbols() in order
    fake.emitBatch(1, update(0, 10000, 10, 9996, 10000, 500, 400), 1);
    vi.advanceTimersByTime(100);
    render(fixture);
    const syms = Array.from(el.querySelectorAll('tbody tr')).map((tr) =>
      tr.querySelector('td.symbol')?.textContent?.trim(),
    );
    expect(syms).toEqual(['ALFA', 'BETA']);

    // sub-case: symbols null -> the @empty "No instruments yet" row
    fake.symbols.set(null);
    vi.advanceTimersByTime(100);
    render(fixture);
    expect(el.querySelector('td.muted')?.textContent?.trim()).toBe('No instruments yet');
    expect(el.querySelector('.symbol')).toBeNull();
  });

  it('3. Pause/Resume buttons appear per status and dispatch to the service', () => {
    const { fixture, el } = create();

    // running -> Pause only
    vi.advanceTimersByTime(100);
    render(fixture);
    expect(buttonByLabel(el, 'Pause')).toBeTruthy();
    expect(buttonByLabel(el, 'Resume')).toBeUndefined();

    const pauseSpy = vi.spyOn(fake, 'pause');
    buttonByLabel(el, 'Pause')!.click();
    expect(pauseSpy).toHaveBeenCalledTimes(1);

    // paused -> Resume only
    fake.status.set('paused');
    vi.advanceTimersByTime(100);
    render(fixture);
    expect(buttonByLabel(el, 'Resume')).toBeTruthy();
    expect(buttonByLabel(el, 'Pause')).toBeUndefined();

    const resumeSpy = vi.spyOn(fake, 'resume');
    buttonByLabel(el, 'Resume')!.click();
    expect(resumeSpy).toHaveBeenCalledTimes(1);

    // error / idle / initializing -> no Pause or Resume button at all
    for (const s of ['error', 'idle', 'initializing'] as ProducerStatus[]) {
      fake.status.set(s);
      vi.advanceTimersByTime(100);
      render(fixture);
      expect(buttonByLabel(el, 'Pause')).toBeUndefined();
      expect(buttonByLabel(el, 'Resume')).toBeUndefined();
    }
  });

  it('4. error banner (role=alert) when lastError is set, with a working Retry', () => {
    const { fixture, el } = create();
    fake.status.set('error');
    fake.lastError.set({ kind: 'wasm-fetch-failed', message: 'wasm 404' });
    vi.advanceTimersByTime(100);
    render(fixture);

    const banner = el.querySelector('.error-banner');
    expect(banner).toBeTruthy();
    expect(banner?.getAttribute('role')).toBe('alert');
    expect(banner?.textContent).toContain('wasm 404');

    const retrySpy = vi.spyOn(fake, 'retry');
    buttonByLabel(el, 'Retry')!.click();
    expect(retrySpy).toHaveBeenCalledTimes(1);

    // absent when there is no error (the service keeps lastError null outside
    // the error state, so the banner follows lastError, not status).
    fake.lastError.set(null);
    vi.advanceTimersByTime(100);
    render(fixture);
    expect(el.querySelector('.error-banner')).toBeNull();
  });

  it('5. renders the worked-example metric values end-to-end (format check)', () => {
    const { fixture, el } = create();
    // §1 worked example: 10 @ 10000 then 30 @ 10200, snapshot 10196/10200, 600/400
    fake.emitBatch(1, update(0, 10000, 10, 9996, 10000, 500, 400), 1);
    fake.emitBatch(1, update(0, 10200, 30, 10196, 10200, 600, 400), 1);
    vi.advanceTimersByTime(100);
    render(fixture);

    const tr = Array.from(el.querySelectorAll('tbody tr')).find(
      (r) => r.querySelector('td.symbol')?.textContent?.trim() === 'ALFA',
    )!;
    const cells = Array.from(tr.querySelectorAll('td')).map((td) => td.textContent?.trim());
    // [symbol, last, spread, volume, vwap, imbalance]
    expect(cells[1]).toBe('$102.00'); // last
    expect(cells[2]).toBe('$0.04'); // spread
    expect(cells[3]).toBe('40'); // volume (bare integer)
    expect(cells[4]).toBe('$101.50'); // vwap
    expect(cells[5]).toBe('+0.20'); // imbalance: signed, 2 decimals
  });
});
