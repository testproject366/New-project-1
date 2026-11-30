import { Component, inject } from '@angular/core';
import { RouterLink, RouterLinkActive, RouterOutlet } from '@angular/router';
import { MarketProducerService } from './producer/market-producer.service';
import { DashboardMetricsService } from './metrics/dashboard-metrics.service';

@Component({
  selector: 'app-root',
  imports: [RouterOutlet, RouterLink, RouterLinkActive],
  templateUrl: './app.html',
  styleUrl: './app.css',
})
export class App {
  private readonly producer = inject(MarketProducerService);
  // Eagerly constructed here (at bootstrap, every route) so its batches()
  // subscription — and its 100 ms paint timer — start before the first batch
  // is produced. DashboardMetricsService is providedIn:'root' but lazily
  // built on first inject; if it were left to construct only when the
  // dashboard first renders, every batch emitted before that moment (the
  // settings deep-link flow, or a fast wasm load on /) would be dropped by
  // the no-replay batches() Subject — violating the task's "every generated
  // trade must contribute to volume and VWAP" and "navigation must preserve
  // the active run." Starting it where the run starts (here) closes that.
  private readonly metrics = inject(DashboardMetricsService);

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
