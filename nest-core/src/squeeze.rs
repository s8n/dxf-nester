//! Push-apart: an optional slow mode that shortens a finished strip nest by
//! letting parts overlap for a while (overlap minimisation, after Egeblad,
//! Nielsen & Odgaard 2007 and Umetani et al. 2009).
//!
//! The finished nest is put on a grid of its own, coarser than the nesting
//! grid. Then, over and over: the strip is made shorter than the layout, parts
//! that no longer fit are put back inside it (on top of others), and parts are
//! moved one at a time, each along a line across the strip or along it, to
//! the position where it overlaps the others least, until nothing overlaps.
//! When moving single parts no longer helps (a local minimum), the pairs that
//! still overlap count for more from then on (guided local search), which
//! pushes the search somewhere else. If a length cannot be resolved, the
//! strip is made a little longer again. Every layout without overlap is
//! turned back into exact positions and slid together on the real outlines;
//! the shortest is returned, or the nest it started from if none is shorter.
//!
//! Overlap between two parts is the number of grid cells their masks share
//! (one mask dilated by the spacing), read from a table per pair of part
//! orientations and relative offset that is filled in as the search asks for
//! entries. Masks cover every cell a part reaches into, so a layout without
//! overlap on this grid is valid on the real outlines too.
//!
//! The budget is a number of moves (one part tried at every position along
//! both lines, in each of its orientations), not time, so the same input gives
//! the same nest. Everything is deterministic.

use crate::compact::compact_placements;
use crate::driver::{measure_layout, NestResult};
use crate::grid::{dilate, rasterize, snap_px, BitGrid, Pt as GPt, PX_EPS};
use crate::nest::{NestContext, NestPart, Placement, SheetInfo};
use std::f64::consts::PI;

/// Settings of the search; the defaults are what squeeze() uses.
#[derive(Clone, Debug)]
pub struct SqueezeConfig {
    /// The search grid: as many cells as a square this many cells wide, over
    /// the area of the strip handed in.
    pub cells: f64,
    /// Each new strip is this share shorter than the shortest resolved so
    /// far (at least one cell).
    pub shrink: f64,
    /// While the nest handed in cannot be put on the grid without overlap,
    /// the strip grows by this share.
    pub grow: f64,
    /// An attempt at separating ends after this many iterations in a row
    /// that do not lower the least overlap...
    pub max_stall: usize,
    /// ...and a length is given up on after this many attempts in a row
    /// that found nothing better.
    pub strikes: usize,
    /// After this many lengths given up on in a row, start again from the
    /// shortest resolved layout (before that: go on from the failed one
    /// with two large parts swapped).
    pub restart: usize,
    /// Overlap costs the square root of the shared cells times the pair's
    /// size (sparrow's proxy), so that a sliver counts; else the cells plus
    /// `floor`.
    pub root: bool,
    /// With `root` false: any overlap costs this share of the largest part's
    /// cells on top of the cells it covers (as Egeblad et al.'s penalty does).
    pub floor: f64,
    /// A move also tries every position up to this many cells away.
    pub reach: usize,
    /// Print each length tried and how it ended, to stderr.
    pub trace: bool,
}

impl Default for SqueezeConfig {
    fn default() -> SqueezeConfig {
        SqueezeConfig { cells: 450.0, shrink: 0.002, grow: 0.005, max_stall: 200, strikes: 3, restart: 8, root: true, floor: 0.02, reach: 1, trace: false }
    }
}

/// What a run did, for measuring it.
#[derive(Clone, Debug, Default)]
pub struct SqueezeReport {
    /// Moves made (the budget's unit).
    pub moves: u64,
    /// Strip lengths attempted, and how many of those ended without overlap.
    pub lengths_tried: usize,
    pub lengths_resolved: usize,
    pub local_minima: u64,
    /// Exact strip length of the nest handed in, and of the best found.
    pub start_length: f64,
    pub best_length: f64,
    /// (moves, exact length) each time a shorter layout was found.
    pub history: Vec<(u64, f64)>,
    /// Per length given up on: (length in cells, least overlap reached there
    /// as a share of all part cells, pairs still overlapping then).
    pub stalls: Vec<(f64, f64, usize)>,
    /// The search grid: drawing units per cell.
    pub resolution: f64,
    /// Per length resolved: (moves, length in cells, exact length after sliding together).
    pub resolved: Vec<(u64, f64, f64)>,
    /// Length in cells of the nest handed in, once it is put on the search grid without overlap.
    pub start_cells: f64,
}

/// Stretches of set cells, per row (or per column) of a mask: [from, to).
type Runs = Vec<Vec<(i32, i32)>>;

fn runs_of(grid: &BitGrid, w: usize, h: usize, by_rows: bool) -> Runs {
    let (lines, len) = if by_rows { (h, w) } else { (w, h) };
    (0..lines)
        .map(|k| {
            let mut out = Vec::new();
            let mut start: Option<i32> = None;
            for t in 0..=len {
                let on = t < len && (if by_rows { grid.get(t as i64, k as i64) } else { grid.get(k as i64, t as i64) }) == 1;
                match (on, start) {
                    (true, None) => start = Some(t as i32),
                    (false, Some(s0)) => {
                        out.push((s0, t as i32));
                        start = None;
                    }
                    _ => {}
                }
            }
            out
        })
        .collect()
}

