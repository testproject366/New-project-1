//! Market generator: produces simulated market updates (one trade + a
//! bid/ask snapshot per update). Randomness and price generation live in
//! this Rust code; the Wasm exports are thin wrappers around
//! `MarketGenerator` so `cargo test` on the host exercises the real
//! behavior.

use rand::rngs::StdRng;
use rand::{Rng, SeedableRng};
use std::cell::RefCell;
use wasm_bindgen::prelude::*;

pub const UPDATE_SIZE: usize = 7; // symbolIndex, priceCents, tradeQuantity,
                                  // bidCents, askCents, bidQuantity, askQuantity

/// Application-level limit on instruments (settings range is 1..=50; the
/// Wasm layer enforces a looser 1..=5000 ceiling — validation is host-testable).
pub const MAX_INSTRUMENTS: u32 = 5000;

/// Host-testable validation for the wasm wrappers (they cannot be unit-tested
/// directly: `#[wasm_bindgen]` does not compile on the host target).
pub fn validate_instrument_count(n: u32) -> Result<(), &'static str> {
    if n < 1 || n > MAX_INSTRUMENTS {
        Err("instrument_count out of range (1..=5000)")
    } else {
        Ok(())
    }
}

pub fn validate_batch_size(n: u32) -> Result<(), &'static str> {
    if n < 1 || n > 100_000 {
        Err("batch_size out of range (1..=100000)")
    } else {
        Ok(())
    }
}

/// Max absolute change of the MID price between two consecutive updates of
/// the same instrument: one walk step `h = max(1, mid / 200)` on each side.
/// (Tests use this, plus the half-spread delta, to bound consecutive
/// bid/ask differences — see test 3.)
/// Written with `if` (not `.max`) because `Ord::max` is not yet const-stable
/// on the toolchain CI uses.
pub const fn max_mid_step(mid_cents: i32) -> i32 {
    let step = mid_cents / 200;
    if step < 1 {
        1
    } else {
        step
    }
}

#[derive(Clone, Copy)]
struct InstrumentState {
    mid_cents: i32,        // last mid price
    spread_half_cents: i32, // half-spread (>= 1) so ask = mid + half, bid = mid - half
    vol: i32,              // current trade-quantity scale (random-walks slowly)
    book_bid: i32,         // current best bid size
    book_ask: i32,         // current best ask size
    base_cents: i32,       // initial base price, used by the mean-reversion kick
}

pub struct MarketGenerator {
    rng: StdRng,
    instruments: Vec<InstrumentState>,
}

/// Fixed symbol table (Greek-letter names); longer names stay stable,
/// beyond the table `INST{i+1}` keeps them unique.
const SYMBOL_NAMES: [&str; 20] = [
    "ALFA", "BETA", "GAMMA", "DELTA", "EPSILON", "ZETA", "ETA", "THETA", "IOTA", "KAPPA",
    "LAMBDA", "MU", "NU", "XI", "OMICRON", "PI", "RHO", "SIGMA", "TAU", "OMEGA",
];

fn symbol_name(i: usize) -> String {
    SYMBOL_NAMES.get(i).map_or_else(|| format!("INST{}", i + 1), |s| s.to_string())
}

impl MarketGenerator {
    pub fn new(seed: u64, instrument_count: usize) -> Self {
        let mut rng = StdRng::seed_from_u64(seed);
        // instrument_count >= 1; caller (Part 2) validates 1..=50
        let instruments = (0..instrument_count)
            .map(|i| {
                let base = (5000 + i as i32 * 500) * 10; // $500, $550, ... (cents×10 for headroom)
                let mid = base + rng.gen_range(-base / 20..base / 20); // deterministic-ish start
                InstrumentState {
                    mid_cents: mid.max(1000), // never near zero
                    spread_half_cents: rng.gen_range(1..11), // half-spread 1..10 cents
                    vol: rng.gen_range(5..=50),
                    book_bid: rng.gen_range(100..=1000),
                    book_ask: rng.gen_range(100..=1000),
                    base_cents: base,
                }
            })
            .collect();
        Self { rng, instruments }
    }

