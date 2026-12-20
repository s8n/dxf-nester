//! Times the first nest (no extra layouts) of jobs dumped by bench/dump.ts,
//! for measuring the threaded orientation search (feature `threads`):
//!
//!   cargo run --release --example first_nest -- job.json [job.json ...]
//!   RAYON_NUM_THREADS=4 cargo run --release --features threads --example first_nest -- job.json ...
//!
//! Prints one line of JSON per job: seconds (best of three) and the stock the
//! nest takes, so that runs with and without threads can be checked to agree.

use nest_core::driver::nest_in;
use nest_core::nest::{NestContext, NestOptions, NestPart};
use serde::Deserialize;
use std::time::Instant;

#[derive(Deserialize)]
struct Job {
    id: String,
    parts: Vec<NestPart>,
    opts: NestOptions,
}

fn main() {
    for path in std::env::args().skip(1) {
        let job: Job = serde_json::from_str(&std::fs::read_to_string(&path).expect("job file")).expect("job json");
        let mut best = f64::INFINITY;
        let mut placements = String::new();
        for _ in 0..3 {
            let mut ctx = NestContext::with_own_rotations(job.parts.clone(), job.opts.clone()).expect("parts");
            let t0 = Instant::now();
            let result = nest_in(&mut ctx, 0, &mut |_, _| {});
            best = best.min(t0.elapsed().as_secs_f64());
            placements = serde_json::to_string(&result.placements).unwrap();
        }
        let digest = placements.bytes().fold(0u64, |hash, byte| hash.wrapping_mul(1099511628211).wrapping_add(byte as u64));
        println!("{}", serde_json::json!({ "job": job.id, "secs": best, "placements": format!("{digest:016x}") }));
    }
}
