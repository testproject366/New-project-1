import { signal } from '@angular/core';
import { TestBed, type ComponentFixture } from '@angular/core/testing';
import { FormControl } from '@angular/forms';
import { MarketProducerService } from '../producer/market-producer.service';
import {
  DEFAULT_PRODUCER_SETTINGS,
  type ProducerError,
  type ProducerSettings,
  type ProducerStatus,
} from '../producer/producer-protocol';
import { SettingsComponent, validateSettings } from './settings';

// The only controllable dependency — no real worker, no timers, no wasm.
// Mirrors Part 3's FakeProducer pattern but for the surface Part 4
// consumes: start, currentSettings, status, lastError.
class FakeProducer {
  readonly status = signal<ProducerStatus>('running');
  readonly lastError = signal<ProducerError | null>(null);
  currentSettings: ProducerSettings | null = {
    instrumentCount: 7,
    updatesPerBatch: 250,
    batchIntervalMs: 1000,
  };
  readonly startCalls: ProducerSettings[] = [];
  startImpl: (s: ProducerSettings) => number = (s) => {
    this.startCalls.push(s);
    this.currentSettings = s; // mimic the real service's ready-time update
    return 1;
  };
  start(s: ProducerSettings): number {
    return this.startImpl(s);
  }
  startCallsCount(): number {
    return this.startCalls.length;
  }
  lastCall(): ProducerSettings | undefined {
    return this.startCalls.at(-1);
  }
}

