//! Nesting of flat parts onto sheets or a strip: the engine of the
//! dxf-nester web app, usable on its own.
//!
//! ```
//! use nest_core::{nest, NestOptions, NestPart, Pt};
//!
//! let rect = |w: f64, h: f64| vec![Pt { x: 0.0, y: 0.0 }, Pt { x: w, y: 0.0 }, Pt { x: w, y: h }, Pt { x: 0.0, y: h }];
//! let parts = vec![
//!     NestPart::new(1, vec![rect(120.0, 80.0)], vec![], 3),
//!     NestPart::new(2, vec![rect(40.0, 40.0)], vec![], 6),
//! ];
//! let opts = NestOptions {
//!     gap: 2.0,
//!     sheet_width: Some(300.0),
//!     sheet_height: Some(200.0),
//!     rotation_step: 90.0,
//!     ..Default::default()
//! };
//! // 100 more layouts are tried after the planned passes.
//! let result = nest(parts, opts, 100, |_done, _total| {});
//! assert!(result.failures.is_empty());
//! for p in &result.placements {
//!     // Sheet p.sheet; the part turned by p.theta (radians, about its own
//!     // origin, mirrored first if p.mirror), then moved by (p.tx, p.ty).
//!     let _ = (p.part_id, p.sheet, p.theta, p.mirror, p.tx, p.ty);
//! }
//! ```
//!
//! [`nest`] does everything the app does for one nest: it plans placement
//! passes, runs them (a search on a pixel grid, then exact positioning on the
//! parts' outlines), keeps the best by parts placed, stock used, shared cut
//! line and reusable leftover, tries more layouts, tidies small parts out of
//! the offcuts and compacts the result. The steps are public too
//! ([`driver`]), for callers that want to spread passes over threads or show
//! intermediate results, as the app does.
//!
//! The rest of this file is the WASM interface the web app uses: a
//! NestSession mirrors one worker's context, built once from (parts, opts),
//! then any number of passes run against it so the rasterized mask cache
//! warms up once. Everything crosses the boundary as JSON, in the shapes that
//! src/nest/core.ts declares as TypeScript types.

// A validity check for tests and measurements; the web app has no use for it.
#[cfg(not(target_arch = "wasm32"))]
pub mod check;
pub mod compact;
pub mod driver;
pub mod grid;
pub mod leftover;
pub mod nest;
pub mod separate;
pub mod nfp;
pub mod squeeze;
pub mod together;
pub mod trig;

pub use driver::{better_pass, finalize, nest, plan_balanced, plan_improve, plan_stage1, run_pass, Leftover, LeftoverPiece, NestResult};
pub use nest::{NestContext, NestOptions, NestPart, PassResult, PassSpec, Placement, Policy, Pt, SheetInfo};

use wasm_bindgen::prelude::*;

#[wasm_bindgen]
pub struct NestSession {
    ctx: nest::NestContext,
    /// The sequential phase in progress on this session, if any.
    phase: Option<Phase>,
}

/// A sequential phase: work on one finished nest that runs on one thread,
/// started from that nest, run in chunks of work (so that it can show
/// progress and be stopped between chunks), its best nest read at any time.
/// The nest it ends with does not depend on the size of the chunks. Each
/// kind has its own begin method on NestSession and shares the rest.
enum Phase {
    /// Push-apart (squeeze.rs); work is counted in moves.
    Tighten(squeeze::Squeeze),
}

impl Phase {
    /// Up to `work` more units of work; whether the phase is finished.
    fn run(&mut self, ctx: &nest::NestContext, work: u64) -> bool {
        match self {
            Phase::Tighten(tighten) => tighten.run(ctx, work),
        }
    }

    /// Work done and the budget.
    fn progress(&self) -> (u64, u64) {
        match self {
            Phase::Tighten(tighten) => tighten.progress(),
        }
    }

    /// Changes whenever best() does.
    fn improvements(&self) -> usize {
        match self {
            Phase::Tighten(tighten) => tighten.improvements(),
        }
    }

    fn best(&self) -> &NestResult {
        match self {
            Phase::Tighten(tighten) => tighten.best(),
        }
    }
}

