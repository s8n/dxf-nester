//! Measures push-apart (src/squeeze.rs) natively on one job, as dumped by
//! bench/dump.ts: { id, parts, opts }.
//!
//!   cargo run --release --example squeeze -- job.json [--secs 10,60,300] [--cells 150] [--stall 50] [--clamp]
//!       nest with 200 layouts, then push-apart until the last of the given
//!       times (seconds of push-apart, measured here); prints the best strip
//!       length at each, and the number of moves that budget comes to
//!   cargo run --release --example squeeze -- job.json --orientations
//!       the mean number of orientations per part, and nothing else
//!   cargo run --release --example squeeze -- job.json --improve N
//!       the ordinary search with N layouts, for comparison at equal time
//!
//! Every layout reported is checked with check::layout_faults(). Prints one
//! line of JSON.

use nest_core::check::layout_faults;
use nest_core::driver::{nest_in, NestResult};
use nest_core::nest::{NestContext, NestOptions, NestPart};
use nest_core::squeeze::{squeeze_with, SqueezeConfig};
use serde::Deserialize;
use std::time::Instant;

#[derive(Deserialize)]
struct Job {
    id: String,
    parts: Vec<NestPart>,
    opts: NestOptions,
}

fn arg(args: &[String], name: &str) -> Option<String> {
    args.iter().position(|a| a == name).and_then(|i| args.get(i + 1).cloned())
}