/// One orientation of one part, on the search grid.
struct Shape {
    theta: f64,
    mirror: bool,
    /// The turned outline's lower-left corner, in drawing units.
    off_x: f64,
    off_y: f64,
    w: usize,
    h: usize,
    /// Exact extent in cells (w and h are these rounded up).
    w_px: f64,
    h_px: f64,
    /// The mask's stretches of cells by row and by column, and the same for
    /// the mask dilated by the spacing, which is (w + 2g) x (h + 2g).
    rows: Runs,
    cols: Runs,
    dil_rows: Runs,
    dil_cols: Runs,
    cells: u32,
}

fn build_shape(part: &NestPart, theta: f64, mirror: bool, scale: f64, g: usize) -> Option<Shape> {
    let c = crate::trig::cos(theta);
    let s = crate::trig::sin(theta);
    let xf = |pt: &crate::nest::Pt| -> GPt {
        let px = if mirror { -pt.x } else { pt.x };
        GPt { x: px * c - pt.y * s, y: px * s + pt.y * c }
    };
    let mut rings: Vec<Vec<GPt>> = part.rings.iter().map(|r| r.iter().map(&xf).collect()).collect();
    let mut opens: Vec<Vec<GPt>> = part.opens.iter().map(|o| o.iter().map(&xf).collect()).collect();
    let (mut min_x, mut min_y, mut max_x, mut max_y) = (f64::INFINITY, f64::INFINITY, f64::NEG_INFINITY, f64::NEG_INFINITY);
    for poly in rings.iter().chain(opens.iter()) {
        for p in poly {
            min_x = min_x.min(p.x);
            min_y = min_y.min(p.y);
            max_x = max_x.max(p.x);
            max_y = max_y.max(p.y);
        }
    }
    if !min_x.is_finite() {
        return None;
    }
    for poly in rings.iter_mut().chain(opens.iter_mut()) {
        for p in poly.iter_mut() {
            p.x -= min_x;
            p.y -= min_y;
        }
    }
    let w_px = (max_x - min_x) * scale;
    let h_px = (max_y - min_y) * scale;
    let w = (w_px - PX_EPS).ceil().max(1.0) as usize;
    let h = (h_px - PX_EPS).ceil().max(1.0) as usize;
    if w * h > 16_000_000 {
        return None;
    }
    let mask = rasterize(&rings, &opens, scale, w, h);
    let cells = mask.data.iter().map(|v| v.count_ones()).sum();
    let dil = dilate(&mask, g);
    Some(Shape {
        theta,
        mirror,
        off_x: min_x,
        off_y: min_y,
        w,
        h,
        w_px,
        h_px,
        rows: runs_of(&mask, w, h, true),
        cols: runs_of(&mask, w, h, false),
        dil_rows: runs_of(&dil, w + 2 * g, h + 2 * g, true),
        dil_cols: runs_of(&dil, w + 2 * g, h + 2 * g, false),
        cells,
    })
}

/// Shared cells of two shapes, from their stretches of cells.
struct Overlaps {
    g: i64,
}

impl Overlaps {
    /// Cells of `a` (at the origin) that `b`'s dilated mask covers with b's
    /// origin at (rx, ry).
    #[inline]
    fn get(&self, shapes: &[Shape], a: usize, b: usize, rx: i64, ry: i64) -> u32 {
        let (sa, sb) = (&shapes[a], &shapes[b]);
        let g = self.g;
        // b's dilated mask starts g cells before b's origin.
        let (ox, oy) = (rx - g, ry - g);
        let r0 = oy.max(0);
        let r1 = (oy + sb.dil_rows.len() as i64).min(sa.h as i64);
        let mut n = 0i64;
        for r in r0..r1 {
            let ra = &sa.rows[r as usize];
            let rb = &sb.dil_rows[(r - oy) as usize];
            for &(a0, a1) in ra {
                for &(b0, b1) in rb {
                    let v = (a1 as i64).min(b1 as i64 + ox) - (a0 as i64).max(b0 as i64 + ox);
                    if v > 0 {
                        n += v;
                    }
                }
            }
        }
        n as u32
    }

