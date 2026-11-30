import { ChangeDetectionStrategy, Component, inject } from '@angular/core';
import {
  NonNullableFormBuilder,
  ReactiveFormsModule,
  type AbstractControl,
  type ValidatorFn,
} from '@angular/forms';
import { MarketProducerService } from '../producer/market-producer.service';
import {
  DEFAULT_PRODUCER_SETTINGS,
  SETTINGS_RANGES,
  type ProducerSettings,
} from '../producer/producer-protocol';

/** One validator for all three fields: integer inside the inclusive
 *  range. Exported so the spec exercises the exact function the
 *  component uses (no range logic duplicated in tests). */
export function validateSettings(key: keyof typeof SETTINGS_RANGES): ValidatorFn {
  const { min, max } = SETTINGS_RANGES[key];
  return (control: AbstractControl) => {
    const v = control.value;
    // type=number inputs give NaN for empty; Number.isInteger(NaN) === false,
    // so the "empty" case and "3.5"/"Infinity" all land here.
    if (typeof v !== 'number' || !Number.isInteger(v)) {
      return { notInteger: { actual: v, min, max } };
    }
    if (v < min || v > max) {
      return { outOfRange: { actual: v, min, max } };
    }
    return null;
  };
}

@Component({
  selector: 'app-settings',
  templateUrl: './settings.html',
  styleUrl: './settings.css',
  imports: [ReactiveFormsModule],
  // OnPush is the default in this Angular version; stated explicitly (the
  // plan's OnPush + signals pairing) using this version's `changeDetection`
  // metadata key.
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class SettingsComponent {
  private readonly producer = inject(MarketProducerService);
  private readonly fb = inject(NonNullableFormBuilder);

  /** Built ONCE, in the constructor (decision 3): prefill from the
   *  active run's settings, falling back to the protocol defaults.
   *  No subscription to currentSettings — re-prefilling on every run
   *  change would clobber the user's in-progress edits after Apply. */
  readonly form = this.fb.group({
    instrumentCount: [this.initialValue('instrumentCount'), validateSettings('instrumentCount')],
    updatesPerBatch: [this.initialValue('updatesPerBatch'), validateSettings('updatesPerBatch')],
    batchIntervalMs: [this.initialValue('batchIntervalMs'), validateSettings('batchIntervalMs')],
  });

  private initialValue(key: keyof ProducerSettings): number {
    return this.producer.currentSettings?.[key] ?? DEFAULT_PRODUCER_SETTINGS[key];
  }

  /** Control accessors for the template (the plan's template reads
   *  `instrumentCount.invalid` / `hasError(...)`; `formControlName` alone
   *  does not declare such members on the component in this Angular
   *  version, so the template is wired through these getters). */
  protected get instrumentCount() {
    return this.form.controls.instrumentCount;
  }
  protected get updatesPerBatch() {
    return this.form.controls.updatesPerBatch;
  }
  protected get batchIntervalMs() {
    return this.form.controls.batchIntervalMs;
  }

  /** Applied-settings summary (decision 5). `currentSettings` is a plain
   *  getter per the Part 2 contract — a method (not a captured field) so
   *  the template re-reads it on every pass and the line updates when the
   *  new run's `ready` arrives after an Apply. The FORM itself does NOT
   *  track this — fields stay at whatever the user last typed. */
  protected appliedSettings(): ProducerSettings | null {
    return this.producer.currentSettings;
  }

  /** Apply is the ONLY mutation: one start() call = one new run.
   *  The form gates it (disabled while invalid); the RangeError catch
   *  is the safety net (decision 4). No reset() exists or is needed —
   *  Part 3's aggregator resets on the run-id change. */
  protected readonly status = this.producer.status;
  protected readonly lastError = this.producer.lastError;
  protected readonly RANGES = SETTINGS_RANGES;

  /** Set by onApply when start() throws; rendered as a form-level banner.
   *  Cleared on the next (successful) Apply. Public (not protected): the
   *  spec asserts on it directly (test cases 10) and must call onApply()
   *  with the button disabled (case 8), so it cannot be template-only. */
  startError: string | null = null;

  /** Public: the spec calls it directly, including while the button is
   *  disabled (case 8), where a click is impossible. */
  onApply(): void {
    // form.valid is the gate (button also disabled), but re-check so the
    // handler is safe to call from anywhere (spec, keyboard).
    if (!this.form.valid) return;
    const value = this.form.getRawValue() as ProducerSettings; // exact integers
    try {
      this.producer.start(value); // new run; totals reset in Part 3
      this.startError = null;
    } catch (err) {
      // Unreachable from the UI (form validation); safety net for drift.
      this.startError = err instanceof RangeError ? err.message : 'Could not start the run.';
      console.error('Settings: start() rejected the applied values', err);
    }
  }
}
