//! The nesting pipeline on top of the grid engine: planning passes, running
//! them (grid search plus exact positioning), comparing their results, tidying
//! and finalizing the winner, and `nest()`, which does all of it. Everything
//! here is deterministic: the same parts and options give the same specs and
//! the same results, bit for bit, on any thread and any platform.

use crate::compact::{compact_placements, js_hypot, ExactLayout};
use crate::grid::{snap_px, Pt as GPt};
use crate::leftover::stock_leftover;
use crate::nest::{add_order, lead_order, Fit, NestContext, NestOptions, NestPart, PassResult, PassSpec, Placement, Policy, SheetInfo};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;

/// A rectangle of free stock worth keeping, in sheet units.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct LeftoverPiece {
    pub sheet: usize,
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
    /// 0..1: how much of its area counts, given how narrow it is.
    pub weight: f64,
}

/// What a nest leaves behind.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Default)]
pub struct Leftover {
    pub pieces: Vec<LeftoverPiece>,
    /// Sum of the pieces' areas.
    pub area: f64,
    /// Sum of the pieces' areas times their weights.
    pub worth: f64,
    /// What layouts are ranked by.
    pub score: f64,
}

/// The finished nest.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct NestResult {
    pub placements: Vec<Placement>,
    pub sheets: Vec<SheetInfo>,
    pub sheet_w: f64,
    pub sheet_h: Option<f64>,
    pub resolution: f64,
    pub utilization: f64,
    /// Part ids that could not be placed at all.
    pub failures: Vec<i32>,
    pub leftover: Leftover,
    /// Gap 0: total length of cut line parts share; None with a gap.
    pub shared_cut: Option<f64>,
}

/// How many balanced rounds follow stage 1 at most.
pub const MAX_BALANCE_ROUNDS: usize = 8;

/// Grid for PassResult::span_area: this many rows and columns per sheet.
const SPAN_STEPS: usize = 256;

/// As in better_pass: a difference in leftover has to be worth having before it decides.
const MIN_GAIN: f64 = 0.002;

struct Rules {
    min_share: f64,
    min_width: f64,
    exponent: f64,
}

fn leftover_rules(opts: &NestOptions) -> Rules {
    Rules {
        min_share: opts.min_offcut.unwrap_or(0.03),
        min_width: opts.min_offcut_width.unwrap_or(0.1),
        exponent: match opts.offcuts.as_deref() {
            Some("total") => 1.0,
            Some("balanced") => 1.25,
            _ => 1.5,
        },
    }
}

/// What a piece adds to the leftover score: its weighted share of the stock
/// to the power `exponent`. The three powers the options offer are taken by
/// square roots, which every platform rounds the same way.
fn piece_score(w: f64, h: f64, weight: f64, stock_w: f64, stock_h: f64, exponent: f64) -> f64 {
    let share = ((w * h) / (stock_w * stock_h)) * weight;
    if exponent == 1.0 {
        share
    } else if exponent == 1.5 {
        share * share.sqrt()
    } else if exponent == 1.25 {
        share * share.sqrt().sqrt()
    } else {
        share.powf(exponent)
    }
}

fn placed_rings(part: &NestPart, pl: &Placement) -> Vec<Vec<GPt>> {
    let cos = crate::trig::cos(pl.theta);
    let sin = crate::trig::sin(pl.theta);
    part.rings
        .iter()
        .map(|ring| {
            ring.iter()
                .map(|p| {
                    let x = if pl.mirror { -p.x } else { p.x };
                    GPt { x: x * cos - p.y * sin + pl.tx, y: x * sin + p.y * cos + pl.ty }
                })
                .collect()
        })
        .collect()
}

fn part_by_id(ctx: &NestContext) -> HashMap<i32, usize> {
    let mut map = HashMap::new();
    for &pi in &ctx.instances {
        map.entry(ctx.parts[pi].id).or_insert(pi);
    }
    map
}

/// The leftover pieces of one sheet holding `placements`.
fn sheet_pieces(ctx: &NestContext, by_id: &HashMap<i32, usize>, placements: &[&Placement], w: f64, h: f64, rules: &Rules) -> Vec<LeftoverPiece> {
    let rings: Vec<Vec<Vec<GPt>>> =
        placements.iter().filter_map(|pl| by_id.get(&pl.part_id).map(|&pi| placed_rings(&ctx.parts[pi], pl))).collect();
    stock_leftover(&rings, w, h, rules.min_share, rules.min_width)
        .into_iter()
        .map(|p| LeftoverPiece { sheet: 0, x: p.x, y: p.y, w: p.w, h: p.h, weight: p.weight })
        .collect()
}

/// Each sheet's stock rectangle, for the leftover measure: the sheet, the used
/// length of a strip, or (no sheet at all) the nest's bounding box.
fn stock_rect(ctx: &NestContext, s: &SheetInfo) -> (f64, f64) {
    match ctx.sheet_h {
        Some(h) => (ctx.sheet_w, h),
        None => (if ctx.opts.sheet_width.is_some() { ctx.sheet_w } else { s.used_w }, s.used_h),
    }
}