    /// The same for every position p of `a` along a line, b fixed: across
    /// (a at (p, at), b at (bx, by)) or along (a at (at, p)). Writes the
    /// counts for p in [p0, p0 + out.len()) to `out`. Per pair of stretches
    /// that meet, the count is a trapezoid in p, added as second differences
    /// (the raster version of Egeblad et al.'s line search).
    fn line(&self, shapes: &[Shape], a: usize, b: usize, across: bool, at: i64, bx: i64, by: i64, p0: i64, out: &mut Vec<i64>) {
        let (sa, sb) = (&shapes[a], &shapes[b]);
        let g = self.g;
        let (ra, rb, fixed_off, moving_off) = if across { (&sa.rows, &sb.dil_rows, by - g - at, bx - g) } else { (&sa.cols, &sb.dil_cols, bx - g - at, by - g) };
        let len = out.len();
        out.iter_mut().for_each(|v| *v = 0);
        out.resize(len + 2, 0);
        // b's line q meets a's line k = q + fixed_off.
        let k0 = fixed_off.max(0);
        let k1 = (fixed_off + rb.len() as i64).min(ra.len() as i64);
        let mut add = |t: i64, d: i64| {
            let i = t - p0;
            if i < 0 {
                out[0] += d;
            } else if (i as usize) < len + 2 {
                out[i as usize] += d;
            }
        };
        for k in k0..k1 {
            for &(a0, a1) in &ra[k as usize] {
                for &(b0, b1) in &rb[(k - fixed_off) as usize] {
                    // a's stretch [a0 + p, a1 + p) against [b0 + m, b1 + m):
                    // zero up to p = t1, rising by one per step for the
                    // shorter's length, level, falling, zero from t4.
                    let (b0, b1) = (b0 as i64 + moving_off, b1 as i64 + moving_off);
                    let (a0, a1) = (a0 as i64, a1 as i64);
                    let m = (a1 - a0).min(b1 - b0);
                    let t1 = b0 - a1;
                    let t4 = b1 - a0;
                    add(t1, 1);
                    add(t1 + m, -1);
                    add(t4 - m, -1);
                    add(t4, 1);
                }
            }
        }
        // Two prefix sums: slopes, then counts. count(p) sums the slopes before p.
        let mut slope = 0i64;
        let mut count = 0i64;
        for i in 0..len {
            let d = out[i];
            out[i] = count;
            slope += d;
            count += slope;
        }
        out.truncate(len);
    }
}

/// A small seeded generator (mulberry32), as in the driver.
struct Rng(u32);

impl Rng {
    fn new(k: u64) -> Rng {
        Rng(((k as u32).wrapping_add(1)).wrapping_mul(0x9e37_79b1) ^ 0x5bd1_e995)
    }
    fn next(&mut self) -> f64 {
        self.0 = self.0.wrapping_add(0x6d2b_79f5);
        let mut t = self.0;
        t = (t ^ (t >> 15)).wrapping_mul(t | 1);
        t ^= t.wrapping_add((t ^ (t >> 7)).wrapping_mul(t | 61));
        ((t ^ (t >> 14)) as f64) / 4294967296.0
    }
    fn below(&mut self, n: usize) -> usize {
        ((self.next() * n as f64) as usize).min(n.saturating_sub(1))
    }
}

/// The overlapping layout being worked on.
struct State {
    n: usize,
    /// Per part: its shape (orientation) and the cell its mask's origin is on.
    shape: Vec<usize>,
    x: Vec<i64>,
    y: Vec<i64>,
    /// Shapes each part may take.
    choices: Vec<Vec<usize>>,
    /// Pairwise overlap in cells, n x n, symmetric.
    ov: Vec<u32>,
    total: u64,
    /// Guided local search: how much each pair's overlap counts.
    weight: Vec<f64>,
}

struct Search<'a> {
    shapes: &'a [Shape],
    maps: Overlaps,
    inner_w_px: f64,
    /// Line search scratch: cost per position, and one pair's counts.
    cost: Vec<f64>,
    buf: Vec<i64>,
    /// What any overlap costs on top of its cells (see SqueezeConfig::floor).
    floor: f64,
    /// SqueezeConfig::reach.
    reach: i64,
    /// Per pair of parts: the square root of the geometric mean of their
    /// cells (with SqueezeConfig::root), n x n.
    scale: Vec<f64>,
    n: usize,
    root: bool,
}

impl<'a> Search<'a> {
    fn max_x(&self, s: usize) -> i64 {
        (self.inner_w_px - self.shapes[s].w_px + PX_EPS).floor() as i64
    }

    fn max_y(&self, s: usize, len: f64) -> i64 {
        (len - self.shapes[s].h_px + PX_EPS).floor() as i64
    }

    /// What `v` shared cells between parts i and j cost before weighting:
    /// the cells plus the floor, or (`root`) the square root of the cells
    /// times the pair's size, as sparrow does with its overlap proxy, so that
    /// a sliver of overlap counts for much more than its area.
    #[inline]
    fn pen(&self, v: u32, i: usize, j: usize) -> f64 {
        if self.root {
            (v as f64).sqrt() * self.scale[i * self.n + j]
        } else {
            v as f64 + self.floor
        }
    }

    /// The unweighted cost of the whole layout.
    fn objective(&self, st: &State) -> f64 {
        let mut z = 0.0;
        for i in 0..st.n {
            for j in i + 1..st.n {
                let v = st.ov[i * st.n + j];
                if v > 0 {
                    z += self.pen(v, i, j);
                }
            }
        }
        z
    }

    /// Recompute part i's row of the overlap matrix.
    fn refresh(&mut self, st: &mut State, i: usize) {
        for j in 0..st.n {
            if j == i {
                continue;
            }
            let v = self.maps.get(self.shapes, st.shape[i], st.shape[j], st.x[j] - st.x[i], st.y[j] - st.y[i]);
            let old = st.ov[i * st.n + j];
            st.total = st.total + v as u64 - old as u64;
            st.ov[i * st.n + j] = v;
            st.ov[j * st.n + i] = v;
        }
    }

