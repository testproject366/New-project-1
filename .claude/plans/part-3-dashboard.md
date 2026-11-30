# Part 3 plan — Metrics + Dashboard + app shell

## Context

Part 3 of 5. Deliverables: (a) a `MetricsAggregator` that folds raw batch
updates (from Part 2's `MarketProducerService.batches()`) into per-instrument
running aggregates and derives the five dashboard metrics, (b) the Dashboard
page (`src/app/dashboard/`) — the live table, status banner, Pause/Resume
controls, auto-start trigger, (c) the app shell: navigation, routes
(dashboard at `/`, **placeholder** settings route — Part 4 replaces the
placeholder), `withHashLocation` in `app.config.ts`, and a rewritten
`app.spec.ts` (the current one asserts the scaffold title and will break as
soon as the placeholder shell lands).

Upstream contract (from `part-2-worker.md` — treat as fixed):

- `MarketProducerService` (root singleton,
  `src/app/producer/market-producer.service.ts`), types in
  `src/app/producer/producer-protocol.ts`:
  - `status: ReadonlySignal<ProducerStatus>` —
    `'idle' | 'initializing' | 'running' | 'paused' | 'error'`
  - `symbols: ReadonlySignal<string[] | null>` — `null` until the run is
    ready; `symbols.length === settings.instrumentCount`
  - `lastError: ReadonlySignal<ProducerError | null>` — typed kinds
    (`wasm-fetch-failed`, `wasm-instantiate-failed`,
    `generator-creation-failed`, `generation-failed`, `worker-crashed`,
    `worker-creation-failed`) with a human-readable `message`; non-null only
    when `status === 'error'`
  - `currentRunId: number | null` — monotonic, 1-based; **never decreases**
  - `currentSettings: ProducerSettings | null`
  - `latestBatch: ReadonlySignal<BatchEvent | null>`
  - `batches(): Observable<BatchEvent>` —
    `BatchEvent = { runId: number; updates: Int32Array; updatesPerBatch: number }`;
    emits **every** batch of the current run; the stale-run guard is already
    inside the service (a consumer never sees a batch with a foreign `runId`);
    the service emits per batch — 2× per second at defaults (100 updates /
    500 ms), up to 20 batches/s at the fastest settings (1000 updates / 50 ms)
  - Commands: `pause()` (no-op unless `'running'`), `resume()` (no-op unless
    `'paused'`), `stop()`, `start(settings)` (always a **new run**; validates
    1..50 / 1..1000 / 50..2000 synchronously and throws `RangeError`),
    `startWithDefaults()`, `retry()`, `destroy()`
  - `DEFAULT_PRODUCER_SETTINGS` = `{ instrumentCount: 5, updatesPerBatch: 100,
    batchIntervalMs: 500 }`; `UPDATE_FIELDS = 7`

Fixed cross-part contract (do not re-litigate):

- One update = 7 flat i32, little-endian:
  `symbolIndex, priceCents, tradeQuantity, bidCents, askCents, bidQuantity,
  askQuantity`. Batch = `Int32Array` of length `updatesPerBatch × 7`.
  Symbols = `string[]` (index → symbol), delivered once per run via the
  service's `symbols` signal.
- Invariants the generator guarantees: prices > 0, `bidCents < askCents`,
  trade price ∈ {bid, ask}, `tradeQuantity > 0`, `bidQuantity/askQuantity ≥ 0`
  (they may be **0** → zero denominator in the imbalance formula).
- Metrics are computed in TS (this part). Wasm only produces raw updates.
- Integer cents internally; conversion to `$102.00` happens **only at
  render time** (a formatting helper in the dashboard component, applied in
  the template).
- Cumulative (since run start), not rolling. Every trade counts exactly once.
  Bid/ask book quantities never enter volume or VWAP.
- No full event history: the aggregator keeps only running totals
  (`volume`, `price×qty` sum, last trade, latest book snapshot) — not lists
  of updates.
- Zero denominator / no data → render "unavailable" (volume renders as `0`);
  never `NaN`/`Infinity`.
- Pause/Resume: pausing stops generation; resume continues with the current
  values and totals, no backfill. The aggregator is unaffected by pause — it
  only folds batches, and no batches arrive while paused (the worker's timer
  is off).
- Stale-run rejection: the aggregator **keys its state by run id** and
  resets when the run id changes. The service already drops foreign-run
  batches; the aggregator's own run-id check is defense in depth AND is the
  "Apply = new run" reset signal (the service never pushes an explicit
  "reset" — a run-id change IS the reset).
- Throttled rendering: the render may refresh less often than the data is
  produced, but **every generated trade must contribute to volume and VWAP**
  — aggregation happens per batch, throttling applies only to paints.
- Hash routing: `withHashLocation` in `provideRouter` (GitHub Pages does no
  server rewrites; deep link `/#/settings` must work).
- UI: native Angular + scoped CSS. **Zero new npm dependencies** — no
  Material, no chart lib, no formatting lib. Prices formatted with a small
  hand-rolled helper (cents → `$X,XXX.XX`), imbalance with
  `toFixed(2)` + explicit sign.

Fixed decisions this plan makes (recorded so Parts 4/5 can rely on them):

1. **Where aggregates live — `MetricsAggregator` as a plain class, owned by
   `DashboardMetricsService` (root singleton).** The aggregator is a pure
   TypeScript class (no Angular imports, no signals) with a deterministic
   API — the entire metrics logic is testable with fixed `Int32Array`
   inputs, no TestBed, no fake timers. The *service* wraps it: subscribes
   to `batches()` in its constructor, folds every batch into the
   aggregator immediately, and publishes the derived rows through
   `metrics: Signal<InstrumentMetrics[]>` (components zip it with
   `symbols` in a `computed` — the dashboard's `rows`). The service is
   root-injected (singleton) — navigating dashboard ↔ settings must NOT
   destroy/rebuild the aggregates (a component-scoped aggregator would
   reset the run's totals on every route change, which would look like
   "totals reset when I switch pages").
2. **Render throttling mechanism — per-batch aggregation + a 100 ms
   `setInterval` publish coalescer in the service (see the service
   section for the concrete design).** Rationale: aggregation is cheap
   and runs per batch (every trade is counted — hard requirement);
   painting 10 rows 20×/s is the only thing that scales badly, and a
   single time-based coalescer bounds the *paint* rate regardless of
   batch rate. `requestAnimationFrame` is rejected: it fires as fast as
   the display refreshes (and jsdom lacks rAF semantics, which would make
   the throttle untestable); a 100 ms `setInterval` is deterministic and
   testable with fake timers. `effect` is deliberately NOT the throttle:
   effects re-run on dependency changes, not on a clock — a time-based
   republish is timer work (the app is zoneless, so there is no global
   tick to lean on either; verified from `app.config.ts`).
3. **Auto-start trigger — app-level, once, in the `App` root component's
   constructor via `effect`-free guarded call: `if (status() === 'idle')
   startWithDefaults()`** — see §4 for the full rationale (deep-link to
   `/#/settings` must still start the run; the root component is the only
   thing guaranteed to be mounted on every route).
4. **`app.routes.ts`**: `{ path: '', pathMatch: 'full', component:
   DashboardComponent }` and `{ path: 'settings', component:
   SettingsPlaceholderComponent }` (placeholder only — Part 4 replaces its
   contents), plus `{ path: '**', redirectTo: '' }`.
5. **Currency formatting** lives in one small pure helper
   (`formatCents(cents: number | null): string` in the dashboard component
   file or a `format.ts`) — `(cents / 100)` with 2 decimals and `null` →
   `'—'` (the "unavailable" glyph; the literal "—" or "n/a" is a render
   choice, decision: `'—'`, with the string `"unavailable"` reserved for
   screen-reader/`title` text). No `Intl` dependency is *required* —
   `Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' })` is
   built into every JS engine (not a dependency), so the plan uses `Intl`
   with a fixed locale; it is the least-surprising way to get `$102.00` and
   thousands separators without a library. Deterministic in jsdom/Node
   (full ICU is bundled with Node 13+ and all modern browsers).
6. **Eager-construct `DashboardMetricsService` in the `App` root component
   (alongside the auto-start).** The original `App` sketch above injected
   only `MarketProducerService`. `DashboardMetricsService` is
   `providedIn: 'root'` but constructed **lazily** on first `inject()` —
   if it were left to construct only when the dashboard first renders,
   every batch emitted before that moment would be dropped forever:
   `batches()` is a bare **no-replay** `Subject` (Part 2 documents this at
   the `batches()` call site), and on a direct deep-link to `/#/settings`
   the dashboard component is never mounted at all. Dropped batches
   violate "every generated trade must contribute to volume and VWAP" and
   "navigation must preserve the active run". Injecting the service in
   `App` (as a field initializer, so its constructor — the `batches()`
   subscription and the 100 ms paint timer — runs at bootstrap, before the
   `startWithDefaults()` call in the constructor body) closes the hole on
   every route. Ordering is safe: field initializers run before the
   constructor body, and the first batch is async (wasm load + worker
   init), so it physically cannot arrive before the subscription exists.
   **Parts 4/5: keep this inject** — reverting to dashboard-only
   construction reintroduces the lost-trades hole.

Current state (verified):

- `src/app/` is scaffold-only: `app.ts` (root component, `RouterOutlet`
  import, `title` signal, `styleUrl: './app.css'` — `app.css` is **empty**),
  `app.html` (large scaffold placeholder + a lone `<router-outlet />` at the
  bottom), `app.config.ts` (`provideRouter(routes)` **without** hash
  location), `app.routes.ts` (`export const routes: Routes = []`),
  `app.spec.ts` (asserts `h1` contains `'Hello, test auto deploy'` — will
  fail once the shell changes; rewritten in this part).
- `src/styles.css` is empty; `src/index.html` has `<base href="/">` (CI
  passes `--base-href`, Part 5's concern).
- `@angular/core` **22.3.0**: `RenderFixture` is **NOT** available in this
  version's testing bundle (verified: no export in
  `fesm2022/testing.mjs`) — component tests use `TestBed.createComponent`.
- Test builder: `@angular/build:unit-test`, no options; jsdom environment
  (Vitest). `tsconfig.spec.json` includes `vitest/globals` types.
- `angular.json` assets = `public/**`; budgets: initial 500 kB warning /
  1 MB error (JS only), component style 4 kB / 8 kB. All Part 3 code fits
  comfortably (dashboard CSS kept < 4 kB).
- `public/wasm/` does not exist locally (built only in CI) — the app must
  build and run without it; at runtime the dashboard shows the init-error
  banner (Part 2's `wasm-fetch-failed` message) — **expected local
  behavior**, and the fastest way to verify the banner path.

## Files

### 1. `src/app/metrics/metrics-aggregator.ts` (new) — pure fold logic

No Angular imports. This is the testable core: given a run id and a flat
`Int32Array` batch, fold it into per-instrument running aggregates and
derive the five metrics. Complete intended API:

```ts
import { UPDATE_FIELDS } from '../producer/producer-protocol';

/** One metric row, reduced to display-ready form. `lastPriceCents`,
 *  `spreadCents`, `vwapCents`, `imbalance` are null before the first
 *  update for that instrument (or on zero denominators). `volume` is 0
 *  until the first trade — it is never null (task: "zero volume"). */
export interface InstrumentMetrics {
  symbol: string;
  lastPriceCents: number | null;
  spreadCents: number | null;      // ask − bid, latest snapshot
  volume: number;                  // cumulative, 0 until first trade
  vwapCents: number | null;        // sum(price×qty)/sum(qty), null when volume 0
  imbalance: number | null;        // (bidQty−askQty)/(bidQty+askQty), latest snapshot
}

interface Aggregate {
  volume: number;           // Σ tradeQuantity
  priceTimesQty: number;    // Σ priceCents × tradeQuantity — integer cents;
                            //   exact in double for any realistic run (worst
                            //   product ≪ 2^53)
  lastPriceCents: number | null;
  bidCents: number | null;  // latest book snapshot fields (not cumulative)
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
```

Notes:

- `ingest` is a plain synchronous call with no reactive machinery — the
  entire metrics logic is testable with fixed `Int32Array` inputs, no
  TestBed, no timers, no fake worker.
- **No history is retained** — only the six running fields per
  instrument (task: keep only running aggregates).
- The partial `updates.length` check (`i + UPDATE_FIELDS <= length`)
  makes a truncated batch a no-op tail instead of a crash (Part 1/2
  guarantee exact lengths; this is cheap defense).

The per-update fold and the metric derivation:

```ts
  private ingestUpdate(u: Int32Array): void {
    const [symbolIndex, priceCents, tradeQuantity, bidCents, askCents,
         bidQuantity, askQuantity] = u;
    const agg = this.aggregates.get(symbolIndex) ?? {
      volume: 0, priceTimesQty: 0,
      lastPriceCents: null, bidCents: null, askCents: null,
      bidQty: null, askQty: null,
    };
    agg.volume += tradeQuantity;              // trade qty only — book qty excluded
    agg.priceTimesQty += priceCents * tradeQuantity;
    agg.lastPriceCents = priceCents;          // latest trade wins
    agg.bidCents = bidCents;                  // latest snapshot wins
    agg.askCents = askCents;
    agg.bidQty = bidQuantity;
    agg.askQty = askQuantity;
    this.aggregates.set(symbolIndex, agg);
  }

  /** Derive display-ready metrics for every symbol, in symbolIndex
   *  order. An instrument with no update yet yields the all-null shape
   *  (volume 0) so the table renders "unavailable"/0 rows. */
  metrics(symbols: string[]): InstrumentMetrics[] {
    return symbols.map((symbol, i) => {
      const a = this.aggregates.get(i);
      if (!a) {
        return { symbol, lastPriceCents: null, spreadCents: null,
                 volume: 0, vwapCents: null, imbalance: null };
      }
      const spreadCents =
        a.bidCents !== null && a.askCents !== null ? a.askCents - a.bidCents : null;
      const vwapCents = a.volume > 0 ? a.priceTimesQty / a.volume : null;
      const denom =
        a.bidQty !== null && a.askQty !== null ? a.bidQty + a.askQty : null;
      const imbalance =
        denom !== null && denom > 0 ? (a.bidQty! - a.askQty!) / denom : null;
      return { symbol, lastPriceCents: a.lastPriceCents, spreadCents,
               volume: a.volume, vwapCents, imbalance };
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
```

Formula notes (this is what the tests pin down):

- **VWAP** is a possibly-fractional number of **cents**
  (`priceTimesQty / volume`). The worked example yields exactly `10150`
  cents; other inputs can yield `10150.326...` — the aggregator never
  rounds (task: round only at render). Tests use `toBeCloseTo` for
  division results, exact `toBe` for integer results.
- **Spread** is integer cents (`ask − bid`); render divides by 100.
- **Imbalance** is a plain number in [−1, 1] or `null`: `null` when the
  book has not been seen yet OR when `bidQty + askQty === 0`
  (the generator allows zero book quantities). Never `NaN`/`Infinity`.
- **Volume** is an integer, never null — "no data" renders as `0`.
- VWAP numerator uses the trade price (which is always that update's bid
  or ask by the generator invariant) — the bid/ask snapshot fields never
  enter VWAP or volume.

### 2. `src/app/metrics/dashboard-metrics.service.ts` (new) — signal wrapper + render throttle

Root singleton owning one `MetricsAggregator`. Subscribes to
`MarketProducerService.batches()` in its constructor, folds every batch
immediately, and publishes the derived rows through a
`ReadonlySignal<InstrumentMetrics[]>` on a fixed **100 ms paint cadence**.

```ts
import { DestroyRef, Injectable, inject, signal } from '@angular/core';
import type { Signal } from '@angular/core';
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
    return s === null ? 'null' : s.join('\u0000'); // collision-safe join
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
```

Why this throttle design (decision record):

- Every batch is folded in the `next` handler — synchronous, per batch.
  100 × 7 i32 additions is microseconds of work; even at the fastest
  settings (1000 updates / 50 ms = 20 batches/s) aggregation keeps up
  easily on the main thread. Throttling here would drop trades —
  forbidden ("every generated trade must contribute to volume and VWAP").
- Only publication (signal write → template diff → DOM paint) is
  rate-limited: the interval republishes the latest aggregate state at
  most 10×/s. Since the aggregate is a pure function of all folded
  batches, nothing is lost when publishes are coalesced.
- With the default settings (500 ms batch interval) there is ≤ 1 batch
  per tick, so rendering is effectively per-batch; the cap only bites
  at high rates.
- Alternatives rejected: (a) `sampleTime`/`auditTime` on `batches()` —
  would drop *deliveries* into the aggregator (violates the every-trade
  rule); applying it only to a republish path adds an RxJS subscription
  for what `setInterval` does in three lines; (b) `effect(() => ...)` —
  effects re-run on dependency changes, not on a clock; a time-based
  republish is timer work (the app is zoneless — no global tick to lean
  on; verified: `app.config.ts` has no `provideZoneChangeDetection`);
  (c) `requestAnimationFrame` — as fast as the display refreshes and
  poorly supported in jsdom (untestable); (d) `markForCheck`/zone —
  not applicable zoneless; the signal write is the notification, so
  capping writes is the right knob.
- **Apply-reset (C1) — the ≤100 ms staleness bound holds after Apply.**
  Two cooperating mechanisms, both needed:
  (1) **Part 2 clears `symbols` at `start()`** (contract added by the
  same review). So the tick after Apply (≤100 ms) sees `symbols === null`
  → `rows = []` (the empty state): the table blanks immediately.
  (2) **`MetricsAggregator.adopt(runId)` + a run-id republish key** (this
  part). The symbols-null clear alone is *necessary but not sufficient*:
  when the new run's `ready` repopulates `symbols` with a list
  **identical** to the old one (same names → the symbols join key is
  unchanged), the republish would re-derive rows from the aggregator,
  which still holds the *previous* run's aggregates (its normal reset
  only fires on the first new-run `ingest`). `publishIfChanged` therefore
  also compares `currentRunId` and, on a change, calls
  `aggregator.adopt(runId)` — which clears aggregates from a strictly
  older run before the first new-run batch lands. `adopt` is idempotent
  and race-safe (it only clears when the folded run is strictly older
  than `runId`, so it can never wipe a new-run batch that already
  landed). Result: for **any** symbol list — identical or not — the
  table shows the previous run's rows for **no more than one 100 ms
  tick** after Apply, then empty/zero rows, then the new run's rows once
  its first batch is folded. Test 3 pins the identical-names case
  (where only `adopt`/the run-id key closes the gap).
- **Why the service is root-injected (decision 1):** navigating
  dashboard ↔ settings must not destroy/rebuild the aggregates. A
  component-scoped aggregator would reset the run's totals every route
  change (components destroy on route change); the run's totals must
  survive navigation (task §2: "Navigating between pages must preserve
  the active run"). Root singleton + plain-class core = both properties:
  deterministic pure logic AND process-lifetime state.

**Pause/resume note:** the aggregator is unaware of pause. While paused,
the worker's timer is off → no batches → no folds → totals freeze; on
resume, batches continue and totals continue from where they were — no
backfill is possible because no batches are generated for the paused
interval (Part 2 guarantees this). No code needed here; the behavior is
tested through the service (see Tests).

### 3. `src/app/dashboard/dashboard.ts` / `dashboard.html` / `dashboard.css` (new)

Component `DashboardComponent` (selector `app-dashboard`, standalone, no
child components, no new dependencies). A thin view over the root
singletons — injects `DashboardMetricsService` and reads signals.

```ts
import { ChangeDetectionStrategy, Component, computed, inject } from '@angular/core';
import { DashboardMetricsService } from '../metrics/dashboard-metrics.service';

@Component({
  selector: 'app-dashboard',
  templateUrl: './dashboard.html',
  styleUrl: './dashboard.css',
  // OnPush is the default in this Angular version; stated explicitly using
  // this version's `changeDetection` metadata key (not
  // `changeDetectionStrategy`).
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class DashboardComponent {
  private readonly metricsService = inject(DashboardMetricsService);
  readonly producer = this.metricsService.producer;
  // private: the template reads only rows()/status()/lastError(); the raw
  // signals feed the rows computed alone (see review of this plan).
  private readonly metrics = this.metricsService.metrics;
  private readonly symbols = this.metricsService.symbols;
  readonly status = this.producer.status;
  readonly lastError = this.producer.lastError;

  protected readonly UNAVAILABLE = '—';

  /** Rows: one per symbol; [] before symbols are known. Zips metrics()
   *  with symbols() and pads defensively (the template must never crash
   *  on a transient length mismatch). */
  protected readonly rows = computed(() => {
    const syms = this.symbols();
    if (!syms) return [];
    const ms = this.metrics();
    return syms.map((s, i) =>
      ms[i] ?? { symbol: s, lastPriceCents: null, spreadCents: null,
                 volume: 0, vwapCents: null, imbalance: null },
    );
  });

  protected readonly canPause = computed(() => this.status() === 'running');
  protected readonly canResume = computed(() => this.status() === 'paused');

  // --- formatting (render-time only; cents → $X.XX) ---
  private static readonly usd = new Intl.NumberFormat('en-US', {
    style: 'currency', currency: 'USD',
  });
  protected formatCents(cents: number | null): string {
    return cents === null
      ? this.UNAVAILABLE
      : DashboardComponent.usd.format(cents / 100);
  }
  protected formatImbalance(v: number | null): string {
    if (v === null) return this.UNAVAILABLE;
    // ASCII '+'/'-' on both branches (I1): the task's example uses
    // "+0.20" — a rendered "−0.15" (U+2212) would not match the "+"
    // convention.
    return (v >= 0 ? '+' : '-') + Math.abs(v).toFixed(2); // -1.00 … +1.00
  }

  // --- commands ---
  protected onPause(): void { this.producer.pause(); }
  protected onResume(): void { this.producer.resume(); }
  protected onRetry(): void { this.producer.retry(); }
  // NOTE: the dashboard does NOT auto-start the producer — the trigger
  // lives in the App root component's constructor (§4, decision 3) so it
  // also fires on a direct deep-link to /#\/settings. This component is
  // a pure view over the root singletons.
}
```

Notes:

- `Intl.NumberFormat` is an ECMAScript built-in (full ICU in Node 13+ and
  all modern browsers) — **not** an npm dependency, so the
  zero-dependency rule holds; fixed locale `en-US` keeps output
  deterministic across environments and tests.
- `ChangeDetectionStrategy.OnPush`: the template reads only signals
  (`status`, `rows`, `lastError`, …), so change detection is driven by
  signal writes — OnPush + signals is the standard zoneless pairing and
  keeps CD cost proportional to actual changes (matters as the paint
  rate grows).
- The "unavailable" glyph is `—` (em dash). Volume never shows the glyph
  — it renders `0` before the first trade (task: "unavailable values and
  zero volume").
- Imbalance renders with an explicit sign (`+0.20`, `-0.15`, `+1.00`,
  `-1.00`) at 2 fixed decimals — a number in −1…+1, not a percentage.
  Both branches use the ASCII sign character (I1), matching the
  `+0.20` style in the task's example.

Template (`dashboard.html`):

```html
<header class="dashboard-header">
  <h1>Market dashboard</h1>
  <div class="status-line">
    <span class="status-badge" [class.error]="status() === 'error'">
      {{ status() }}
    </span>
    @if (canPause()) { <button (click)="onPause()">Pause</button> }
    @if (canResume()) { <button (click)="onResume()">Resume</button> }
  </div>
</header>

@let err = lastError();
@if (err) {
  <div class="error-banner" role="alert">
    <p><strong>Producer error:</strong> {{ err.message }}</p>
    <button (click)="onRetry()">Retry</button>
  </div>
}

@if (status() === 'initializing' || status() === 'idle') {
  <p class="muted">Waiting for data…</p>
}

<table class="metrics-table" aria-label="Instrument metrics">
  <thead>
    <tr>
      <th scope="col">Symbol</th>
      <th scope="col">Last traded price</th>
      <th scope="col">Bid–ask spread</th>
      <th scope="col">Trading volume</th>
      <th scope="col">VWAP</th>
      <th scope="col">Order-book imbalance</th>
    </tr>
  </thead>
  <tbody>
    @for (row of rows(); track row.symbol) {
      <tr>
        <td class="symbol">{{ row.symbol }}</td>
        <td>{{ formatCents(row.lastPriceCents) }}</td>
        <td>{{ formatCents(row.spreadCents) }}</td>
        <td>{{ row.volume }}</td>
        <td>{{ formatCents(row.vwapCents) }}</td>
        <td>{{ formatImbalance(row.imbalance) }}</td>
      </tr>
    } @empty {
      <tr><td colspan="6" class="muted">No instruments yet</td></tr>
    }
  </tbody>
</table>
```

- The error banner renders whenever `lastError()` is non-null (the
  service guarantees that only in `status === 'error'`); it shows the
  human-readable message + a **Retry** button (`producer.retry()`). This
  is the *meaningful initialization error* requirement: locally (no
  `public/wasm/`) the banner reads e.g. "Could not load
  market_wasm_bg.wasm (HTTP 404) from http://localhost:4200/wasm/…" —
  NOT a blank page, NOT NaN.
- Before any data: `status` is `initializing`/`idle` → "Waiting for
  data…"; once `ready` but before the first batch, the table has one row
  per symbol with `—`/`0` cells.
- CSS: minimal scoped styles (table layout, header, badge/banner
  colors) — kept < 4 kB to respect the `anyComponentStyle` budget; no
  web fonts, no icon library.

### 4. App shell — `app.ts`, `app.html`, `app.css`, `app.config.ts`, `app.routes.ts`, placeholder settings

**`src/app/app.config.ts`** — add `withHashLocation` (the only provider
change this part makes):

```ts
import { ApplicationConfig, provideBrowserGlobalErrorListeners } from '@angular/core';
import { provideRouter, withHashLocation } from '@angular/router';
import { routes } from './app.routes';

export const appConfig: ApplicationConfig = {
  providers: [
    provideBrowserGlobalErrorListeners(),
    provideRouter(routes, withHashLocation()),
  ],
};
```

Rationale: GitHub Pages (the deployment target, Part 5) is static — no
server rewrites, so path-based deep links (`/settings`) 404 on refresh.
Hash routing (`/#/settings`) works on any static host; the fragment is
never sent to the server, so `/#/` and `/#/settings` resolve from any
base path. Fixed cross-part decision (also in `make-auto-deploy.md`).
**Deliberate non-default choice (defensible):** `withHashLocation` is
the one thing that departs from the Angular default (path location);
it is required because the CI deploy (`.github/workflows/deploy.yml`)
targets GitHub Pages with `--base-href /<repo>/` and Pages does no
server-side rewrites, so path deep links would 404 on refresh while
hash deep links always resolve. If the deployment ever moves to a host
with rewrites (Cloudflare/Vercel), this is the one line to drop.
No other `app.config.ts` changes: no worker-factory provider (Part 2's
seam has a main-thread fallback), no zone provider (zoneless).

**`src/app/app.routes.ts`**:

```ts
import { Routes } from '@angular/router';
import { DashboardComponent } from './dashboard/dashboard';
import { SettingsPlaceholderComponent } from './settings-placeholder/settings-placeholder';

export const routes: Routes = [
  { path: '', pathMatch: 'full', component: DashboardComponent },
  // Part 4 replaces SettingsPlaceholderComponent with the real form;
  // the route path/structure stays stable.
  { path: 'settings', component: SettingsPlaceholderComponent },
  { path: '**', redirectTo: '' },
];
```

Lazy loading is deliberately NOT used: two small pages, and lazy chunks
would add complexity without benefit (the app must build + run with the
placeholder in place; one less moving part before Part 4 lands).

**`src/app/app.ts`** — navigation + `<router-outlet>` + **the auto-start
trigger** (see the decision record below):

```ts
import { Component, inject } from '@angular/core';
import { RouterLink, RouterLinkActive, RouterOutlet } from '@angular/router';
import { MarketProducerService } from './producer/market-producer.service';

@Component({
  selector: 'app-root',
  imports: [RouterOutlet, RouterLink, RouterLinkActive],
  templateUrl: './app.html',
  styleUrl: './app.css',
})
export class App {
  private readonly producer = inject(MarketProducerService);
  // ALSO: `private readonly metrics = inject(DashboardMetricsService);`
  // — eager construction so the batches() subscription starts at bootstrap
  // (see Fixed decision 6: no-replay Subject + settings deep-link).

  /**
   * AUTO-START (fixed decision): exactly once per app session, with the
   * default settings, regardless of the route the user lands on —
   * including a direct deep-link to /#\/settings, where the dashboard
   * component is never mounted. The root component is the only thing
   * guaranteed to be created on every entry, so the trigger lives here,
   * not in the dashboard.
   *
   * Guarded by status() === 'idle': on this app's startup the service is
   * always 'idle' (a fresh root singleton, no prior run), so this fires
   * exactly once. If a future entry point ever pre-starts the run, the
   * guard makes it a no-op — no double worker, no double run. `start()`
   * is also safe via run-id tagging, but the guard makes the
   * single-start property structural, not accidental.
   *
   * Placed in the CONSTRUCTOR (synchronously at bootstrap): the run
   * starts as early as possible (wasm loading is async; the constructor
   * gives the longest load window), and constructor code runs exactly
   * once. No cleanup involved — the root component lives for the app
   * lifetime; the producer's own lifecycle is owned by the service
   * (Part 2).
   */
  constructor() {
    if (this.producer.status() === 'idle') {
      this.producer.startWithDefaults();
    }
  }
}
```

**Auto-start decision record** (the two candidate points, rejected vs
chosen):

- *Dashboard-level (`ngOnInit` of `DashboardComponent`)* — rejected: a
  user who opens `/#/settings` directly never mounts the dashboard, so
  the run would not start; the app would sit in `idle` until the user
  happened to visit the dashboard. The task requires the app to start
  with defaults on load, full stop.
- *App-level (root `App` component constructor)* — chosen: the root
  component is created on bootstrap for **every** route (hash routing
  included), so the run starts exactly once per page load, on any
  deep-link. Guarded by `status() === 'idle'` so it cannot double-start.
  The alternative "separate root injectable service + `APP_INITIALIZER`"
  was considered and rejected: an `APP_INITIALIZER` factory runs *before*
  the router — marginally earlier than the constructor, with no
  user-visible benefit (wasm loading is async either way; the
  `initializing` status covers the gap), while an `APP_INITIALIZER`
  failure aborts the whole app bootstrap. The constructor has the same
  failure mode on a throw (bootstrap promise rejects; `main.ts`'s
  existing `.catch(console.error)` logs it — identical to today's
  scaffold), and `startWithDefaults()` can only throw on invalid
  settings, which is impossible for the compile-time default constant.

**`src/app/app.html`** — replace the scaffold placeholder entirely:

```html
<nav class="top-nav">
  <a routerLink="/" routerLinkActive="active" [routerLinkActiveOptions]="{ exact: true }">
    Dashboard
  </a>
  <a routerLink="/settings" routerLinkActive="active">Settings</a>
</nav>
<main class="content">
  <router-outlet />
</main>
```

- `routerLinkActiveOptions: { exact: true }` on the Dashboard link so
  `/#/` highlights only on the exact empty path (not on a future
  `/dashboard` alias).
- `app.css` (currently empty) gets minimal nav/layout styles (flex
  header, active-link underline, max-width content) — < 4 kB.
- `styles.css` stays as-is (empty comment file) — all layout lives in
  component scoped styles; no global reset library (zero dependencies).

**`src/app/settings-placeholder/settings-placeholder.ts` / `.html`**
(new; **minimal**, Part 4 replaces the contents):

```ts
import { Component } from '@angular/core';

@Component({
  selector: 'app-settings-placeholder',
  template: `
    <h1>Settings</h1>
    <p class="muted">The producer settings form arrives with the next change.</p>
  `,
})
export class SettingsPlaceholderComponent {}
```

- Inline template, no separate `.html`/`.css` files (Part 4 creates
  them). The placeholder exists so the `settings` route renders
  something real — the app shell, navigation, and routing are fully
  functional at the end of this part; Part 4 swaps only this component's
  body (and may rename the file, keeping the route path).
- **Part 4's Apply flow (preview, for its planning):** the form calls
  `MarketProducerService.start(formValue)` — that single call is the
  entire "new run" mechanism; no reset call exists (the aggregator
  resets on run-id change inside `ingest`). See "Integration with
  Part 4".

**`src/app/app.spec.ts`** — full rewrite (the current file asserts the
scaffold `h1` `'Hello, test auto deploy'`, which breaks the moment the
shell changes):

```ts
import { TestBed } from '@angular/core/testing';
import { Router, RouterLink, RouterOutlet, provideRouter } from '@angular/router';
import { App } from './app';
import { routes } from './app.routes';
import { MarketProducerService, PRODUCER_WORKER_FACTORY } from './producer/market-producer.service';

// Never emits; satisfies the service's Worker surface. Shared by every
// case in this file (declared before the describe so beforeEach can use
// it). The real worker factory would build a worker from a URL (jsdom
// would reject/hang), so the spec substitutes the dead fake via the
// same PRODUCER_WORKER_FACTORY seam Part 2 defined.
class DeadWorker {
  onmessage: ((e: { data: unknown }) => void) | null = null;
  onerror: ((e: { message: string }) => void) | null = null;
  postMessage(_msg: unknown): void {}
  terminate(): void {}
}

describe('App shell', () => {
  let router: Router;

  beforeEach(async () => {
    // The dead factory + the REAL root MarketProducerService are shared
    // by all cases (the 5th case re-creates an App component against the
    // SAME service instance — see case 5).
    await TestBed.configureTestingModule({
      imports: [App, RouterOutlet, RouterLink],
      providers: [
        provideRouter(routes),
        { provide: PRODUCER_WORKER_FACTORY, useValue: () => new DeadWorker() },
      ],
    }).compileComponents();
    router = TestBed.inject(Router);
  });

  it('1. should create the app', () => {
    const fixture = TestBed.createComponent(App);
    expect(fixture.componentInstance).toBeTruthy();
  });

  it('2. renders the navigation with both pages', () => {
    const fixture = TestBed.createComponent(App);
    fixture.detectChanges();
    const links = fixture.nativeElement.querySelectorAll('nav a');
    expect(Array.from(links).map((a) => a.textContent?.trim())).toEqual([
      'Dashboard', 'Settings',
    ]);
  });

  it('3. routes / to the dashboard page', async () => {
    const fixture = TestBed.createComponent(App);
    fixture.detectChanges();
    await router.navigateByUrl('/');
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('app-dashboard')).toBeTruthy();
  });

  it('4. routes /settings to the placeholder page', async () => {
    const fixture = TestBed.createComponent(App);
    fixture.detectChanges();
    await router.navigateByUrl('/settings');
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('app-settings-placeholder')).toBeTruthy();
  });

  it('5. auto-start fires startWithDefaults() exactly once, across App re-creations (same injector)', () => {
    // Single it: one TestBed setup (one injector, one root
    // MarketProducerService). I3: re-creating the App component must run
    // against the SAME service instance — a fresh TestBed (as the other
    // cases get via beforeEach) would hand out a fresh root service with
    // status 'idle', and the guard would legitimately fire again, making
    // the assertion meaningless.
    const producer = TestBed.inject(MarketProducerService);
    let startCalls = 0;
    const realStart = producer.startWithDefaults.bind(producer);
    // mockImplementation delegates to the real method so status actually
    // moves out of 'idle' (needed for the guard no-op below), while the
    // counter records each call. (Vitest globals: vi.spyOn, not Jasmine's
    // spyOn — this repo runs Vitest via @angular/build:unit-test.)
    vi.spyOn(producer, 'startWithDefaults').mockImplementation(() => {
      startCalls += 1;
      return realStart();
    });

    // (a) Deep-link entry: first App creation on /settings.
    const f1 = TestBed.createComponent(App);
    expect(startCalls).toBe(1); // the constructor guard fired once

    // (b) Re-create the App component against the SAME injector/service.
    // status is now 'initializing' (the dead worker never emits ready),
    // so the constructor guard must NOT fire again.
    const f2 = TestBed.createComponent(App);
    expect(startCalls).toBe(1); // guard held: no second start

    f1.destroy(); f2.destroy();
  });
});
```

Notes:

- The route tests render the real `DashboardComponent` (via the
  router-outlet) — which injects the REAL `MarketProducerService` (root
  singleton) and triggers `startWithDefaults()` in `App`'s
  constructor. The `DeadWorker` fake is declared above the `describe`
  and provided through the `PRODUCER_WORKER_FACTORY` seam Part 2
  defined. With a dead worker, `startWithDefaults()` leaves `status` at
  `initializing` (the `ready` event never arrives) — deterministic and
  fast, and it proves the auto-start fired without asserting data flow
  (the dashboard spec below covers that with a scripted fake). Case 5
  additionally re-creates the `App` component within a **single**
  `it`/injector so the second constructor run sees the *same* root
  service (status no longer `idle`) — the guard's no-op path is what it
  asserts (I3: across separate `TestBed` setups the injector — and
  therefore the root service — is recreated, so a cross-test
  re-creation would test the guard against a fresh `idle` service and
  pass for the wrong reason).
- **No hash-location assertion in the spec:** `withHashLocation` is
  verified by the live/dev checks in Verification (open `/#/settings`
  directly). `provideRouter(routes, withHashLocation())` is config
  plumbing; a unit test for it would need to assert on the URL strategy,
  which is brittle — the manual deep-link check is the meaningful test.
- `provideRouter(routes)` in the spec is intentional: `App` imports the
  routes via `app.config.ts` in the real app, but the spec builds the
  app directly, so the router must be provided there. (This mirrors how
  the existing scaffold spec works and keeps `app.config.ts` testable
  only via the integration path.)
- The old `it('should render title', …)` is **deleted** — the scaffold
  `title` signal is removed with the scaffold template.

**Files touched in this part (summary):**

| File | Action |
|---|---|
| `src/app/metrics/metrics-aggregator.ts` | new |
| `src/app/metrics/metrics-aggregator.spec.ts` | new |
| `src/app/metrics/dashboard-metrics.service.ts` | new |
| `src/app/metrics/dashboard-metrics.service.spec.ts` | new |
| `src/app/dashboard/dashboard.ts` | new |
| `src/app/dashboard/dashboard.html` | new |
| `src/app/dashboard/dashboard.css` | new |
| `src/app/dashboard/dashboard.spec.ts` | new |
| `src/app/settings-placeholder/settings-placeholder.ts` | new (placeholder; Part 4 replaces) |
| `src/app/app.ts` | rewrite (nav + outlet + auto-start) |
| `src/app/app.html` | rewrite (scaffold → nav + outlet) |
| `src/app/app.css` | fill (was empty) |
| `src/app/app.config.ts` | add `withHashLocation` |
| `src/app/app.routes.ts` | fill (was `[]`) |
| `src/app/app.spec.ts` | rewrite |

No `angular.json`, no `package.json`, no tsconfig changes. No new npm
dependencies.

## Tests

Vitest via `@angular/build:unit-test` (jsdom). All inputs are fixed;
no real timers drive correctness (the render throttle is covered by a
fake-timer test, not by waiting). Suite names are chosen so
`--filter=<regex>` targets them cleanly.

### 3.1 `src/app/metrics/metrics-aggregator.spec.ts` — `describe('MetricsAggregator')`

A tiny helper builds a batch from a list of updates:

```ts
type Update = [number /*symIdx*/, number /*price*/, number /*qty*/,
               number /*bid*/, number /*ask*/, number /*bidQty*/, number /*askQty*/];
function batch(runId: number, ...updates: Update[]): { runId: number; updates: Int32Array } {
  const updates32 = new Int32Array(updates.flat());
  return { runId, updates: updates32 };
}
```

(The aggregator's `ingest(runId, updates)` takes the run id separately;
the helper returns a `BatchEvent`-shaped object so the same fixture can
feed both the aggregator and the service spec.)

Test cases:

1. **Worked example (task §1, exact values).** Instrument 0:
   - trade 1: `[0, 10000, 10, 9996, 10000, 500, 400]` (10 @ $100.00)
   - trade 2: `[0, 10200, 30, 10196, 10200, 600, 400]` (30 @ $102.00)
   - `ingest(1, ...)`; `metrics(['ALFA'])` →
     `lastPriceCents === 10200` (`toBe`, exact),
     `volume === 40` (`toBe`),
     `vwapCents === (10000×10 + 10200×30)/40 = 10150` (`toBeCloseTo(10150, 6)`),
     `spreadCents === 10200 − 10196 = 4` (`toBe`),
     `imbalance === (600−400)/(600+400) = 0.2` (`toBeCloseTo(0.2, 9)`).
   Assert each independently; this is the pinned numeric contract.
2. **VWAP weighting (larger trades contribute more).** Two trades, same
   qty: `[0,10000,10,...]` and `[0,11000,30,...]` →
   `vwapCents = (10000×10 + 11000×30)/40 = 10750`. Guards the
   `price×qty` numerator (a regression to a plain average would give
   10500).
3. **Zero denominator — imbalance.** An instrument whose latest snapshot
   is `bidQty = 0, askQty = 0` (both) → `imbalance === null` (NOT `NaN`),
   and `Number.isNaN(result.imbalance)` is `false`. Also: one-sided book
   `bidQty=0, askQty=500` → `imbalance === −1` (the valid extreme, not
   null — the denominator is 500, not 0). This distinguishes
   "zero denominator → unavailable" from "fully one-sided → ±1".
4. **No data → unavailable + zero volume.** Fresh aggregator,
   `metrics(['A','B'])` → both rows have `lastPriceCents`/`spreadCents`/
   `vwapCents`/`imbalance` all `null` and `volume === 0`. No `NaN`
   anywhere: a recursive `expectNoNaN(row)` assertion over every
   numeric field (guards the "never NaN/Infinity" rule at the data
   layer, not just render).
5. **Isolation between instruments.** Fold a batch that updates only
   symbol 0 with a large volume; `metrics(['A','B'])` → row A has the
   values, row B is still all-null/zero. Then fold symbol 1; assert B
   now has data and A is UNCHANGED from step 1 (capture A's row object
   before, `toEqual` after). Guards the `Map` keying on `symbolIndex`.
6. **Cumulative, every trade exactly once.** Three sequential
   `ingest` calls for run 1 (e.g. 1 @ 10000, 2 @ 10100, 3 @ 10200) →
   `volume === 6`, `priceTimesQty` effect → `vwapCents ===
   (10000×1+10100×2+10200×3)/6 = 10133.333…` (`toBeCloseTo`). A
   regression that *replaced* instead of accumulated would give
   `volume === 3`. Also: folding the SAME batch twice would double
   volume — assert that folding the identical batch once more yields
   `volume === 12` (proving accumulation is per-call; the "count every
   trade once" property is the *consumer's* job — the aggregator
   accumulates whatever it is handed, and the service hands each batch
   exactly once).
7. **Reset on run-id change (Apply semantics).** Run 1: build up
   volume/vwap. `ingest(2, …)` with a fresh small batch → run 2's
   metrics reflect ONLY run 2's data (run 1's volume/vwap/last are
   gone). Assert the new run's row equals what a fresh aggregator fed
   the same run-2 batch would produce (golden comparison).
8. **Stale batch does not corrupt the new run.** (Defense-in-depth test
   of the aggregator itself.) After switching to run 2, call
   `ingest(1, staleBatch)` with the OLD run id — since run 1 < run 2 and
   the aggregator's `runId` is now 2, this would (per the reset-on-change
   rule) **wipe run 2** if treated naively. **Design note:** the
   aggregator resets on *any* run-id change, not just "newer". In the
   app the service's own guard means a lower run id never reaches
   `ingest`, so this path is unreachable in production. The test pins
   the *documented* behavior: after an out-of-band stale `ingest(1,…)`,
   the aggregator's run is 1 (its last-fed run) and run 2's data is
   gone — the test asserts this explicitly so the defense-in-depth
   boundary is honest: **the service's run-id guard is the primary
   stale defense; the aggregator's reset is for the legitimate
   Apply/new-run transition, NOT a stale filter.** This is the one
   place the two layers' responsibilities must be stated, so the test
   documents it.
9. **Spread uses latest snapshot, not cumulative.** Two snapshots:
   bid/ask (9996, 10000) then (10196, 10200) → `spreadCents === 4`
   (from the LAST snapshot), and `lastPriceCents` from the last trade.
   Guards "bid/ask reflect the latest snapshot".
10. **Book quantities do NOT enter volume.** An update with a large
    `bidQuantity`/`askQuantity` (e.g. 600/400) but small
    `tradeQuantity` (e.g. 5) → `volume === 5`, not 1005. Guards the
    "book quantities do not count toward trading volume" rule.

11. **`adopt(runId)` — the Apply-reset clear (C1).** Three sub-cases:
   (a) **Clears a strictly older run.** `ingest(1, …)` builds run-1
   volume (e.g. 40); `adopt(2)` → `metrics(['A'])` is all-null/zero
   (the previous run's numbers are gone *before* any run-2 batch
   arrives — this is the window the render coalescer uses between Apply
   and the first new-run batch). (b) **No-op when the run already
   folded (race-safety).** After (a), `ingest(2, smallBatch)` folds a
   run-2 batch; `adopt(2)` again → the run-2 row is **unchanged** (adopt
   only clears when the folded run is strictly older, so it never wipes
   a new-run batch that already landed). (c) **No-op on a fresh
   aggregator.** Fresh aggregator (never fed), `adopt(2)` → no throw,
   `metrics(['A'])` still all-null/zero. This pins the Apply-reset
   mechanism at the unit level without TestBed or timers.

Run: `npm test -- --filter=MetricsAggregator --watch=false`.

### 3.2 `src/app/metrics/dashboard-metrics.service.spec.ts` — `describe('DashboardMetricsService')`

Uses a **fake `MarketProducerService`** via a minimal fake (a test
double exposing the same signals + a `batches()` Subject the spec
emits into), provided with `useValue`/`useClass` in TestBed — this
decouples the service under test from Part 2's worker entirely:

```ts
class FakeProducer {
  status = signal<'idle'|'initializing'|'running'|'paused'|'error'>('running');
  symbols = signal<string[] | null>(['ALFA','BETA']);
  lastError = signal<ProducerError | null>(null);
  /** Mirrors Part 2: start() bumps the run id and clears symbols/
   *  latestBatch synchronously (the Apply-reset contract, C1). */
  private _currentRunId = 1;
  get currentRunId(): number | null { return this._currentRunId; }
  private readonly subject = new Subject<BatchEvent>();
  // Mirrors the real service's stale-run guard (batches() filters to the
  // current run id) — without it, test 5 (stale batch) is vacuous: the
  // aggregator's own run-id keying would mask the guard's absence.
  batches(): Observable<BatchEvent> {
    return this.subject.asObservable().pipe(
      filter((b) => b.runId === this._currentRunId));
  }
  pause() {} resume() {} stop() {} retry() {}
  startWithDefaults(): number { return this.start(); }
  start(): number {
    this._currentRunId += 1;
    this.symbols.set(null);
    return this._currentRunId;
  }
  /** spec helper: simulate the worker's `ready` for the current run */
  ready(symbols: string[]): void { this.symbols.set(symbols); }
  /** spec helper: emit a batch through the same path the real service uses */
  emitBatch(runId: number, updates: Int32Array, n: number) {
    this.subject.next({ runId, updates, updatesPerBatch: n });
  }
}
```

(The fake mirrors the real service's *public* surface only — this keeps
the spec honest about the contract Part 3 actually consumes, **including
the C1 Apply-reset contract**: `start()` bumps `currentRunId` and clears
`symbols` synchronously. A fake that omitted `currentRunId` or failed to
clear `symbols` would under-test the Apply-reset path.)

Test cases:

1. **Aggregates every batch into the signal.** Provide
   `RENDER_INTERVAL_MS`-independent assertion by calling the private
   publish through a short fake-timer tick: `vi.useFakeTimers()`,
   `advanceTimersByTime(100)`. Emit batch A (run 1, ALFA 10 @ 10000),
   advance 100 ms → `metrics()` has ALFA `volume 10`, `lastPriceCents
   10000`. Emit batch B (run 1, ALFA 30 @ 10200), advance 100 ms →
   `volume 40`, `vwapCents ≈ 10150`. This proves accumulation across
   publishes.
2. **Throttle: multiple batches in one interval → one publish, no lost
   trades.** Reset; emit 5 batches (50 trades total) with NO timer
   advance; assert the signal has NOT republished mid-way (optional:
   spy the `metrics.set` via a subscription counter). Advance 100 ms
   once → the published `volume` equals the FULL 50 (proves all 5
   batches were aggregated even though only 1 publish happened). This
   is the core "throttle renders, not aggregation" test.
3. **Reset on run change is reflected in the published signal.** Two
   sub-cases:
   (a) **C1 Apply-reset window.** Emit run-1 batches → advance 100 ms →
   published metrics show run-1 totals. `fakeProducer.start()` (new run
   id 2; the fake mirrors Part 2's contract: `currentRunId` bumped and
   `symbols` cleared **synchronously** — assert `fakeProducer.symbols()
   === null` immediately after, no timer advance). Advance 100 ms → the
   published `metrics()` is **empty/zero rows** (symbols null → `rows
   []`) — **no stale previous-run row survives > 100 ms after a run
   change.** This is the invariant the C1 review pinned; it holds
   because Part 2 clears `symbols` at `start()`.
   (b) **Identical symbol list after `ready` (the `adopt` path).**
   `ready(['ALFA','BETA'])` with the SAME names as run 1 (symbols join
   key unchanged — the case the symbols-key comparison alone would
   miss) but run id now 2; advance 100 ms. Without `adopt`, this tick
   would republish run-1's numbers under run-2's symbols (the aggregator
   hasn't seen a run-2 batch yet). With `adopt(2)` the published
   `metrics()` is **empty/zero rows** (run-1 aggregates cleared) — assert
   `volume === 0` and `vwapCents === null` for both rows. Then emit a
   run-2 batch → advance 100 ms → `metrics()` reflects ONLY run 2 (the
   first run-2 `ingest` resets and rebuilds from run-2 trades; `adopt`
   is a no-op at this point because the folded run already equals 2).
4. **Pause/resume freezes the aggregator (no batches → no change).**
   (Aggregator-level assertion, at the service boundary.) Honest
   scope: the aggregator is a pure fold — if no batch arrives it does
   nothing, so this test proves "no batch → published totals
   unchanged," which is trivially true for any fold. The **real
   "no backfill" guarantee lives in the Part 2 worker** (timer cleared
   on `pause`, started fresh on `resume` — no batch is ever generated
   for the paused interval; pinned by Part 2's worker/service tests,
   not this one). What this case asserts: emit run-1 batch (volume 40);
   set `status → 'paused'`; advance several 100 ms ticks with *no*
   batches → published volume stays 40 (totals freeze — no drift, no
   spurious republishes with changed values); set `status → 'running'`,
   emit the next run-1 batch (the "resume" batch, volume +30) →
   published volume 70 (continues from 40).
5. **Stale batch (foreign run id) is ignored end-to-end.** The real
   service already drops these; here, emit a batch with `runId`
   different from the fake's current and assert the aggregator (via the
   service's publish) does not let it change the published metrics —
   i.e., the service's guard is the effective gate (this test would
   catch a regression where the aggregator is fed an unfiltered stream
   and a stale batch corrupts the display).
6. **Destroy clears the interval (no leak).** `vi.useFakeTimers()`;
   create the service, trigger its `ngOnDestroy` (via the TestBed
   instance), advance a large time (e.g. 10 s) → no further `metrics.set`
   calls (spy/counter), proving the interval was cleared. (Prevents a
   timer leak across test cases — also a real app hygiene check.)

Run: `npm test -- --filter=DashboardMetricsService --watch=false`.

### 3.3 `src/app/dashboard/dashboard.spec.ts` — `describe('DashboardComponent')`

`TestBed.createComponent` (NOT `RenderFixture` — unavailable in
Angular 22.3.0, verified). Provides a **fake producer** (same
`FakeProducer` style as 4.2) wired through the REAL
`DashboardMetricsService` (so the component consumes the real signal
path), with `vi.useFakeTimers()` to drive the 100 ms publish.

Test cases:

1. **"unavailable" before any batches.** `symbols = ['ALFA','BETA']`,
   status `running`, no batch emitted; advance 100 ms. The table has 2
   rows; each price/spread/VWAP/imbalance cell shows the `—` glyph and
   volume shows `0`. Assert via
   `fixture.nativeElement.querySelectorAll('tbody tr')` length 2 and
   cell textContent. Guards the no-data render (no NaN, no empty
   string).
2. **Rows = symbols from the service.** After emitting one batch,
   advance 100 ms → `tbody` rows correspond 1:1 to `symbols()` (ALFA,
   BETA) in order. (If symbols are `null`, the table shows the
   "No instruments yet" empty state instead — assert that too in a
   sub-case with `symbols = null`.)
3. **Pause button dispatches `pause()` to the service.** Status
   `running` → the rendered button is "Pause". Spy on
   `fakeProducer.pause`; `button.click()` (or
   `fixture.debugElement.query(By.css('button')).triggerEventHandler('click', {})`)
   → `pause` called exactly once. Status `paused` → button is "Resume";
   click → `resume` called once. Status `error`/`idle`/`initializing`
   → NO Pause/Resume button present (guards "buttons enabled per
   status" by absence rather than disabled-state).
4. **Error banner when `status === 'error'`.** Set `status = 'error'`
   and `lastError = { kind: 'wasm-fetch-failed', message: 'wasm 404' }`;
   advance 100 ms → a `.error-banner` (role="alert") is present and its
   text contains `wasm 404`; a "Retry" button is present; clicking it
   calls `fakeProducer.retry()`. Also assert the banner is ABSENT when
   `status` is not `error`.
5. **Rendered metric values for the worked example.** Emit the §1 batch
   (ALFA 10 @ 10000 then 30 @ 10200, snapshot 10196/10200, 600/400);
   advance 100 ms. Assert the ALFA row's rendered cells: Last
   `$102.00`, Spread `$0.04`, Volume `40`, VWAP `$101.50`, Imbalance
   `+0.20`. This is the **end-to-end format check** (cents →
   `$X.XX`, imbalance sign+2dp) pinning the `Intl` formatting and the
   `—`/`0`/sign behavior through the real template. (Volume `40` is a
   bare integer in the template — assert textContent `40`.)
6. **Auto-start trigger is app-level, not dashboard.** (Asserted in the
   App spec, not here — the dashboard does not own startup. Documented
   here so the split is explicit: the dashboard spec's fake producer
   starts in `running`; the App spec covers `startWithDefaults` being
   called on load.)

Run: `npm test -- --filter=DashboardComponent --watch=false`.

### 3.4 `src/app/app.spec.ts` — `describe('App shell')` (sketch in the
App shell section above)

The sketch above is the full spec: cases 1–4 (create / nav / two
routes) plus **case 5 — auto-start fires `startWithDefaults()` exactly
once, across App re-creations within a single injector.** With the dead
`PRODUCER_WORKER_FACTORY` fake + a spy on the real root
`MarketProducerService.startWithDefaults`: create the `App` component
once → assert `startCalls === 1` (the constructor guard fired); then
re-create the `App` component against the **same** injector/service
(within the same `it`, since a fresh `TestBed` setup would hand out a
fresh root service with status `'idle'` and make the guard legitimately
fire again — I3) → assert `startCalls === 1` (status is now
`'initializing' → guard no-ops, no second start). This is the "one
producer, one run, regardless of entry route" property at the unit
level. (The deep-link-route aspect is covered by the live check in
Verification: `/#/settings` opened directly still starts the run.)

Run the whole Part 3 suite:
`npm test -- --filter=MetricsAggregator|DashboardMetricsService|DashboardComponent|App shell --watch=false`
(regex alternation is supported by Vitest `--filter`). Or run each
individually as listed.

## Verification

Local (no Rust toolchain, `public/wasm/` absent — the **normal local
state**; Part 1/CI produce the wasm artifact):

1. `npm run build` (production) succeeds. No budget overflow (dashboard
   CSS < 4 kB; initial JS chunk is small — the app has no heavy
   dependencies).
2. `npm test -- --watch=false` — full suite green (Part 2 service
   tests + all Part 3 suites above).
3. `npm start` → http://localhost:4200:
   - Dashboard auto-starts (status badge leaves `idle`; since the wasm
     asset is missing, it settles into **`error` with the
     `wasm-fetch-failed` banner** showing the 404 URL + a working
     Retry button) — this is the *expected* local behavior and the
     fastest proof of the error path. NOT a blank page, NOT NaN.
   - Navigation: Dashboard / Settings links work; `/#/` and
     `/#/settings` both open from a direct URL (hash routing); the
     placeholder settings page renders.
   - Status line shows the settings summary (100 updates / 500 ms) once
     a run starts.
4. (Only if a wasm artifact is available locally — e.g. copied from CI
   into `public/wasm/`): the table fills with 5 instruments
   (ALFA, BETA, GAMMA, DELTA, EPSILON per Part 1 naming), numbers tick
   ~2×/s; Pause stops the ticking, Resume continues without a jump in
   volume/VWAP; DevTools → Application → Workers shows **exactly one**
   worker; navigating dashboard ↔ settings preserves the running
   totals (no reset on navigation — this is the root-singleton
   aggregator property, the key live check for decision 1).

Live (after push, wasm present from CI — the real gate):

1. Open `https://testproject366.github.io/New-project-1/` (or the
   deployed root): dashboard runs; 5 instruments; metrics tick.
2. Deep-link `…/#/settings` directly: the placeholder renders AND the
   run is active in the background (no extra worker; DevTools shows
   one worker; navigating back to the dashboard shows the same
   running totals — proves auto-start fired on the settings deep-link
   and navigation preserved the run).
3. Pause/Resume on the live page: pause stops the numbers; resume
   continues from the frozen totals (no backfill jump in volume).
4. (Part 4 lands later) Apply with different settings → table row
   count changes, all totals reset to `—`/`0` immediately, numbers
   start ticking under the new rate; the old run's rows never
   reappear (stale-run rejection, observed end-to-end).

## Risks

1. **`Intl.NumberFormat` locale determinism.** Fixed `en-US` locale →
   `$1,015.50` style output in all target browsers and in jsdom/Node
   (full ICU since Node 13). Residual risk: an embedded browser with
   small-ICU might lack currency formatting — mitigation: the
   fallback is a 5-line manual formatter (`'$' + (cents/100)
   .toFixed(2)` with thousands separators); if a test ever shows a
   mismatch, switch. Kept as a decision point, not implemented
   preemptively.
2. **100 ms interval vs fake timers in tests.** `vi.useFakeTimers()`
   is required in the service/dashboard specs so the publish cadence
   is deterministic; forgetting it makes those tests flaky
   (real 100 ms waits). Mitigation: the spec files enable fake
   timers in `beforeEach` and restore in `afterEach`; the aggregator
   spec (pure class) uses no timers at all — the core math is fully
   timer-free by design.
3. **Aggregator reset-on-ANY-run-change is not a stale filter**
   (documented in test 8 above). If a future change ever feeds the
   aggregator an unfiltered stream, a stale (lower) run id would
   *wipe* aggregates instead of being ignored. Mitigation: the
   service's `batches()` guard is the contract boundary (Part 2,
   already tested), and the dashboard service only ever feeds from
   `batches()` — a one-line code comment at the call site pins the
   responsibility split.
4. **Placeholder route replaced by Part 4.** Part 4 swaps
   `SettingsPlaceholderComponent` for the real form; if it renames the
   file, `app.routes.ts` must be updated in the same change (the
   route path `/settings` is the stable contract). No other part
   depends on the placeholder's internal name.
5. **Auto-start in the `App` constructor + TestBed.** Component specs
   that render `App` (only `app.spec.ts`) must provide the dead
   worker factory (see §4.4) — otherwise the real factory builds a
   `new Worker(new URL(...))` in jsdom and the test hangs/errors.
   Mitigation: the dead-fake provider is written once in `app.spec.ts`
   and documented; other specs never render `App`.
6. **Signal publish before `symbols` is known.** Before the first
   `ready`, `symbols()` is `null` and `metrics()` is `[]` — the table
   shows the empty state; the "Waiting for data…" paragraph covers
   `initializing`. No code path reads `symbols()[0]` before the
   null-check (the `rows` computed guards it); the dashboard spec's
   `symbols = null` sub-case pins this.
7. **CSS budget.** `anyComponentStyle` error budget is 8 kB; dashboard
   + app shell CSS are hand-written and minimal (~1–2 kB each) — no
   risk, but no utility CSS is allowed (zero dependencies).
8. **`withHashLocation` + existing `base href="/"`** — no interaction:
   the router uses the fragment exclusively, so the document base
   only affects asset URLs (handled by CI `--base-href`, Part 5).
   Verified by the live deep-link check.

## Integration with Part 4 (Settings page)

What Part 4 **consumes** (exact API — all from
`MarketProducerService` in `src/app/producer/market-producer.service.ts`,
types from `src/app/producer/producer-protocol.ts`):

- `start(settings: ProducerSettings): number` — **the single Apply
  action.** One call = a new run: new monotonic run id, totals reset
  (via the aggregator's run-id change, automatically), generation
  starts even if the previous run was paused. It validates
  `instrumentCount` 1..50, `updatesPerBatch` 1..1000,
  `batchIntervalMs` 50..2000 (integers) and **throws `RangeError`
  synchronously** on violation — Part 4's form validation is the
  primary gate; the throw is the safety net. Recommended Apply handler:
  ```ts
  // Part 4 sketch — the entire Apply flow
  onApply(): void {
    const v = form.getRawValue(); // { instrumentCount, updatesPerBatch, batchIntervalMs } — all integers
    this.producer.start(v);      // new run; nothing else to do
  }
  ```
  There is **no `reset()` to call** — "clears previous values/totals"
  happens because `ingest` resets on run-id change; the form never
  touches the aggregator or its service directly.
- `currentSettings` (getter, `ProducerSettings | null`) — to prefill
  the form with the *active run's* settings on page load (the app
  starts with defaults, so initially `DEFAULT_PRODUCER_SETTINGS` via
  the producer once a run exists; before the first `ready`, the form
  should default to `DEFAULT_PRODUCER_SETTINGS` from the protocol —
  the app always starts a run with them, so `currentSettings` is
  populated from bootstrap).
- `status` — to reflect the run state in the form page (e.g. a small
  "run running/paused" indicator is optional; the task only requires
  the dashboard's status, but showing it on settings is free since it
  is the same signal).
- `DEFAULT_PRODUCER_SETTINGS` + `UPDATE_FIELDS` (protocol constants) —
  defaults for the untouched form.
- Range limits (1..50 / 1..1000 / 50..2000) — duplicated in the form's
  validators (task: validated integer form). These constants are
  **not** exported by the protocol today; Part 4 may add named
  constants in the protocol file (e.g. `SETTINGS_RANGES`) — allowed,
  it is the shared types file and Part 2's "Parts 3/4 never touch the
  worker" rule only forbids touching the worker/factory.

What Part 4 must **NOT touch**:

- `MarketProducerService` internals, the worker,
  `PRODUCER_WORKER_FACTORY`, `market.worker.ts` — read-only for Part 4
  (inject + call public methods only).
- `MetricsAggregator` / `DashboardMetricsService` — Part 4 has no
  business with aggregates; the reset happens automatically on
  `start()`. (If Part 4 wants to *show* the live totals on the
  settings page, it may read `DashboardMetricsService.metrics` — but
  that is optional and out of the task scope.)
- `app.config.ts` / `app.routes.ts` — except updating the `settings`
  route to point at the real component (and its file name if renamed).
- `app.ts` / `app.html` — navigation stays as-is; auto-start stays in
  the `App` constructor.
- `withHashLocation` — already configured; Part 4 must keep links
  route-based (`routerLink="/settings"`) — no manual `location.hash`
  writes.

**Apply flow as seen from Part 4 (summary):** user edits form →
validates (integers + ranges, inline errors, Apply disabled when
invalid) → Apply → `producer.start(formValue)` → done. `start()` clears
`symbols` to `null` **synchronously** (Part 2 contract, C1), so the
dashboard's next render tick (≤ 100 ms after Apply — *before* the new
run's `symbols` arrive) already shows the empty/zero rows, never the
previous run's rows; the `adopt`/run-id republish key then keeps those
rows empty when the new run's `ready` repopulates `symbols` (even with
an identical symbol list) until its first batch lands. The old run's
batches can never be applied (service guard + aggregator run-id keying).
Navigation between pages never restarts or duplicates the run (root
singletons throughout; auto-start is guarded by `status === 'idle'`).