describe('SettingsComponent', () => {
  let fake: FakeProducer;

  function createComponent(): {
    fixture: ComponentFixture<SettingsComponent>;
    component: SettingsComponent;
  } {
    const fixture = TestBed.createComponent(SettingsComponent);
    fixture.detectChanges();
    return { fixture, component: fixture.componentInstance };
  }

  beforeEach(async () => {
    fake = new FakeProducer();
    await TestBed.configureTestingModule({
      imports: [SettingsComponent],
      providers: [{ provide: MarketProducerService, useValue: fake }],
    }).compileComponents();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('1. prefills the protocol defaults when currentSettings is null', () => {
    fake.currentSettings = null; // the "before first ready" case
    const { component } = createComponent();
    expect(component.form.get('instrumentCount')?.value).toBe(
      DEFAULT_PRODUCER_SETTINGS.instrumentCount,
    );
    expect(component.form.get('updatesPerBatch')?.value).toBe(
      DEFAULT_PRODUCER_SETTINGS.updatesPerBatch,
    );
    expect(component.form.get('batchIntervalMs')?.value).toBe(
      DEFAULT_PRODUCER_SETTINGS.batchIntervalMs,
    );
    expect(component.form.valid).toBe(true);
  });

  it('2. prefills from the active run', () => {
    // Fake default currentSettings is {7, 250, 1000} — the pinned fixture.
    const { component } = createComponent();
    expect(component.form.get('instrumentCount')?.value).toBe(7);
    expect(component.form.get('updatesPerBatch')?.value).toBe(250);
    expect(component.form.get('batchIntervalMs')?.value).toBe(1000);
    expect(component.form.valid).toBe(true);
  });

  it('3. rejects out-of-range values below the minimum', () => {
    const { fixture, component } = createComponent();
    component.form.get('instrumentCount')?.setValue(0); // min − 1 boundary
    component.form.get('updatesPerBatch')?.setValue(0);
    component.form.get('batchIntervalMs')?.setValue(49);
    expect(component.form.get('instrumentCount')?.hasError('outOfRange')).toBe(true);
    expect(component.form.get('updatesPerBatch')?.hasError('outOfRange')).toBe(true);
    expect(component.form.get('batchIntervalMs')?.hasError('outOfRange')).toBe(true);
    expect(component.form.valid).toBe(false);
    fixture.detectChanges();
    expect(
      (fixture.nativeElement.querySelector('button[type="submit"]') as HTMLButtonElement).disabled,
    ).toBe(true);
  });

  it('4. rejects out-of-range values above the maximum', () => {
    const { fixture, component } = createComponent();
    component.form.get('instrumentCount')?.setValue(51);
    component.form.get('updatesPerBatch')?.setValue(1001);
    component.form.get('batchIntervalMs')?.setValue(2001);
    expect(component.form.get('instrumentCount')?.hasError('outOfRange')).toBe(true);
    expect(component.form.get('updatesPerBatch')?.hasError('outOfRange')).toBe(true);
    expect(component.form.get('batchIntervalMs')?.hasError('outOfRange')).toBe(true);
    expect(component.form.valid).toBe(false);
    fixture.detectChanges();
    expect(
      (fixture.nativeElement.querySelector('button[type="submit"]') as HTMLButtonElement).disabled,
    ).toBe(true);
  });

  it('5. accepts the inclusive boundaries as valid', () => {
    const { component } = createComponent();
    const bounds: [keyof ProducerSettings, number[]][] = [
      ['instrumentCount', [1, 50]],
      ['updatesPerBatch', [1, 1000]],
      ['batchIntervalMs', [50, 2000]],
    ];
    for (const [key, values] of bounds) {
      for (const v of values) {
        component.form.get(key)?.setValue(v);
        expect(component.form.get(key)?.valid, `${key} = ${v}`).toBe(true);
      }
    }
    expect(component.form.valid).toBe(true);
  });

  it('6. rejects non-integer, NaN, and Infinity values', () => {
    const { fixture, component } = createComponent();
    const bad: (number | string | null)[] = [3.5, 1.25, NaN, Infinity, '5', null];
    for (const v of bad) {
      component.form.get('instrumentCount')?.setValue(v as unknown as number);
      expect(component.form.get('instrumentCount')?.hasError('notInteger'), `value ${v}`).toBe(
        true,
      );
      // 3.5 is INSIDE the range — the error-code split matters: the message
      // must be "not an integer", never "out of range".
      expect(component.form.get('instrumentCount')?.hasError('outOfRange')).toBe(false);
      expect(component.form.valid).toBe(false);
      fixture.detectChanges();
      expect(
        (fixture.nativeElement.querySelector('button[type="submit"]') as HTMLButtonElement)
          .disabled,
      ).toBe(true);
    }
  });

  it('7. Apply dispatches start() exactly once with the exact settings (and again on re-Apply)', () => {
    const { component } = createComponent(); // prefill {7, 250, 1000}, untouched
    component.onApply();
    expect(fake.startCallsCount()).toBe(1);
    expect(fake.lastCall()).toEqual({
      instrumentCount: 7,
      updatesPerBatch: 250,
      batchIntervalMs: 1000,
    });
    component.onApply(); // re-Apply is a legal repeated new run; no deduplication
    expect(fake.startCallsCount()).toBe(2);
    expect(fake.lastCall()).toEqual({
      instrumentCount: 7,
      updatesPerBatch: 250,
      batchIntervalMs: 1000,
    });
  });

  it('8. never calls start() while the form is invalid (handler re-check)', () => {
    const { component } = createComponent();
    component.form.get('instrumentCount')?.setValue(0);
    component.onApply(); // bypasses the disabled button — the re-check must hold
    expect(fake.startCallsCount()).toBe(0);
  });

  it('9. editing without Apply changes nothing (no live-edit)', () => {
    const { component } = createComponent(); // prefill {7, 250, 1000}
    component.form.get('instrumentCount')?.setValue(2);
    component.form.get('updatesPerBatch')?.setValue(40);
    component.form.get('batchIntervalMs')?.setValue(100);
    expect(fake.startCallsCount()).toBe(0);
    // The fake is the stand-in for the active run: edits must not leak in.
    expect(fake.currentSettings).toEqual({
      instrumentCount: 7,
      updatesPerBatch: 250,
      batchIntervalMs: 1000,
    });
  });

  it('10. a RangeError from start() shows a banner instead of crashing (and is cleared on the next Apply)', () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { fixture, component } = createComponent();
    fake.startImpl = () => {
      throw new RangeError('invalid settings: instrumentCount');
    };
    component.onApply(); // valid form, throwing service
    expect(component.startError).toBe('invalid settings: instrumentCount');
    expect(consoleError).toHaveBeenCalled();
    fixture.detectChanges(); // the component is alive
    expect(component.form.valid).toBe(true); // form untouched, Apply re-clickable

    fake.startImpl = (s) => {
      fake.startCalls.push(s);
      return 1;
    };
    component.onApply();
    expect(component.startError).toBeNull();
  });

  it('11. the status indicator mirrors the producer signals (no Pause/Resume on this page)', () => {
    const { fixture } = createComponent();
    const badge = () => fixture.nativeElement.querySelector('.status-badge') as HTMLElement;

    fake.status.set('paused');
    fixture.detectChanges();
    expect(badge().textContent?.trim()).toBe('paused');

    fake.status.set('error');
    fake.lastError.set({ kind: 'wasm-fetch-failed', message: 'wasm 404' });
    fixture.detectChanges();
    expect(badge().textContent?.trim()).toBe('error');
    expect(fixture.nativeElement.querySelector('.error-banner')?.textContent).toContain('wasm 404');

    fake.status.set('running');
    fake.lastError.set(null);
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('.error-banner')).toBeNull();

    // The ONLY button on the page is the Apply button.
    expect(fixture.nativeElement.querySelectorAll('button').length).toBe(1);
  });

  it('12. validateSettings unit contract (no DOM)', () => {
    const run = (key: 'instrumentCount' | 'updatesPerBatch' | 'batchIntervalMs', value: unknown) =>
      validateSettings(key)(new FormControl(value));

    // instrumentCount: 1..50
    expect(run('instrumentCount', 0)).toEqual({
      outOfRange: { actual: 0, min: 1, max: 50 },
    });
    expect(run('instrumentCount', 1)).toBeNull();
    expect(run('instrumentCount', 50)).toBeNull();
    expect(run('instrumentCount', 51)).toEqual({
      outOfRange: { actual: 51, min: 1, max: 50 },
    });
    expect(run('instrumentCount', 3.5)).toEqual({
      notInteger: { actual: 3.5, min: 1, max: 50 },
    });
    expect(
      (run('instrumentCount', NaN) as { notInteger: { actual: number } }).notInteger.actual,
    ).toBeNaN();
    expect(run('instrumentCount', '5')).toEqual({
      notInteger: { actual: '5', min: 1, max: 50 },
    });
    expect(run('instrumentCount', null)).toEqual({
      notInteger: { actual: null, min: 1, max: 50 },
    });

    // updatesPerBatch: 1..1000
    expect(run('updatesPerBatch', 1)).toBeNull();
    expect(run('updatesPerBatch', 1000)).toBeNull();
    expect(run('updatesPerBatch', 0)).toEqual({
      outOfRange: { actual: 0, min: 1, max: 1000 },
    });
    expect(run('updatesPerBatch', 1001)).toEqual({
      outOfRange: { actual: 1001, min: 1, max: 1000 },
    });

    // batchIntervalMs: 50..2000
    expect(run('batchIntervalMs', 50)).toBeNull();
    expect(run('batchIntervalMs', 2000)).toBeNull();
    expect(run('batchIntervalMs', 49)).toEqual({
      outOfRange: { actual: 49, min: 50, max: 2000 },
    });
    expect(run('batchIntervalMs', 2001)).toEqual({
      outOfRange: { actual: 2001, min: 50, max: 2000 },
    });
    expect(run('batchIntervalMs', 150.5)).toEqual({
      notInteger: { actual: 150.5, min: 50, max: 2000 },
    });
  });
});