    /// Weighted overlap of part i as shape s at every position of a line:
    /// along x at row `at` (across the strip) or along y at column `at`, up to
    /// `max`. Returns the best position and its cost: the lowest, and of
    /// equals the one nearest `near`.
    fn line(&mut self, st: &State, i: usize, s: usize, across: bool, at: i64, max: i64, near: i64) -> (i64, f64) {
        let len = (max + 1) as usize;
        if self.cost.len() < len {
            self.cost.resize(len, 0.0);
        }
        self.cost[..len].iter_mut().for_each(|c| *c = 0.0);
        let g = self.maps.g;
        let (sw, sh) = (self.shapes[s].w as i64, self.shapes[s].h as i64);
        for j in 0..st.n {
            if j == i {
                continue;
            }
            let sj = st.shape[j];
            let (bw, bh) = (self.shapes[sj].w as i64, self.shapes[sj].h as i64);
            let wgt = st.weight[i * st.n + j];
            // Where the two can meet at all: b's dilated mask in the fixed
            // direction must reach a's lines, and along the line p runs over
            // b's support, from where a's far side touches b's near side.
            let (fixed, a_len, b_len, a_cross, b_cross, b_at) =
                if across { (st.y[j] - g - at, sh, bh + 2 * g, sw, bw + 2 * g, st.x[j] - g) } else { (st.x[j] - g - at, sw, bw + 2 * g, sh, bh + 2 * g, st.y[j] - g) };
            if fixed >= a_len || fixed + b_len <= 0 {
                continue;
            }
            let p0 = b_at - a_cross;
            let p1 = b_at + b_cross;
            let lo = p0.max(0);
            let hi = p1.min(max);
            if lo > hi {
                continue;
            }
            let mut buf = std::mem::take(&mut self.buf);
            buf.clear();
            buf.resize((p1 - p0 + 1) as usize, 0);
            self.maps.line(self.shapes, s, sj, across, at, st.x[j], st.y[j], p0, &mut buf);
            for p in lo..=hi {
                let v = buf[(p - p0) as usize];
                if v > 0 {
                    self.cost[p as usize] += wgt * self.pen(v as u32, i, j);
                }
            }
            self.buf = buf;
        }
        let mut best = (0i64, f64::INFINITY);
        for p in 0..len as i64 {
            let c = self.cost[p as usize];
            if c < best.1 - 1e-9 || (c <= best.1 + 1e-9 && (p - near).abs() < (best.0 - near).abs()) {
                best = (p, c);
            }
        }
        best
    }

    /// Part i's weighted overlap as shape s at (x, y).
    fn cost_at(&mut self, st: &State, i: usize, s: usize, x: i64, y: i64) -> f64 {
        let mut c = 0.0;
        for j in 0..st.n {
            if j == i {
                continue;
            }
            let v = self.maps.get(self.shapes, s, st.shape[j], st.x[j] - x, st.y[j] - y);
            if v > 0 {
                c += st.weight[i * st.n + j] * self.pen(v, i, j);
            }
        }
        c
    }

    /// Part i's weighted overlap where it is.
    fn weighted(&self, st: &State, i: usize) -> f64 {
        let mut c = 0.0;
        for j in 0..st.n {
            let v = st.ov[i * st.n + j];
            if v > 0 {
                c += st.weight[i * st.n + j] * self.pen(v, i, j);
            }
        }
        c
    }

    /// One move: part i to the position, along either line through where it
    /// is and in any of its orientations, where it overlaps least. Returns
    /// whether it moved.
    fn improve(&mut self, st: &mut State, i: usize, len: f64) -> bool {
        let current = self.weighted(st, i);
        if current <= 0.0 {
            return false;
        }
        let mut best: Option<(usize, i64, i64, f64)> = None;
        let mut best_cost = current;
        let choices = st.choices[i].clone();
        for &s in &choices {
            let (mx, my) = (self.max_x(s), self.max_y(s, len));
            if mx < 0 || my < 0 {
                continue;
            }
            let (x0, y0) = (st.x[i].min(mx), st.y[i].min(my));
            let (bx, cx) = self.line(st, i, s, true, y0, mx, st.x[i]);
            if cx < best_cost - 1e-9 {
                best_cost = cx;
                best = Some((s, bx, y0, cx));
            }
            let (by, cy) = self.line(st, i, s, false, x0, my, st.y[i]);
            if cy < best_cost - 1e-9 {
                best_cost = cy;
                best = Some((s, x0, by, cy));
            }
            // And every position a few cells away, diagonals included: on a
            // grid two parts that touch along a slanted edge are often only
            // parted by a step across it.
            let r = self.reach;
            for y in (y0 - r).max(0)..=(y0 + r).min(my) {
                for x in (x0 - r).max(0)..=(x0 + r).min(mx) {
                    if x == x0 || y == y0 {
                        continue;
                    }
                    let c = self.cost_at(st, i, s, x, y);
                    if c < best_cost - 1e-9 {
                        best_cost = c;
                        best = Some((s, x, y, c));
                    }
                }
            }
        }
        let Some((s, x, y, _)) = best else { return false };
        st.shape[i] = s;
        st.x[i] = x;
        st.y[i] = y;
        self.refresh(st, i);
        true
    }
}

/// How a strip length ended.
enum Outcome {
    Resolved,
    Stalled,
    OutOfBudget,
}