    pub fn symbols(&self) -> Vec<String> {
        (0..self.instruments.len()).map(symbol_name).collect()
    }

    /// Returns exactly `batch_size` updates, flat, 7 i32 each (i32::LE order
    /// in memory; caller reads as Int32Array on x86/ARM, both little-endian).
    pub fn generate_into(&mut self, batch_size: usize, out: &mut [i32]) {
        assert_eq!(out.len(), batch_size * UPDATE_SIZE);
        for chunk in out.chunks_exact_mut(UPDATE_SIZE) {
            let update = self.next_update();
            chunk.copy_from_slice(&update);
        }
    }

    /// One update for one randomly chosen instrument; per-instrument state
    /// (mid, half-spread, volume scale, book sizes) evolves between calls.
    fn next_update(&mut self) -> [i32; UPDATE_SIZE] {
        // 1. Pick instrument uniformly (each update independent → an
        //    instrument may repeat within a batch).
        let k = self.rng.gen_range(0..self.instruments.len());
        let inst = &mut self.instruments[k];

        // 2. Price evolution: bounded random walk + occasional mean-reversion
        //    kick toward the initial base; half-spread walks in [1, 50].
        let h = max_mid_step(inst.mid_cents);
        inst.mid_cents += self.rng.gen_range(-h..=h);
        if self.rng.gen_bool(0.05) {
            // Pull the mid 0.5% toward the initial base price.
            inst.mid_cents += (inst.base_cents - inst.mid_cents) / 200;
        }
        inst.mid_cents = inst.mid_cents.clamp(1000, 10_000_000);
        inst.spread_half_cents += self.rng.gen_range(-1..=2);
        inst.spread_half_cents = inst.spread_half_cents.clamp(1, 50);
        let bid = inst.mid_cents - inst.spread_half_cents;
        let ask = inst.mid_cents + inst.spread_half_cents;
        // spread_half >= 1 and mid >= 1000 → bid > 0, ask > 0, bid < ask
        // by construction.

        // 3. Trade quantity: random-walk the volume scale, then draw 1..=vol.
        inst.vol = (inst.vol + self.rng.gen_range(-inst.vol / 10..=inst.vol / 10)).clamp(1, 5000);
        let trade_qty = self.rng.gen_range(1..=inst.vol.max(1)).max(1);

        // 4. Book quantities: each side random-walks in [0, 50_000]; 0 is a
        //    valid resting size (the app handles the zero-denominator
        //    imbalance path).
        inst.book_bid = (inst.book_bid + self.rng.gen_range(-100..=100)).clamp(0, 50_000);
        inst.book_ask = (inst.book_ask + self.rng.gen_range(-100..=100)).clamp(0, 50_000);

        // 5. Trade price is that update's bid or ask (simplified model).
        let price = if self.rng.gen_bool(0.5) { bid } else { ask };

        debug_assert!(price > 0 && bid > 0 && ask > 0);
        debug_assert!(bid < ask);
        debug_assert!(trade_qty > 0);
        debug_assert!((inst.book_bid >= 0) && (inst.book_ask >= 0));
        debug_assert!(price == bid || price == ask);

        // 6. Contract order:
        // symbolIndex, priceCents, tradeQuantity, bidCents, askCents,
        // bidQuantity, askQuantity.
        [k as i32, price, trade_qty, bid, ask, inst.book_bid, inst.book_ask]
    }
}

// The Wasm module holds at most ONE generator, owned by the Worker for the
// life of a run; `create_generator` replaces it (old one dropped). The Worker
// is single-threaded, so `RefCell` is safe here.
thread_local! {
    static GENERATOR: RefCell<Option<MarketGenerator>> = const { RefCell::new(None) };
}

#[wasm_bindgen(js_name = "createGenerator")]
pub fn create_generator(seed: u64, instrument_count: u32) -> Result<(), JsValue> {
    validate_instrument_count(instrument_count).map_err(|e| JsValue::from_str(e))?;
    let new_gen = MarketGenerator::new(seed, instrument_count as usize);
    GENERATOR.with(|g| {
        // Replaces the current generator (old one dropped, memory reclaimed
        // immediately); no handle to track.
        *g.borrow_mut() = Some(new_gen);
        Ok(())
    })
}

