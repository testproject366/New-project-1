# Part 4 plan — Settings page (validated data-producer form)

## Context

Part 4 of 5. Deliverable: the **Settings page** (`src/app/settings/`) — a
validated Reactive Form for the three producer settings, with an **Apply**
button that is the *single* "start a new run" action. This part replaces the
Part 3 `SettingsPlaceholderComponent` with the real form and updates the one
allowed route entry. Everything else from Parts 2/3 is consumed read-only.

Upstream contracts (from `part-2-worker.md` and `part-3-dashboard.md` —
treat as fixed):

- `MarketProducerService` (root singleton,
  `src/app/producer/market-producer.service.ts`):
  - `start(settings: ProducerSettings): number` — **the Apply action.**
    Always a new run: new monotonic run id, totals reset (via the
    aggregator's run-id change in Part 3, automatically — **Part 4 calls
    nothing else**), generation starts even if the previous run was paused.
    Validates `instrumentCount` 1..50, `updatesPerBatch` 1..1000,
    `batchIntervalMs` 50..2000 (each `Number.isInteger` + range) and throws
    `RangeError` **synchronously** on violation — the form is the primary
    gate; the throw is the safety net.
  - `status: ReadonlySignal<ProducerStatus>` —
    `'idle' | 'initializing' | 'running' | 'paused' | 'error'`
  - `currentSettings: ProducerSettings | null` — the active run's settings
    (null before the first `ready`); prefill source for the form.
  - `lastError: ReadonlySignal<ProducerError | null>` — non-null only when
    `status === 'error'`, with a human-readable `message`.
  - Types/constants: `ProducerSettings { instrumentCount, updatesPerBatch,
    batchIntervalMs }`, `DEFAULT_PRODUCER_SETTINGS = { 5, 100, 500 }`,
    `UPDATE_FIELDS = 7` — from `src/app/producer/producer-protocol.ts`.
- Part 3 app shell: `withHashLocation` configured; nav links in `app.html`
  (`routerLink="/settings"`); auto-start `startWithDefaults()` guarded by
  `status() === 'idle'` in the `App` constructor; routes in `app.routes.ts`
  (`''` → dashboard, `'settings'` → placeholder, `'**'` → redirect `''`).
- The aggregator resets on run-id change; Part 4 has **no business with
  aggregates** (no reset call exists, none needed).

Fixed cross-part decisions (do not re-litigate):

- **UI: native Angular + scoped CSS. Zero new npm dependencies** — only
  `ReactiveFormsModule` from `@angular/forms` (already a project dependency,
  v22.3.0; no install step).
- All values are **integers**; ranges: `instrumentCount` 1–50 (default 5),
  `updatesPerBatch` 1–1000 (default 100), `batchIntervalMs` 50–2000
  (default 500). "Updates per batch" is the **total across all instruments**.
- **No live-edit**: editing the form never affects the active run; only
  Apply (`producer.start(formValue)`) changes anything.
- Apply does **not** redirect to the dashboard (the user stays on the
  settings page — see the decision record in the component section).
- Navigation preserves the active run (root singletons; auto-start guarded
  by `idle`) — Part 4 must not create its own service or worker.

Current state (verified against the working tree):

- `src/app/` is still **scaffold-only** (Parts 1–3 not landed yet):
  `app.ts` (root component, no auto-start), `app.config.ts` (router, **no**
  `withHashLocation`), `app.routes.ts` (`[]`), `app.html` (scaffold
  placeholder + lone `<router-outlet />`), `app.spec.ts` (scaffold asserts).
  `src/app/settings-placeholder/` does not exist yet.
- This plan is written against the **planned Part 3 end-state** (its
  `## Files` + "Integration with Part 4" sections); the implementation
  checkpoint below lists the exact preconditions to verify before coding.
- `package.json`: `@angular/forms ^22.3.0` present. `angular.json`:
  `anyComponentStyle` budget 4 kB warn / 8 kB error (settings CSS kept
  minimal); test builder `@angular/build:unit-test` (Vitest, jsdom).

Fixed decisions this plan makes (recorded so Part 5 can rely on them):

1. **Reactive Form** (chosen over template-driven): programmatic prefill
   from `currentSettings`, a single `validateSettings` function shared by
   the validator and tests, `form.getRawValue()` for the exact
   `ProducerSettings` hand-off to `start()`, and trivial spec assertions
   via `form.get('...')`. The task pins a validated integer form with a
   single Apply gate — that is exactly the reactive model's shape. No
   `formGroup` directives from `FormsModule` are used.