/// The coarse length a layout takes up, in cells.
fn used_len(shapes: &[Shape], st: &State) -> f64 {
    let mut l = 0.0f64;
    for i in 0..st.n {
        l = l.max(st.y[i] as f64 + shapes[st.shape[i]].h_px);
    }
    l
}

/// The layout in drawing units, slid together on the real outlines; and its
/// strip length.
fn exact_layout(ctx: &NestContext, shapes: &[Shape], st: &State, ids: &[i32], res: f64) -> (Vec<Placement>, Vec<(f64, f64)>) {
    let margin = ctx.margin;
    let placements: Vec<Placement> = (0..st.n)
        .map(|i| {
            let s = &shapes[st.shape[i]];
            Placement {
                part_id: ids[i],
                sheet: 0,
                theta: s.theta,
                mirror: s.mirror,
                tx: margin + st.x[i] as f64 * res - s.off_x,
                ty: margin + st.y[i] as f64 * res - s.off_y,
            }
        })
        .collect();
    let compact = compact_placements(&ctx.parts, &placements, margin, ctx.opts.gap.max(0.0));
    (compact.placements, compact.extents)
}

fn result_of(ctx: &NestContext, input: &NestResult, placements: Vec<Placement>, extents: &[(f64, f64)]) -> NestResult {
    let margin = ctx.margin;
    let (ew, eh) = extents.first().copied().unwrap_or((0.0, 0.0));
    let sheets = vec![SheetInfo { used_w: ew + margin, used_h: eh + margin, placed: placements.len() as u32 }];
    let mut placed_area = 0.0;
    for pl in &placements {
        if let Some(p) = ctx.parts.iter().find(|p| p.id == pl.part_id) {
            placed_area += p.area;
        }
    }
    let stock = ctx.sheet_w * sheets[0].used_h;
    let (leftover, shared_cut) = measure_layout(ctx, &placements, &sheets);
    NestResult {
        placements,
        sheets,
        sheet_w: input.sheet_w,
        sheet_h: input.sheet_h,
        resolution: input.resolution,
        utilization: if stock > 0.0 { placed_area / stock } else { 0.0 },
        failures: input.failures.clone(),
        leftover,
        shared_cut,
    }
}

/// Push-apart with the default settings and `budget` moves. Strips only (a
/// width and no height); anything else, or a nest that left parts out, comes
/// back unchanged, as does a nest the search does not shorten.
pub fn squeeze(ctx: &NestContext, result: &NestResult, budget: u64) -> NestResult {
    squeeze_with(ctx, result, budget, &SqueezeConfig::default(), &mut |_, _| false).0
}

