import { DestroyRef, Injectable, inject, signal } from '@angular/core';
import { MarketProducerService } from '../producer/market-producer.service';
import { MetricsAggregator, type InstrumentMetrics } from './metrics-aggregator';

/** Paint cap: at most 10 renders/s regardless of batch rate.
 *  Aggregation is NOT throttled — every batch is folded when it arrives. */
const RENDER_INTERVAL_MS = 100;

@Injectable({ providedIn: 'root' })
export class DashboardMetricsService {
  /** Re-expose the producer so templates/components use one entry point. */
  readonly producer = inject(MarketProducerService);
  /** Symbols of the active run (null until ready) — drives the rows. */
  readonly symbols = this.producer.symbols;
  /** Live metric rows (in symbols order); [] until the first publish. */
  readonly metrics = signal<InstrumentMetrics[]>([]);

  private readonly aggregator = new MetricsAggregator();
  private readonly batchCount = signal(0); // bumped per folded batch
  private renderedVersion = -1;
  private renderedSymbolsKey: string | null = null;
  /** Run id of the last publish; -1 sentinel (run ids start at 1). The
   *  Apply-reset key (C1): republish when the run id changes even if the
   *  symbols are identical — see the decision record below. */
  private renderedRunId = -1;

  constructor() {
    const destroyRef = inject(DestroyRef);
    // AGGREGATE: every batch, synchronously, per arrival. No operators.
    this.producer.batches().subscribe({
      next: (b) => {
        this.aggregator.ingest(b.runId, b.updates);
        this.batchCount.update((n) => n + 1);
      },
    });
    // THROTTLED PUBLISH: at most once per interval.
    const timer = setInterval(() => this.publishIfChanged(), RENDER_INTERVAL_MS);
    destroyRef.onDestroy(() => clearInterval(timer));
  }

  private symbolsKey(s: string[] | null): string {
    // \u0000-joined: a symbol containing spaces cannot collide with the join
    return s === null ? 'null' : s.join('\u0000');
  }

  private publishIfChanged(): void {
    const s = this.producer.symbols();
    const key = this.symbolsKey(s);
    // Apply-reset (C1): when the run id advanced since the last publish,
    // drop any aggregates still holding a strictly OLDER run so the table
    // shows empty/zero rows — not the previous run's numbers — for the
    // window between Apply and the first new-run batch. adopt() is
    // idempotent and only clears when the folded run is strictly older
    // than currentRunId, so it never wipes a new-run batch that already
    // landed (ingest already ran). This is what makes the "no stale
    // previous-run row survives > 100 ms after Apply" invariant hold even
    // when the new run's symbol list is identical to the old one (the
    // symbols key alone would not fire in that case).
    const runId = this.producer.currentRunId ?? -1;
    if (runId !== this.renderedRunId && runId >= 0) {
      this.aggregator.adopt(runId);
    }
    // Republish on a new batch, a symbols change, OR a run-id change
    // (currentRunId is null before the first start and bumps monotonically
    // on every start — Part 2).
    if (
      this.batchCount() !== this.renderedVersion ||
      key !== this.renderedSymbolsKey ||
      runId !== this.renderedRunId
    ) {
      this.renderedVersion = this.batchCount();
      this.renderedSymbolsKey = key;
      this.renderedRunId = runId;
      this.metrics.set(this.aggregator.metrics(s ?? []));
    }
  }
}