2. **Integer handling — native `number` inputs (`type="number"`,
   `step=1`), validated with a single custom validator.** `Number.isInteger`
   rejects `3.5`, `NaN` (empty input), and `Infinity`; the range check
   rejects out-of-bounds. Decision: do NOT fight HTML number-input coercion
   with a text input — with `type="number"` + `step=1` the browser already
   blocks most non-integer entry in the UI, and the validator is the
   authoritative gate (tests set arbitrary values via `setValue`, including
   `NaN`/`3.5`/`0`/`51`, which a text input would only make *easier* to
   test but would not be more correct). The same validator object is
   exported for the spec (no duplication of range logic).
3. **Prefill behavior on init: `currentSettings ??
   DEFAULT_PRODUCER_SETTINGS`** (note: `currentSettings` is a plain
   **getter** per the Part 2 contract, not a signal). `currentSettings`
   is `null` only before the first `ready` — and at that point the run
   was just started with `DEFAULT_PRODUCER_SETTINGS` by Part 3's
   app-level auto-start (or does not exist at all, in which case
   defaults are the task-mandated starting values). So defaults are the
   correct prefill in the `null` case. The form fields are pre-filled
   **once, at construction** and never re-synced from
   `currentSettings` — re-reading it on every `ready` would be *wrong*
   anyway: after an Apply the form must keep the user's values, and
   `currentSettings` changes on every Apply. (The separate
   "applied settings summary" line *does* re-read the getter on every
   template pass — see the component notes.)
4. **Error on `start()` throwing — catch `RangeError` (and nothing else
   propagates as a crash): show a one-line form-level banner
   "Could not start the run: <message>" and log it; do NOT rethrow.**
   Rationale: the form's validation makes a `RangeError` unreachable from
   the UI (Apply is disabled while the form is invalid, and the same
   validator constants gate both), so the catch is a pure safety net for a
   future drift (e.g. someone edits the service's ranges without the
   constants). A crash would break the page; a banner + `console.error`
   preserves the app. The Apply button's state is untouched (the form is
   still valid, the user can press Apply again).
5. **Status indicator on the settings page — a minimal read-only line:**
   `status` badge + `lastError` message when `status === 'error'` (same two
   signals the dashboard renders; the page is already open when a run
   errors, e.g. after clicking Apply with the wasm asset missing). The
   indicator also shows the **applied settings summary** (`currentSettings`,
   e.g. "Active run: 5 instruments, 100 updates / 500 ms") so the user can
   distinguish *form values* (not yet applied) from *applied values* —
   this is the visible proof of "no live-edit". **No Pause/Resume button on
   the settings page** (the task locates the control on the dashboard;
   duplicating it would be a second mutation surface the task doesn't ask
   for). **No redirect on Apply** (see decision below).
6. **Apply does not redirect.** The user stays on `/#/settings` (no
   `router.navigate` in `onApply`). Rationale: the task says Apply "starts
   a new run" and nothing about navigating away; the status indicator on
   the same page immediately shows the new run state (and any error), so
   the user gets feedback in place. The dashboard is one click away in the
   nav; auto-forcing navigation would also break a user who opens
   `/#/settings` deep-link to check settings.

## Files

### 1. `src/app/producer/producer-protocol.ts` (small additive edit)

The ONLY cross-file change into Part 2's territory, and it is explicitly
allowed by Part 2's plan ("Parts 3/4 may add named constants of the range
to `producer-protocol.ts` … don't touch the worker/factory"). **Do not
touch any other line of that file, the service, or the worker.**

Append (named single source of truth — the form's validator AND the spec
import these; the service keeps its inline literals, that's Part 2's code):

```ts
/** Valid ranges for each producer setting (integers, inclusive).
 *  Part 4's form validator and Part 2's start() validation both express
 *  the same contract; keep the two in sync if the task's ranges ever
 *  change. */
export const SETTINGS_RANGES = {
  instrumentCount: { min: 1, max: 50 },
  updatesPerBatch: { min: 1, max: 1000 },
  batchIntervalMs: { min: 50, max: 2000 },
} as const;
```

Notes:

- `as const` keeps the literal types (`min: 1` etc.) for exhaustive
  typing; the validator reads them via `SETTINGS_RANGES[key]`.
- `DEFAULT_PRODUCER_SETTINGS` already lives in this file (Part 2) and is
  reused as-is — no duplicate default constant in Part 4.