/// squeeze() with settings, and a report. `observe` is called with the best
/// layout so far whenever there is a new one and every 1024 moves; if it
/// returns true the search stops there (for measuring: the layout is the one
/// a budget of that many moves gives).
pub fn squeeze_with<F: FnMut(&SqueezeReport, &NestResult) -> bool>(
    ctx: &NestContext,
    result: &NestResult,
    budget: u64,
    cfg: &SqueezeConfig,
    observe: &mut F,
) -> (NestResult, SqueezeReport) {
    let mut report = SqueezeReport::default();
    let strip = ctx.sheet_h.is_none() && ctx.opts.sheet_width.is_some();
    let start_len = result.sheets.first().map_or(0.0, |s| s.used_h);
    report.start_length = start_len;
    report.best_length = start_len;
    if !strip || budget == 0 || result.placements.len() < 2 || result.sheets.len() != 1 || !result.failures.is_empty() {
        return (result.clone(), report);
    }
    // As many cells as a square of `cells` x `cells` over the strip's area,
    // so that a short strip is not short of cells along its length.
    let scale = cfg.cells / (ctx.inner_w_u * (start_len - ctx.margin).max(1e-9)).sqrt();
    let res = 1.0 / scale;
    report.resolution = res;
    let g = (ctx.opts.gap.max(0.0) * scale - 1e-9).ceil().max(0.0) as usize;
    let inner_w_px = ctx.inner_w_u * scale;

    // Every orientation of every part, as a shape on the search grid.
    let mut shapes: Vec<Shape> = Vec::new();
    let mut of_part: Vec<Vec<usize>> = vec![Vec::new(); ctx.parts.len()];
    for (pi, part) in ctx.parts.iter().enumerate() {
        if !result.placements.iter().any(|pl| pl.part_id == part.id) {
            continue;
        }
        for &mir in &ctx.mirrors {
            for rot in ctx.rotations_for(pi) {
                let Some(sh) = build_shape(part, (rot * PI) / 180.0, mir, scale, g) else { continue };
                if sh.w_px > inner_w_px + PX_EPS {
                    continue;
                }
                of_part[pi].push(shapes.len());
                shapes.push(sh);
            }
        }
    }
    // The nest handed in, on the search grid. Its parts touch exactly, so
    // here they will overlap a little at first.
    let n = result.placements.len();
    let mut st = State {
        n,
        shape: vec![0; n],
        x: vec![0; n],
        y: vec![0; n],
        choices: vec![Vec::new(); n],
        ov: vec![0; n * n],
        total: 0,
        weight: vec![1.0; n * n],
    };
    let mut ids = vec![0i32; n];
    let mut search = Search {
        shapes: &shapes,
        maps: Overlaps { g: g as i64 },
        inner_w_px,
        cost: Vec::new(),
        buf: Vec::new(),
        floor: 0.0,
        reach: cfg.reach as i64,
        scale: vec![0.0; n * n],
        n,
        root: cfg.root,
    };
    search.floor = cfg.floor * shapes.iter().map(|s| s.cells).max().unwrap_or(0) as f64;
    for (i, pl) in result.placements.iter().enumerate() {
        let Some(pi) = ctx.parts.iter().position(|p| p.id == pl.part_id) else { return (result.clone(), report) };
        let Some(&s) = of_part[pi].iter().find(|&&s| shapes[s].mirror == pl.mirror && (shapes[s].theta - pl.theta).abs() < 1e-9) else {
            return (result.clone(), report);
        };
        ids[i] = pl.part_id;
        st.choices[i] = of_part[pi].clone();
        st.shape[i] = s;
        let px = snap_px((pl.tx + shapes[s].off_x - ctx.margin) * scale).round() as i64;
        let py = snap_px((pl.ty + shapes[s].off_y - ctx.margin) * scale).round() as i64;
        st.x[i] = px.clamp(0, search.max_x(s).max(0));
        st.y[i] = py.max(0);
    }
    for i in 0..n {
        for j in 0..n {
            let (a, b) = (shapes[st.shape[i]].cells as f64, shapes[st.shape[j]].cells as f64);
            search.scale[i * n + j] = (a * b).sqrt().sqrt();
        }
    }
    for i in 0..n {
        search.refresh(&mut st, i);
    }
    let total_cells: f64 = (0..n).map(|i| shapes[st.shape[i]].cells as f64).sum();
    // No strip is shorter than its tallest part in its flattest orientation.
    let floor_len = (0..n).map(|i| st.choices[i].iter().map(|&s| shapes[s].h_px).fold(f64::INFINITY, f64::min)).fold(0.0, f64::max);

    let mut best = result.clone();
    let mut best_len = start_len;
    // The shortest layout without overlap on the search grid, and its length there.
    let mut best_coarse = f64::INFINITY;
    let mut incumbent = Snapshot::of(&st);
    let mut rng = Rng::new(0);
    let mut stop = false;
    // What a resolved layout is worth: shorter on the grid makes it the
    // incumbent; shorter once exact and slid together makes it the answer.
    // Returns whether it is the answer now.
    let record = |st: &State, report: &mut SqueezeReport, best_coarse: &mut f64, incumbent: &mut Snapshot, best: &mut NestResult, best_len: &mut f64| -> bool {
        report.lengths_resolved += 1;
        let used = used_len(&shapes, st);
        if used < *best_coarse {
            *best_coarse = used;
            *incumbent = Snapshot::of(st);
        }
        let (placements, extents) = exact_layout(ctx, &shapes, st, &ids, res);
        let exact_len = extents.first().map_or(f64::INFINITY, |e| e.1 + ctx.margin);
        report.resolved.push((report.moves, used, exact_len));
        if exact_len < *best_len - 1e-9 {
            *best_len = exact_len;
            *best = result_of(ctx, result, placements, &extents);
            report.best_length = exact_len;
            report.history.push((report.moves, exact_len));
            return true;
        }
        false
    };

    // First the nest as handed in, without overlap on this grid: the strip
    // grows until that works.
    let mut len = used_len(&shapes, &st);
    loop {
        report.lengths_tried += 1;
        match separate(&mut search, &mut st, len, cfg, budget, &mut report, &mut rng, &mut stop, &mut |r: &SqueezeReport| observe(r, &best)) {
            Outcome::Resolved => break,
            Outcome::Stalled => len *= 1.0 + cfg.grow,
            Outcome::OutOfBudget => return (result.clone(), report),
        }
    }
    report.start_cells = used_len(&shapes, &st);
    if record(&st, &mut report, &mut best_coarse, &mut incumbent, &mut best, &mut best_len) && observe(&report, &best) {
        stop = true;
    }

    // Then shorter and shorter (sparrow's exploration): cut the strip back by
    // a step from the shortest resolved, sliding everything beyond a random
    // line down by that much, and separate. Where that fails, go on from the
    // least overlap it reached with two large parts swapped.
    let mut fails = 0usize;
    while report.moves < budget && !stop {
        let step = (cfg.shrink * best_coarse).max(1.0);
        let target = (best_coarse - step).max(floor_len);
        if target >= best_coarse - 1e-9 {
            break; // as short as it gets
        }
        if fails == 0 || fails >= cfg.restart {
            incumbent.restore(&mut st);
            for i in 0..n {
                search.refresh(&mut st, i);
            }
            let cut = rng.next() * best_coarse;
            let drop = step.ceil() as i64;
            for i in 0..n {
                let s = st.shape[i];
                if st.y[i] as f64 + shapes[s].h_px / 2.0 >= cut {
                    st.y[i] = (st.y[i] - drop).max(0);
                }
                st.y[i] = st.y[i].min(search.max_y(s, target).max(0));
            }
            for i in 0..n {
                search.refresh(&mut st, i);
            }
            fails = 0;
        } else {
            swap_large(&mut search, &mut st, target, &mut rng);
        }
        report.lengths_tried += 1;
        let outcome = separate(&mut search, &mut st, target, cfg, budget, &mut report, &mut rng, &mut stop, &mut |r: &SqueezeReport| observe(r, &best));
        if cfg.trace {
            eprintln!("len {:.1} -> {:.1} {} moves {} overlap {}", best_coarse, target, matches!(outcome, Outcome::Resolved), report.moves, st.total);
        }
        match outcome {
            Outcome::Resolved => {
                fails = 0;
                if record(&st, &mut report, &mut best_coarse, &mut incumbent, &mut best, &mut best_len) && observe(&report, &best) {
                    break;
                }
            }
            Outcome::Stalled => {
                fails += 1;
                let pairs = (0..n).flat_map(|i| (i + 1..n).map(move |j| (i, j))).filter(|&(i, j)| st.ov[i * n + j] > 0).count();
                report.stalls.push((target, st.total as f64 / total_cells, pairs));
            }
            Outcome::OutOfBudget => break,
        }
    }
    report.best_length = best_len;
    (best, report)
}