fn length(r: &NestResult) -> f64 {
    r.sheets.iter().map(|s| s.used_h).fold(0.0, f64::max)
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let job: Job = serde_json::from_str(&std::fs::read_to_string(&args[1]).expect("job file")).expect("job json");
    let area: f64 = job.parts.iter().map(|p| p.area * p.count as f64).sum();
    let width = job.opts.sheet_width.unwrap_or(1.0);
    let density = |len: f64| area / (width * len);
    let mut ctx = NestContext::with_own_rotations(job.parts.clone(), job.opts.clone()).expect("parts");

    if args.iter().any(|a| a == "--orientations") {
        // Orientations per part (the divisor of the budget recommended in EXPERIMENTS.md), averaged over the copies.
        let (mut sum, mut count) = (0usize, 0usize);
        for p in &job.parts {
            sum += ctx.rotations_of(p.id).len() * if job.opts.mirror { 2 } else { 1 } * p.count as usize;
            count += p.count as usize;
        }
        println!("{}", serde_json::json!({ "job": job.id, "orientations": sum as f64 / count.max(1) as f64 }));
        return;
    }
    if let Some(improve) = arg(&args, "--improve") {
        let improve: usize = improve.parse().unwrap();
        let t0 = Instant::now();
        let res = nest_in(&mut ctx, improve, &mut |_, _| {});
        let secs = t0.elapsed().as_secs_f64();
        let faults = layout_faults(&ctx, &res, 4000.0);
        let len = length(&res);
        println!(
            "{}",
            serde_json::json!({ "job": job.id, "improve": improve, "secs": secs, "length": len, "density": density(len), "faults": faults })
        );
        return;
    }

    let secs: Vec<f64> = arg(&args, "--secs").unwrap_or("10,60,300".into()).split(',').map(|s| s.parse().unwrap()).collect();
    let mut cfg = SqueezeConfig::default();
    if let Some(c) = arg(&args, "--cells") {
        cfg.cells = c.parse().unwrap();
    }
    if let Some(c) = arg(&args, "--stall") {
        cfg.max_stall = c.parse().unwrap();
    }
    if let Some(c) = arg(&args, "--reach") {
        cfg.reach = c.parse().unwrap();
    }
    if let Some(c) = arg(&args, "--floor") {
        cfg.floor = c.parse().unwrap();
    }
    if let Some(c) = arg(&args, "--shrink") {
        cfg.shrink = c.parse().unwrap();
    }
    cfg.trace = args.iter().any(|a| a == "--trace");
    cfg.root = !args.iter().any(|a| a == "--area");
    if let Some(c) = arg(&args, "--strikes") {
        cfg.strikes = c.parse().unwrap();
    }
    if let Some(c) = arg(&args, "--restart") {
        cfg.restart = c.parse().unwrap();
    }
    let budget: u64 = arg(&args, "--budget").map_or(u64::MAX, |b| b.parse().unwrap());

    let t0 = Instant::now();
    let start = nest_in(&mut ctx, 200, &mut |_, _| {});
    let t200 = t0.elapsed().as_secs_f64();
    let start_faults = layout_faults(&ctx, &start, 4000.0);

    let t1 = Instant::now();
    let mut checked = 0usize;
    let mut check_secs = 0.0;
    let mut faults_seen: Vec<String> = Vec::new();
    // (moves, seconds of push-apart) at each new best, to put a time on the history.
    let mut found_at: Vec<(u64, f64)> = Vec::new();
    let mut checkpoints: Vec<serde_json::Value> = Vec::new();
    let mut next = 0usize;
    let last = *secs.last().unwrap();
    let (best, report) = squeeze_with(&ctx, &start, budget, &cfg, &mut |rep, best| {
        // Every new best layout is checked; the check's time is not counted.
        if rep.history.len() > checked {
            checked = rep.history.len();
            found_at.push((rep.moves, t1.elapsed().as_secs_f64() - check_secs));
            let tc = Instant::now();
            for f in layout_faults(&ctx, best, 4000.0) {
                faults_seen.push(format!("at {} moves: {}", rep.moves, f));
            }
            check_secs += tc.elapsed().as_secs_f64();
        }
        let t = t1.elapsed().as_secs_f64() - check_secs;
        while next < secs.len() && t >= secs[next] {
            let len = length(best);
            checkpoints.push(serde_json::json!({ "secs": secs[next], "moves": rep.moves, "length": len, "density": density(len) }));
            next += 1;
        }
        t >= last
    });
    let total = t1.elapsed().as_secs_f64() - check_secs;
    let len = length(&best);
    while next < secs.len() {
        // The budget ran out (or the strip could get no shorter) first.
        checkpoints.push(serde_json::json!({ "secs": secs[next], "moves": report.moves, "length": len, "density": density(len), "early": true }));
        next += 1;
    }
    let final_faults = layout_faults(&ctx, &best, 4000.0);
    if let Some(f) = arg(&args, "--dump") {
        std::fs::write(f, serde_json::to_string(&best).unwrap()).unwrap();
    }
    let stalls: Vec<serde_json::Value> =
        report.stalls.iter().map(|&(l, share, pairs)| serde_json::json!({ "len": l, "overlap": share, "pairs": pairs })).collect();
    println!(
        "{}",
        serde_json::json!({
            "job": job.id,
            "cells": cfg.cells,
            "t200": t200,
            "length200": length(&start),
            "box200": start.sheets.iter().map(|s| s.used_w * s.used_h).sum::<f64>(),
            "box": best.sheets.iter().map(|s| s.used_w * s.used_h).sum::<f64>(),
            "recommended": nest_core::squeeze::tighten_recommended(&ctx, &start),
            "defaultMoves": nest_core::squeeze::tighten_moves(&ctx, &start),
            "box200": start.sheets.iter().map(|s| s.used_w * s.used_h).sum::<f64>(),
            "box": best.sheets.iter().map(|s| s.used_w * s.used_h).sum::<f64>(),
            "usedW200": start.sheets[0].used_w,
            "usedW": best.sheets[0].used_w,
            "density200": density(length(&start)),
            "faults200": start_faults,
            "secs": total,
            "moves": report.moves,
            "movesPerSec": report.moves as f64 / total.max(1e-9),
            "lengthsTried": report.lengths_tried,
            "lengthsResolved": report.lengths_resolved,
            "localMinima": report.local_minima,
            "history": report.history,
            "historySecs": found_at,
            "resolved": report.resolved,
            "resolution": report.resolution,
            "startCells": report.start_cells,
            "checkpoints": checkpoints,
            "length": len,
            "density": density(len),
            "faults": final_faults,
            "faultsSeen": faults_seen,
            "stallCount": stalls.len(),
            "lastStalls": stalls.iter().rev().take(5).collect::<Vec<_>>(),
        })
    );
}