/// Leftover and shared cut line of a layout.
pub(crate) fn measure_layout(ctx: &NestContext, placements: &[Placement], sheets: &[SheetInfo]) -> (Leftover, Option<f64>) {
    let by_id = part_by_id(ctx);
    let rules = leftover_rules(&ctx.opts);
    let mut out = Leftover::default();
    for (si, sheet) in sheets.iter().enumerate() {
        let (w, h) = stock_rect(ctx, sheet);
        let on: Vec<&Placement> = placements.iter().filter(|pl| pl.sheet == si && by_id.contains_key(&pl.part_id)).collect();
        for mut piece in sheet_pieces(ctx, &by_id, &on, w, h, &rules) {
            piece.sheet = si;
            out.area += piece.w * piece.h;
            out.worth += piece.w * piece.h * piece.weight;
            out.score += piece_score(piece.w, piece.h, piece.weight, w, h, rules.exponent);
            out.pieces.push(piece);
        }
    }
    if ctx.opts.gap > 0.0 || sheets.is_empty() {
        return (out, None);
    }
    let side = ctx.sheet_w.min(ctx.sheet_h.unwrap_or(ctx.sheet_w));
    let shared = shared_cut_length(ctx, &by_id, placements, 1e-5 * side, 0.01 * side);
    (out, Some(shared))
}

/// Total length of cut line that parts on the same sheet share: stretches
/// where a straight edge of one lies on a straight edge of another, within
/// `tol`. Only edges of at least `min_edge` are looked at, which leaves out the
/// short chords curves are made of (they hardly ever coincide, and there are many).
fn shared_cut_length(ctx: &NestContext, by_id: &HashMap<i32, usize>, placements: &[Placement], tol: f64, min_edge: f64) -> f64 {
    struct Seg {
        ax: f64,
        ay: f64,
        ux: f64,
        uy: f64,
        len: f64,
    }
    struct Item {
        sheet: usize,
        x0: f64,
        y0: f64,
        x1: f64,
        y1: f64,
        segs: Vec<Seg>,
    }
    let mut items: Vec<Item> = Vec::new();
    for pl in placements {
        let Some(&pi) = by_id.get(&pl.part_id) else { continue };
        let mut item = Item { sheet: pl.sheet, x0: f64::INFINITY, y0: f64::INFINITY, x1: f64::NEG_INFINITY, y1: f64::NEG_INFINITY, segs: Vec::new() };
        for ring in placed_rings(&ctx.parts[pi], pl) {
            let n = ring.len();
            if n == 0 {
                continue;
            }
            let mut j = n - 1;
            for i in 0..n {
                let a = ring[j];
                let b = ring[i];
                item.x0 = item.x0.min(a.x);
                item.y0 = item.y0.min(a.y);
                item.x1 = item.x1.max(a.x);
                item.y1 = item.y1.max(a.y);
                let len = js_hypot(b.x - a.x, b.y - a.y);
                if len >= min_edge {
                    item.segs.push(Seg { ax: a.x, ay: a.y, ux: (b.x - a.x) / len, uy: (b.y - a.y) / len, len });
                }
                j = i;
            }
        }
        if !item.segs.is_empty() {
            items.push(item);
        }
    }
    items.sort_by(|p, q| p.sheet.cmp(&q.sheet).then(p.x0.partial_cmp(&q.x0).unwrap_or(std::cmp::Ordering::Equal)));
    let mut total = 0.0;
    for i in 0..items.len() {
        let a = &items[i];
        for b in &items[i + 1..] {
            if b.sheet != a.sheet || b.x0 > a.x1 + tol {
                break;
            }
            if b.y0 > a.y1 + tol || b.y1 < a.y0 - tol {
                continue;
            }
            for s in &a.segs {
                for t in &b.segs {
                    // Parallel (either direction), and t's start on s's line.
                    let cross = s.ux * t.uy - s.uy * t.ux;
                    if cross.abs() * s.len.min(t.len) > tol {
                        continue;
                    }
                    let dx = t.ax - s.ax;
                    let dy = t.ay - s.ay;
                    if (dx * s.uy - dy * s.ux).abs() > tol {
                        continue;
                    }
                    // Overlap of the two along s.
                    let p0 = dx * s.ux + dy * s.uy;
                    let p1 = p0 + (s.ux * t.ux + s.uy * t.uy) * t.len;
                    let over = s.len.min(p0.max(p1)) - p0.min(p1).max(0.0);
                    if over > tol {
                        total += over;
                    }
                }
            }
        }
    }
    total
}

/// Stock consumed: whole sheets when the size is fixed, else the used extent.
fn sheet_stock_area(ctx: &NestContext, sheets: &[SheetInfo]) -> f64 {
    let mut area = 0.0;
    for s in sheets {
        area += match ctx.sheet_h {
            Some(h) => ctx.sheet_w * h,
            None => (if ctx.opts.sheet_width.is_some() { ctx.sheet_w } else { s.used_w }) * s.used_h,
        };
    }
    area
}

