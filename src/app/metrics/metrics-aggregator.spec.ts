import { MetricsAggregator, type InstrumentMetrics } from './metrics-aggregator';

/** One update: [symbolIndex, priceCents, tradeQuantity, bidCents, askCents,
 * bidQuantity, askQuantity]. */
type Update = [number, number, number, number, number, number, number];

function batch(runId: number, ...updates: Update[]): { runId: number; updates: Int32Array } {
  return { runId, updates: new Int32Array(updates.flat()) };
}

/** The "never NaN/Infinity" guard at the data layer: no numeric field of a
 *  row may be NaN or infinite (null is allowed — it is the "unavailable"
 *  shape). */
function expectNoNaN(row: InstrumentMetrics): void {
  for (const v of [row.lastPriceCents, row.spreadCents, row.volume, row.vwapCents, row.imbalance]) {
    expect(Number.isNaN(v)).toBe(false);
    if (typeof v === 'number') {
      expect(Number.isFinite(v)).toBe(true);
    }
  }
}

const EMPTY_ROW = {
  symbol: '',
  lastPriceCents: null,
  spreadCents: null,
  volume: 0,
  vwapCents: null,
  imbalance: null,
};

describe('MetricsAggregator', () => {
  it('worked example (task values): last, volume, VWAP, spread, imbalance', () => {
    const agg = new MetricsAggregator();
    agg.ingest(1, batch(1, [0, 10000, 10, 9996, 10000, 500, 400], [0, 10200, 30, 10196, 10200, 600, 400]).updates);
    const [row] = agg.metrics(['ALFA']);
    expect(row.lastPriceCents).toBe(10200);
    expect(row.volume).toBe(40);
    // (10000×10 + 10200×30) / 40 = 10150 exactly
    expect(row.vwapCents).toBeCloseTo(10150, 6);
    expect(row.spreadCents).toBe(4); // 10200 − 10196
    expect(row.imbalance).toBeCloseTo(0.2, 9); // (600−400)/(600+400)
  });

  it('VWAP is quantity-weighted, not a plain average', () => {
    const agg = new MetricsAggregator();
    agg.ingest(1, batch(1, [0, 10000, 10, 9990, 10010, 0, 0], [0, 11000, 30, 10990, 11010, 0, 0]).updates);
    // (10000×10 + 11000×30) / 40 = 10750 — a plain average would give 10500
    expect(agg.metrics(['ALFA'])[0].vwapCents).toBeCloseTo(10750, 6);
  });

  it('zero denominator → imbalance null (not NaN); one-sided book → −1', () => {
    const agg = new MetricsAggregator();
    agg.ingest(1, batch(1, [0, 10000, 10, 9996, 10000, 0, 0]).updates);
    const bothZero = agg.metrics(['A'])[0];
    expect(bothZero.imbalance).toBeNull();
    expect(Number.isNaN(bothZero.imbalance)).toBe(false);

    const agg2 = new MetricsAggregator();
    agg2.ingest(1, batch(1, [0, 10000, 10, 9996, 10000, 0, 500]).updates);
    expect(agg2.metrics(['A'])[0].imbalance).toBeCloseTo(-1, 9); // bidQty 0, askQty 500
  });

  it('no data → all-null rows with zero volume, no NaN anywhere', () => {
    const agg = new MetricsAggregator();
    const rows = agg.metrics(['A', 'B']);
    for (const row of rows) {
      expect(row).toEqual({ ...EMPTY_ROW, symbol: row.symbol });
      expectNoNaN(row);
    }
  });

  it('isolation between instruments: folding one symbol does not touch the other', () => {
    const agg = new MetricsAggregator();
    agg.ingest(1, batch(1, [0, 10000, 1000, 9990, 10010, 500, 400]).updates);
    const [a1, b1] = agg.metrics(['A', 'B']);
    expect(a1.volume).toBe(1000);
    expect(b1).toEqual({ ...EMPTY_ROW, symbol: 'B' });

    agg.ingest(1, batch(1, [1, 20000, 5, 19990, 20010, 10, 20]).updates);
    const [a2, b2] = agg.metrics(['A', 'B']);
    expect(a2).toEqual(a1); // A unchanged after B received data
    expect(b2.volume).toBe(5);
  });

  it('cumulative across ingest calls; every trade counted exactly once per call', () => {
    const agg = new MetricsAggregator();
    // One 3-update batch, folded via three sequential ingest calls
    // (trade 1 @ 10000, trade 2 @ 10100, trade 3 @ 10200).
    const whole = batch(1, [0, 10000, 1, 9990, 10010, 0, 0], [0, 10100, 2, 9990, 10010, 0, 0], [
      0, 10200, 3, 9990, 10010, 0, 0,
    ]).updates;
    agg.ingest(1, whole.subarray(0, 7));
    agg.ingest(1, whole.subarray(7, 14));
    agg.ingest(1, whole.subarray(14, 21));
    const [row] = agg.metrics(['A']);
    expect(row.volume).toBe(6); // a replace-regression would give 3
    // (10000×1 + 10100×2 + 10200×3) / 6 = 10133.333…
    expect(row.vwapCents).toBeCloseTo(10133.333333, 3);

    // Folding the SAME batch once more accumulates (the aggregator
    // accumulates whatever it is handed; the "count every trade once"
    // property is the consumer's job — the service hands each batch
    // exactly once).
    agg.ingest(1, whole);
    expect(agg.metrics(['A'])[0].volume).toBe(12); // 6 + 6, not 6 + 1
  });

  it('reset on run-id change: run 2 shows only run-2 data (golden comparison)', () => {
    const agg = new MetricsAggregator();
    agg.ingest(1, batch(1, [0, 10000, 10, 9990, 10010, 100, 50], [0, 10300, 40, 10290, 10310, 10, 90]).updates);

    const run2Batch = batch(2, [0, 10200, 30, 10196, 10200, 600, 400]);
    agg.ingest(2, run2Batch.updates);

    const golden = new MetricsAggregator();
    golden.ingest(2, run2Batch.updates);
    expect(agg.metrics(['A'])).toEqual(golden.metrics(['A']));
    expect(agg.metrics(['A'])[0].volume).toBe(30); // run 1's 50 is gone
  });

  it('stale batch (older run id) after a run switch wipes per the documented reset-on-change', () => {
    // Defense-in-depth honesty test: the aggregator resets on ANY run-id
    // change. In the app the service's run-id guard never delivers a lower
    // run id here, so this path is only reachable out-of-band. The service's
    // guard is the primary stale defense; this class's reset is for the
    // legitimate Apply/new-run transition, NOT a stale filter.
    const agg = new MetricsAggregator();
    agg.ingest(1, batch(1, [0, 10000, 10, 9990, 10010, 100, 50]).updates);
    agg.ingest(2, batch(2, [0, 10200, 30, 10196, 10200, 600, 400]).updates);
    expect(agg.metrics(['A'])[0].volume).toBe(30);

    // out-of-band stale ingest with the OLD run id:
    agg.ingest(1, batch(1, [0, 10000, 10, 9990, 10010, 100, 50]).updates);
    const [row] = agg.metrics(['A']);
    expect(row.volume).toBe(10); // run 2's data is gone; run is now 1
    expect(row.vwapCents).toBe(10000);
  });

  it('spread/last price come from the LATEST snapshot, not accumulated', () => {
    const agg = new MetricsAggregator();
    agg.ingest(1, batch(1, [0, 10000, 10, 9996, 10000, 500, 400]).updates);
    expect(agg.metrics(['A'])[0].spreadCents).toBe(4);
    agg.ingest(1, batch(1, [0, 10200, 30, 10196, 10200, 600, 400]).updates);
    const [row] = agg.metrics(['A']);
    expect(row.spreadCents).toBe(4); // 10200 − 10196 (last snapshot), not 10000 − 9996
    expect(row.lastPriceCents).toBe(10200); // last trade
  });

  it('book quantities do NOT enter volume', () => {
    const agg = new MetricsAggregator();
    agg.ingest(1, batch(1, [0, 10000, 5, 9990, 10010, 600, 400]).updates);
    expect(agg.metrics(['A'])[0].volume).toBe(5); // not 5 + 600 + 400
  });

  it('adopt(runId): clears strictly older runs, no-ops once the run folded or on a fresh aggregator', () => {
    // (a) Clears a strictly older run before any new-run batch arrives.
    const agg = new MetricsAggregator();
    agg.ingest(1, batch(1, [0, 10000, 10, 9990, 10010, 100, 50], [0, 10000, 30, 9990, 10010, 100, 50]).updates);
    expect(agg.metrics(['A'])[0].volume).toBe(40);
    agg.adopt(2);
    expect(agg.metrics(['A'])).toEqual([{ ...EMPTY_ROW, symbol: 'A' }]); // cleared

    // (b) No-op when the run already folded: a run-2 batch lands, then
    // adopt(2) must not wipe it (race-safety).
    agg.ingest(2, batch(2, [0, 10200, 30, 10196, 10200, 600, 400]).updates);
    const before = agg.metrics(['A'])[0];
    agg.adopt(2);
    expect(agg.metrics(['A'])[0]).toEqual(before);
    expect(agg.metrics(['A'])[0].volume).toBe(30);

    // (c) No-op on a fresh aggregator.
    const fresh = new MetricsAggregator();
    expect(() => fresh.adopt(2)).not.toThrow();
    expect(fresh.metrics(['A'])).toEqual([{ ...EMPTY_ROW, symbol: 'A' }]);
  });
});
