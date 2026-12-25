//! Measures separate.rs natively on one job, as dumped by bench/dump.ts.
//!
//!   cargo run --release --example separate -- job.json [--secs 30 | --evals N] [--seed 0] [--runs 1] [--rounds 4] [--set name=value]...
//!
//! Prints one line of JSON; the layout is checked with check::layout_faults().

use nest_core::check::layout_faults;
use nest_core::driver::nest_in;
use nest_core::nest::{NestContext, NestOptions, NestPart};
use nest_core::separate::{separate_strip, SeparateConfig};
use serde::Deserialize;
use std::time::Instant;

#[derive(Deserialize)]
struct Job {
    id: String,
    parts: Vec<NestPart>,
    opts: NestOptions,
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let arg = |name: &str| args.iter().position(|a| a == name).and_then(|i| args.get(i + 1).cloned());
    let job: Job = serde_json::from_str(&std::fs::read_to_string(&args[1]).expect("job file")).expect("job json");
    let mut cfg = SeparateConfig { seed: arg("--seed").map_or(0, |s| s.parse().unwrap()), trace: args.iter().any(|a| a == "--trace"), ..SeparateConfig::default() };
    for (i, word) in args.iter().enumerate() {
        if word == "--set" {
            let (name, value) = args[i + 1].split_once('=').expect("name=value");
            let v: f64 = value.parse().unwrap();
            match name {
                "explore" => cfg.explore = v,
                "shrink" => cfg.shrink = v,
                "max_stall" => cfg.max_stall = v as usize,
                "strikes" => cfg.strikes = v as usize,
                "compress_from" => cfg.compress_from = v,
                "compress_to" => cfg.compress_to = v,
                "compress_stall" => cfg.compress_stall = v as usize,
                "compress_strikes" => cfg.compress_strikes = v as usize,
                "near" => cfg.near = v as usize,
                "anywhere" => cfg.anywhere = v as usize,
                "refine" => cfg.refine = v as usize,
                "together" => cfg.together = v != 0.0,
                "every" => cfg.every = v as usize,
                "press" => cfg.press = v as usize,
                "walk" => cfg.walk = v,
                "walk_stall" => cfg.walk_stall = v as usize,
                "k0" | "k1" | "k2" | "k3" | "k4" | "k5" => cfg.kinds[name[1..].parse::<usize>().unwrap()] = v,
                "polish" => cfg.polish = v as usize,
                "walk_from" => cfg.walk_from = v,
                "walk_to" => cfg.walk_to = v,
                "grid" => cfg.grid = v as usize,
                _ => panic!("unknown setting {name}"),
            }
        }
    }
    let area: f64 = job.parts.iter().map(|p| p.area * p.count as f64).sum();
    let width = job.opts.sheet_width.unwrap();
    let mut ctx = NestContext::with_own_rotations(job.parts, job.opts).expect("parts");
    let t0 = Instant::now();
    let improve = arg("--improve").map_or(20, |v| v.parse().unwrap());
    let start = nest_in(&mut ctx, improve, &mut |_, _| {});
    let nest_secs = t0.elapsed().as_secs_f64();
    let t0 = Instant::now();
    let evals: Option<f64> = arg("--evals").map(|v| v.parse().unwrap());
    let secs: f64 = arg("--secs").map_or(30.0, |v| v.parse().unwrap());
    let (best, report) = separate_strip(&ctx, &start, &cfg, arg("--runs").map_or(1, |v| v.parse().unwrap()), arg("--rounds").map_or(4, |v| v.parse().unwrap()), |report| match evals {
        Some(evals) => report.evals as f64 / evals,
        None => t0.elapsed().as_secs_f64() / secs,
    });
    let took = t0.elapsed().as_secs_f64();
    let density = |len: f64| 100.0 * area / (width * len);
    if let Some(path) = arg("--dump") {
        std::fs::write(path, serde_json::to_string(&best).unwrap()).unwrap();
    }
    println!(
        "{}",
        serde_json::json!({
            "job": job.id, "seed": cfg.seed, "start": density(start.sheets[0].used_h), "density": density(best.sheets[0].used_h),
            "nestSecs": nest_secs, "secs": took, "evals": report.evals, "evalsPerSec": report.evals as f64 / took, "moves": report.moves,
            "sweeps": report.sweeps, "tried": report.lengths_tried, "resolved": report.lengths_resolved,
            "programs": report.programs, "rescuesTried": report.rescues_tried, "rescues": report.rescues, "kinds": report.kinds,
            "faults": layout_faults(&ctx, &best, 4000.0),
        })
    );
}