/// Run one greedy placement pass. Each part is
/// given a free position on the pixel grid and stamped there. With
/// `spec.settle` it is first slid on its exact outline until it is the spacing
/// away from what is already placed; otherwise the whole pass is compacted the
/// same way once at the end. Either way the result holds exact positions.
pub fn run_pass<F: FnMut(usize, usize)>(ctx: &mut NestContext, spec: &PassSpec, mut on_progress: F) -> PassResult {
    let (margin, res, scale) = (ctx.margin, ctx.res, ctx.scale);
    let settle = spec.settle.unwrap_or(false);
    let fill = spec.fill.unwrap_or(false);
    let stack = spec.stack.unwrap_or(false);
    let pool = spec.assign.as_ref().map_or(0, |a| a.iter().map(|&si| si + 1).max().unwrap_or(0));
    ctx.begin_pass(spec.policy, pool, if fill { if stack { 2 } else { 1 } } else { 0 });
    ctx.level = spec.level.unwrap_or(false);

    // Exact geometry of everything placed so far.
    let mut size = 0.0;
    for &pi in &ctx.instances {
        size += (ctx.parts[pi].width + ctx.parts[pi].height) / 2.0;
    }
    let extent = ctx.sheet_w.max(ctx.sheet_h.unwrap_or((4.0 * ctx.total_area) / ctx.inner_w_u)).max(1.0);
    let gap = ctx.opts.gap.max(0.0);
    let cell = (size / ctx.instances.len() as f64).max(ctx.inner_w_u / 256.0).max(1e-9);
    let mut layout = ExactLayout::new(margin, gap, extent * 1e-9, cell);

    let mut placements: Vec<Placement> = Vec::new();
    let mut fits: Vec<Fit> = Vec::new();
    let mut failures: Vec<i32> = Vec::new();
    let mut placed_area = 0.0;
    let total = spec.order.len();
    let at = |fit: &Fit| Placement {
        part_id: fit.part_id,
        sheet: fit.sheet,
        theta: fit.theta,
        mirror: fit.mirror,
        tx: margin + fit.x as f64 * res - fit.off_x,
        ty: margin + fit.y as f64 * res - fit.off_y,
    };

    for (oi, &ii) in spec.order.iter().enumerate() {
        let pi = ctx.instances[ii];
        let target = spec.assign.as_ref().map(|a| a[oi]);
        let mut fit = ctx.place(ii, target, settle);
        let mut pl = fit.as_ref().map(&at);
        let mut item = if settle { pl.as_ref().and_then(|pl| layout.add(pl, &ctx.parts[pi])) } else { None };
        if let (Some(f), Some(it)) = (fit, item) {
            layout.settle(it, false);
            // The search may have reached past the sheet's far edges. If
            // settling did not bring the part back inside, take the best
            // position that is inside to begin with.
            let (tx, ty) = layout.position(it);
            let far_x = tx + f.off_x + f.w_u - margin;
            let far_y = ty + f.off_y + f.h_u - margin;
            if far_x > ctx.inner_w_u + layout.eps || ctx.inner_h_u.is_some_and(|ih| far_y > ih + layout.eps) {
                layout.remove(it);
                fit = ctx.place(ii, target, false);
                pl = fit.as_ref().map(&at);
                item = pl.as_ref().and_then(|pl| layout.add(pl, &ctx.parts[pi]));
                if let Some(it) = item {
                    layout.settle(it, false);
                }
            }
        }
        let (Some(fit), Some(mut pl)) = (fit, pl) else {
            let id = ctx.parts[pi].id;
            if !failures.contains(&id) {
                failures.push(id);
            }
            on_progress(oi + 1, total);
            continue;
        };
        let (mut x, mut y, mut span_x, mut span_y) = (fit.x, fit.y, false, false);
        if let Some(it) = item {
            let (tx, ty) = layout.position(it);
            pl.tx = tx;
            pl.ty = ty;
            // Back to pixels. The part only ever moves down and left from a
            // whole pixel, so the pixels it now reaches into lie within the fit.
            let px = snap_px((pl.tx + fit.off_x - margin) * scale).max(0.0);
            let py = snap_px((pl.ty + fit.off_y - margin) * scale).max(0.0);
            x = fit.x.min(px.floor() as usize);
            y = fit.y.min(py.floor() as usize);
            span_x = x < fit.x && px > x as f64;
            span_y = y < fit.y && py > y as f64;
        }
        ctx.stamp(fit.sheet, fit.mask, x, y, span_x, span_y);
        placements.push(pl);
        fits.push(fit);
        placed_area += ctx.parts[pi].area;
        on_progress(oi + 1, total);
    }

    if !settle && !placements.is_empty() {
        let compact = compact_placements(&ctx.parts, &placements, margin, gap);
        for (pl, c) in placements.iter_mut().zip(compact.placements.iter()) {
            pl.tx = c.tx;
            pl.ty = c.ty;
        }
    }
    let mut used: Vec<(f64, f64, u32)> = Vec::new();
    for (pl, f) in placements.iter().zip(fits.iter()) {
        while used.len() <= pl.sheet {
            used.push((0.0, 0.0, 0));
        }
        let u = &mut used[pl.sheet];
        u.0 = u.0.max(pl.tx + f.off_x + f.w_u);
        u.1 = u.1.max(pl.ty + f.off_y + f.h_u);
        u.2 += 1;
    }

    // Drop sheets that ended up empty (possible with `assign`) and renumber.
    let mut remap: HashMap<usize, usize> = HashMap::new();
    let mut sheet_infos: Vec<SheetInfo> = Vec::new();
    for (i, u) in used.iter().enumerate() {
        if u.2 == 0 {
            continue;
        }
        remap.insert(i, sheet_infos.len());
        sheet_infos.push(SheetInfo { used_w: u.0 + margin, used_h: u.1 + margin, placed: u.2 });
    }
    for pl in placements.iter_mut() {
        pl.sheet = remap[&pl.sheet];
    }

    // PassResult::span_area, on a coarse grid over the sheet.
    let mut span_area = 0.0;
    if let (Some(_), Some(inner_h_u)) = (ctx.sheet_h, ctx.inner_h_u) {
        let step_x = ctx.inner_w_u / SPAN_STEPS as f64;
        let step_y = inner_h_u / SPAN_STEPS as f64;
        let mut lo = vec![0.0f64; 2 * SPAN_STEPS];
        let mut hi = vec![0.0f64; 2 * SPAN_STEPS];
        let cell = |v: f64, step: f64| -> usize { ((v / step).floor().max(0.0) as usize).min(SPAN_STEPS - 1) };
        for si in 0..sheet_infos.len() {
            lo.iter_mut().for_each(|v| *v = f64::INFINITY);
            hi.iter_mut().for_each(|v| *v = f64::NEG_INFINITY);
            for (pl, f) in placements.iter().zip(fits.iter()) {
                if pl.sheet != si {
                    continue;
                }
                let x0 = pl.tx + f.off_x - margin;
                let y0 = pl.ty + f.off_y - margin;
                let x1 = x0 + f.w_u;
                let y1 = y0 + f.h_u;
                let (r0, r1) = (cell(y0 + 1e-9, step_y), cell(y1 - 1e-9, step_y));
                if r1 >= r0 {
                    for r in r0..=r1 {
                        lo[r] = lo[r].min(x0);
                        hi[r] = hi[r].max(x1);
                    }
                }
                let (c0, c1) = (cell(x0 + 1e-9, step_x), cell(x1 - 1e-9, step_x));
                if c1 >= c0 {
                    for c in c0..=c1 {
                        lo[SPAN_STEPS + c] = lo[SPAN_STEPS + c].min(y0);
                        hi[SPAN_STEPS + c] = hi[SPAN_STEPS + c].max(y1);
                    }
                }
            }
            for k in 0..2 * SPAN_STEPS {
                if hi[k] > lo[k] {
                    span_area += (hi[k] - lo[k]) / (if k < SPAN_STEPS { ctx.inner_w_u } else { inner_h_u });
                }
            }
        }
    }

    let stock_area = sheet_stock_area(ctx, &sheet_infos);
    let mut used_area = 0.0;
    for s in &sheet_infos {
        used_area += s.used_w * s.used_h;
    }
    let (leftover, shared) = measure_layout(ctx, &placements, &sheet_infos);
    let side = ctx.sheet_w.min(ctx.sheet_h.unwrap_or(ctx.sheet_w));
    PassResult {
        placements,
        sheets: sheet_infos,
        placed_area,
        stock_area,
        used_area,
        leftover_score: leftover.score,
        shared_cut: shared.unwrap_or(0.0) / side,
        shared_first: shared.is_some() && ctx.opts.prefer.as_deref() != Some("leftover"),
        shared_worth: SHARED_WORTH,
        failures,
        span_area,
        settle,
        fill,
        stack: fill && stack,
        level: spec.level.unwrap_or(false),
    }
}

