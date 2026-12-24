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
//! Without a sheet (the app's Auto mode) the strip is the nest's own bounding
//! box: its width is kept and its length shortened, so that every shorter
//! layout has a smaller box, which is what such a nest is judged by.
//!
//! Overlap between two parts is the number of grid cells their masks share
//! (one mask dilated by the spacing), read from a table per pair of part
//! orientations and relative offset that is filled in as the search asks for
//! entries. Masks cover every cell a part reaches into, so a layout without
//! overlap on this grid is valid on the real outlines too.
//!
//! The budget is a number of moves (one part tried at every position along
//! both lines, in each of its orientations), not time, so the same input gives
//! the same nest. Everything is deterministic. A run can be made in chunks
//! (Squeeze): it stops before a move and goes on from there, so the nest
//! does not depend on how the budget is cut up. The web app calls this
//! "Tighten the nest"; tighten_recommended() is its "automatic" setting and
//! tighten_moves() its default budget.

use crate::compact::compact_sharing;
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
    /// Seeds the random numbers (the order of each sweep, where a restart
    /// cuts, which large parts swap). Runs that differ only in this end
    /// differently, and on a real job which one ends best is mostly luck
    /// (EXPERIMENTS.md), so several runs, keeping the best, pay; see
    /// squeeze_runs().
    pub seed: u64,
    /// A move also tries this many positions anywhere in the strip, at
    /// random, and polishes the best `polish` of them with a line search
    /// across and one along (sparrow's diverse samples and refinement): a
    /// way for a part to jump to a gap on the far side. 0: off.
    pub samples: usize,
    pub polish: usize,
    /// Once this share of the budget is spent, go on from the best layout on
    /// a grid of `compress_cells` (finer), so that the strip shortens in
    /// smaller steps (sparrow's compression phase). 0: off.
    pub compress_at: f64,
    pub compress_cells: f64,
}

impl Default for SqueezeConfig {
    fn default() -> SqueezeConfig {
        SqueezeConfig { cells: 450.0, shrink: 0.002, grow: 0.005, max_stall: 200, strikes: 3, restart: 8, root: true, floor: 0.02, reach: 1, trace: false, seed: 0, samples: 0, polish: 0, compress_at: 0.8, compress_cells: 1000.0 }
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
    /// What is made smaller (squeeze_measure(): a strip's exact length, or
    /// without a sheet the bounding box's area), for the nest handed in and
    /// for the best found.
    pub start_length: f64,
    pub best_length: f64,
    /// (moves, that measure) each time a smaller layout was found.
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
/// One list, line after line, since the search spends its time reading them.
struct Runs {
    stretches: Vec<(i32, i32)>,
    /// Where each line's stretches start in `stretches`, and where the last one's end.
    line_start: Vec<u32>,
}

impl Runs {
    fn lines(&self) -> usize {
        self.line_start.len() - 1
    }

    #[inline(always)]
    fn line(&self, line: usize) -> &[(i32, i32)] {
        &self.stretches[self.line_start[line] as usize..self.line_start[line + 1] as usize]
    }
}

fn runs_of(grid: &BitGrid, w: usize, h: usize, by_rows: bool) -> Runs {
    let (lines, len) = if by_rows { (h, w) } else { (w, h) };
    let mut runs = Runs { stretches: Vec::new(), line_start: vec![0] };
    for line in 0..lines {
        let mut start: Option<i32> = None;
        for cell in 0..=len {
            let on = cell < len && (if by_rows { grid.get(cell as i64, line as i64) } else { grid.get(line as i64, cell as i64) }) == 1;
            match (on, start) {
                (true, None) => start = Some(cell as i32),
                (false, Some(from)) => {
                    runs.stretches.push((from, cell as i32));
                    start = None;
                }
                _ => {}
            }
        }
        runs.line_start.push(runs.stretches.len() as u32);
    }
    runs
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
    /// the mask dilated by the spacing, which is (w + 2 gap_cells) x (h + 2 gap_cells).
    rows: Runs,
    cols: Runs,
    dil_rows: Runs,
    dil_cols: Runs,
    cells: u32,
}

fn build_shape(part: &NestPart, theta: f64, mirror: bool, scale: f64, gap_cells: usize) -> Option<Shape> {
    let cos = crate::trig::cos(theta);
    let sin = crate::trig::sin(theta);
    let transform = |pt: &crate::nest::Pt| -> GPt {
        let x = if mirror { -pt.x } else { pt.x };
        GPt { x: x * cos - pt.y * sin, y: x * sin + pt.y * cos }
    };
    let mut rings: Vec<Vec<GPt>> = part.rings.iter().map(|r| r.iter().map(&transform).collect()).collect();
    let mut opens: Vec<Vec<GPt>> = part.opens.iter().map(|o| o.iter().map(&transform).collect()).collect();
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
    let dilated = dilate(&mask, gap_cells);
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
        dil_rows: runs_of(&dilated, w + 2 * gap_cells, h + 2 * gap_cells, true),
        dil_cols: runs_of(&dilated, w + 2 * gap_cells, h + 2 * gap_cells, false),
        cells,
    })
}

/// Shared cells of two shapes, from their stretches of cells.
struct Overlaps {
    gap_cells: i64,
}

impl Overlaps {
    /// Cells of `a` (at the origin) that `b`'s dilated mask covers with b's
    /// origin at (rx, ry).
    #[inline]
    fn get(&self, shapes: &[Shape], a: usize, b: usize, rx: i64, ry: i64) -> u32 {
        let (shape_a, shape_b) = (&shapes[a], &shapes[b]);
        let gap_cells = self.gap_cells;
        // b's dilated mask starts gap_cells cells before b's origin.
        let (dil_x, dil_y) = (rx - gap_cells, ry - gap_cells);
        if dil_x >= shape_a.w as i64 || dil_x + shape_b.dil_cols.lines() as i64 <= 0 {
            return 0; // side by side
        }
        let row_from = dil_y.max(0);
        let row_to = (dil_y + shape_b.dil_rows.lines() as i64).min(shape_a.h as i64);
        let shift = dil_x as i32;
        let mut shared = 0i32;
        for row in row_from..row_to {
            let runs_b = shape_b.dil_rows.line((row - dil_y) as usize);
            for &(a0, a1) in shape_a.rows.line(row as usize) {
                for &(b0, b1) in runs_b {
                    shared += (a1.min(b1 + shift) - a0.max(b0 + shift)).max(0);
                }
            }
        }
        shared as u32
    }

