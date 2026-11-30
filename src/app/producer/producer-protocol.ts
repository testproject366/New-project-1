/**
 * Message protocol and shared constants for the market-data Web Worker and
 * the `MarketProducerService` (Part 2).
 *
 * This file is the single source of truth for the wire shapes. It is
 * `import type`-safe: the worker imports nothing here at runtime, so the
 * worker bundle never pulls in Angular code. The only runtime exports are
 * the constants.
 */

/** One market update is 7 flat i32 (see Part 1 contract). */
export const UPDATE_FIELDS = 7 as const;

/**
 * How long the service tolerates status === 'initializing' before surfacing
 * a readable error. A liveness backstop for a hung fetch/instantiate —
 * deliberately NOT scattered as a literal; raise here if live checks show
 * false positives (Plan Part 2, Risk #9).
 */
export const INIT_WATCHDOG_MS = 10_000;

export interface ProducerSettings {
  instrumentCount: number; // 1..50
  updatesPerBatch: number; // 1..1000 (total across all instruments)
  batchIntervalMs: number; // 50..2000
}

export const DEFAULT_PRODUCER_SETTINGS: ProducerSettings = {
  instrumentCount: 5,
  updatesPerBatch: 100,
  batchIntervalMs: 500,
};

/** Valid ranges for each producer setting (integers, inclusive).
 *  Part 4's form validator and Part 2's start() validation both express
 *  the same contract; keep the two in sync if the task's ranges ever
 *  change. */
export const SETTINGS_RANGES = {
  instrumentCount: { min: 1, max: 50 },
  updatesPerBatch: { min: 1, max: 1000 },
  batchIntervalMs: { min: 50, max: 2000 },
} as const;

export type ProducerStatus =
  | 'idle' // no run yet
  | 'initializing' // worker created / wasm loading, start requested
  | 'running'
  | 'paused'
  | 'error'; // init or fatal worker error; lastError is set

export type ProducerError =
  | { kind: 'worker-creation-failed'; message: string }
  | { kind: 'wasm-fetch-failed'; message: string }
  | { kind: 'wasm-instantiate-failed'; message: string }
  | { kind: 'generator-creation-failed'; message: string }
  | { kind: 'generation-failed'; message: string } // fatal batch error, run stopped
  | { kind: 'worker-crashed'; message: string };

/**
 * Main → worker commands. The worker ignores any command that does not fit
 * its current state instead of crashing (state machine in the worker).
 *
 * `start` always begins a NEW run: the worker calls `createGenerator`, which
 * replaces the wasm's single generator (fresh per-instrument state = fresh
 * run — the old generator's memory is reclaimed inside the wasm), and
 * restarts the batch timer with the new settings. `wasmBase` is computed on
 * the main thread from `location.baseHref` because a dedicated worker's
 * `self.location` is the worker script URL, not the page's (base-href-safe
 * URL strategy, Plan Part 2 §2).
 */
export type ProducerCommand =
  | {
      type: 'start';
      runId: number;
      settings: ProducerSettings;
      seed: number;
      wasmBase: string;
    }
  | { type: 'pause' }
  | { type: 'resume' }
  | { type: 'stop' };

/** Worker → main events. No other events exist (no heartbeats). */
export type ProducerEvent =
  | { type: 'ready'; symbols: string[]; runId: number }
  | { type: 'batch'; runId: number; updates: Int32Array; updatesPerBatch: number }
  | { type: 'paused'; runId: number }
  | { type: 'resumed'; runId: number }
  | { type: 'stopped' }
  | { type: 'error'; error: ProducerError; runId: number | null };

/**
 * The service's public batch type (consumed by Parts 3/4).
 * `updates.length === updatesPerBatch * UPDATE_FIELDS` is guaranteed by Part
 * 1; consumers may validate defensively.
 */
export interface BatchEvent {
  runId: number;
  updates: Int32Array;
  updatesPerBatch: number;
}