/// A placement pass on the pixel grid alone: every part stays where the grid
/// search puts it, with none of the exact positioning run_pass() adds. The
/// "before" that the compaction tests compare against.
pub fn grid_pass(ctx: &mut NestContext, spec: &PassSpec) -> Vec<Placement> {
    ctx.begin_pass(spec.policy, 0, 0);
    ctx.level = spec.level.unwrap_or(false);
    let mut out = Vec::new();
    for &ii in &spec.order {
        let Some(fit) = ctx.place(ii, None, false) else { continue };
        ctx.stamp(fit.sheet, fit.mask, fit.x, fit.y, false, false);
        out.push(Placement {
            part_id: fit.part_id,
            sheet: fit.sheet,
            theta: fit.theta,
            mirror: fit.mirror,
            tx: ctx.margin + fit.x as f64 * ctx.res - fit.off_x,
            ty: ctx.margin + fit.y as f64 * ctx.res - fit.off_y,
        });
    }
    out
}

/// The reusable leftover of a layout, by the options' rules.
pub fn layout_leftover(ctx: &NestContext, placements: &[Placement], sheets: &[SheetInfo]) -> Leftover {
    measure_layout(ctx, placements, sheets).0
}

/// What a stock short side of shared cut line is worth in leftover score,
/// where shared cut line is preferred (spacing 0, the default there). Measured
/// on the 23 spacing-0 sheet jobs of the benchmark: against shared line always
/// deciding first, 0.4 keeps 98.5 % of the shared line and takes 0.6 % less
/// stock; below 0.3 the shared line goes quickly (4 % less at 0.2, 7 % at 0.1).
pub const SHARED_WORTH: f64 = 0.4;

/// Pass comparison, in the order of the optimization goal: more parts placed,
/// fewer sheets, less stock, then shared cut line and reusable leftover (in
/// the order the options ask for), a nest that keeps to itself, tighter
/// per-sheet boxes. Ties keep `b`.
pub fn better_pass(a: &PassResult, b: &PassResult) -> bool {
    if a.placements.len() != b.placements.len() {
        return a.placements.len() > b.placements.len();
    }
    if a.sheets.len() != b.sheets.len() {
        return a.sheets.len() < b.sheets.len();
    }
    if (a.stock_area - b.stock_area).abs() > 1e-9 {
        return a.stock_area < b.stock_area;
    }
    let shared = if (a.shared_cut - b.shared_cut).abs() > 0.01 * a.shared_cut.max(b.shared_cut).max(1.0) { a.shared_cut - b.shared_cut } else { 0.0 };
    let leftover = if (a.leftover_score - b.leftover_score).abs() > 0.002 { a.leftover_score - b.leftover_score } else { 0.0 };
    let d = if a.shared_first {
        // Shared cut line and leftover weighed against each other: a stock
        // short side of shared line counts as `shared_worth` of leftover
        // score. Then, as close as makes no difference, the more shared line.
        let both = (a.leftover_score + a.shared_worth * a.shared_cut) - (b.leftover_score + b.shared_worth * b.shared_cut);
        if both.abs() > 0.002 {
            both
        } else if shared != 0.0 {
            shared
        } else {
            leftover
        }
    } else if leftover != 0.0 {
        leftover
    } else {
        shared
    };
    if d != 0.0 {
        return d > 0.0;
    }
    if (a.span_area - b.span_area).abs() > 1e-6 {
        return a.span_area < b.span_area;
    }
    a.used_area < b.used_area - 1e-9
}

