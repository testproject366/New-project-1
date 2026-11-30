import { UPDATE_FIELDS } from '../producer/producer-protocol';

/** One metric row, reduced to display-ready form. `lastPriceCents`,
 *  `spreadCents`, `vwapCents`, `imbalance` are null before the first
 *  update for that instrument (or on zero denominators). `volume` is 0
 *  until the first trade — it is never null (task: "zero volume"). */
export interface InstrumentMetrics {
  symbol: string;
  lastPriceCents: number | null;
  spreadCents: number | null; // ask − bid, latest snapshot
  volume: number; // cumulative, 0 until first trade
  vwapCents: number | null; // sum(price×qty)/sum(qty), null when volume 0
  imbalance: number | null; // (bidQty−askQty)/(bidQty+askQty), latest snapshot
}

interface Aggregate {
  volume: number; // Σ tradeQuantity
  priceTimesQty: number; // Σ priceCents × tradeQuantity — integer cents;
  //   exact in double for any realistic run (worst
  //   product ≪ 2^53)
  lastPriceCents: number | null;
  bidCents: number | null; // latest book snapshot fields (not cumulative)
  askCents: number | null;
  bidQty: number | null;
  askQty: number | null;
}

export class MetricsAggregator {
  private runId: number | null = null;
  private readonly aggregates = new Map<number, Aggregate>(); // symbolIndex → agg

  /** Fold one batch. On a NEW run id, resets state first (this reset IS
   *  the Apply/new-run semantics — the service never sends an explicit
   *  reset; a run-id change is the only reset trigger). Batches of a run
   *  id the aggregator has not seen are accepted; batches of an
   *  OLDER-than-current run id can only occur out-of-band (the service
   *  already drops them) — ingest is a pure fold, so the service's guard
   *  is the primary stale-run defense and this class's run-id handling
   *  is defense in depth. */
  ingest(runId: number, updates: Int32Array): void {
    if (runId !== this.runId) {
      this.runId = runId;
      this.aggregates.clear();
    }
    for (let i = 0; i + UPDATE_FIELDS <= updates.length; i += UPDATE_FIELDS) {
      this.ingestUpdate(updates.subarray(i, i + UPDATE_FIELDS));
    }
  }

  private ingestUpdate(u: Int32Array): void {
    const [symbolIndex, priceCents, tradeQuantity, bidCents, askCents, bidQuantity, askQuantity] =
      u;
    const agg = this.aggregates.get(symbolIndex) ?? {
      volume: 0,
      priceTimesQty: 0,
      lastPriceCents: null,
      bidCents: null,
      askCents: null,
      bidQty: null,
      askQty: null,
    };
    agg.volume += tradeQuantity; // trade qty only — book qty excluded
    agg.priceTimesQty += priceCents * tradeQuantity;
    agg.lastPriceCents = priceCents; // latest trade wins
    agg.bidCents = bidCents; // latest snapshot wins
    agg.askCents = askCents;
    agg.bidQty = bidQuantity;
    agg.askQty = askQuantity;
    this.aggregates.set(symbolIndex, agg);
  }

  /** Derive display-ready metrics for every symbol, in symbolIndex
   *  order. An instrument with no update yet yields the all-null shape
   *  (volume 0) so the table renders "unavailable"/0 rows.
   *
   *  The update protocol carries no symbol name — only `symbolIndex` — so
   *  the caller's `symbols[i]` IS instrument i. That alignment holds today
   *  (the wasm `symbols()` table is index-ordered and fixed for a run); if
   *  a future change ever sorts or reshuffles the display order, rows must
   *  be mapped through the generator's index, not the display position. */
  metrics(symbols: string[]): InstrumentMetrics[] {
    return symbols.map((symbol, i) => {
      const a = this.aggregates.get(i);
      if (!a) {
        return {
          symbol,
          lastPriceCents: null,
          spreadCents: null,
          volume: 0,
          vwapCents: null,
          imbalance: null,
        };
      }
      const spreadCents =
        a.bidCents !== null && a.askCents !== null ? a.askCents - a.bidCents : null;
      const vwapCents = a.volume > 0 ? a.priceTimesQty / a.volume : null;
      const denom = a.bidQty !== null && a.askQty !== null ? a.bidQty + a.askQty : null;
      const imbalance = denom !== null && denom > 0 ? (a.bidQty! - a.askQty!) / denom : null;
      return {
        symbol,
        lastPriceCents: a.lastPriceCents,
        spreadCents,
        volume: a.volume,
        vwapCents,
        imbalance,
      };
    });
  }

  /** True once at least one update for the current run has been folded. */
  hasData(): boolean {
    return this.runId !== null && this.aggregates.size > 0;
  }

  /** Test hook / defensive full reset (no production caller — the
   *  run-id change is the only reset trigger in the app flow). */
  reset(): void {
    this.runId = null;
    this.aggregates.clear();
  }

  /**
   * A run-id change was observed on the main thread (the producer's
   * `currentRunId` advanced) but no new-run batch has been folded yet.
   * Clear any aggregates from a STRICTLY OLDER run so the display shows
   * empty/zero rows — not the previous run's numbers — during the window
   * between Apply (run-id bumps) and the first new-run batch.
   *
   * Idempotent and race-safe: it only clears when the folded run
   * (`this.runId`) is strictly older than `runId`. If a new-run batch was
   * already folded (`this.runId === runId`) it is a no-op — so it can
   * never wipe a batch that already landed. Called from the render
   * coalescer (see `DashboardMetricsService`); the normal reset-on-
   * `ingest` path is unchanged and remains the primary mechanism.
   */
  adopt(runId: number): void {
    if (this.runId !== null && this.runId < runId) {
      this.runId = null; // next ingest() re-runs the normal reset-and-set
      this.aggregates.clear();
    }
  }
}