/// Where every part is, to go back to.
#[derive(Clone)]
struct Snapshot {
    shape: Vec<usize>,
    x: Vec<i64>,
    y: Vec<i64>,
}

impl Snapshot {
    fn of(st: &State) -> Snapshot {
        Snapshot { shape: st.shape.clone(), x: st.x.clone(), y: st.y.clone() }
    }
    /// Put the parts back; the overlap matrix needs refreshing after.
    fn restore(&self, st: &mut State) {
        st.shape.clone_from(&self.shape);
        st.x.clone_from(&self.x);
        st.y.clone_from(&self.y);
    }
}

/// Two parts of the larger half, of different kinds, trade places (centre
/// for centre, each keeping its orientation, kept inside the strip).
fn swap_large(search: &mut Search, st: &mut State, len: f64, rng: &mut Rng) {
    let n = st.n;
    let mut by_size: Vec<usize> = (0..n).collect();
    by_size.sort_by(|&a, &b| search.shapes[st.shape[b]].cells.cmp(&search.shapes[st.shape[a]].cells).then(a.cmp(&b)));
    let large = &by_size[..(n / 2).max(2).min(n)];
    for _ in 0..16 {
        let (a, b) = (large[rng.below(large.len())], large[rng.below(large.len())]);
        if a == b || st.choices[a] == st.choices[b] {
            continue;
        }
        let (sa, sb) = (&search.shapes[st.shape[a]], &search.shapes[st.shape[b]]);
        let (ca, cb) = ((st.x[a] * 2 + sa.w as i64, st.y[a] * 2 + sa.h as i64), (st.x[b] * 2 + sb.w as i64, st.y[b] * 2 + sb.h as i64));
        let (wa, ha, wb, hb) = (sa.w as i64, sa.h as i64, sb.w as i64, sb.h as i64);
        let (mxa, mya, mxb, myb) = (search.max_x(st.shape[a]).max(0), search.max_y(st.shape[a], len).max(0), search.max_x(st.shape[b]).max(0), search.max_y(st.shape[b], len).max(0));
        st.x[a] = ((cb.0 - wa) / 2).clamp(0, mxa);
        st.y[a] = ((cb.1 - ha) / 2).clamp(0, mya);
        st.x[b] = ((ca.0 - wb) / 2).clamp(0, mxb);
        st.y[b] = ((ca.1 - hb) / 2).clamp(0, myb);
        search.refresh(st, a);
        search.refresh(st, b);
        return;
    }
}

