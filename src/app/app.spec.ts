import { TestBed } from '@angular/core/testing';
import { Router, RouterLink, RouterOutlet, provideRouter } from '@angular/router';
import { App } from './app';
import { routes } from './app.routes';
import {
  MarketProducerService,
  PRODUCER_WORKER_FACTORY,
} from './producer/market-producer.service';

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
    const links = fixture.nativeElement.querySelectorAll('nav a') as NodeListOf<Element>;
    expect(Array.from(links).map((a) => a.textContent?.trim())).toEqual([
      'Dashboard',
      'Settings',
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
    // mockImplementation delegates to the real method so status actually moves
    // out of 'idle' (needed for the guard no-op below), while the counter
    // records each call. (Vitest globals: vi.spyOn, not Jasmine's spyOn.)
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

    f1.destroy();
    f2.destroy();
  });
});