    /// The same for every position p of `a` along a line, b fixed: across
    /// (a at (p, at), b at (bx, by)) or along (a at (at, p)). Writes the
    /// counts for p in [p0, p0 + out.len()) to `out`, where p0 is the position
    /// at which a's far side meets b's near side and `out` reaches to where a
    /// has passed b (so that every trapezoid lies within it). Per pair of
    /// stretches that meet, the count is a trapezoid in p, added as second
    /// differences (the raster version of Egeblad et al.'s line search).
    fn line(&self, shapes: &[Shape], a: usize, b: usize, across: bool, at: i64, bx: i64, by: i64, p0: i64, out: &mut [i32]) {
        let (shape_a, shape_b) = (&shapes[a], &shapes[b]);
        let gap_cells = self.gap_cells;
        let (lines_a, lines_b, fixed_off, moving_off) =
            if across { (&shape_a.rows, &shape_b.dil_rows, by - gap_cells - at, bx - gap_cells) } else { (&shape_a.cols, &shape_b.dil_cols, bx - gap_cells - at, by - gap_cells) };
        out.fill(0);
        // b's line q meets a's line k = q + fixed_off.
        let k0 = fixed_off.max(0);
        let k1 = (fixed_off + lines_b.lines() as i64).min(lines_a.lines() as i64);
        // From a cell of b to a position in `out`.
        let shift = (moving_off - p0) as i32;
        for k in k0..k1 {
            let runs_b = lines_b.line((k - fixed_off) as usize);
            for &(a0, a1) in lines_a.line(k as usize) {
                for &(b0, b1) in runs_b {
                    // a's stretch [a0 + p, a1 + p) against [b0 + m, b1 + m):
                    // zero up to p = t1, rising by one per step for the
                    // shorter's length, level, falling, zero from t4.
                    let shorter = (a1 - a0).min(b1 - b0);
                    let t1 = b0 + shift - a1;
                    let t4 = b1 + shift - a0;
                    out[t1 as usize] += 1;
                    out[(t1 + shorter) as usize] -= 1;
                    out[(t4 - shorter) as usize] -= 1;
                    out[t4 as usize] += 1;
                }
            }
        }
        // Two prefix sums: slopes, then counts. count(p) sums the slopes before p.
        let mut slope = 0i32;
        let mut count = 0i32;
        for value in out.iter_mut() {
            let delta = *value;
            *value = count;
            slope += delta;
            count += slope;
        }
    }
}

/// A small seeded generator (mulberry32), as in the driver.
struct Rng(u32);

impl Rng {
    fn new(seed: u64) -> Rng {
        Rng(((seed as u32).wrapping_add(1)).wrapping_mul(0x9e37_79b1) ^ 0x5bd1_e995)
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
    overlap: Vec<u32>,
    total: u64,
    /// Guided local search: how much each pair's overlap counts.
    weight: Vec<f64>,
}

/// How many positions of a line Search::line() passes over at a time.
const LINE_CHUNK: usize = 16;

struct Search {
    shapes: Vec<Shape>,
    maps: Overlaps,
    inner_w_px: f64,
    /// Line search scratch: cost per position, and one pair's counts.
    cost: Vec<f64>,
    buf: Vec<i32>,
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

impl Search {
    fn max_x(&self, shape: usize) -> i64 {
        (self.inner_w_px - self.shapes[shape].w_px + PX_EPS).floor() as i64
    }

    fn max_y(&self, shape: usize, len: f64) -> i64 {
        (len - self.shapes[shape].h_px + PX_EPS).floor() as i64
    }

    /// What `shared` shared cells between parts i and j cost before weighting:
    /// the cells plus the floor, or (`root`) the square root of the cells
    /// times the pair's size, as sparrow does with its overlap proxy, so that
    /// a sliver of overlap counts for much more than its area.
    #[inline]
    fn penalty(&self, shared: u32, i: usize, j: usize) -> f64 {
        if self.root {
            (shared as f64).sqrt() * self.scale[i * self.n + j]
        } else {
            shared as f64 + self.floor
        }
    }

    /// The unweighted cost of the whole layout.
    fn objective(&self, state: &State) -> f64 {
        let mut sum = 0.0;
        for i in 0..state.n {
            for j in i + 1..state.n {
                let shared = state.overlap[i * state.n + j];
                if shared > 0 {
                    sum += self.penalty(shared, i, j);
                }
            }
        }
        sum
    }

    /// Recompute part i's row of the overlap matrix.
    fn refresh(&mut self, state: &mut State, i: usize) {
        for j in 0..state.n {
            if j == i {
                continue;
            }
            let shared = self.maps.get(&self.shapes, state.shape[i], state.shape[j], state.x[j] - state.x[i], state.y[j] - state.y[i]);
            let old = state.overlap[i * state.n + j];
            state.total = state.total + shared as u64 - old as u64;
            state.overlap[i * state.n + j] = shared;
            state.overlap[j * state.n + i] = shared;
        }
    }