fn spec(order: Vec<usize>, policy: Policy, settle: bool, fill: bool, stack: bool) -> PassSpec {
    PassSpec { order, policy, assign: None, settle: Some(settle), fill: Some(fill), stack: Some(stack), level: None }
}

/// Stage-1 passes: contact-scored passes over every candidate order, a classic
/// bottom-left pass, then the plain order with exact settling and with the
/// fill preferences.
pub fn plan_stage1(ctx: &NestContext) -> Vec<PassSpec> {
    let base = &ctx.orders[0];
    let mut specs: Vec<PassSpec> = ctx.orders.iter().map(|o| spec(o.clone(), Policy::Contact, false, false, false)).collect();
    // The orders that lead with mostly-empty parts again, with ties between
    // orientations decided by the part's weight (PassSpec.level): whether
    // anything fits inside a frame depends on which way it opens.
    for o in ctx.orders.iter().skip(1) {
        specs.push(PassSpec { level: Some(true), ..spec(o.clone(), Policy::Contact, false, false, false) });
    }
    specs.push(spec(base.clone(), Policy::Bl, false, false, false));
    specs.push(spec(base.clone(), Policy::Contact, true, false, false));
    specs.push(spec(base.clone(), Policy::Bl, true, false, false));
    specs.push(spec(base.clone(), Policy::Contact, false, true, false));
    specs.push(spec(base.clone(), Policy::Bl, false, true, false));
    specs.push(spec(base.clone(), Policy::Contact, false, true, true));
    specs.push(spec(base.clone(), Policy::Bl, false, true, true));
    specs
}

/// Deal an order across `pool` sheets: each part to the least-loaded sheet so far.
fn deal_across(ctx: &NestContext, order: &[usize], pool: usize) -> Vec<usize> {
    let mut load = vec![0.0f64; pool];
    order
        .iter()
        .map(|&idx| {
            let mut si = 0;
            for i in 1..pool {
                if load[i] < load[si] {
                    si = i;
                }
            }
            load[si] += ctx.parts[ctx.instances[idx]].area;
            si
        })
        .collect()
}

/// Stage-2 passes, planned from the best result so far: when several
/// fixed-size sheets are needed, deal the parts across a pool of sheets, also
/// a smaller pool than the best result used.
pub fn plan_balanced(ctx: &NestContext, best: &PassResult) -> Vec<PassSpec> {
    let want = best.sheets.len();
    let (Some(_), Some(inner_h_u)) = (ctx.sheet_h, ctx.inner_h_u) else { return Vec::new() };
    if want <= 1 || ctx.instances.len() <= want || !best.failures.is_empty() {
        return Vec::new();
    }
    let area_bound = (ctx.total_area / (ctx.inner_w_u * inner_h_u) - 1e-9).ceil();
    // Math.max(2, want - 2, Math.min(areaBound, want))
    let low_k = (2.0f64).max(want as f64 - 2.0).max(area_bound.min(want as f64)) as usize;
    let mut specs = Vec::new();
    for pool in low_k..=want {
        let mut orders = ctx.orders.clone();
        for k in [1usize, 2] {
            if let Some(order) = lead_order(&ctx.containers, &ctx.fillers, k * pool) {
                add_order(&ctx.parts, &ctx.instances, &mut orders, order);
            }
        }
        for order in orders {
            let assign = deal_across(ctx, &order, pool);
            specs.push(PassSpec { order, policy: Policy::Contact, assign: Some(assign), settle: Some(best.settle), fill: Some(best.fill), stack: Some(best.stack), level: best.level.then_some(true) });
        }
    }
    specs
}

/// A small seeded generator (mulberry32): every spec number has its own stream.
struct Seeded(u32);

impl Seeded {
    fn new(k: usize) -> Seeded {
        Seeded(((k as u32).wrapping_add(1)).wrapping_mul(0x9e37_79b1) ^ 0x5bd1_e995)
    }
    fn next(&mut self) -> f64 {
        self.0 = self.0.wrapping_add(0x6d2b_79f5);
        let mut t = self.0;
        t = (t ^ (t >> 15)).wrapping_mul(t | 1);
        t ^= t.wrapping_add((t ^ (t >> 7)).wrapping_mul(t | 61));
        ((t ^ (t >> 14)) as f64) / 4294967296.0
    }
}