#[wasm_bindgen]
impl NestSession {
    /// parts_json: NestPart[]; opts_json: NestOptions — the exact TS shapes.
    /// rotations_json: { partId: degrees[] }, each part's allowed orientations
    ///; parts left out use the rotation
    /// steps. "" has the session work them out itself (nest::part_orientations).
    #[wasm_bindgen(constructor)]
    pub fn new(parts_json: &str, opts_json: &str, rotations_json: &str) -> Result<NestSession, JsError> {
        let parts: Vec<nest::NestPart> =
            serde_json::from_str(parts_json).map_err(|e| JsError::new(&format!("bad parts: {e}")))?;
        let opts: nest::NestOptions =
            serde_json::from_str(opts_json).map_err(|e| JsError::new(&format!("bad options: {e}")))?;
        if rotations_json.is_empty() {
            let ctx = nest::NestContext::with_own_rotations(parts, opts).ok_or_else(|| JsError::new("nothing to nest"))?;
            return Ok(NestSession { ctx, phase: None });
        }
        let by_id: std::collections::HashMap<String, Vec<f64>> =
            serde_json::from_str(rotations_json).map_err(|e| JsError::new(&format!("bad rotations: {e}")))?;
        let mut rotations = std::collections::HashMap::new();
        for (id, list) in by_id {
            let id: i32 = id.parse().map_err(|_| JsError::new(&format!("bad part id in rotations: {id}")))?;
            rotations.insert(id, list);
        }
        let ctx =
            nest::NestContext::new(parts, opts, rotations).ok_or_else(|| JsError::new("nothing to nest"))?;
        Ok(NestSession { ctx, phase: None })
    }

    /// The planned first passes, as PassSpec[] JSON (driver::plan_stage1).
    #[wasm_bindgen(js_name = planStage1)]
    pub fn plan_stage1(&self) -> String {
        serde_json::to_string(&driver::plan_stage1(&self.ctx)).unwrap_or_default()
    }

    /// Passes that deal the parts across sheets, planned from the best
    /// PassResult so far (driver::plan_balanced).
    #[wasm_bindgen(js_name = planBalanced)]
    pub fn plan_balanced(&self, best_json: &str) -> Result<String, JsError> {
        let best: nest::PassResult = serde_json::from_str(best_json).map_err(|e| JsError::new(&format!("bad pass: {e}")))?;
        Ok(serde_json::to_string(&driver::plan_balanced(&self.ctx, &best)).unwrap_or_default())
    }

    /// `count` more layouts to try from number `start` on; `from_json`: the
    /// spec of the best pass to climb from, or "" for random orders
    /// (driver::plan_improve).
    #[wasm_bindgen(js_name = planImprove)]
    pub fn plan_improve(&self, best_json: &str, start: usize, count: usize, from_json: &str) -> Result<String, JsError> {
        let best: nest::PassResult = serde_json::from_str(best_json).map_err(|e| JsError::new(&format!("bad pass: {e}")))?;
        let from: Option<nest::PassSpec> = if from_json.is_empty() {
            None
        } else {
            Some(serde_json::from_str(from_json).map_err(|e| JsError::new(&format!("bad spec: {e}")))?)
        };
        Ok(serde_json::to_string(&driver::plan_improve(&self.ctx, &best, start, count, from.as_ref())).unwrap_or_default())
    }

    /// Run one pass (driver::run_pass): spec_json is a PassSpec, the result a
    /// PassResult as JSON. `progress`, if given, is called with (done, total).
    #[wasm_bindgen(js_name = runPass)]
    pub fn run_pass(&mut self, spec_json: &str, progress: Option<js_sys::Function>) -> Result<String, JsError> {
        let spec: nest::PassSpec = serde_json::from_str(spec_json).map_err(|e| JsError::new(&format!("bad spec: {e}")))?;
        let pass = driver::run_pass(&mut self.ctx, &spec, |done, total| {
            if let Some(callback) = &progress {
                let _ = callback.call2(&JsValue::NULL, &JsValue::from(done as u32), &JsValue::from(total as u32));
            }
        });
        Ok(serde_json::to_string(&pass).unwrap_or_default())
    }

    /// The finished nest from the winning pass, tidied and compacted
    /// (driver::finalize): a NestResult as JSON.
    pub fn finalize(&mut self, pass_json: &str) -> Result<String, JsError> {
        let pass: nest::PassResult = serde_json::from_str(pass_json).map_err(|e| JsError::new(&format!("bad pass: {e}")))?;
        Ok(serde_json::to_string(&driver::finalize(&mut self.ctx, &pass)).unwrap_or_default())
    }