    /// Weighted overlap of part i as shape `shape` at every position of a line:
    /// along x at row `at` (across the strip) or along y at column `at`, up to
    /// `max`. Returns the best position and its cost: the lowest, and of
    /// equals the one nearest `near`.
    fn line(&mut self, state: &State, i: usize, shape: usize, across: bool, at: i64, max: i64, near: i64) -> (i64, f64) {
        let len = (max + 1) as usize;
        if self.cost.len() < len {
            self.cost.resize(len, 0.0);
        }
        self.cost[..len].iter_mut().for_each(|c| *c = 0.0);
        let gap_cells = self.maps.gap_cells;
        let (shape_w, shape_h) = (self.shapes[shape].w as i64, self.shapes[shape].h as i64);
        for j in 0..state.n {
            if j == i {
                continue;
            }
            let other_shape = state.shape[j];
            let (b_w, b_h) = (self.shapes[other_shape].w as i64, self.shapes[other_shape].h as i64);
            let weight = state.weight[i * state.n + j];
            // Where the two can meet at all: b's dilated mask in the fixed
            // direction must reach a's lines, and along the line p runs over
            // b's support, from where a's far side touches b's near side.
            let (fixed, a_len, b_len, a_cross, b_cross, b_at) =
                if across { (state.y[j] - gap_cells - at, shape_h, b_h + 2 * gap_cells, shape_w, b_w + 2 * gap_cells, state.x[j] - gap_cells) } else { (state.x[j] - gap_cells - at, shape_w, b_w + 2 * gap_cells, shape_h, b_h + 2 * gap_cells, state.y[j] - gap_cells) };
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
            self.maps.line(&self.shapes, shape, other_shape, across, at, state.x[j], state.y[j], p0, &mut buf);
            let counts = &buf[(lo - p0) as usize..=(hi - p0) as usize];
            let costs = &mut self.cost[lo as usize..=hi as usize];
            if self.root {
                // penalty(), without a branch so that the compiler vectorizes
                // it: no shared cells add nothing.
                let scale = self.scale[i * self.n + j];
                for (cost, &shared) in costs.iter_mut().zip(counts) {
                    *cost += weight * ((shared as f64).sqrt() * scale);
                }
            } else {
                for (cost, &shared) in costs.iter_mut().zip(counts) {
                    if shared > 0 {
                        *cost += weight * (shared as f64 + self.floor);
                    }
                }
            }
            self.buf = buf;
        }
        let mut best = (0i64, f64::INFINITY);
        for (chunk_index, chunk) in self.cost[..len].chunks(LINE_CHUNK).enumerate() {
            // Most stretches of the line hold nothing as good as the best so far.
            let limit = best.1 + 1e-9;
            if !chunk.iter().fold(false, |any, &cost| any | (cost <= limit)) {
                continue;
            }
            for (offset, &cost) in chunk.iter().enumerate() {
                let p = (chunk_index * LINE_CHUNK + offset) as i64;
                if cost < best.1 - 1e-9 || (cost <= best.1 + 1e-9 && (p - near).abs() < (best.0 - near).abs()) {
                    best = (p, cost);
                }
            }
        }
        best
    }

    /// Part i's weighted overlap as shape `shape` at (x, y); once it is clear
    /// that it is not below `limit`, some figure that is not either.
    fn cost_at(&self, state: &State, i: usize, shape: usize, x: i64, y: i64, limit: f64) -> f64 {
        let mut cost = 0.0;
        for j in 0..state.n {
            if j == i {
                continue;
            }
            let shared = self.maps.get(&self.shapes, shape, state.shape[j], state.x[j] - x, state.y[j] - y);
            if shared > 0 {
                cost += state.weight[i * state.n + j] * self.penalty(shared, i, j);
                if cost >= limit {
                    break;
                }
            }
        }
        cost
    }

    /// Part i's weighted overlap where it is.
    fn weighted(&self, state: &State, i: usize) -> f64 {
        let mut cost = 0.0;
        for j in 0..state.n {
            let shared = state.overlap[i * state.n + j];
            if shared > 0 {
                cost += state.weight[i * state.n + j] * self.penalty(shared, i, j);
            }
        }
        cost
    }