/// Passes for the "keep improving" phase. Without
/// `from`, each spec sorts by area times a random factor and cycles through
/// the placement policies. With `from`, the spec of the best pass so far, each
/// one is that spec with a small change to its order: two parts swapped, or
/// one taken out and put back elsewhere, up to three times over. Spec number
/// `start + i` is always the same for a given context, sheet count and `from`.
pub fn plan_improve(ctx: &NestContext, best: &PassResult, start: usize, count: usize, from: Option<&PassSpec>) -> Vec<PassSpec> {
    let base = &ctx.orders[0];
    let pool = if ctx.sheet_h.is_some() && best.failures.is_empty() { best.sheets.len() } else { 1 };
    let id_of = |idx: usize| ctx.parts[ctx.instances[idx]].id;
    let mut specs = Vec::new();
    for k in start..start + count {
        let mut rnd = Seeded::new(k);
        if let Some(from) = from.filter(|f| f.order.len() > 1) {
            let n = from.order.len();
            let mut order = from.order.clone();
            let insert = rnd.next() < 0.5;
            let moves = 1 + (rnd.next() * rnd.next() * 3.0).floor() as usize;
            for _ in 0..moves {
                // Trading places with a copy of the same part changes nothing:
                // look for two different ones (a few tries; all may be alike).
                for _ in 0..16 {
                    let i = (n - 1).min((rnd.next() * n as f64).floor() as usize);
                    let j = (n - 1).min((rnd.next() * n as f64).floor() as usize);
                    if i == j || id_of(order[i]) == id_of(order[j]) {
                        continue;
                    }
                    if insert {
                        let v = order.remove(i);
                        order.insert(j.min(order.len()), v);
                    } else {
                        order.swap(i, j);
                    }
                    break;
                }
            }
            let assign = from.assign.as_ref().map(|a| {
                let dealt = a.iter().map(|&si| si + 1).max().unwrap_or(0);
                deal_across(ctx, &order, dealt.min(pool))
            });
            specs.push(PassSpec { order, assign, ..from.clone() });
            continue;
        }
        let spread = 0.3 + (1.4 * (k % 16) as f64) / 15.0;
        let key: Vec<f64> = base.iter().map(|&i| ctx.parts[ctx.instances[i]].area * ((rnd.next() - 0.5) * spread).exp()).collect();
        let mut idx: Vec<usize> = (0..base.len()).collect();
        idx.sort_by(|&a, &b| key[b].partial_cmp(&key[a]).unwrap_or(std::cmp::Ordering::Equal).then(a.cmp(&b)));
        let order: Vec<usize> = idx.into_iter().map(|n| base[n]).collect();
        let mut s = spec(order, if k % 2 == 1 { Policy::Contact } else { Policy::Bl }, (k >> 1) % 2 == 1, (k >> 2) % 2 == 1, (k >> 2) % 4 == 3);
        if pool > 1 && k % 3 != 0 {
            s.assign = Some(deal_across(ctx, &s.order, pool));
        }
        // Where parts can go inside others, half of the orders decide ties by weight.
        if ctx.orders.len() > 1 && (k >> 4) % 2 == 1 {
            s.level = Some(true);
        }
        specs.push(s);
    }
    specs
}

/// Whether improvement spec number `start` should climb from the best pass so
/// far (plan_improve's `from`) or be a random order: the first quarter of a
/// search of `attempts` layouts is random orders, the rest climbs.
pub fn improve_from(start: usize, attempts: usize) -> bool {
    (start as f64) >= attempts as f64 / 4.0
}