    /// The whole nest on this session: every planned pass, `improve` more
    /// layouts, tidy and finalize (driver::nest_in). A NestResult as JSON.
    pub fn nest(&mut self, improve: usize) -> String {
        serde_json::to_string(&driver::nest_in(&mut self.ctx, improve, &mut |_, _| {})).unwrap_or_default()
    }

    /// Whether the app's "automatic" setting tightens this finished nest
    /// (squeeze::tighten_recommended). result_json: a NestResult.
    #[wasm_bindgen(js_name = tightenRecommended)]
    pub fn tighten_recommended(&self, result_json: &str) -> Result<bool, JsError> {
        let result: NestResult = serde_json::from_str(result_json).map_err(|e| JsError::new(&format!("bad result: {e}")))?;
        Ok(squeeze::tighten_recommended(&self.ctx, &result))
    }

    /// The default budget of tightening for this finished nest, in moves
    /// (squeeze::tighten_moves). result_json: a NestResult.
    #[wasm_bindgen(js_name = tightenMoves)]
    pub fn tighten_moves(&self, result_json: &str) -> Result<f64, JsError> {
        let result: NestResult = serde_json::from_str(result_json).map_err(|e| JsError::new(&format!("bad result: {e}")))?;
        Ok(squeeze::tighten_moves(&self.ctx, &result) as f64)
    }

    /// How many tightening runs the app makes (squeeze::TIGHTEN_RUNS).
    #[wasm_bindgen(js_name = tightenRuns)]
    pub fn tighten_runs() -> u32 {
        squeeze::TIGHTEN_RUNS
    }

    /// Start tightening a finished nest (a NestResult as JSON) on this
    /// session, with `moves` moves in all (squeeze::Squeeze). It replaces any
    /// phase in progress and lives in the session: run it with runPhase().
    /// `seed` picks the run's random numbers (squeeze::SqueezeConfig::seed);
    /// the app starts squeeze::TIGHTEN_RUNS runs, seeds 0 and up, and keeps
    /// the best, as squeeze::squeeze_runs() does.
    #[wasm_bindgen(js_name = beginTighten)]
    pub fn begin_tighten(&mut self, result_json: &str, moves: f64, seed: f64) -> Result<(), JsError> {
        let result: NestResult = serde_json::from_str(result_json).map_err(|e| JsError::new(&format!("bad result: {e}")))?;
        let cfg = squeeze::SqueezeConfig { seed: seed.max(0.0) as u64, ..squeeze::SqueezeConfig::default() };
        let run = squeeze::Squeeze::new(&self.ctx, &result, moves.max(0.0) as u64, cfg);
        self.phase = Some(Phase::Tighten(run));
        Ok(())
    }

    /// Up to `work` more units of the phase in progress. JSON { done, total,
    /// finished, better }: work done and the budget, whether it is finished,
    /// and whether its best nest changed in this chunk (read it with
    /// phaseBest()).
    #[wasm_bindgen(js_name = runPhase)]
    pub fn run_phase(&mut self, work: f64) -> Result<String, JsError> {
        let phase = self.phase.as_mut().ok_or_else(|| JsError::new("no phase begun"))?;
        let before = phase.improvements();
        let finished = phase.run(&self.ctx, work.max(0.0) as u64);
        let (done, total) = phase.progress();
        let better = phase.improvements() > before;
        Ok(serde_json::json!({ "done": done, "total": total, "finished": finished, "better": better }).to_string())
    }

    /// The phase's best nest so far, a NestResult as JSON.
    #[wasm_bindgen(js_name = phaseBest)]
    pub fn phase_best(&self) -> Result<String, JsError> {
        let phase = self.phase.as_ref().ok_or_else(|| JsError::new("no phase begun"))?;
        Ok(serde_json::to_string(phase.best()).unwrap_or_default())
    }

    /// Drop the phase in progress, if any.
    #[wasm_bindgen(js_name = endPhase)]
    pub fn end_phase(&mut self) {
        self.phase = None;
    }

    /// A pass on the pixel grid alone (driver::grid_pass): Placement[] JSON.
    #[wasm_bindgen(js_name = gridPass)]
    pub fn grid_pass(&mut self, spec_json: &str) -> Result<String, JsError> {
        let spec: nest::PassSpec = serde_json::from_str(spec_json).map_err(|e| JsError::new(&format!("bad spec: {e}")))?;
        Ok(serde_json::to_string(&driver::grid_pass(&mut self.ctx, &spec)).unwrap_or_default())
    }