/// Separate at one strip length (sparrow's `separate`): in each iteration
/// every overlapping part, in random order, makes one move, then the weights
/// of pairs that still overlap grow (the more, the worse their overlap) and
/// the others decay towards 1. An attempt ends after `max_stall` iterations
/// without a new least overlap and starts again from the least; after
/// `strikes` attempts in a row that found nothing better, the length is
/// given up on, with the state left at the least overlap. Ends early without
/// overlap, or out of moves.
#[allow(clippy::too_many_arguments)]
fn separate(
    search: &mut Search,
    st: &mut State,
    len: f64,
    cfg: &SqueezeConfig,
    budget: u64,
    report: &mut SqueezeReport,
    rng: &mut Rng,
    stop: &mut bool,
    tick: &mut dyn FnMut(&SqueezeReport) -> bool,
) -> Outcome {
    let n = st.n;
    st.weight.iter_mut().for_each(|w| *w = 1.0);
    // Parts the strip no longer holds are pushed inside first.
    for i in 0..n {
        let s = st.shape[i];
        let (mx, my) = (search.max_x(s), search.max_y(s, len));
        if st.x[i] > mx.max(0) || st.y[i] > my.max(0) {
            st.x[i] = st.x[i].min(mx.max(0));
            st.y[i] = st.y[i].min(my.max(0));
            search.refresh(st, i);
        }
    }
    if st.total == 0 {
        return Outcome::Resolved;
    }
    let mut least = search.objective(st);
    let mut least_at = Snapshot::of(st);
    let mut strikes = 0usize;
    let mut order: Vec<usize> = Vec::with_capacity(n);
    while strikes < cfg.strikes {
        let mut found = false;
        let mut idle = 0usize;
        while idle < cfg.max_stall {
            order.clear();
            order.extend((0..n).filter(|&i| (0..n).any(|j| st.ov[i * n + j] > 0)));
            for k in (1..order.len()).rev() {
                order.swap(k, rng.below(k + 1));
            }
            for &i in &order {
                if (0..n).all(|j| st.ov[i * n + j] == 0) {
                    continue;
                }
                if report.moves >= budget || *stop {
                    return Outcome::OutOfBudget;
                }
                report.moves += 1;
                if report.moves % 1024 == 0 && tick(report) {
                    *stop = true;
                }
                search.improve(st, i, len);
            }
            report.local_minima += 1;
            if st.total == 0 {
                return Outcome::Resolved;
            }
            let z = search.objective(st);
            if z < least - 1e-9 {
                least = z;
                least_at = Snapshot::of(st);
                idle = 0;
                found = true;
            } else {
                idle += 1;
            }
            // Weights: up for pairs that overlap, by more for the worse; down
            // towards 1 for the rest.
            let mut worst = 0.0f64;
            for i in 0..n {
                for j in i + 1..n {
                    let v = st.ov[i * n + j];
                    if v > 0 {
                        worst = worst.max(search.pen(v, i, j));
                    }
                }
            }
            for i in 0..n {
                for j in i + 1..n {
                    let v = st.ov[i * n + j];
                    let m = if v > 0 { 1.2 + 0.8 * search.pen(v, i, j) / worst } else { 0.95 };
                    let w = (st.weight[i * n + j] * m).max(1.0);
                    st.weight[i * n + j] = w;
                    st.weight[j * n + i] = w;
                }
            }
        }
        strikes = if found { 0 } else { strikes + 1 };
        least_at.restore(st);
        for i in 0..n {
            search.refresh(st, i);
        }
    }
    Outcome::Stalled
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::nest::Pt;

    fn bit(g: &BitGrid, x: i64, y: i64) -> bool {
        g.get(x, y) == 1
    }

    /// Overlap counts, at one offset and along lines, are the cells the two
    /// masks share, counted one by one.
    #[test]
    fn overlap_counts_shared_cells() {
        let tri = NestPart::new(1, vec![vec![Pt { x: 0.0, y: 0.0 }, Pt { x: 7.3, y: 0.0 }, Pt { x: 1.1, y: 5.2 }]], vec![], 1);
        let ell = NestPart::new(
            2,
            vec![vec![
                Pt { x: 0.0, y: 0.0 },
                Pt { x: 6.0, y: 0.0 },
                Pt { x: 6.0, y: 1.5 },
                Pt { x: 1.5, y: 1.5 },
                Pt { x: 1.5, y: 4.0 },
                Pt { x: 0.0, y: 4.0 },
            ]],
            vec![],
            1,
        );
        for g in [0usize, 2] {
            let parts = [&tri, &ell];
            let shapes: Vec<Shape> = (0..2).map(|k| build_shape(parts[k], 0.3 + k as f64, k == 1, 3.7, g).unwrap()).collect();
            let grids: Vec<(BitGrid, BitGrid)> = (0..2)
                .map(|k| {
                    // Rebuild the masks from the runs, to count against.
                    let sh = &shapes[k];
                    let mut m = BitGrid::new(sh.w, sh.h);
                    for (r, row) in sh.rows.iter().enumerate() {
                        for &(a0, a1) in row {
                            m.fill_span(r, a0 as i64, a1 as i64 - 1);
                        }
                    }
                    let d = dilate(&m, g);
                    (m, d)
                })
                .collect();
            let maps = Overlaps { g: g as i64 };
            let gi = g as i64;
            let brute = |a: usize, b: usize, rx: i64, ry: i64| -> u32 {
                let mut want = 0u32;
                for y in 0..shapes[a].h as i64 {
                    for x in 0..shapes[a].w as i64 {
                        if bit(&grids[a].0, x, y) && bit(&grids[b].1, x - rx + gi, y - ry + gi) {
                            want += 1;
                        }
                    }
                }
                want
            };
            for a in 0..2 {
                for b in 0..2 {
                    for ry in -30i64..30 {
                        for rx in -30i64..30 {
                            assert_eq!(maps.get(&shapes, a, b, rx, ry), brute(a, b, rx, ry), "a {a} b {b} at ({rx}, {ry}) gap {g}");
                        }
                    }
                    // Lines: b at (40, 50); a across at row `at`, or along at column `at`.
                    for at in 25i64..75 {
                        for across in [true, false] {
                            let p0 = -10;
                            let mut out = vec![0i64; 120];
                            maps.line(&shapes, a, b, across, at, 40, 50, p0, &mut out);
                            for (k, &v) in out.iter().enumerate() {
                                let p = p0 + k as i64;
                                let (ax, ay) = if across { (p, at) } else { (at, p) };
                                assert_eq!(v as u32, brute(a, b, 40 - ax, 50 - ay), "line a {a} b {b} across {across} at {at} p {p} gap {g}");
                            }
                        }
                    }
                }
            }
        }
    }
}
