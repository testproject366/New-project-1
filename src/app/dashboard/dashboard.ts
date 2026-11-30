import { ChangeDetectionStrategy, Component, computed, inject } from '@angular/core';
import { DashboardMetricsService } from '../metrics/dashboard-metrics.service';

@Component({
  selector: 'app-dashboard',
  templateUrl: './dashboard.html',
  styleUrl: './dashboard.css',
  // OnPush is the default in this Angular version; stated explicitly (the
  // plan's OnPush + signals pairing) using this version's `changeDetection`
  // metadata key.
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class DashboardComponent {
  private readonly metricsService = inject(DashboardMetricsService);
  readonly producer = this.metricsService.producer;
  // private: the template reads only rows()/status()/lastError(); the raw
  // signals are consumed by the rows computed alone — do not expose them as
  // component API for future pages.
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
    return syms.map(
      (s, i) =>
        ms[i] ?? {
          symbol: s,
          lastPriceCents: null,
          spreadCents: null,
          volume: 0,
          vwapCents: null,
          imbalance: null,
        },
    );
  });

  protected readonly canPause = computed(() => this.status() === 'running');
  protected readonly canResume = computed(() => this.status() === 'paused');

  // --- formatting (render-time only; cents → $X.XX) ---
  private static readonly usd = new Intl.NumberFormat('en-US', {
    style: 'currency',
    currency: 'USD',
  });

  protected formatCents(cents: number | null): string {
    return cents === null ? this.UNAVAILABLE : DashboardComponent.usd.format(cents / 100);
  }

  protected formatImbalance(v: number | null): string {
    if (v === null) return this.UNAVAILABLE;
    // ASCII '+'/'-' on both branches (I1): the task's example uses
    // "+0.20" — a rendered "−0.15" (U+2212) would not match the "+"
    // convention.
    return (v >= 0 ? '+' : '-') + Math.abs(v).toFixed(2); // -1.00 … +1.00
  }

  // --- commands ---
  protected onPause(): void {
    this.producer.pause();
  }

  protected onResume(): void {
    this.producer.resume();
  }

  protected onRetry(): void {
    this.producer.retry();
  }
  // NOTE: the dashboard does NOT auto-start the producer — the trigger
  // lives in the App root component's constructor (§4, decision 3) so it
  // also fires on a direct deep-link to /#\/settings. This component is
  // a pure view over the root singletons.
}