    /// A pass with its small parts moved out of the offcuts
    /// (driver::tidy_small_parts): PassResult JSON, or "" if nothing came of it.
    pub fn tidy(&mut self, pass_json: &str) -> Result<String, JsError> {
        let pass: nest::PassResult = serde_json::from_str(pass_json).map_err(|e| JsError::new(&format!("bad pass: {e}")))?;
        Ok(match driver::tidy_small_parts(&mut self.ctx, &pass) {
            Some(tidied) => serde_json::to_string(&tidied).unwrap_or_default(),
            None => String::new(),
        })
    }

    /// The reusable leftover of a layout (driver::layout_leftover):
    /// placements_json is Placement[], sheets_json SheetInfo[]; Leftover JSON.
    pub fn leftover(&self, placements_json: &str, sheets_json: &str) -> Result<String, JsError> {
        let placements: Vec<nest::Placement> =
            serde_json::from_str(placements_json).map_err(|e| JsError::new(&format!("bad placements: {e}")))?;
        let sheets: Vec<nest::SheetInfo> = serde_json::from_str(sheets_json).map_err(|e| JsError::new(&format!("bad sheets: {e}")))?;
        Ok(serde_json::to_string(&driver::layout_leftover(&self.ctx, &placements, &sheets)).unwrap_or_default())
    }

    /// The grid resolution in use, in drawing units per pixel.
    pub fn resolution(&self) -> f64 {
        self.ctx.resolution()
    }

    /// The orientations a part may take, in degrees.
    #[wasm_bindgen(js_name = rotationsOf)]
    pub fn rotations_of(&self, part_id: i32) -> Vec<f64> {
        self.ctx.rotations_of(part_id)
    }

    /// How many distinct orientations of a part have been rasterized so far.
    #[wasm_bindgen(js_name = maskCount)]
    pub fn mask_count(&self, part_id: i32) -> usize {
        self.ctx.mask_count(part_id)
    }

    #[wasm_bindgen(js_name = instanceCount)]
    pub fn instance_count(&self) -> usize {
        self.ctx.instance_count()
    }

    /// Start a pass: policy is "bl" or "contact", with `pool` sheets open;
    /// `fill`: 0 = off, 1 = PassSpec.fill, 2 = fill with PassSpec.stack.
    #[wasm_bindgen(js_name = beginPass)]
    pub fn begin_pass(&mut self, policy: &str, pool: usize, fill: u8) -> Result<(), JsError> {
        let policy = match policy {
            "bl" => nest::Policy::Bl,
            "contact" => nest::Policy::Contact,
            other => return Err(JsError::new(&format!("bad policy: {other}"))),
        };
        self.ctx.begin_pass(policy, pool, fill);
        Ok(())
    }

    /// Best free position for an instance (target < 0: no preferred sheet).
    /// Returns [sheet, mask, x, y, partId, theta, mirror, offX, offY, wU, hU],
    /// or an empty array if the part fits no sheet. Does not stamp.
    pub fn place(&mut self, instance: usize, target: i32, overhang: bool) -> Vec<f64> {
        let target = if target < 0 { None } else { Some(target as usize) };
        match self.ctx.place(instance, target, overhang) {
            None => Vec::new(),
            Some(fit) => vec![
                fit.sheet as f64,
                fit.mask as f64,
                fit.x as f64,
                fit.y as f64,
                fit.part_id as f64,
                fit.theta,
                if fit.mirror { 1.0 } else { 0.0 },
                fit.off_x,
                fit.off_y,
                fit.w_u,
                fit.h_u,
            ],
        }
    }

    /// Mark a placed part as occupied.
    pub fn stamp(&mut self, sheet: usize, mask: usize, x: usize, y: usize, span_x: bool, span_y: bool) {
        self.ctx.stamp(sheet, mask, x, y, span_x, span_y);
    }

    /// The mask a placed part was placed with: [mask, offX, offY, wU, hU], or
    /// an empty array.
    #[wasm_bindgen(js_name = maskOf)]
    pub fn mask_of(&mut self, instance: usize, theta: f64, mirror: bool) -> Vec<f64> {
        match self.ctx.mask_of(instance, theta, mirror) {
            None => Vec::new(),
            Some((mask, off_x, off_y, w_u, h_u)) => vec![mask as f64, off_x, off_y, w_u, h_u],
        }
    }