- The protocol file stays import-safe for the worker (the worker imports
  `import type` only; the new `const` adds no worker-side runtime cost
  because the worker does not import it value-side — verified by the
  Part 2 rule "the worker bundle gets zero runtime code from the
  protocol file"; `SETTINGS_RANGES` is imported by the *main-thread*
  validator only. If a reviewer worries, the alternative is a separate
  `src/app/settings/settings-ranges.ts` — rejected: one more file for a
  6-line constant, and the protocol file is the documented shared-
  constants home).

### 2. `src/app/settings/settings.ts` (new) — the component

```ts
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
```

Why this shape:

- One function, three call sites — `Validators`-free custom validator,
  synchronous, pure; returns a **different error code per failure class**
  (`notInteger` vs `outOfRange`) so the template can show distinct inline
  messages ("must be an integer" vs "must be between 1 and 50").
- `Number.isInteger` covers `NaN` (empty input with `type=number`),
  `3.5` (step violations that the browser still allows via keyboard/
  paste/JS), and `Infinity`; `typeof v !== 'number'` guards `null`/
  strings. Order matters: the integer check runs first so the message
  for `3.5` is "not an integer", not "out of range" (3.5 IS in range —
  the wrong error would confuse).
- Errors carry `min`/`max` so the template renders the exact bounds
  without hardcoding them a second time.

Component class:

```ts
@Component({
  selector: 'app-settings',
  templateUrl: './settings.html',
  styleUrl: './settings.css',
  imports: [ReactiveFormsModule],
  changeDetectionStrategy: ChangeDetectionStrategy.OnPush,
})
export class SettingsComponent {
  private readonly producer = inject(MarketProducerService);
  private readonly fb = inject(NonNullableFormBuilder);

  /** Built ONCE, in the constructor (decision 3): prefill from the
   *  active run's settings, falling back to the protocol defaults.
   *  No subscription to currentSettings — re-prefilling on every run
   *  change would clobber the user's in-progress edits after Apply. */
  readonly form = this.fb.group({
    instrumentCount: [
      this.initialValue('instrumentCount'),
      validateSettings('instrumentCount'),
    ],
    updatesPerBatch: [
      this.initialValue('updatesPerBatch'),
      validateSettings('updatesPerBatch'),
    ],
    batchIntervalMs: [
      this.initialValue('batchIntervalMs'),
      validateSettings('batchIntervalMs'),
    ],
  });

  private initialValue(key: keyof ProducerSettings): number {
    return this.producer.currentSettings?.[key] ?? DEFAULT_PRODUCER_SETTINGS[key];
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
   *  Cleared on the next (successful) Apply. */
  protected startError: string | null = null;

  protected onApply(): void {
    // form.valid is the gate (button also disabled), but re-check so the
    // handler is safe to call from anywhere (spec, keyboard).
    if (!this.form.valid) return;
    const value = this.form.getRawValue() as ProducerSettings; // exact integers
    try {
      this.producer.start(value);        // new run; totals reset in Part 3
      this.startError = null;
    } catch (err) {
      // Unreachable from the UI (form validation); safety net for drift.
      this.startError =
        err instanceof RangeError ? err.message : 'Could not start the run.';
      console.error('Settings: start() rejected the applied values', err);
    }
  }
}
```

Design notes:

- `form.getRawValue()` (not `value`): after a programmatic `setValue` of
  an invalid value, `value` returns `null` — `getRawValue` returns what
  was set, so the handler's `form.valid` check + the service's `start()`
  validation see the real numbers. (In practice the button is disabled
  while invalid, so this path is only taken with valid values; the
  `getRawValue` choice is belt-and-braces and keeps the spec's
  "start called with exactly the fixed integers" assertion honest.)