/// Move small parts out of the offcuts. With the
/// layout back on the grid and every leftover piece worth keeping marked as
/// taken, each part smaller than the smallest such piece is taken out in turn;
/// if that frees leftover, it moves to the lowest spot on any sheet that is in
/// no offcut. In a second round, small parts on later sheets move to such a
/// spot on an earlier sheet. After each round the parts are slid together
/// again and the layout is kept if it ranks better. Fixed-size sheets only.
/// Returns None if nothing came of it.
pub fn tidy_small_parts(ctx: &mut NestContext, pass: &PassResult) -> Option<PassResult> {
    let sheet_h = ctx.sheet_h?;
    if !pass.failures.is_empty() || pass.placements.len() < 2 {
        return None;
    }
    let (margin, res, scale, sheet_w) = (ctx.margin, ctx.res, ctx.scale, ctx.sheet_w);
    let rules = leftover_rules(&ctx.opts);
    let sheet_count = pass.sheets.len();
    let small = rules.min_share * sheet_w * sheet_h;
    let by_id = part_by_id(ctx);
    let mut instance_of: HashMap<i32, usize> = HashMap::new();
    for (i, &pi) in ctx.instances.iter().enumerate() {
        instance_of.entry(ctx.parts[pi].id).or_insert(i);
    }
    let area_of = |ctx: &NestContext, pl: &Placement| ctx.parts[by_id[&pl.part_id]].area;
    let mut placements = pass.placements.clone();
    let mut candidates: Vec<usize> = (0..placements.len()).filter(|&i| area_of(ctx, &placements[i]) < small).collect();
    if candidates.is_empty() {
        return None;
    }
    candidates.sort_by(|&a, &b| {
        area_of(ctx, &placements[b]).partial_cmp(&area_of(ctx, &placements[a])).unwrap_or(std::cmp::Ordering::Equal).then(a.cmp(&b))
    });

    // The layout back on the grid.
    ctx.begin_pass(Policy::Bl, sheet_count, 0);
    for pl in &placements {
        let (mask, off_x, off_y, _, _) = ctx.mask_of(instance_of[&pl.part_id], pl.theta, pl.mirror)?;
        let px = snap_px((pl.tx + off_x - margin) * scale).max(0.0);
        let py = snap_px((pl.ty + off_y - margin) * scale).max(0.0);
        ctx.stamp(pl.sheet, mask, px.floor() as usize, py.floor() as usize, px > px.floor(), py > py.floor());
    }
    let pieces_of = |ctx: &NestContext, list: &[&Placement]| sheet_pieces(ctx, &by_id, list, sheet_w, sheet_h, &rules);
    let score_of = |pieces: &[LeftoverPiece]| -> f64 {
        let mut sum = 0.0;
        for p in pieces {
            sum += piece_score(p.w, p.h, p.weight, sheet_w, sheet_h, rules.exponent);
        }
        sum
    };
    // Offcuts are off limits: mark them as taken (the margin is no part of the grid).
    let keep_out = |ctx: &mut NestContext, sheet: usize, pieces: &[LeftoverPiece]| {
        for p in pieces {
            let x0 = snap_px((p.x - margin) * scale).floor().max(0.0) as usize;
            let y0 = snap_px((p.y - margin) * scale).floor().max(0.0) as usize;
            let x1 = snap_px((p.x + p.w - margin) * scale).ceil().max(0.0) as usize;
            let y1 = snap_px((p.y + p.h - margin) * scale).ceil().max(0.0) as usize;
            ctx.block(sheet, x0, y0, x1, y1);
        }
    };
    fn on<'a>(placements: &'a [Placement], sheet: usize, without: Option<usize>) -> Vec<&'a Placement> {
        placements.iter().enumerate().filter(|(i, pl)| pl.sheet == sheet && Some(*i) != without).map(|(_, pl)| pl).collect()
    }
    let mut score: Vec<f64> = Vec::new();
    for s in 0..sheet_count {
        let pieces = pieces_of(ctx, &on(&placements, s, None));
        score.push(score_of(&pieces));
        keep_out(ctx, s, &pieces);
    }
    let placed_at = |fit: &Fit, s: usize| Placement {
        part_id: fit.part_id,
        sheet: s,
        theta: fit.theta,
        mirror: fit.mirror,
        tx: margin + fit.x as f64 * res - fit.off_x,
        ty: margin + fit.y as f64 * res - fit.off_y,
    };

    let mut moved = 0;
    for &i in &candidates {
        let from = placements[i].sheet;
        let pieces_without = pieces_of(ctx, &on(&placements, from, Some(i)));
        let score_without = score_of(&pieces_without);
        // Putting a part on a sheet never adds leftover there, so a move gains
        // at most what taking the part away frees: where that is nothing, it stays.
        if score_without - score[from] <= MIN_GAIN {
            continue;
        }
        let mut best: Option<(Fit, Placement, f64, Vec<LeftoverPiece>)> = None;
        for s in 0..sheet_count {
            let Some(fit) = ctx.place(instance_of[&placements[i].part_id], Some(s), false) else { continue };
            if fit.sheet != s {
                continue;
            }
            let pl = placed_at(&fit, s);
            let mut list = on(&placements, s, if s == from { Some(i) } else { None });
            list.push(&pl);
            let pieces = pieces_of(ctx, &list);
            let gain = if s == from { score_of(&pieces) - score[from] } else { score_without + score_of(&pieces) - score[from] - score[s] };
            if best.as_ref().map_or(true, |b| gain > b.2) {
                best = Some((fit, pl, gain, pieces));
            }
        }
        let Some((fit, pl, gain, pieces)) = best else { continue };
        if gain <= MIN_GAIN {
            continue;
        }
        ctx.stamp(pl.sheet, fit.mask, fit.x, fit.y, false, false);
        // What the move freed is an offcut now, and off limits like the others.
        if pl.sheet != from {
            score[from] = score_without;
            keep_out(ctx, from, &pieces_without);
        }
        score[pl.sheet] = score_of(&pieces);
        keep_out(ctx, pl.sheet, &pieces);
        placements[i] = pl;
        moved += 1;
    }

    // The layout as a pass result: sheets a move emptied are dropped, and the
    // parts are slid together again, which is where a part taken out from
    // between two others pays off.
    let result = |ctx: &NestContext, placements: &[Placement]| -> PassResult {
        let mut remap: HashMap<usize, usize> = HashMap::new();
        for s in 0..sheet_count {
            if placements.iter().any(|pl| pl.sheet == s) {
                remap.insert(s, remap.len());
            }
        }
        let renumbered: Vec<Placement> = placements.iter().map(|pl| Placement { sheet: remap[&pl.sheet], ..pl.clone() }).collect();
        let compact = compact_placements(&ctx.parts, &renumbered, margin, ctx.opts.gap.max(0.0));
        let sheets: Vec<SheetInfo> = compact
            .extents
            .iter()
            .enumerate()
            .map(|(s, e)| SheetInfo {
                used_w: e.0 + margin,
                used_h: e.1 + margin,
                placed: compact.placements.iter().filter(|pl| pl.sheet == s).count() as u32,
            })
            .collect();
        let mut used_area = 0.0;
        for s in &sheets {
            used_area += s.used_w * s.used_h;
        }
        let (leftover, shared) = measure_layout(ctx, &compact.placements, &sheets);
        PassResult {
            stock_area: sheet_stock_area(ctx, &sheets),
            used_area,
            leftover_score: leftover.score,
            shared_cut: shared.unwrap_or(0.0) / sheet_w.min(sheet_h),
            placements: compact.placements,
            sheets,
            ..pass.clone()
        }
    };
    let mut best: Option<PassResult> = None;
    if moved > 0 {
        let tidied = result(ctx, &placements);
        if better_pass(&tidied, pass) {
            best = Some(tidied);
        }
    }

    // Second round: a small part on a later sheet goes to an earlier one if
    // there is a spot for it outside the offcuts. That costs no leftover
    // there, and what it leaves behind can close up or join an offcut.
    let mut gathered = 0;
    for &i in &candidates {
        let from = placements[i].sheet;
        for s in 0..from {
            let Some(fit) = ctx.place(instance_of[&placements[i].part_id], Some(s), false) else { continue };
            if fit.sheet != s {
                continue;
            }
            ctx.stamp(s, fit.mask, fit.x, fit.y, false, false);
            placements[i] = placed_at(&fit, s);
            gathered += 1;
            break;
        }
    }
    if gathered > 0 {
        let tidied = result(ctx, &placements);
        if better_pass(&tidied, best.as_ref().unwrap_or(pass)) {
            best = Some(tidied);
        }
    }
    best
}