    /// Mark a rectangle of pixels as taken.
    pub fn block(&mut self, sheet: usize, x0: usize, y0: usize, x1: usize, y1: usize) {
        self.ctx.block(sheet, x0, y0, x1, y1);
    }

    /// The leftover pieces of one sheet, [x, y, w, h, weight] each; placements
    /// are [part id, mirrored, cos, sin, tx, ty] each (RasterEngine.sheetLeftover).
    #[wasm_bindgen(js_name = sheetLeftover)]
    pub fn sheet_leftover(&self, placements: &[f64], w: f64, h: f64, min_share: f64, min_width: f64) -> Vec<f64> {
        self.ctx.sheet_leftover(placements, w, h, min_share, min_width)
    }

    #[wasm_bindgen(js_name = sheetCount)]
    pub fn sheet_count(&self) -> usize {
        self.ctx.sheet_count()
    }
}

/// Slide every placed part down and left on its exact outline until it is
/// `gap` from a neighbour or at the margin (compact.rs). parts_json:
/// NestPart[], placements_json: Placement[]. Returns the moved placements and,
/// per sheet, the far corner of what is on it, as JSON:
/// { placements, extents: [{ maxX, maxY }] }.
#[wasm_bindgen(js_name = compactPlacements)]
pub fn compact_placements(parts_json: &str, placements_json: &str, margin: f64, gap: f64) -> Result<String, JsError> {
    let parts: Vec<nest::NestPart> =
        serde_json::from_str(parts_json).map_err(|e| JsError::new(&format!("bad parts: {e}")))?;
    let placements: Vec<nest::Placement> =
        serde_json::from_str(placements_json).map_err(|e| JsError::new(&format!("bad placements: {e}")))?;
    let compacted = compact::compact_placements(&parts, &placements, margin, gap);
    let extents: Vec<serde_json::Value> =
        compacted.extents.iter().map(|extent| serde_json::json!({ "maxX": extent.0, "maxY": extent.1 })).collect();
    Ok(serde_json::json!({ "placements": compacted.placements, "extents": extents }).to_string())
}

/// Whether pass `a` is better than pass `b` (driver::better_pass); both PassResult JSON.
#[wasm_bindgen(js_name = betterPass)]
pub fn better_pass_json(a_json: &str, b_json: &str) -> Result<bool, JsError> {
    let a: nest::PassResult = serde_json::from_str(a_json).map_err(|e| JsError::new(&format!("bad pass: {e}")))?;
    let b: nest::PassResult = serde_json::from_str(b_json).map_err(|e| JsError::new(&format!("bad pass: {e}")))?;
    Ok(driver::better_pass(&a, &b))
}

/// Nest parts in one call (driver::nest): parts_json is NestPart[], opts_json
/// NestOptions, `improve` the number of extra layouts to try after the planned
/// passes. Returns a NestResult as JSON.
#[wasm_bindgen(js_name = nest)]
pub fn nest_json(parts_json: &str, opts_json: &str, improve: usize) -> Result<String, JsError> {
    let parts: Vec<nest::NestPart> =
        serde_json::from_str(parts_json).map_err(|e| JsError::new(&format!("bad parts: {e}")))?;
    let opts: nest::NestOptions =
        serde_json::from_str(opts_json).map_err(|e| JsError::new(&format!("bad options: {e}")))?;
    Ok(serde_json::to_string(&driver::nest(parts, opts, improve, |_, _| {})).unwrap_or_default())
}


/// Whether improvement layout number `start` of `attempts` climbs from the
/// best pass so far (driver::improve_from).
#[wasm_bindgen(js_name = improveFrom)]
pub fn improve_from(start: usize, attempts: usize) -> bool {
    driver::improve_from(start, attempts)
}

/// How many improvement layouts are planned at a time (driver::IMPROVE_BATCH).
#[wasm_bindgen(js_name = improveBatch)]
pub fn improve_batch() -> usize {
    driver::IMPROVE_BATCH
}

/// How many balanced rounds follow the first passes at most (driver::MAX_BALANCE_ROUNDS).
#[wasm_bindgen(js_name = maxBalanceRounds)]
pub fn max_balance_rounds() -> usize {
    driver::MAX_BALANCE_ROUNDS
}