- `initialValue` runs in the constructor via field initialization order:
  `form` is the only field that calls it, and `producer` is declared
  before it — class-field initializers run in **declaration order** (ES2022
  field-initialization semantics, independent of `strict: true`; note the
  project has `strict` off, per Part 2's I3). `producer` is a field that
  calls `inject(MarketProducerService)`, `form` is the next field — so by
  the time `form`'s initializer runs and calls `initialValue()`, `producer`
  already holds the injected service. The order is a hard language
  guarantee, not a lint or strict-mode nicety, so it holds regardless of
  compiler flags.
- `OnPush` + signals only (`status`, `lastError`) in the template: change
  detection is driven by signal writes; the form controls update the
  template through `ReactiveFormsModule`'s own CD.
- No `ngOnInit` prefill (that would add a tick of wrong values); the
  form is correct from the first render.

Template (`settings.html`) — three labeled number fields with inline
error slots, an Apply button, the applied-settings summary, and the
status line (decision 5):

```html
<h1>Data-producer settings</h1>
<p class="muted">
  Changes take effect only after you press Apply. Until then the active
  run keeps its current settings.
</p>

<!-- What is actually running (the visible "no live-edit" proof).
     appliedSettings() is a method → re-read per template pass, so this
     line tracks the ACTIVE run while the form fields do not. -->
@if (appliedSettings() as s) {
  <p class="applied">
    Active run: {{ s.instrumentCount }} instruments,
    {{ s.updatesPerBatch }} updates / batch every {{ s.batchIntervalMs }} ms
  </p>
}

<form [formGroup]="form" (ngSubmit)="onApply()" class="settings-form">
  <div class="field">
    <label for="instrumentCount">Instrument count</label>
    <input
      id="instrumentCount"
      type="number" step="1" inputmode="numeric"
      formControlName="instrumentCount"
      [class.invalid]="instrumentCount.invalid && instrumentCount.touched"
    />
    <span class="hint">1–{{ RANGES.instrumentCount.max }}</span>
    @if (instrumentCount.hasError('notInteger')) {
      <span class="error" role="alert">Must be a whole number.</span>
    } @else if (instrumentCount.hasError('outOfRange')) {
      <span class="error" role="alert">
        Must be between {{ RANGES.instrumentCount.min }} and {{ RANGES.instrumentCount.max }}.
      </span>
    }
  </div>

  <!-- updatesPerBatch and batchIntervalMs: identical structure, their own
       ids/labels/ranges (sketch omitted for length) -->

  <div class="actions">
    <button type="submit" [disabled]="form.invalid">Apply</button>
    @if (startError) {
      <span class="error" role="alert">Could not start the run: {{ startError }}</span>
    }
  </div>
</form>

<!-- Minimal status indicator (decision 5): same two signals as the
     dashboard's header. No Pause/Resume here. -->
<div class="status-line">
  <span class="status-badge" [class.error]="status() === 'error'">{{ status() }}</span>
</div>
@if (lastError() as err) {
  <div class="error-banner" role="alert">{{ err.message }}</div>
}
```

Template notes:

- `(ngSubmit)` on the `<form>` lets Enter-in-a-field trigger Apply (form
  semantics, zero JS); `onApply` re-checks `form.valid` anyway.
- Inline errors render on `hasError(...)` (NOT gated on `touched` — the
  task says "inline validation errors"; showing them immediately on a
  bad paste is the less surprising behavior, and the spec asserts the
  text, which is simpler without the touched dance). The `invalid &&
  touched` class only controls the red border styling.
- `startError` banner vs the `lastError` banner are different things:
  the first is "the Apply call itself was rejected" (synchronous, rare);
  the second is "the run is in error state" (worker/wasm level, e.g.
  404 on the wasm asset — expected locally, and the main thing the user
  will actually see after pressing Apply without Rust locally).
- Applied-settings summary renders from `currentSettings` — after Apply
  it updates (the service sets it on `ready`; for `initializing` status
  the summary still shows the previous run's settings until the new
  run's `ready` arrives — that is correct: the new run's settings only
  become "active" when the run is live). CD note: `currentSettings` is a
  getter, not a signal, so its change alone does not trigger OnPush
  re-render — but every `currentSettings` change is accompanied by a
  `status` signal write (`start()` → `initializing`, `ready` →
  `running`), and the template reads `status()`, which is what drives
  the re-render (in zoneless Angular a signal write re-runs CD for
  components whose template tracks that signal). If that pairing ever
  breaks, the fix is to read `currentSettings` through a signal — not a
  concern now.

CSS (`settings.css`): minimal scoped layout — a ~320 px-wide form column,
label/stacked error text, red `.invalid` border, badge/banner colors
reusing the same palette values the dashboard uses (copy the two or three
CSS custom properties, do not import a global stylesheet). Target < 1.5
kB, well under the 4 kB warning budget.

### 3. `src/app/app.routes.ts` (one-line change — the only route edit allowed)

Swap the placeholder for the real component (Part 3's file keeps the
comment "Part 4 replaces …"):

```ts
import { Routes } from '@angular/router';
import { DashboardComponent } from './dashboard/dashboard';
import { SettingsComponent } from './settings/settings';

export const routes: Routes = [
  { path: '', pathMatch: 'full', component: DashboardComponent },
  { path: 'settings', component: SettingsComponent },   // was SettingsPlaceholderComponent
  { path: '**', redirectTo: '' },
];
```

And delete the placeholder directory `src/app/settings-placeholder/`
(created by Part 3; nothing else references it after this edit — verify
with a grep for `settings-placeholder` returning zero hits). The route
path `/settings` is the stable contract the nav links target; hash
routing (`/#/settings`) keeps working because only the component swaps.

### 4. `src/app/app.spec.ts` (one-line update, if Part 3 landed its version)

Part 3's rewritten `app.spec.ts` asserts
`querySelector('app-settings-placeholder')` for the `/settings` route
test. After Part 4 lands, that selector is stale — update it to
`app-settings`. The test itself needs no other change (the fake worker
factory provider stays; `SettingsComponent` injects the real
`MarketProducerService` from the root injector, which the dead worker
factory keeps harmless — `startWithDefaults()` fires in the `App`
constructor, `currentSettings` is `null`, so the form prefills defaults:
deterministic). **If Part 3's `app.spec.ts` is not yet in place when
Part 4 is implemented, do not backport it — note it as a follow-up so
Part 5's full-suite run is green.**

Files touched in this part (summary):

| File | Action |
|---|---|
| `src/app/producer/producer-protocol.ts` | append `SETTINGS_RANGES` (additive only) |
| `src/app/settings/settings.ts` | new (component + `validateSettings`) |
| `src/app/settings/settings.html` | new |
| `src/app/settings/settings.css` | new |
| `src/app/settings/settings.spec.ts` | new (see Tests) |
| `src/app/app.routes.ts` | one-line swap (placeholder → `SettingsComponent`) |
| `src/app/settings-placeholder/` | deleted |
| `src/app/app.spec.ts` | one-line selector update (placeholder → real) |

No `package.json` change (no new dependencies), no `angular.json`, no
tsconfig, no `app.config.ts`, no `app.ts`/`app.html`, no worker/service/
aggregator changes.

## Tests

`src/app/settings/settings.spec.ts` — Vitest (jsdom), suite
`describe('SettingsComponent')` so `--filter=SettingsComponent` targets
it (note: Part 3's dashboard suite is `describe('DashboardComponent')`,
so the two filters are disjoint).

**Fake producer** (the only controllable dependency — no real worker, no
timers, no wasm; mirrors Part 3's `FakeProducer` pattern but for the
surface Part 4 consumes: `start`, `currentSettings`, `status`,
`lastError`):

```ts
class FakeProducer {
  readonly status = signal<ProducerStatus>('running');
  readonly lastError = signal<ProducerError | null>(null);
  currentSettings: ProducerSettings | null = { instrumentCount: 7, updatesPerBatch: 250, batchIntervalMs: 1000 };
  private readonly startCalls: ProducerSettings[] = [];
  startImpl: (s: ProducerSettings) => number = (s) => {
    this.startCalls.push(s);
    this.currentSettings = s;   // mimic the real service's ready-time update
    return 1;
  };
  start(s: ProducerSettings): number { return this.startImpl(s); }
  startCallsCount(): number { return this.startCalls.length; }
  lastCall(): ProducerSettings | undefined { return this.startCalls.at(-1); }
}
```

Provided via `TestBed.configureTestingModule({ providers: [
{ provide: MarketProducerService, useValue: fake } ] })`. The fake's
default `currentSettings` (`{7, 250, 1000}`) doubles as the prefill
fixture; a separate case sets it to `null`.

Test cases:

1. **Default prefill when `currentSettings` is `null`.** Fake with
   `currentSettings = null` → create the component →
   `form.get('instrumentCount').value === 5`,
   `updatesPerBatch === 100`, `batchIntervalMs === 500`
   (`DEFAULT_PRODUCER_SETTINGS`), `form.valid === true`. (Covers the
   "before first ready" case.)
2. **Prefill from the active run.** Fake with `currentSettings = {7, 250,
   1000}` → all three fields show exactly those values and the form is
   valid. Pinned values: the spec's numbers are the assertion.
3. **Validation — out of range (below min).** For each field: set
   `instrumentCount` to `0` (min−1 boundary), `updatesPerBatch` to `0`,
   `batchIntervalMs` to `49` → field invalid with `outOfRange`,
   `form.valid === false`, Apply button `[disabled]`.
4. **Validation — out of range (above max).** `instrumentCount = 51`,
   `updatesPerBatch = 1001`, `batchIntervalMs = 2001` → `outOfRange`,
   Apply disabled.
5. **Validation — boundaries are valid.** `instrumentCount ∈ {1, 50}`,
   `updatesPerBatch ∈ {1, 1000}`, `batchIntervalMs ∈ {50, 2000}` → each
   valid (inclusive bounds), form valid, Apply enabled.
6. **Validation — non-integer / NaN / empty.** Set `3.5` (and `1.25`) on
   a field → `notInteger` (NOT `outOfRange` — 3.5 is inside the range,
   which is why the error-code split matters); `NaN` (what a cleared
   `type=number` input produces) → `notInteger`; `Infinity` →
   `notInteger`. In each case the Apply button is disabled. (These values
   are unreachable via the number input's spinners but ARE reachable via
   `setValue` — i.e. exactly the path the spec must cover, and exactly
   what `getRawValue` would hand to `start()` if the button gate were
   broken.)
7. **Apply dispatches `start` exactly once with the exact settings.**
   Prefill `{7,250,1000}` (case 2 fixture), leave the form untouched,
   click Apply (or `detectChanges()` + `componentInstance.onApply()`)
   → `startCallsCount() === 1` and `lastCall()` deep-equals
   `{ instrumentCount: 7, updatesPerBatch: 250, batchIntervalMs: 1000 }`
   (`toEqual`, exact integers — a regression that stringified, defaulted,
   or mutated a field fails this). Click Apply again → count is 2, second
   call identical (re-Apply is a legal repeated new-run; no
   deduplication expected).
8. **Invalid form → `start` never called.** Set one field out of range
   (e.g. `instrumentCount = 0`), call `onApply()` directly (bypassing the
   disabled button) → `startCallsCount() === 0`. Guards the handler's
   own `form.valid` re-check (defense in depth: the disabled button is
   the primary gate, the re-check is the secondary one).
9. **No live-edit: editing without Apply changes nothing.** Prefill
   `{7,250,1000}`; `setValue` all three fields to different values
   (e.g. `{2, 40, 100}`); do NOT Apply → `startCallsCount() === 0` AND
   `fake.currentSettings` still deep-equals `{7,250,1000}` (the fake is
   the stand-in for the active run — proving the form's edits do not
   leak into the run before Apply). This is the unit-level
   "reset-on-Apply / no live-edit" test: the reset of the *previous*
   run's totals is Part 3's aggregator behavior (covered by Part 3's
   specs); what Part 4 owns is "edits are inert until the single
   `start()` call", which this test pins.
10. **`start` throwing `RangeError` → banner, no crash.** Replace
    `fake.startImpl` with one that throws
    `new RangeError('invalid settings: instrumentCount')`; call
    `onApply()` with a valid form → `startError === 'invalid settings:
    instrumentCount'`, the component is alive (`detectChanges()` throws
    nothing), the form is untouched (still valid, Apply re-clickable),
    `console.error` was called (spy: `vi.spyOn(console, 'error')`). Then
    restore a good `startImpl` and Apply → `startError === null`.
    (Documents decision 4's behavior; the throw is unreachable from the
    real UI — this test covers the drift scenario only.)
11. **Status indicator reflects the producer signals.** Set
    `fake.status.set('paused')` + `detectChanges()` → the badge text is
    `paused`; `status.set('error')` + `lastError.set({ kind:
    'wasm-fetch-failed', message: 'wasm 404' })` → badge `error` and the
    error banner text contains `wasm 404`; back to `running`/`null` →
    banner absent. (Pins decision 5's minimal indicator; no Pause/Resume
    button is present on the page — assert `button` count equals 1, the
    Apply button only.)
12. **`validateSettings` unit checks (exported function, no DOM).**
    Direct calls on a plain `FormControl`-free stub
    (`{ value: v } as AbstractControl`): for `instrumentCount` — `0` →
    `outOfRange`, `1`/`50` → `null`, `51` → `outOfRange`, `3.5` →
    `notInteger`, `NaN` → `notInteger`, `'5'` (string) → `notInteger`,
    `null` → `notInteger`. Same spot-checks for the other two keys'
    bounds. This keeps the *validator contract* (the thing `start()`'s
    safety net mirrors) independently testable from the component.

No fake timers, no real workers, no real wasm, no network: every input is
a fixed value, every dependency is the fake. Run:
`npm test -- --filter=SettingsComponent --watch=false` (validator-only
case 12 lives in the same suite, so the one filter covers the whole
file; `--include=src/app/settings/settings.spec.ts` works too).

## Verification

**Implementation checkpoint (preconditions from upstream parts — verify
before coding; this branch currently still holds the raw scaffold):**

1. `src/app/producer/` exists with `producer-protocol.ts`
   (`DEFAULT_PRODUCER_SETTINGS`, `ProducerSettings`, `ProducerStatus`)
   and `market-producer.service.ts` (`start`, `currentSettings`,
   `status`, `lastError`).
2. `src/app/settings-placeholder/` exists and `app.routes.ts` points
   `'settings'` at it (Part 3's state).
3. `app.config.ts` has `withHashLocation`; `app.ts` has the
   `startWithDefaults()` auto-start guard; `app.html` has the two nav
   links.
If any precondition is missing, Part 3's plan is the reference for what
is expected — do NOT re-implement Part 3 work inside Part 4 (the
`SETTINGS_RANGES` append is the only producer-file edit this part owns).

Local (no Rust toolchain, `public/wasm/` absent — the **normal local
state**; wasm is produced by CI):

1. `npm run build` (production) succeeds; no budget overflow (settings
   CSS < 4 kB; initial JS chunk unchanged in any meaningful sense —
   `ReactiveFormsModule` is small).
2. `npm test -- --watch=false` — full suite green (Parts 2 + 3 suites +
   this part's `SettingsComponent` suite).
3. `npm start` → http://localhost:4200, nav → **Settings** (`/#/settings`
   deep-link must also open directly — hash routing is Part 3's):
   - Form shows defaults **5 / 100 / 500** on a fresh load (auto-start
     prefills `currentSettings` with the defaults after `ready`; if the
     wasm 404s locally the run stays in `error` and `currentSettings` is
     `null` → the form still shows the protocol defaults — both paths
     converge on 5/100/500, which is exactly what the prefill decision
     guarantees).
   - Validation: enter `0` / `51` / `1001` / `49` / `2001` in the
     respective fields → inline "between … and …" errors, Apply
     disabled; type `3.5` (keyboard/paste bypasses `step`) → "must be a
     whole number" error; clear a field → invalid, Apply disabled.
   - Apply with a valid form (e.g. `instrumentCount = 10`) → the
     `start()` call goes through to the worker even with the wasm asset
     missing: the page does NOT break — status settles into `error`
     with the `wasm-fetch-failed` banner ("Could not load
     market_wasm_bg.wasm (HTTP 404)…"), the applied-settings line
     updates to the new values, and the form keeps its values. (With
     Rust available locally / wasm present: Apply → status `running`,
     new run live.)
   - No live-edit: change a field, wait, dashboard totals keep moving
     under the OLD settings; Apply is the only moment the new settings
     take effect.
4. DevTools → Application → Workers: **exactly one** worker after
   Apply (no second worker spawned by the settings page — Part 4
   creates nothing; it only calls `start()` on the root singleton).

Live (after push, wasm present from CI — the real gate):

1. `…/#/settings` deep-link: form renders, run is active in the
   background (one worker in DevTools), status badge shows `running`.
2. Apply with `instrumentCount` changed (e.g. 3 → 8): navigate to the
   dashboard → the table now has **8 rows**, and the totals are
   **reset** (volume `0`, price/spread/VWAP `—` unavailable) until the
   first batch of the new run arrives (≤ 1 batch interval + the 100 ms
   publish tick); the old run's values never reappear (stale-run
   rejection end-to-end).
3. Pause on the dashboard, go to Settings, Apply → the new run is
   **running** (Apply starts generation even when the previous run was
   paused — the task's explicit requirement; observed via the status
   badge on either page).
4. Navigate settings ↔ dashboard several times: one worker, same run,
   totals continuous (no reset on navigation).
5. Push → auto-deploy → refresh the live demo: the change is live
   without a manual deploy (Part 5 owns the pipeline; this is where the
   property is observed end-to-end for Part 4's page).

## Integration with Part 5 (final)

What Part 5 (README + full delivery) can rely on from this part:

- **Test entry points.** `npm test -- --filter=SettingsComponent --watch=false`
  (or `--include=src/app/settings/settings.spec.ts`) runs this page's
  suite; the whole-app run is `npm test -- --watch=false`. Part 5's
  "full test pass" must be green across Parts 1–4 — any red from this
  part traces to the selector update in `app.spec.ts` (risk 7) or the
  `SETTINGS_RANGES` edit (risk: Part 2's own suite doesn't import the
  new constant, so the append is inert for Part 2's tests).
- **README hooks.** The Settings page contributes two documented
  behaviors worth a sentence each in the README's "how it works":
  (a) Apply = one `start()` call = new run + automatic totals reset
  (no separate reset call exists); (b) the form is the primary
  validation gate and `MarketProducerService.start`'s `RangeError` is
  the safety net.
- **Open items handed to Part 5:** (1) the `app.spec.ts` selector
  update must be confirmed present in the final tree; (2) live-demo
  verification of Apply (instrument count change + totals reset +
  one-worker) — Part 5 runs the pushed-deploy check; (3) no Part-4
  decision is deferred or blocking — the page is self-contained; if
  the interview requests a change (e.g. a Reset-to-defaults button,
  or a redirect-on-Apply), both are small additive changes: Reset =
  `form.reset(DEFAULT_PRODUCER_SETTINGS)` (no run effect until Apply —
  note `reset` must NOT call `start()`), redirect = one
  `router.navigate('/')` after a successful `start()` (would require
  deciding whether `startError` should still show — keep it, and the
  banner lives on the dashboard via `lastError` for real errors).

## Risks

1. **Upstream parts not yet landed.** The working tree is still the raw
   scaffold (verified at planning time); this plan targets Part 3's
   planned end-state, so the implementation must run the checkpoint
   list first. Residual risk: Part 3 deviates from its plan in a detail
   this plan assumes (e.g. `currentSettings` populated at `start()`
   instead of on `ready`). Impact is contained: the prefill decision
   (`?? DEFAULT_PRODUCER_SETTINGS`) and the Apply flow both work under
   either timing (the form only reads `currentSettings` once, at
   construction), so a drift here changes *when* the prefill shows the
   applied values, not correctness. Mitigation: the checkpoint step +
   the local verification that checks both the `null` and non-`null`
   prefill paths.
2. **`type="number"` + `step=1` vs "all integers" validation.** Browsers
   allow entering non-integer values into number inputs via keyboard,
   paste, or DevTools (and `valueAsNumber` reports `NaN` for empty) — so
   the custom validator is the authoritative gate and is tested with
   exactly those values (`3.5`, `NaN`, `Infinity`). The UI affordance
   (spinners only step by 1) is convenience, not the guarantee. If a
   reviewer prefers a text input + `Validators.pattern` instead, the
   swap is one attribute + one validator; the spec (cases 3–6) passes
   unchanged because it drives values through `setValue`, not typing.
3. **Form value leaking into the run (live-edit regression).** The
   structural defense is "the form never calls anything on the producer
   except `start()` inside `onApply`" — no `form.valueChanges`
   subscription exists, so there is no live path to break. Test 9 pins
   the behavior; a future "auto-apply on change" feature would be a
   deliberate design change, not an accident.
4. **Double-Apply / rapid clicks.** Two fast Apply clicks = two
   `start()` calls = two new runs (the second supersedes the first;
   run-id tagging + the service's stale guards handle the race exactly
   like any other start-while-running case — Part 2's contract). No
   client-side debounce is added: disabling the button during
   `initializing` would prevent legitimate rapid re-Apply (e.g. fixing a
   wasm 404 by redeploying and re-Applying), and the app has no
   server-side cost to a superseded run (the worker drops the old
   handle on `start`). Documented as intended behavior; test 7 asserts
   repeated Apply = repeated calls (honest contract, not a bug).
5. **`startError` banner vs `lastError` banner confusion.** They are
   separate UI elements for separate failure classes (rejected Apply
   call vs run in error state); both can render simultaneously. Low
   risk: the first is nearly unreachable from the UI (the form gates
   it), and the labels differ ("Could not start the run: …" vs the
   worker's message). Test 10 + Verification step 3 keep both visible
   in the manual check.
6. **Deleting `settings-placeholder/` mid-flight.** The route swap and
   the directory deletion must land in the same commit (a route pointing
   at a deleted component breaks the build; a lingering unused
   placeholder is dead code the build tolerates but Part 5's
   "development history" review shouldn't carry). The grep gate
   (`settings-placeholder` → zero hits in `src/`) is the check.
7. **`app.spec.ts` selector drift.** Part 3's shell spec asserts
   `app-settings-placeholder`; Part 4's one-line update to
   `app-settings` must land with the route swap or the full-suite run
   fails. Flagged in the Files table and the checkpoint; Part 5's full
   `npm test -- --watch=false` run is the backstop.
8. **CSS budget / zero-dependency rule.** Settings page adds only
   `ReactiveFormsModule` (already in `package.json` — no install, no
   lockfile change) and ~1.5 kB of scoped CSS. No new npm dependency is
   introduced by this part; the `anyComponentStyle` error budget (8 kB)
   is not at risk.