/// Build the final result from the winning pass: small parts tidied out of
/// the offcuts, then everything compacted on the exact part geometry
///.
pub fn finalize(ctx: &mut NestContext, best: &PassResult) -> NestResult {
    let tidied = tidy_small_parts(ctx, best);
    let best = tidied.as_ref().unwrap_or(best);
    let mut placements = best.placements.clone();
    let mut sheets = best.sheets.clone();
    let mut stock_area = best.stock_area;
    if !placements.is_empty() {
        let compact = compact_placements(&ctx.parts, &placements, ctx.margin, ctx.opts.gap.max(0.0));
        placements = compact.placements;
        sheets = sheets
            .iter()
            .enumerate()
            .map(|(i, s)| SheetInfo { used_w: compact.extents[i].0 + ctx.margin, used_h: compact.extents[i].1 + ctx.margin, placed: s.placed })
            .collect();
        stock_area = sheet_stock_area(ctx, &sheets);
    }
    let (leftover, shared_cut) = measure_layout(ctx, &placements, &sheets);
    NestResult {
        placements,
        sheets,
        sheet_w: ctx.sheet_w,
        sheet_h: ctx.sheet_h,
        resolution: ctx.res,
        utilization: if stock_area > 0.0 { best.placed_area / stock_area } else { 0.0 },
        failures: best.failures.iter().chain(ctx.broken.iter()).copied().collect(),
        leftover,
        shared_cut,
    }
}

/// Nest `parts`: plan, run every pass in order, keep the best, then try
/// `improve` more layouts, tidy and finalize. The whole of what the app does
/// for one nest, one pass after the other (the app spreads the passes over
/// worker threads; the result is the same). `on_progress(done, total)` is
/// called as parts are placed.
pub fn nest<F: FnMut(usize, usize)>(parts: Vec<NestPart>, opts: NestOptions, improve: usize, mut on_progress: F) -> NestResult {
    let Some(mut ctx) = NestContext::with_own_rotations(parts, opts) else {
        return NestResult {
            placements: Vec::new(),
            sheets: Vec::new(),
            sheet_w: 0.0,
            sheet_h: None,
            resolution: 1.0,
            utilization: 0.0,
            failures: Vec::new(),
            leftover: Leftover::default(),
            shared_cut: None,
        };
    };
    nest_in(&mut ctx, improve, &mut on_progress)
}

/// nest() on a context that is already built.
pub fn nest_in<F: FnMut(usize, usize)>(ctx: &mut NestContext, improve: usize, on_progress: &mut F) -> NestResult {
    let n = ctx.instances.len();
    let stage1 = plan_stage1(ctx);
    let mut total = n * stage1.len();
    let mut done = 0usize;
    let mut best: Option<(PassResult, PassSpec)> = None;
    let mut run = |ctx: &mut NestContext, spec: PassSpec, best: &mut Option<(PassResult, PassSpec)>, total: usize, done: &mut usize| {
        let pass = run_pass(ctx, &spec, |d, _| on_progress(*done + d, total));
        *done += n;
        if best.as_ref().map_or(true, |(b, _)| better_pass(&pass, b)) {
            *best = Some((pass, spec));
        }
    };
    for spec in stage1 {
        run(ctx, spec, &mut best, total, &mut done);
    }
    for _ in 0..MAX_BALANCE_ROUNDS {
        let sheets = best.as_ref().map_or(0, |(b, _)| b.sheets.len());
        let stage2 = plan_balanced(ctx, &best.as_ref().expect("a first pass").0);
        total += n * stage2.len();
        for spec in stage2 {
            run(ctx, spec, &mut best, total, &mut done);
        }
        if best.as_ref().map_or(0, |(b, _)| b.sheets.len()) >= sheets {
            break;
        }
    }
    let mut tried = 0;
    while tried < improve {
        // In batches, so that later specs deal across the best sheet count so far.
        let size = (improve - tried).min(8);
        let (b, from) = best.as_ref().expect("a first pass");
        let batch = plan_improve(ctx, b, tried, size, if improve_from(tried, improve) { Some(from) } else { None });
        total += n * batch.len();
        for spec in batch {
            run(ctx, spec, &mut best, total, &mut done);
        }
        tried += size;
    }
    let result = finalize(ctx, &best.expect("a first pass").0);
    match ctx.opts.squeeze {
        Some(budget) if budget > 0 => crate::squeeze::squeeze(ctx, &result, budget),
        _ => result,
    }
}