#[wasm_bindgen(js_name = "getSymbols")]
pub fn get_symbols() -> Result<Vec<String>, JsValue> {
    GENERATOR.with(|g| {
        let gen = g.borrow();
        gen.as_ref()
            .map(|gen| gen.symbols())
            .ok_or_else(|| JsValue::from_str("no generator: call createGenerator first"))
    })
}

#[wasm_bindgen(js_name = "generateBatch")]
pub fn generate_batch(batch_size: u32) -> Result<Vec<i32>, JsValue> {
    validate_batch_size(batch_size).map_err(|e| JsValue::from_str(e))?;
    GENERATOR.with(|g| {
        let mut gen = g.borrow_mut();
        let gen = gen
            .as_mut()
            .ok_or_else(|| JsValue::from_str("no generator: call createGenerator first"))?;
        let mut out = vec![0; batch_size as usize * UPDATE_SIZE];
        gen.generate_into(batch_size as usize, &mut out);
        Ok(out)
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn gen_updates(seed: u64, n: usize, batch_size: usize) -> Vec<i32> {
        let mut gen = MarketGenerator::new(seed, n);
        let mut out = vec![0; batch_size * UPDATE_SIZE];
        gen.generate_into(batch_size, &mut out);
        out
    }

    // 1.
    #[test]
    fn generate_returns_exact_batch_size() {
        for batch_size in [1usize, 7, 100, 1000] {
            let mut gen = MarketGenerator::new(42, 5);
            let mut out = vec![0; batch_size * UPDATE_SIZE];
            gen.generate_into(batch_size, &mut out);
            assert_eq!(out.len(), batch_size * UPDATE_SIZE);
            // The last 7 elements form a valid update: the whole array was
            // written, not just its length.
            let last = &out[out.len() - UPDATE_SIZE..];
            assert!((0..5).contains(&last[0]));
            assert!(last[1] > 0 && last[3] > 0 && last[4] > 0);
            assert!(last[3] < last[4]);
            assert!(last[2] > 0);
            assert!(last[5] >= 0 && last[6] >= 0);
            assert!(last[1] == last[3] || last[1] == last[4]);
        }
    }

    // 2.
    #[test]
    fn updates_satisfy_invariants() {
        const N: usize = 10;
        const BATCH: usize = 1000;
        let out = gen_updates(42, N, BATCH);
        assert_eq!(out.len(), BATCH * UPDATE_SIZE);
        for update in out.chunks_exact(UPDATE_SIZE) {
            // Indexing (not a slice destructure): `chunks_exact` yields
            // `&[i32]`, and a fixed-length slice pattern is refutable.
            let sym = update[0];
            let price = update[1];
            let qty = update[2];
            let bid = update[3];
            let ask = update[4];
            let bid_qty = update[5];
            let ask_qty = update[6];
            assert!((0..N as i32).contains(&sym));
            assert!(price > 0 && bid > 0 && ask > 0);
            assert!(bid < ask);
            assert!(qty > 0);
            assert!(bid_qty >= 0 && ask_qty >= 0);
            assert!(price == bid || price == ask);
        }
    }

    // 3.
    #[test]
    fn prices_evolve_not_independent() {
        const BATCH: usize = 200;
        let mut gen = MarketGenerator::new(42, 1);
        // The test lives in the same module, so it reads the instrument's
        // mid directly after each update (no need to reconstruct mid from
        // the emitted bid).
        let mut mids: Vec<i32> = Vec::with_capacity(BATCH);
        for _ in 0..BATCH {
            let _update = gen.next_update();
            mids.push(gen.instruments[0].mid_cents);
        }
        // (a) The price moves: not all mids are identical.
        assert!(mids.windows(2).any(|w| w[0] != w[1]));
        // (b) Every consecutive step is bounded (see max_mid_step).
        for pair in mids.windows(2) {
            let (prev, cur) = (pair[0], pair[1]);
            assert!(
                (cur - prev).abs() <= 2 * max_mid_step(prev),
                "mid moved {prev} -> {cur}, beyond 2 * max_mid_step"
            );
        }
    }

    // 4.
    #[test]
    fn deterministic_for_same_seed() {
        let a = gen_updates(123, 5, 500);
        let b = gen_updates(123, 5, 500);
        assert_eq!(a, b);
        // A different seed drives a different sequence: the first mismatch
        // must appear within the first few hundred updates.
        let c = gen_updates(124, 5, 500);
        assert_ne!(a, c);
        let mismatch = a
            .iter()
            .zip(&c)
            .position(|(x, y)| x != y)
            .expect("different seeds must differ");
        assert!(mismatch < 200 * UPDATE_SIZE);
    }

    // 5.
    #[test]
    fn symbols_are_stable_and_count_matches() {
        let a = MarketGenerator::new(7, 5).symbols();
        let b = MarketGenerator::new(7, 5).symbols();
        assert_eq!(a.len(), 5);
        assert_eq!(a, b);
        assert_eq!(a[0], "ALFA");
        assert_eq!(a[1], "BETA");
        let mut uniq = a.clone();
        uniq.sort();
        uniq.dedup();
        assert_eq!(uniq.len(), a.len());
    }

    // 6.
    #[test]
    fn per_instrument_state_retained_between_calls() {
        const BATCH: usize = 50;
        let mut gen = MarketGenerator::new(42, 1);
        let mut first = vec![0; BATCH * UPDATE_SIZE];
        let mut second = vec![0; BATCH * UPDATE_SIZE];
        gen.generate_into(BATCH, &mut first);
        gen.generate_into(BATCH, &mut second);
        let last_bid = first[BATCH * UPDATE_SIZE - 4];
        let last_mid = gen.instruments[0].mid_cents;
        let first_bid = second[3];
        // The second batch's first update continues from the first batch's
        // final state: bid moves at most the walk bound plus the half-spread
        // walk (2 cents) between the two batches.
        let bound = 2 * max_mid_step(last_mid) + 2;
        assert!(
            (first_bid - last_bid).abs() <= bound,
            "state not carried across calls: bid {last_bid} -> {first_bid}, bound {bound}"
        );
    }

    // 7.
    // NOTE (intentional): 5000 exceeds the application settings limit
    // (`updatesPerBatch` 1..1000) — a deliberate core-stress size that
    // exercises the core generator far beyond what the UI will ever
    // request; the app limit is a settings constraint (Parts 2/4), not a
    // core constraint (the wasm layer accepts `batchSize` up to 100_000).
    #[test]
    fn all_instruments_appear_in_a_large_batch() {
        const N: usize = 5;
        const BATCH: usize = 5000;
        let out = gen_updates(42, N, BATCH);
        let mut seen = vec![false; N];
        for update in out.chunks_exact(UPDATE_SIZE) {
            seen[update[0] as usize] = true;
        }
        assert!(seen.iter().all(|&s| s), "some instrument never appeared in a batch of {BATCH}");
    }

    // 8.
    #[test]
    fn book_quantities_stay_nonnegative() {
        const N: usize = 10;
        const BATCH: usize = 2000;
        let out = gen_updates(42, N, BATCH);
        for update in out.chunks_exact(UPDATE_SIZE) {
            assert!(update[5] >= 0 && update[6] >= 0);
        }
    }

    // 9.
    #[test]
    fn validation_rejects_out_of_range() {
        assert!(validate_instrument_count(1).is_ok());
        assert!(validate_instrument_count(5000).is_ok());
        assert!(validate_instrument_count(0).is_err());
        assert!(validate_instrument_count(5001).is_err());
        assert!(validate_batch_size(1).is_ok());
        assert!(validate_batch_size(100_000).is_ok());
        assert!(validate_batch_size(0).is_err());
        assert!(validate_batch_size(100_001).is_err());
    }
}