    /// One move: part i to the position, along either line through where it
    /// is and in any of its orientations, where it overlaps least. Returns
    /// whether it moved.
    fn improve(&mut self, state: &mut State, i: usize, len: f64, rng: &mut Rng, samples: usize, polish: usize) -> bool {
        let current = self.weighted(state, i);
        if current <= 0.0 {
            return false;
        }
        let mut best: Option<(usize, i64, i64, f64)> = None;
        let mut best_cost = current;
        let choices = state.choices[i].clone();
        for &shape in &choices {
            let (max_x, max_y) = (self.max_x(shape), self.max_y(shape, len));
            if max_x < 0 || max_y < 0 {
                continue;
            }
            let (x0, y0) = (state.x[i].min(max_x), state.y[i].min(max_y));
            let (across_x, across_cost) = self.line(state, i, shape, true, y0, max_x, state.x[i]);
            if across_cost < best_cost - 1e-9 {
                best_cost = across_cost;
                best = Some((shape, across_x, y0, across_cost));
            }
            let (along_y, along_cost) = self.line(state, i, shape, false, x0, max_y, state.y[i]);
            if along_cost < best_cost - 1e-9 {
                best_cost = along_cost;
                best = Some((shape, x0, along_y, along_cost));
            }
            // And every position a few cells away, diagonals included: on a
            // grid two parts that touch along a slanted edge are often only
            // parted by a step across it.
            let reach = self.reach;
            for y in (y0 - reach).max(0)..=(y0 + reach).min(max_y) {
                for x in (x0 - reach).max(0)..=(x0 + reach).min(max_x) {
                    if x == x0 || y == y0 {
                        continue;
                    }
                    let cost = self.cost_at(state, i, shape, x, y, best_cost - 1e-9);
                    if cost < best_cost - 1e-9 {
                        best_cost = cost;
                        best = Some((shape, x, y, cost));
                    }
                }
            }
        }
        // Positions anywhere, at random; the most promising polished by a line
        // search across and one along through each.
        if samples > 0 && !choices.is_empty() {
            let mut sampled: Vec<(f64, usize, i64, i64)> = Vec::with_capacity(samples);
            for _ in 0..samples {
                let shape = choices[rng.below(choices.len())];
                let (max_x, max_y) = (self.max_x(shape), self.max_y(shape, len));
                if max_x < 0 || max_y < 0 {
                    continue;
                }
                let x = rng.below(max_x as usize + 1) as i64;
                let y = rng.below(max_y as usize + 1) as i64;
                sampled.push((self.cost_at(state, i, shape, x, y, f64::INFINITY), shape, x, y));
            }
            sampled.sort_by(|a, b| a.0.partial_cmp(&b.0).unwrap_or(std::cmp::Ordering::Equal));
            for &(cost, shape, x, y) in sampled.iter().take(polish.max(1)) {
                if cost < best_cost - 1e-9 {
                    best_cost = cost;
                    best = Some((shape, x, y, cost));
                }
                if polish == 0 {
                    continue;
                }
                let (max_x, max_y) = (self.max_x(shape), self.max_y(shape, len));
                let (across_x, across_cost) = self.line(state, i, shape, true, y, max_x, x);
                let (along_y, along_cost) = self.line(state, i, shape, false, across_x, max_y, y);
                if across_cost < best_cost - 1e-9 {
                    best_cost = across_cost;
                    best = Some((shape, across_x, y, across_cost));
                }
                if along_cost < best_cost - 1e-9 {
                    best_cost = along_cost;
                    best = Some((shape, across_x, along_y, along_cost));
                }
            }
        }
        let Some((shape, x, y, _)) = best else { return false };
        state.shape[i] = shape;
        state.x[i] = x;
        state.y[i] = y;
        self.refresh(state, i);
        true
    }
}

/// How a strip length ended.
enum Outcome {
    Resolved,
    Stalled,
}

/// The coarse length a layout takes up, in cells.
fn used_len(shapes: &[Shape], state: &State) -> f64 {
    let mut len = 0.0f64;
    for i in 0..state.n {
        len = len.max(state.y[i] as f64 + shapes[state.shape[i]].h_px);
    }
    len
}

/// The layout in drawing units, slid together on the real outlines; and its
/// strip length.
fn exact_layout(ctx: &NestContext, shapes: &[Shape], state: &State, ids: &[i32], resolution: f64) -> (Vec<Placement>, Vec<(f64, f64)>) {
    let margin = ctx.margin;
    let placements: Vec<Placement> = (0..state.n)
        .map(|i| {
            let shape = &shapes[state.shape[i]];
            Placement {
                part_id: ids[i],
                sheet: 0,
                theta: shape.theta,
                mirror: shape.mirror,
                tx: margin + state.x[i] as f64 * resolution - shape.off_x,
                ty: margin + state.y[i] as f64 * resolution - shape.off_y,
            }
        })
        .collect();
    let compact = compact_sharing(ctx.outlines.clone(), &ctx.parts, &placements, margin, ctx.opts.gap.max(0.0));
    (compact.placements, compact.extents)
}

pub(crate) fn result_of(ctx: &NestContext, input: &NestResult, placements: Vec<Placement>, extents: &[(f64, f64)]) -> NestResult {
    let margin = ctx.margin;
    let (extent_w, extent_h) = extents.first().copied().unwrap_or((0.0, 0.0));
    let sheets = vec![SheetInfo { used_w: extent_w + margin, used_h: extent_h + margin, placed: placements.len() as u32 }];
    let mut placed_area = 0.0;
    for placement in &placements {
        if let Some(part) = ctx.parts.iter().find(|p| p.id == placement.part_id) {
            placed_area += part.area;
        }
    }
    let stock = stock_of(ctx, sheets[0].used_w, sheets[0].used_h);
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

/// The default amount of work: moves times the orientations a part can take.
/// A move tries a part in each of its orientations, so that product, not the
/// number of moves, is what a job costs: about 15 seconds a run natively on
/// average across the strip jobs measured, with others running alongside. See
/// tighten_moves().
pub const TIGHTEN_WORK: u64 = 800_000;

/// The default budget for a finished nest, in moves: TIGHTEN_WORK shared out
/// over the orientations its parts can take, on average over the placed parts
/// and counting mirror images. 200 000 moves with quarter turns, 800 000 with
/// no rotation.
pub fn tighten_moves(ctx: &NestContext, result: &NestResult) -> u64 {
    let mut sum = 0.0;
    let mut count = 0usize;
    for placement in &result.placements {
        let Some(part_index) = ctx.parts.iter().position(|p| p.id == placement.part_id) else { continue };
        sum += (ctx.rotations_for(part_index).len() * ctx.mirrors.len()) as f64;
        count += 1;
    }
    let per_part = if count > 0 { sum / count as f64 } else { 1.0 };
    (TIGHTEN_WORK as f64 / per_part.max(1.0)).round() as u64
}

/// tighten_recommended() says yes below this density (the share of the used
/// strip that parts cover) ...
const TIGHTEN_DENSITY: f64 = 0.83;
/// ... and below this many different parts.
const TIGHTEN_KINDS: usize = 30;

/// Whether push-apart can work on a nest at all: no sheet height (a strip
/// of fixed width, or no sheet given at all), one sheet, every part placed,
/// at least two of them.
pub fn can_squeeze(ctx: &NestContext, result: &NestResult) -> bool {
    ctx.sheet_h.is_none() && result.placements.len() >= 2 && result.sheets.len() == 1 && result.failures.is_empty()
}

/// What push-apart makes smaller: a strip's length, or, where no sheet is
/// given, the area of the nest's bounding box.
pub fn squeeze_measure(ctx: &NestContext, result: &NestResult) -> f64 {
    result.sheets.first().map_or(0.0, |s| measure_of(ctx, s.used_w, s.used_h))
}

fn measure_of(ctx: &NestContext, used_w: f64, used_h: f64) -> f64 {
    if ctx.opts.sheet_width.is_some() { used_h } else { used_w * used_h }
}

/// The stock a one-sheet nest takes: the strip's width, or without a sheet
/// the nest's own, times its length.
fn stock_of(ctx: &NestContext, used_w: f64, used_h: f64) -> f64 {
    (if ctx.opts.sheet_width.is_some() { ctx.sheet_w } else { used_w }) * used_h
}

/// Whether the app's "automatic" setting runs push-apart on a finished nest:
/// a strip that the ordinary search left loosely packed, of not too many
/// different parts. Derived from 30 strip jobs (16 academic, 14 real) at the
/// default budget: the jobs it picks gained 5.2 points of density on average,
/// the ones it leaves out 0.5, and it is wrong on two of the thirty (expect
/// about one job in six). How irregular the parts are, and how many there are,
/// were tested and do not predict the gain; no single measure does.
pub fn tighten_recommended(ctx: &NestContext, result: &NestResult) -> bool {
    if !can_squeeze(ctx, result) {
        return false;
    }
    let mut area = 0.0;
    for placement in &result.placements {
        if let Some(part) = ctx.parts.iter().find(|p| p.id == placement.part_id) {
            area += part.area;
        }
    }
    let strip = stock_of(ctx, result.sheets[0].used_w, result.sheets[0].used_h);
    strip > 0.0 && area / strip < TIGHTEN_DENSITY && ctx.parts.len() < TIGHTEN_KINDS
}

/// Push-apart with the default settings and `budget` moves. For a strip (a
/// width and no height) and for a nest without a sheet; a nest on fixed
/// sheets, or one that left parts out, comes back unchanged, as does a nest
/// the search does not make smaller.
pub fn squeeze(ctx: &NestContext, result: &NestResult, budget: u64) -> NestResult {
    let mut run = Squeeze::new(ctx, result, budget, SqueezeConfig::default());
    run.run(ctx, budget);
    run.best().clone()
}

/// How many push-apart runs the app makes of a nest, each with its own seed
/// and the full budget, one per worker, keeping the best: the number is fixed
/// so that a job gives the same nest on any machine. See EXPERIMENTS.md.
pub const TIGHTEN_RUNS: u32 = 8;

/// `runs` push-apart runs of `budget` moves each, seeds 0, 1, …, keeping the
/// best (the smallest squeeze_measure(); of equals, the lowest seed). One run
/// is squeeze().
pub fn squeeze_runs(ctx: &NestContext, result: &NestResult, budget: u64, runs: u32) -> NestResult {
    let mut best: Option<NestResult> = None;
    for seed in 0..runs.max(1) {
        let mut run = Squeeze::new(ctx, result, budget, SqueezeConfig { seed: seed as u64, ..SqueezeConfig::default() });
        run.run(ctx, budget);
        let candidate = run.best();
        if best.as_ref().map_or(true, |b| squeeze_measure(ctx, candidate) < squeeze_measure(ctx, b)) {
            best = Some(candidate.clone());
        }
    }
    best.expect("one run at least")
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
    let mut run = Squeeze::new(ctx, result, budget, cfg.clone());
    let mut seen = 0;
    loop {
        let finished = run.run(ctx, 1);
        let better = run.improvements() > seen;
        seen = run.improvements();
        if (better || (!finished && run.report.moves % 1024 == 0)) && observe(&run.report, &run.best) {
            break;
        }
        if finished {
            break;
        }
    }
    (run.best, run.report)
}

/// Push-apart in progress, resumable: it starts from a finished nest, runs
/// in chunks of moves (run()), and holds everything it needs in between. The
/// nest it ends with is the same however its budget is cut up, since a chunk
/// ends only where the next move would be made and carries on from there.
/// Every call must be given the context the run was started with, or one
/// built from the same parts and options.
pub struct Squeeze {
    cfg: SqueezeConfig,
    budget: u64,
    report: SqueezeReport,
    /// The nest handed in, and the shortest found so far (the nest handed
    /// in until something shorter is found).
    input: NestResult,
    best: NestResult,
    /// The search proper; None when there is nothing to do (fixed sheets, no
    /// budget, parts left out), and then the run is finished from the start.
    work: Option<Box<Run>>,
    /// Whether the compression phase (SqueezeConfig::compress_at) has begun.
    compressing: bool,
}

/// What the search works on and where it is.
struct Run {
    search: Search,
    state: State,
    ids: Vec<i32>,
    /// Drawing units per cell.
    resolution: f64,
    total_cells: f64,
    /// No strip is shorter than its tallest part in its flattest orientation.
    floor_len: f64,
    /// The moves made when the length being tried was begun.
    moves_at_length: u64,
    /// The shortest layout without overlap on the search grid, its length
    /// there, and its exact length (the answer's).
    best_coarse: f64,
    incumbent: Snapshot,
    best_len: f64,
    rng: Rng,
    stage: Stage,
    /// Shorter lengths given up on in a row.
    fails: usize,
    /// The length being separated, if one is, and how far that has got.
    len: f64,
    active: bool,
    separation: Option<Separation>,
}

#[derive(Clone, Copy, PartialEq)]
enum Stage {
    /// Putting the nest handed in on the grid without overlap, growing the
    /// strip until that works.
    Start,
    /// Shorter and shorter.
    Shorter,
    /// As short as it gets.
    Done,
}

impl Squeeze {
    /// Start from a finished nest, with `budget` moves to spend in all.
    pub fn new(ctx: &NestContext, result: &NestResult, budget: u64, cfg: SqueezeConfig) -> Squeeze {
        let mut report = SqueezeReport::default();
        let start = squeeze_measure(ctx, result);
        report.start_length = start;
        report.best_length = start;
        let work = Run::new(ctx, result, budget, &cfg, &mut report).map(Box::new);
        Squeeze { cfg, budget, report, input: result.clone(), best: result.clone(), work, compressing: false }
    }

    /// Up to `moves` more moves, never past the budget. Returns whether the
    /// run is finished: the budget spent, or the strip as short as it gets.
    pub fn run(&mut self, ctx: &NestContext, moves: u64) -> bool {
        let limit = self.report.moves.saturating_add(moves).min(self.budget);
        // The compression phase starts at its share of the budget: the work
        // up to there, then a new search on the finer grid from the best
        // layout, for what is left.
        let switch = if self.cfg.compress_at > 0.0 && self.cfg.compress_cells > 0.0 && !self.compressing {
            Some(((self.budget as f64) * self.cfg.compress_at) as u64)
        } else {
            None
        };
        let first_limit = switch.map_or(limit, |at| limit.min(at));
        if let Some(run) = self.work.as_mut() {
            run.advance(ctx, &self.cfg, first_limit, &mut self.report, &self.input, &mut self.best);
        }
        if let Some(at) = switch {
            if self.report.moves >= at && self.work.is_some() {
                self.compressing = true;
                let cfg = SqueezeConfig { cells: self.cfg.compress_cells, ..self.cfg.clone() };
                let mut scratch = SqueezeReport::default();
                if let Some(mut run) = Run::new(ctx, &self.best, self.budget, &cfg, &mut scratch) {
                    run.rng = Rng::new(self.cfg.seed.wrapping_add(0x5eed));
                    self.work = Some(Box::new(run));
                    self.cfg = cfg;
                } else {
                    self.work = None;
                }
                if let Some(run) = self.work.as_mut() {
                    run.advance(ctx, &self.cfg, limit, &mut self.report, &self.input, &mut self.best);
                }
            }
        }
        self.finished()
    }

    pub fn finished(&self) -> bool {
        self.report.moves >= self.budget || self.work.as_ref().map_or(true, |r| r.stage == Stage::Done)
    }

    /// The shortest nest so far: the one handed in until something shorter is found.
    pub fn best(&self) -> &NestResult {
        &self.best
    }

    /// Moves made, and the budget.
    pub fn progress(&self) -> (u64, u64) {
        (self.report.moves, self.budget)
    }

    /// How many times a shorter nest has been found; a change means best() did.
    pub fn improvements(&self) -> usize {
        self.report.history.len()
    }

    pub fn report(&self) -> &SqueezeReport {
        &self.report
    }
}

impl Run {
    fn new(ctx: &NestContext, result: &NestResult, budget: u64, cfg: &SqueezeConfig, report: &mut SqueezeReport) -> Option<Run> {
        if budget == 0 || !can_squeeze(ctx, result) {
            return None;
        }
        // The strip searched: the sheet's inner width and the nest's length.
        // Without a sheet it is the nest's own bounding box, its width kept
        // and its length shortened, so that a shorter strip is a smaller box.
        let start_len = result.sheets[0].used_h;
        let inner_w_u = if ctx.opts.sheet_width.is_some() { ctx.inner_w_u } else { (result.sheets[0].used_w - ctx.margin).max(1e-9) };
        // As many cells as a square of `cells` x `cells` over the strip's area,
        // so that a short strip is not short of cells along its length.
        let scale = cfg.cells / (inner_w_u * (start_len - ctx.margin).max(1e-9)).sqrt();
        let resolution = 1.0 / scale;
        report.resolution = resolution;
        let gap_cells = (ctx.opts.gap.max(0.0) * scale - 1e-9).ceil().max(0.0) as usize;
        let inner_w_px = inner_w_u * scale;

        // Every orientation of every part, as a shape on the search grid.
        let mut shapes: Vec<Shape> = Vec::new();
        let mut of_part: Vec<Vec<usize>> = vec![Vec::new(); ctx.parts.len()];
        for (part_index, part) in ctx.parts.iter().enumerate() {
            if !result.placements.iter().any(|pl| pl.part_id == part.id) {
                continue;
            }
            for &mirrored in &ctx.mirrors {
                for rot in ctx.rotations_for(part_index) {
                    let Some(shape) = build_shape(part, (rot * PI) / 180.0, mirrored, scale, gap_cells) else { continue };
                    if shape.w_px > inner_w_px + PX_EPS {
                        continue;
                    }
                    of_part[part_index].push(shapes.len());
                    shapes.push(shape);
                }
            }
        }
        // The nest handed in, on the search grid. Its parts touch exactly, so
        // here they will overlap a little at first.
        let n = result.placements.len();
        let mut state = State {
            n,
            shape: vec![0; n],
            x: vec![0; n],
            y: vec![0; n],
            choices: vec![Vec::new(); n],
            overlap: vec![0; n * n],
            total: 0,
            weight: vec![1.0; n * n],
        };
        let mut ids = vec![0i32; n];
        let floor = cfg.floor * shapes.iter().map(|s| s.cells).max().unwrap_or(0) as f64;
        let mut search = Search {
            shapes,
            maps: Overlaps { gap_cells: gap_cells as i64 },
            inner_w_px,
            cost: Vec::new(),
            buf: Vec::new(),
            floor,
            reach: cfg.reach as i64,
            scale: vec![0.0; n * n],
            n,
            root: cfg.root,
        };
        let shapes = &search.shapes;
        for (i, placement) in result.placements.iter().enumerate() {
            let part_index = ctx.parts.iter().position(|p| p.id == placement.part_id)?;
            let &shape = of_part[part_index].iter().find(|&&s| shapes[s].mirror == placement.mirror && (shapes[s].theta - placement.theta).abs() < 1e-9)?;
            ids[i] = placement.part_id;
            state.choices[i] = of_part[part_index].clone();
            state.shape[i] = shape;
            let cell_x = snap_px((placement.tx + shapes[shape].off_x - ctx.margin) * scale).round() as i64;
            let cell_y = snap_px((placement.ty + shapes[shape].off_y - ctx.margin) * scale).round() as i64;
            state.x[i] = cell_x.clamp(0, search.max_x(shape).max(0));
            state.y[i] = cell_y.max(0);
        }
        for i in 0..n {
            for j in 0..n {
                let (cells_i, cells_j) = (shapes[state.shape[i]].cells as f64, shapes[state.shape[j]].cells as f64);
                search.scale[i * n + j] = (cells_i * cells_j).sqrt().sqrt();
            }
        }
        let total_cells: f64 = (0..n).map(|i| shapes[state.shape[i]].cells as f64).sum();
        let floor_len = (0..n).map(|i| state.choices[i].iter().map(|&s| shapes[s].h_px).fold(f64::INFINITY, f64::min)).fold(0.0, f64::max);
        for i in 0..n {
            search.refresh(&mut state, i);
        }
        let incumbent = Snapshot::of(&state);
        // First the nest as handed in, without overlap on this grid.
        let len = used_len(&search.shapes, &state);
        report.lengths_tried += 1;
        Some(Run {
            search,
            state,
            ids,
            resolution,
            total_cells,
            floor_len,
            moves_at_length: 0,
            best_coarse: f64::INFINITY,
            incumbent,
            best_len: squeeze_measure(ctx, result),
            rng: Rng::new(cfg.seed),
            stage: Stage::Start,
            fails: 0,
            len,
            active: true,
            separation: None,
        })
    }

    /// Go on until the next move would be move number `limit + 1`, or the
    /// strip is as short as it gets.
    fn advance(&mut self, ctx: &NestContext, cfg: &SqueezeConfig, limit: u64, report: &mut SqueezeReport, input: &NestResult, best: &mut NestResult) {
        let n = self.state.n;
        loop {
            match self.stage {
                Stage::Done => return,
                // The nest as handed in, without overlap: the strip grows
                // until that works.
                Stage::Start => match self.separate(cfg, self.len, limit, report) {
                    None => return,
                    Some(Outcome::Stalled) => {
                        self.len *= 1.0 + cfg.grow;
                        report.lengths_tried += 1;
                    }
                    Some(Outcome::Resolved) => {
                        report.start_cells = used_len(&self.search.shapes, &self.state);
                        self.record(ctx, report, input, best);
                        self.active = false;
                        self.stage = Stage::Shorter;
                    }
                },
                // Then shorter and shorter (sparrow's exploration): cut the
                // strip back by a step from the shortest resolved, sliding
                // everything beyond a random line down by that much, and
                // separate. Where that fails, go on from the least overlap it
                // reached with two large parts swapped.
                Stage::Shorter => {
                    if !self.active {
                        if report.moves >= limit {
                            return;
                        }
                        let step = (cfg.shrink * self.best_coarse).max(1.0);
                        let target = (self.best_coarse - step).max(self.floor_len);
                        if target >= self.best_coarse - 1e-9 {
                            self.stage = Stage::Done;
                            return;
                        }
                        let (search, state) = (&mut self.search, &mut self.state);
                        if self.fails == 0 || self.fails >= cfg.restart {
                            self.incumbent.restore(state);
                            for i in 0..n {
                                search.refresh(state, i);
                            }
                            let cut = self.rng.next() * self.best_coarse;
                            let drop = step.ceil() as i64;
                            for i in 0..n {
                                let shape = state.shape[i];
                                if state.y[i] as f64 + search.shapes[shape].h_px / 2.0 >= cut {
                                    state.y[i] = (state.y[i] - drop).max(0);
                                }
                                state.y[i] = state.y[i].min(search.max_y(shape, target).max(0));
                            }
                            for i in 0..n {
                                search.refresh(state, i);
                            }
                            self.fails = 0;
                        } else {
                            swap_large(search, state, target, &mut self.rng);
                        }
                        // A part taller than the length in the orientation it
                        // has turns to its flattest (separate() would leave it
                        // sticking out, overlapping nothing, and call that
                        // resolved at a length that is no shorter).
                        for i in 0..n {
                            if search.max_y(state.shape[i], target) < 0 {
                                let flattest = state.choices[i].iter().copied().filter(|&s| search.max_y(s, target) >= 0).min_by(|&a, &b| search.shapes[a].h_px.total_cmp(&search.shapes[b].h_px));
                                if let Some(shape) = flattest {
                                    state.shape[i] = shape;
                                    state.x[i] = state.x[i].min(search.max_x(shape).max(0));
                                    state.y[i] = 0;
                                    search.refresh(state, i);
                                }
                            }
                        }
                        report.lengths_tried += 1;
                        self.len = target;
                        self.active = true;
                        self.moves_at_length = report.moves;
                    }
                    let Some(outcome) = self.separate(cfg, self.len, limit, report) else { return };
                    self.active = false;
                    // A length that took no move counts as one, so that the
                    // budget bounds the lengths tried too and a run always ends.
                    if report.moves == self.moves_at_length {
                        report.moves += 1;
                    }
                    if cfg.trace {
                        eprintln!("len {:.1} -> {:.1} {} moves {} overlap {}", self.best_coarse, self.len, matches!(outcome, Outcome::Resolved), report.moves, self.state.total);
                    }
                    match outcome {
                        Outcome::Resolved => {
                            self.fails = 0;
                            self.record(ctx, report, input, best);
                        }
                        Outcome::Stalled => {
                            self.fails += 1;
                            let state = &self.state;
                            let pairs = (0..n).flat_map(|i| (i + 1..n).map(move |j| (i, j))).filter(|&(i, j)| state.overlap[i * n + j] > 0).count();
                            report.stalls.push((self.len, state.total as f64 / self.total_cells, pairs));
                        }
                    }
                }
            }
        }
    }

    /// What a resolved layout is worth: shorter on the grid makes it the
    /// incumbent; shorter once exact and slid together makes it the answer.
    fn record(&mut self, ctx: &NestContext, report: &mut SqueezeReport, input: &NestResult, best: &mut NestResult) {
        report.lengths_resolved += 1;
        let shapes = &self.search.shapes;
        let used = used_len(shapes, &self.state);
        if used < self.best_coarse {
            self.best_coarse = used;
            self.incumbent = Snapshot::of(&self.state);
        }
        let (placements, extents) = exact_layout(ctx, shapes, &self.state, &self.ids, self.resolution);
        let exact_len = extents.first().map_or(f64::INFINITY, |e| measure_of(ctx, e.0 + ctx.margin, e.1 + ctx.margin));
        report.resolved.push((report.moves, used, exact_len));
        if exact_len < self.best_len - 1e-9 {
            self.best_len = exact_len;
            *best = result_of(ctx, input, placements, &extents);
            report.best_length = exact_len;
            report.history.push((report.moves, exact_len));
        }
    }

    /// Separate at one strip length (sparrow's `separate`): in each sweep
    /// every overlapping part, in random order, makes one move, then the
    /// weights of pairs that still overlap grow (the more, the worse their
    /// overlap) and the others decay towards 1. An attempt ends after
    /// `max_stall` sweeps without a new least overlap and starts again from
    /// the least; after `strikes` attempts in a row that found nothing
    /// better, the length is given up on, with the state left at the least
    /// overlap. Ends early without overlap. Returns None, to be called again
    /// with the same length, where the next move would be past `limit`.
    fn separate(&mut self, cfg: &SqueezeConfig, len: f64, limit: u64, report: &mut SqueezeReport) -> Option<Outcome> {
        let Run { search, state, rng, separation, .. } = self;
        let n = state.n;
        if separation.is_none() {
            state.weight.iter_mut().for_each(|w| *w = 1.0);
            // Parts the strip no longer holds are pushed inside first.
            for i in 0..n {
                let shape = state.shape[i];
                let (max_x, max_y) = (search.max_x(shape), search.max_y(shape, len));
                if state.x[i] > max_x.max(0) || state.y[i] > max_y.max(0) {
                    state.x[i] = state.x[i].min(max_x.max(0));
                    state.y[i] = state.y[i].min(max_y.max(0));
                    search.refresh(state, i);
                }
            }
            if state.total == 0 {
                return Some(Outcome::Resolved);
            }
            *separation = Some(Separation { least: search.objective(state), least_at: Snapshot::of(state), strikes: 0, found: false, idle: 0, order: Vec::with_capacity(n), next: 0, sweeping: false });
        }
        let outcome = loop {
            let under_way = separation.as_mut().expect("a separation under way");
            // The sweep under way: one move per part that still overlaps.
            while under_way.next < under_way.order.len() {
                let i = under_way.order[under_way.next];
                if (0..n).all(|j| state.overlap[i * n + j] == 0) {
                    under_way.next += 1;
                    continue;
                }
                if report.moves >= limit {
                    return None;
                }
                report.moves += 1;
                under_way.next += 1;
                search.improve(state, i, len, rng, cfg.samples, cfg.polish);
            }
            if under_way.sweeping {
                under_way.sweeping = false;
                report.local_minima += 1;
                if state.total == 0 {
                    break Outcome::Resolved;
                }
                let objective = search.objective(state);
                if objective < under_way.least - 1e-9 {
                    under_way.least = objective;
                    under_way.least_at = Snapshot::of(state);
                    under_way.idle = 0;
                    under_way.found = true;
                } else {
                    under_way.idle += 1;
                }
                // Weights: up for pairs that overlap, by more for the worse;
                // down towards 1 for the rest.
                let mut worst = 0.0f64;
                for i in 0..n {
                    for j in i + 1..n {
                        let shared = state.overlap[i * n + j];
                        if shared > 0 {
                            worst = worst.max(search.penalty(shared, i, j));
                        }
                    }
                }
                for i in 0..n {
                    for j in i + 1..n {
                        let shared = state.overlap[i * n + j];
                        let factor = if shared > 0 { 1.2 + 0.8 * search.penalty(shared, i, j) / worst } else { 0.95 };
                        let weight = (state.weight[i * n + j] * factor).max(1.0);
                        state.weight[i * n + j] = weight;
                        state.weight[j * n + i] = weight;
                    }
                }
            }
            // An attempt ends: back to the least overlap it reached.
            if under_way.idle >= cfg.max_stall {
                under_way.strikes = if under_way.found { 0 } else { under_way.strikes + 1 };
                under_way.least_at.restore(state);
                for i in 0..n {
                    search.refresh(state, i);
                }
                under_way.found = false;
                under_way.idle = 0;
            }
            if under_way.strikes >= cfg.strikes {
                break Outcome::Stalled;
            }
            // The next sweep, in random order.
            under_way.order.clear();
            under_way.order.extend((0..n).filter(|&i| (0..n).any(|j| state.overlap[i * n + j] > 0)));
            for k in (1..under_way.order.len()).rev() {
                under_way.order.swap(k, rng.below(k + 1));
            }
            under_way.next = 0;
            under_way.sweeping = true;
        };
        *separation = None;
        Some(outcome)
    }
}

/// A separation under way at one length: where its sweep has got to and
/// the least overlap so far.
struct Separation {
    least: f64,
    least_at: Snapshot,
    /// Attempts in a row that found nothing better.
    strikes: usize,
    /// Whether this attempt has found a new least, and its sweeps since the last one.
    found: bool,
    idle: usize,
    /// The parts of the sweep under way, and the next of them to move.
    order: Vec<usize>,
    next: usize,
    sweeping: bool,
}

/// Where every part is, to go back to.
#[derive(Clone)]
struct Snapshot {
    shape: Vec<usize>,
    x: Vec<i64>,
    y: Vec<i64>,
}

impl Snapshot {
    fn of(state: &State) -> Snapshot {
        Snapshot { shape: state.shape.clone(), x: state.x.clone(), y: state.y.clone() }
    }
    /// Put the parts back; the overlap matrix needs refreshing after.
    fn restore(&self, state: &mut State) {
        state.shape.clone_from(&self.shape);
        state.x.clone_from(&self.x);
        state.y.clone_from(&self.y);
    }
}

/// Two parts of the larger half, of different kinds, trade places (centre
/// for centre, each keeping its orientation, kept inside the strip).
fn swap_large(search: &mut Search, state: &mut State, len: f64, rng: &mut Rng) {
    let n = state.n;
    let mut by_size: Vec<usize> = (0..n).collect();
    by_size.sort_by(|&a, &b| search.shapes[state.shape[b]].cells.cmp(&search.shapes[state.shape[a]].cells).then(a.cmp(&b)));
    let large = &by_size[..(n / 2).max(2).min(n)];
    for _ in 0..16 {
        let (a, b) = (large[rng.below(large.len())], large[rng.below(large.len())]);
        if a == b || state.choices[a] == state.choices[b] {
            continue;
        }
        let (shape_a, shape_b) = (&search.shapes[state.shape[a]], &search.shapes[state.shape[b]]);
        let (centre_a, centre_b) = ((state.x[a] * 2 + shape_a.w as i64, state.y[a] * 2 + shape_a.h as i64), (state.x[b] * 2 + shape_b.w as i64, state.y[b] * 2 + shape_b.h as i64));
        let (wa, ha, wb, hb) = (shape_a.w as i64, shape_a.h as i64, shape_b.w as i64, shape_b.h as i64);
        let (max_x_a, max_y_a, max_x_b, max_y_b) = (search.max_x(state.shape[a]).max(0), search.max_y(state.shape[a], len).max(0), search.max_x(state.shape[b]).max(0), search.max_y(state.shape[b], len).max(0));
        state.x[a] = ((centre_b.0 - wa) / 2).clamp(0, max_x_a);
        state.y[a] = ((centre_b.1 - ha) / 2).clamp(0, max_y_a);
        state.x[b] = ((centre_a.0 - wb) / 2).clamp(0, max_x_b);
        state.y[b] = ((centre_a.1 - hb) / 2).clamp(0, max_y_b);
        search.refresh(state, a);
        search.refresh(state, b);
        return;
    }
}


#[cfg(test)]
mod tests {
    use super::*;
    use crate::nest::Pt;

    fn bit(grid: &BitGrid, x: i64, y: i64) -> bool {
        grid.get(x, y) == 1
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
        for gap_cells in [0usize, 2] {
            let parts = [&tri, &ell];
            let shapes: Vec<Shape> = (0..2).map(|k| build_shape(parts[k], 0.3 + k as f64, k == 1, 3.7, gap_cells).unwrap()).collect();
            let grids: Vec<(BitGrid, BitGrid)> = (0..2)
                .map(|k| {
                    // Rebuild the masks from the runs, to count against.
                    let shape = &shapes[k];
                    let mut mask = BitGrid::new(shape.w, shape.h);
                    for y in 0..shape.rows.lines() {
                        for &(a0, a1) in shape.rows.line(y) {
                            mask.fill_span(y, a0 as i64, a1 as i64 - 1);
                        }
                    }
                    let dilated = dilate(&mask, gap_cells);
                    (mask, dilated)
                })
                .collect();
            let maps = Overlaps { gap_cells: gap_cells as i64 };
            let gap = gap_cells as i64;
            let brute = |a: usize, b: usize, rx: i64, ry: i64| -> u32 {
                let mut want = 0u32;
                for y in 0..shapes[a].h as i64 {
                    for x in 0..shapes[a].w as i64 {
                        if bit(&grids[a].0, x, y) && bit(&grids[b].1, x - rx + gap, y - ry + gap) {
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
                            assert_eq!(maps.get(&shapes, a, b, rx, ry), brute(a, b, rx, ry), "a {a} b {b} at ({rx}, {ry}) gap {gap_cells}");
                        }
                    }
                    // Lines: b at (40, 50); a across at row `at`, or along at column `at`.
                    for at in 25i64..75 {
                        for across in [true, false] {
                            let p0 = -10;
                            let mut out = vec![0i32; 120];
                            maps.line(&shapes, a, b, across, at, 40, 50, p0, &mut out);
                            for (k, &count) in out.iter().enumerate() {
                                let p = p0 + k as i64;
                                let (ax, ay) = if across { (p, at) } else { (at, p) };
                                assert_eq!(count as u32, brute(a, b, 40 - ax, 50 - ay), "line a {a} b {b} across {across} at {at} p {p} gap {gap_cells}");
                            }
                        }
                    }
                }
            }
        }
    }
}
