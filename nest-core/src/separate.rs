//! Overlap minimisation on exact outlines, for strips at spacing 0 whose parts
//! have no holes: the slow counterpart of squeeze.rs. How much two parts
//! overlap is how deep one sits in the other (nfp.rs), a quick lookup, and
//! positions are not bound to a grid. The search is built
//! like sparrow's (Gardeyn, Vanden Berghe, Wauters 2025): shorten the strip,
//! move overlapping parts one at a time to where they overlap least, make
//! stubborn pairs count for more, and after a length that cannot be resolved
//! swap two large parts and try again; at the end, small steps from the
//! shortest layout. Two things are not sparrow's: the best place for a part is
//! solved for, not felt for by random steps (Search::press), and while a layout
//! is being separated a linear program keeps trying to finish it by moving all
//! parts at once (together.rs), which takes any length below the best and need
//! not reach the one aimed at.

use crate::compact::compact_sharing;
use crate::driver::NestResult;
use crate::nest::{NestContext, Placement};
use crate::nfp::{clean_ring, convex_pieces, NoFit, P2};
use crate::squeeze::{can_squeeze, result_of};
use crate::together::{least_last, Row};
use std::f64::consts::PI;

pub const KINDS: usize = 6;

#[derive(Clone, Debug)]
pub struct SeparateConfig {
    pub seed: u64,
    /// Share of the budget spent exploring; the rest compresses.
    pub explore: f64,
    /// Each new strip is this share shorter.
    pub shrink: f64,
    pub max_stall: usize,
    pub strikes: usize,
    pub compress_from: f64,
    pub compress_to: f64,
    pub compress_stall: usize,
    pub compress_strikes: usize,
    /// Random positions tried per move, near the part and anywhere, and how
    /// many of the best are refined.
    pub near: usize,
    pub anywhere: usize,
    pub refine: usize,
    /// Refine by solving for the best place (Search::press) in at most this
    /// many rounds.
    pub press: usize,
    /// Move all parts at once (together.rs): shorten every resolved layout
    /// that way, and try it on layouts that were nearly resolved.
    pub together: bool,
    /// While separating, try that at every new least overlap and every this many sweeps (0: only at the end).
    pub every: usize,
    /// Cells per side of each no-fit lookup.
    pub grid: usize,
    /// Explore by walking from one layout without overlap to the next: how much
    /// longer than the best one may be, at first (0: explore as sparrow does).
    pub walk: f64,
    pub walk_stall: usize,
    /// How often the walk's steps are of each kind: shorten only, swap two parts of like size, swap two large ones, shake a spot, turn a section, trade sections.
    pub kinds: [f64; KINDS],
    /// Shorten each new layout until that fails this many times in a row (0: at random, as `kinds` says).
    pub polish: usize,
    pub walk_from: f64,
    pub walk_to: f64,
    pub trace: bool,
}

impl Default for SeparateConfig {
    fn default() -> SeparateConfig {
        SeparateConfig {
            seed: 0,
            explore: 0.8,
            shrink: 0.005,
            max_stall: 100,
            strikes: 1,
            compress_from: 0.003,
            compress_to: 0.0003,
            compress_stall: 40,
            compress_strikes: 5,
            near: 10,
            anywhere: 20,
            refine: 6,
            press: 8,
            together: true,
            every: 10,
            grid: 32,
            walk: 0.003,
            walk_stall: 40,
            kinds: [0.0, 2.0, 0.3, 3.0, 0.2, 0.3],
            polish: 2,
            walk_from: 0.006,
            walk_to: 0.0005,
            trace: false,
        }
    }
}

#[derive(Clone, Debug, Default)]
pub struct SeparateReport {
    pub evals: u64,
    pub moves: u64,
    pub sweeps: u64,
    pub lengths_tried: u64,
    pub lengths_resolved: u64,
    /// Linear programs solved for resolved layouts, and for unresolved ones, with those that ended shorter than the best.
    pub programs: u64,
    pub rescues_tried: u64,
    pub rescues: u64,
    /// Per kind of walk step: tried, evals, accepted, shorter than the best.
    pub kinds: [[u64; 4]; KINDS],
    /// (evals, strip length) at each shorter layout.
    pub history: Vec<(u64, f64)>,
}

struct Shape {
    theta: f64,
    mirror: bool,
    off_x: f64,
    off_y: f64,
    w: f64,
    h: f64,
    ring: Vec<P2>,
    pieces: Vec<Vec<P2>>,
    /// Square root of the convex hull's area.
    size: f64,
    /// A point well inside.
    core: P2,
}

/// xorshift64*, seeded.
struct Rng(u64);

impl Rng {
    fn new(seed: u64) -> Rng {
        let mut z = seed.wrapping_add(0x9e37_79b9_7f4a_7c15);
        z = (z ^ (z >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
        Rng((z ^ (z >> 31)) | 1)
    }
    #[inline]
    fn bits(&mut self) -> u64 {
        self.0 ^= self.0 >> 12;
        self.0 ^= self.0 << 25;
        self.0 ^= self.0 >> 27;
        self.0.wrapping_mul(0x2545_f491_4f6c_dd1d)
    }
    #[inline]
    fn unit(&mut self) -> f64 {
        (self.bits() >> 11) as f64 / (1u64 << 53) as f64
    }
    #[inline]
    fn below(&mut self, n: usize) -> usize {
        ((self.unit() * n as f64) as usize).min(n.saturating_sub(1))
    }
}

#[derive(Clone)]
struct Layout {
    shape: Vec<usize>,
    x: Vec<f64>,
    y: Vec<f64>,
}

/// How many boxes Boxes::meeting() tests at a time.
const LANES: usize = 16;

/// The parts' boxes, in single precision and a hair too large, so that a box
/// that meets another is never missed (one that just does not may be reported).
#[derive(Clone)]
struct Boxes {
    lanes: Vec<[[f32; LANES]; 4]>,
    hair: f64,
}

impl Boxes {
    fn new(n: usize, hair: f64) -> Boxes {
        let nowhere = [[f32::INFINITY; LANES], [f32::INFINITY; LANES], [f32::NEG_INFINITY; LANES], [f32::NEG_INFINITY; LANES]];
        Boxes { lanes: vec![nowhere; n.div_ceil(LANES)], hair }
    }

    fn set(&mut self, i: usize, x0: f64, y0: f64, x1: f64, y1: f64) {
        let lane = &mut self.lanes[i / LANES];
        for (side, value) in [x0 - self.hair, y0 - self.hair, x1 + self.hair, y1 + self.hair].into_iter().enumerate() {
            lane[side][i % LANES] = value as f32;
        }
    }

    /// Calls `each` with every part whose box meets this one, until it returns false.
    #[inline(always)]
    fn meeting(&self, x0: f64, y0: f64, x1: f64, y1: f64, mut each: impl FnMut(usize) -> bool) {
        let (x0, y0, x1, y1) = (x0 as f32, y0 as f32, x1 as f32, y1 as f32);
        for (index, lane) in self.lanes.iter().enumerate() {
            let mut meets = [0u8; LANES];
            for k in 0..LANES {
                meets[k] = ((lane[0][k] < x1) & (lane[1][k] < y1) & (lane[2][k] > x0) & (lane[3][k] > y0)) as u8;
            }
            let mut left = u128::from_le_bytes(meets);
            while left != 0 {
                let k = left.trailing_zeros() as usize / 8;
                left &= left - 1;
                if !each(index * LANES + k) {
                    return;
                }
            }
        }
    }
}

struct State {
    layout: Layout,
    /// The boxes of the layout's parts (kept by Search::refresh).
    boxes: Boxes,
    /// Cost of each pair's overlap before weighting, n x n.
    loss: Vec<f64>,
    weight: Vec<f64>,
}

#[derive(Clone, Copy)]
struct Spot {
    cost: f64,
    shape: usize,
    x: f64,
    y: f64,
}

/// A line part i should be beyond: (nx, ny) . position >= c, at a cost of `price` per unit short of it.
#[derive(Clone, Copy)]
struct Push {
    nx: f64,
    ny: f64,
    c: f64,
    price: f64,
}

/// The most lines press() works with; the oldest go first.
const PUSHES: usize = 10;

/// What does not change during a search; shared by the runs of one job.
struct Tables {
    n: usize,
    shapes: Vec<Shape>,
    choices: Vec<Vec<usize>>,
    /// Each shape turned by 180 degrees, if the part may be (itself if that is the same).
    half_turn: Vec<Option<usize>>,
    /// nofit[a * shapes + b], for a <= b.
    nofit: Vec<Option<NoFit>>,
    /// Per pair of parts: the geometric mean of their sizes.
    scale: Vec<f64>,
    width: f64,
    tol: f64,
    /// The biggest parts, that make up three quarters of all hulls.
    large: Vec<usize>,
    /// No strip is shorter.
    floor_len: f64,
}

struct Search<'a> {
    tables: &'a Tables,
    pushes: Vec<Push>,
    evals: u64,
}

impl Tables {
    #[inline(always)]
    fn depth(&self, a: usize, b: usize, dx: f64, dy: f64) -> f64 {
        let count = self.shapes.len();
        let depth = if a <= b { self.nofit[a * count + b].as_ref().unwrap().depth(dx, dy) } else { self.nofit[b * count + a].as_ref().unwrap().depth(-dx, -dy) };
        if depth > self.tol {
            depth
        } else {
            0.0
        }
    }

    /// What an overlap this deep costs before weighting.
    #[inline(always)]
    fn penalty(&self, depth: f64, pair: usize) -> f64 {
        depth * self.scale[pair]
    }
}

impl std::ops::Deref for Search<'_> {
    type Target = Tables;
    #[inline(always)]
    fn deref(&self) -> &Tables {
        self.tables
    }
}

impl Search<'_> {
    /// The weighted overlap of part i as `shape` at (x, y); some number above `limit` once it is known to be above.
    #[inline]
    fn cost(&mut self, state: &State, i: usize, shape: usize, x: f64, y: f64, limit: f64) -> f64 {
        self.evals += 1;
        let (w, h) = (self.shapes[shape].w, self.shapes[shape].h);
        let layout = &state.layout;
        let mut sum = 0.0;
        state.boxes.meeting(x, y, x + w, y + h, |j| {
            if j == i {
                return true;
            }
            let (dx, dy) = (layout.x[j] - x, layout.y[j] - y);
            let depth = self.depth(shape, layout.shape[j], dx, dy);
            if depth > 0.0 {
                let pair = i * self.n + j;
                sum += self.penalty(depth, pair) * state.weight[pair];
            }
            sum <= limit
        });
        sum
    }

    fn set_box(&self, state: &mut State, i: usize) {
        let layout = &state.layout;
        let shape = &self.shapes[layout.shape[i]];
        state.boxes.set(i, layout.x[i], layout.y[i], layout.x[i] + shape.w, layout.y[i] + shape.h);
    }

    fn refresh(&self, state: &mut State, i: usize) {
        self.set_box(state, i);
        for j in 0..self.n {
            if state.loss[i * self.n + j] != 0.0 {
                state.loss[i * self.n + j] = 0.0;
                state.loss[j * self.n + i] = 0.0;
            }
        }
        let State { layout, boxes, loss, .. } = state;
        let (x, y, shape) = (layout.x[i], layout.y[i], layout.shape[i]);
        boxes.meeting(x, y, x + self.shapes[shape].w, y + self.shapes[shape].h, |j| {
            if j != i {
                let depth = self.depth(shape, layout.shape[j], layout.x[j] - x, layout.y[j] - y);
                if depth > 0.0 {
                    let found = self.penalty(depth, i * self.n + j);
                    loss[i * self.n + j] = found;
                    loss[j * self.n + i] = found;
                }
            }
            true
        });
    }

    fn refresh_all(&self, state: &mut State) {
        for i in 0..self.n {
            self.set_box(state, i);
        }
        for i in 0..self.n {
            self.refresh(state, i);
        }
    }

    fn total(&self, state: &State) -> f64 {
        state.loss.iter().sum::<f64>() / 2.0
    }

    /// The cost at the spot, and the way out of every part that i overlaps there, as lines.
    fn push_out(&mut self, state: &State, i: usize, spot: &Spot) -> f64 {
        self.evals += 1;
        let (w, h) = (self.shapes[spot.shape].w, self.shapes[spot.shape].h);
        let count = self.shapes.len();
        let mut sum = 0.0;
        let tables = self.tables;
        let pushes = &mut self.pushes;
        state.boxes.meeting(spot.x, spot.y, spot.x + w, spot.y + h, |j| {
            if j == i {
                return true;
            }
            let (dx, dy) = (state.layout.x[j] - spot.x, state.layout.y[j] - spot.y);
            let (one, two) = (spot.shape, state.layout.shape[j]);
            // The shift of i that parts them.
            let found = if one <= two {
                tables.nofit[one * count + two].as_ref().unwrap().exit(dx, dy).map(|(depth, to)| (depth, dx - to.0, dy - to.1))
            } else {
                tables.nofit[two * count + one].as_ref().unwrap().exit(-dx, -dy).map(|(depth, to)| (depth, to.0 + dx, to.1 + dy))
            };
            if let Some((depth, mx, my)) = found {
                if depth > tables.tol {
                    let (nx, ny) = (mx / depth, my / depth);
                    let pair = i * tables.n + j;
                    let cost = tables.penalty(depth, pair) * state.weight[pair];
                    sum += cost;
                    if pushes.len() == PUSHES {
                        pushes.remove(0);
                    }
                    pushes.push(Push { nx, ny, c: nx * spot.x + ny * spot.y + depth, price: cost / depth });
                }
            }
            true
        });
        sum
    }

    /// Descend by solving for the best place: collect the lines that part i
    /// from what it overlaps, go to where the lines say the cost is least,
    /// add the lines found there, and so on while it gets better, and while
    /// the lines leave hope of a cost below `target`.
    fn press(&mut self, state: &State, i: usize, start: Spot, len: f64, rounds: usize, target: f64) -> Spot {
        let (max_x, max_y) = (self.width - self.shapes[start.shape].w, len - self.shapes[start.shape].h);
        let mut best = start;
        self.pushes.clear();
        if best.cost == 0.0 {
            return best;
        }
        self.push_out(state, i, &start);
        for _ in 0..rounds {
            let pushes = &self.pushes;
            let m = pushes.len();
            let price = |x: f64, y: f64, limit: f64| {
                let mut sum = 0.0;
                for p in pushes {
                    sum += (p.c - p.nx * x - p.ny * y).max(0.0) * p.price;
                    if sum >= limit {
                        break;
                    }
                }
                sum
            };
            // The least is where two lines meet (or a line and the strip's
            // side), or straight out along one of them.
            let mut least = (best.cost.min(target) * (1.0 - 1e-6), f64::NAN, f64::NAN);
            let mut offer = |x: f64, y: f64| {
                let (x, y) = (x.clamp(0.0, max_x), y.clamp(0.0, max_y));
                let sum = price(x, y, least.0);
                if sum < least.0 {
                    least = (sum, x, y);
                }
            };
            for k in 0..m {
                let p = pushes[k];
                let short = p.c - p.nx * best.x - p.ny * best.y;
                offer(best.x + short * p.nx, best.y + short * p.ny);
                for side in [0.0, max_x] {
                    if p.ny.abs() > 1e-9 {
                        offer(side, (p.c - p.nx * side) / p.ny);
                    }
                }
                for side in [0.0, max_y] {
                    if p.nx.abs() > 1e-9 {
                        offer((p.c - p.ny * side) / p.nx, side);
                    }
                }
                for q in &pushes[..k] {
                    let det = p.nx * q.ny - p.ny * q.nx;
                    if det.abs() > 1e-6 {
                        offer((p.c * q.ny - q.c * p.ny) / det, (p.nx * q.c - q.nx * p.c) / det);
                    }
                }
            }
            if least.1.is_nan() {
                break;
            }
            let mut at = Spot { cost: 0.0, x: least.1, y: least.2, shape: start.shape };
            at.cost = self.push_out(state, i, &at);
            if at.cost < best.cost {
                best = at;
                if best.cost == 0.0 {
                    break;
                }
            }
        }
        best
    }

    /// Move part i to the best place found. Never raises its weighted overlap.
    fn relocate(&mut self, state: &mut State, i: usize, len: f64, cfg: &SeparateConfig, rng: &mut Rng) {
        let (shape, x, y) = (state.layout.shape[i], state.layout.x[i], state.layout.y[i]);
        let here = Spot { cost: self.cost(state, i, shape, x, y, f64::INFINITY), shape, x, y };
        let least_side = self.shapes[shape].w.min(self.shapes[shape].h);
        let mut best: Vec<Spot> = vec![here];
        let apart = 0.05 * least_side;
        let keep = cfg.refine.max(1);
        let offer = |best: &mut Vec<Spot>, spot: Spot| {
            if let Some(k) = best.iter().position(|s| s.shape == spot.shape && (s.x - spot.x).abs() < apart && (s.y - spot.y).abs() < apart) {
                if best[k].cost <= spot.cost {
                    return;
                }
                best.remove(k);
            }
            let at = best.partition_point(|s| s.cost <= spot.cost);
            best.insert(at, spot);
            best.truncate(keep);
        };
        let (w, h) = (self.shapes[shape].w, self.shapes[shape].h);
        for k in 0..cfg.near + cfg.anywhere {
            let turned = self.choices[i][rng.below(self.choices[i].len())];
            let (max_x, max_y) = (self.width - self.shapes[turned].w, len - self.shapes[turned].h);
            if max_y < 0.0 {
                continue;
            }
            let (sx, sy) = if k < cfg.near {
                let (cx, cy) = (x + (w - self.shapes[turned].w) / 2.0, y + (h - self.shapes[turned].h) / 2.0);
                ((cx + (rng.unit() - 0.5) * w).clamp(0.0, max_x), (cy + (rng.unit() - 0.5) * h).clamp(0.0, max_y))
            } else {
                (rng.unit() * max_x, rng.unit() * max_y)
            };
            let limit = if best.len() < keep { f64::INFINITY } else { best[keep - 1].cost };
            let cost = self.cost(state, i, turned, sx, sy, limit);
            if cost < limit {
                offer(&mut best, Spot { cost, shape: turned, x: sx, y: sy });
            }
        }
        for spot in best.clone() {
            let found = self.press(state, i, spot, len, cfg.press, best[0].cost);
            offer(&mut best, found);
        }
        let last = best[0];
        let last = if last.cost < here.cost { last } else { here };
        state.layout.shape[i] = last.shape;
        state.layout.x[i] = last.x;
        state.layout.y[i] = last.y;
        self.refresh(state, i);
    }

    fn reweigh(&self, state: &mut State) {
        let most = state.loss.iter().copied().fold(0.0, f64::max);
        for (weight, &loss) in state.weight.iter_mut().zip(&state.loss) {
            let factor = if loss > 0.0 { 1.2 + 0.8 * loss / most } else { 0.95 };
            *weight = (*weight * factor).clamp(1.0, 1e10);
        }
    }
}

fn hull_area(ring: &[P2]) -> f64 {
    let mut points = ring.to_vec();
    points.sort_by(|a, b| a.0.total_cmp(&b.0).then(a.1.total_cmp(&b.1)));
    let mut hull: Vec<P2> = Vec::new();
    for pass in 0..2 {
        let start = hull.len();
        for &p in points.iter() {
            while hull.len() >= start + 2 {
                let (a, b) = (hull[hull.len() - 2], hull[hull.len() - 1]);
                if (b.0 - a.0) * (p.1 - a.1) - (b.1 - a.1) * (p.0 - a.0) <= 0.0 {
                    hull.pop();
                } else {
                    break;
                }
            }
            hull.push(p);
        }
        hull.pop();
        if pass == 0 {
            points.reverse();
        }
    }
    let n = hull.len();
    (0..n).map(|i| hull[i].0 * hull[(i + 1) % n].1 - hull[i].1 * hull[(i + 1) % n].0).sum::<f64>().abs() / 2.0
}

fn contains(ring: &[P2], p: P2) -> bool {
    let mut odd = false;
    for i in 0..ring.len() {
        let (a, b) = (ring[i], ring[(i + 1) % ring.len()]);
        if (a.1 > p.1) != (b.1 > p.1) && p.0 < a.0 + (p.1 - a.1) * (b.0 - a.0) / (b.1 - a.1) {
            odd = !odd;
        }
    }
    odd
}

/// Whether a finished nest can go through separate(): a strip, spacing 0, one outline per part.
pub fn can_separate(ctx: &NestContext, result: &NestResult) -> bool {
    can_squeeze(ctx, result) && ctx.opts.sheet_width.is_some() && ctx.opts.gap <= 0.0 && ctx.parts.iter().all(|p| p.rings.len() == 1 && p.opens.is_empty())
}

/// One walk through the layouts, with its own random numbers.
struct Run<'a, F: Fn(&SeparateReport) -> f64> {
    search: Search<'a>,
    state: State,
    rng: Rng,
    cfg: &'a SeparateConfig,
    report: SeparateReport,
    /// Share of the budget spent so far.
    spent: &'a F,
    until: f64,
    /// The shortest layout found and its length.
    best: Layout,
    best_len: f64,
    /// The length being tried, and the layouts it was given up on with, by overlap.
    len: f64,
    failed: Vec<(f64, Layout)>,
}

impl<F: Fn(&SeparateReport) -> f64> Run<'_, F> {
    fn over(&mut self) -> bool {
        self.report.evals = self.search.evals;
        (self.spent)(&self.report) >= self.until
    }

    fn next_len(&self, share: f64) -> f64 {
        (self.best_len * (1.0 - share)).max(self.search.floor_len)
    }

    fn found(&mut self, len: f64) {
        self.best_len = len;
        self.best.clone_from(&self.state.layout);
        self.report.evals = self.search.evals;
        self.report.history.push((self.report.evals, len));
        if self.cfg.trace {
            eprintln!("run {}: {:.4} at {:.3} of the budget", self.cfg.seed, len, (self.spent)(&self.report));
        }
    }

    /// Start from this layout, without overlap and `len` long.
    fn adopt(&mut self, layout: &Layout, len: f64) {
        self.best.clone_from(layout);
        self.best_len = len;
        self.len = len;
        self.failed.clear();
    }

    fn explore(&mut self) {
        while !self.over() {
            if self.len >= self.best_len {
                // The length before is done with: a shorter strip.
                let shorter = self.next_len(self.cfg.shrink);
                if shorter >= self.best_len {
                    return;
                }
                let best = self.best.clone();
                self.load(&best);
                self.failed.clear();
                self.cut(shorter, 0.5 * self.best_len, self.best_len - shorter);
                self.len = shorter;
            } else if !self.failed.is_empty() {
                // The better ones more often: |normal(0, 0.25)| of the way down the list.
                let normal: f64 = (0..12).map(|_| self.rng.unit()).sum::<f64>() - 6.0;
                let pick = ((0.25 * normal).abs().min(0.999) * self.failed.len() as f64) as usize;
                let from = self.failed[pick].1.clone();
                self.load(&from);
                let large = &self.search.tables.large;
                self.disrupt(large, self.len);
            }
            let least = self.separate(self.len, self.best_len, self.cfg.max_stall, self.cfg.strikes);
            if let Some(shorter) = self.settle(least, self.best_len) {
                self.found(shorter);
                self.len = self.best_len;
            } else {
                let at = self.failed.partition_point(|f| f.0 <= least);
                self.failed.insert(at, (least, self.state.layout.clone()));
            }
        }
    }

    fn walk(&mut self) {
        let (mut here, mut here_len) = (self.best.clone(), self.best_len);
        let mut failed_cuts = 0;
        while !self.over() && self.best_len > self.search.floor_len {
            let share = (self.spent)(&self.report) / self.cfg.explore;
            let slack = self.cfg.walk * (1.0 - share).max(0.0);
            let step = self.cfg.walk_from * (self.cfg.walk_to / self.cfg.walk_from).powf(self.rng.unit());
            self.load(&here);
            let all: f64 = self.cfg.kinds.iter().sum();
            let mut draw = self.rng.unit() * all;
            let mut kind = 0;
            while kind + 1 < KINDS && draw >= self.cfg.kinds[kind] {
                draw -= self.cfg.kinds[kind];
                kind += 1;
            }
            if self.cfg.polish > 0 {
                if failed_cuts < self.cfg.polish {
                    kind = 0;
                } else if here_len > self.best_len * (1.0 + slack) {
                    here.clone_from(&self.best);
                    here_len = self.best_len;
                    self.load(&here);
                }
            }
            let mark = if kind == 0 { here_len } else { self.best_len * (1.0 + slack) };
            let shorter = (here_len * (1.0 - step)).max(self.search.floor_len);
            let line = self.rng.unit() * here_len;
            match kind {
                4 => self.turn_section(here_len),
                5 => self.trade_sections(here_len),
                _ => {}
            }
            self.cut(shorter, line, here_len - shorter);
            match kind {
                1 => self.swap_like(shorter),
                2 => {
                    let large = &self.search.tables.large;
                    self.disrupt(large, shorter);
                }
                3 => self.shake(shorter),
                _ => {}
            }
            let evals = self.search.evals;
            let least = self.separate(shorter, mark, self.cfg.walk_stall, 1);
            let settled = self.settle(least, mark);
            let tally = &mut self.report.kinds[kind];
            tally[0] += 1;
            tally[1] += self.search.evals - evals;
            failed_cuts = if settled.is_some() { 0 } else if kind == 0 { failed_cuts + 1 } else { failed_cuts };
            if let Some(len) = settled {
                tally[2] += 1;
                here.clone_from(&self.state.layout);
                here_len = len;
                if len < self.best_len {
                    self.report.kinds[kind][3] += 1;
                    self.found(len);
                }
            }
        }
    }

    fn middle(&self, i: usize) -> f64 {
        self.state.layout.y[i] + self.search.shapes[self.state.layout.shape[i]].h / 2.0
    }

    /// A stretch of the strip turns by half a turn, with what has its middle in it.
    fn turn_section(&mut self, len: f64) {
        let size = len * (0.15 + 0.35 * self.rng.unit());
        let from = self.rng.unit() * (len - size);
        for i in 0..self.search.n {
            let middle = self.middle(i);
            if middle < from || middle > from + size {
                continue;
            }
            let shape = self.state.layout.shape[i];
            let Some(turned) = self.search.half_turn[shape] else { continue };
            let (w, h) = (self.search.shapes[shape].w, self.search.shapes[shape].h);
            let layout = &mut self.state.layout;
            layout.shape[i] = turned;
            layout.x[i] = self.search.tables.width - layout.x[i] - w;
            layout.y[i] = (2.0 * from + size - layout.y[i] - h).max(0.0);
        }
    }

    /// Two neighbouring stretches of the strip trade places.
    fn trade_sections(&mut self, len: f64) {
        let mut at = [self.rng.unit() * len, self.rng.unit() * len, self.rng.unit() * len];
        at.sort_by(|a, b| a.total_cmp(b));
        for i in 0..self.search.n {
            let middle = self.middle(i);
            let layout = &mut self.state.layout;
            if middle >= at[0] && middle < at[1] {
                layout.y[i] += at[2] - at[1];
            } else if middle >= at[1] && middle < at[2] {
                layout.y[i] = (layout.y[i] - (at[1] - at[0])).max(0.0);
            }
        }
    }

    /// The parts around a point change places among themselves.
    fn shake(&mut self, len: f64) {
        let n = self.search.n;
        let centre = |run: &Self, i: usize| {
            let shape = &run.search.shapes[run.state.layout.shape[i]];
            (run.state.layout.x[i] + shape.w / 2.0, run.state.layout.y[i] + shape.h / 2.0)
        };
        let middle = self.rng.below(n);
        let first = centre(self, middle);
        let mut near: Vec<(f64, usize)> = (0..n)
            .map(|i| {
                let at = centre(self, i);
                ((at.0 - first.0).powi(2) + (at.1 - first.1).powi(2), i)
            })
            .collect();
        near.sort_by(|a, b| a.0.total_cmp(&b.0).then(a.1.cmp(&b.1)));
        near.truncate(3 + self.rng.below(5));
        let places: Vec<P2> = near.iter().map(|&(_, i)| centre(self, i)).collect();
        for k in (1..near.len()).rev() {
            near.swap(k, self.rng.below(k + 1));
        }
        for (&(_, i), at) in near.iter().zip(places) {
            let choice = self.search.choices[i][self.rng.below(self.search.choices[i].len())];
            let shape = if self.search.shapes[choice].h <= len { choice } else { self.state.layout.shape[i] };
            let (w, h) = (self.search.shapes[shape].w, self.search.shapes[shape].h);
            self.put(i, shape, at.0 - w / 2.0, at.1 - h / 2.0, len);
        }
    }

    fn compress(&mut self) {
        let begun = (self.spent)(&self.report);
        while !self.over() && self.best_len > self.search.floor_len {
            let share = ((self.spent)(&self.report) - begun) / (1.0 - begun).max(1e-9);
            let step = self.cfg.compress_from + (self.cfg.compress_to - self.cfg.compress_from) * share.clamp(0.0, 1.0);
            let shorter = self.next_len(step);
            let best = self.best.clone();
            self.load(&best);
            let line = self.rng.unit() * self.best_len;
            self.cut(shorter, line, self.best_len - shorter);
            let least = self.separate(shorter, self.best_len, self.cfg.compress_stall, self.cfg.compress_strikes);
            if let Some(shorter) = self.settle(least, self.best_len) {
                self.found(shorter);
            }
        }
    }

    /// Resolve the overlaps at this length. The state ends as the layout of least overlap; returns that overlap.
    /// Ends early, with 0, once moving all parts at once gives a layout shorter than `mark`.
    fn separate(&mut self, len: f64, mark: f64, max_stall: usize, strikes: usize) -> f64 {
        self.report.lengths_tried += 1;
        self.search.refresh_all(&mut self.state);
        let n = self.search.n;
        let mut least = self.search.total(&self.state);
        let mut best = (self.state.layout.clone(), self.state.loss.clone());
        let mut struck = 0;
        let mut at_last_program = f64::INFINITY;
        let mut order: Vec<usize> = Vec::new();
        while least > 0.0 && struck < strikes {
            let at_start = least;
            let mut stall = 0;
            while stall < max_stall {
                if self.over() {
                    struck = strikes;
                    break;
                }
                order.clear();
                order.extend((0..n).filter(|&i| self.state.loss[i * n..(i + 1) * n].iter().any(|&l| l > 0.0)));
                for k in (1..order.len()).rev() {
                    order.swap(k, self.rng.below(k + 1));
                }
                for &i in &order {
                    if self.state.loss[i * n..(i + 1) * n].iter().any(|&l| l > 0.0) {
                        self.search.relocate(&mut self.state, i, len, self.cfg, &mut self.rng);
                        self.report.moves += 1;
                    }
                }
                self.report.sweeps += 1;
                let total = self.search.total(&self.state);
                let every = self.cfg.every;
                if self.cfg.together && every > 0 && total > 0.0 && (total < 0.9 * at_last_program || self.report.sweeps % (every * n.div_ceil(25)) as u64 == 0) {
                    at_last_program = total;
                    let kept = (self.state.layout.clone(), self.state.loss.clone());
                    let found = self.together(mark);
                    self.report.rescues_tried += 1;
                    if found.is_some_and(|l| l < mark) {
                        self.report.rescues += 1;
                        return 0.0;
                    }
                    self.state.layout = kept.0;
                    self.search.refresh_all(&mut self.state);
                    self.state.loss = kept.1;
                }
                if total < least {
                    if total < 0.98 * least {
                        stall = 0;
                    }
                    least = total;
                    best.0.clone_from(&self.state.layout);
                    best.1.clone_from(&self.state.loss);
                    if total == 0.0 {
                        break;
                    }
                } else {
                    stall += 1;
                }
                self.search.reweigh(&mut self.state);
            }
            struck = if least > 0.98 * at_start { struck + 1 } else { 0 };
            self.state.layout.clone_from(&best.0);
            for i in 0..n {
                self.search.set_box(&mut self.state, i);
            }
            self.state.loss.clone_from(&best.1);
        }
        if least == 0.0 {
            self.report.lengths_resolved += 1;
        }
        least
    }

    fn load(&mut self, layout: &Layout) {
        self.state.layout.clone_from(layout);
        self.state.weight.fill(1.0);
    }

    /// Everything past a line along the strip slides back by `by`; what sticks out goes in.
    fn cut(&mut self, len: f64, line: f64, by: f64) {
        for i in 0..self.search.n {
            let layout = &mut self.state.layout;
            if self.search.shapes[layout.shape[i]].h > len {
                let flattest = self.search.choices[i].iter().copied().min_by(|&a, &b| self.search.shapes[a].h.total_cmp(&self.search.shapes[b].h)).unwrap();
                layout.shape[i] = flattest;
            }
            let shape = &self.search.shapes[layout.shape[i]];
            if layout.y[i] + shape.h / 2.0 > line {
                layout.y[i] -= by;
            }
            layout.y[i] = layout.y[i].clamp(0.0, len - shape.h);
            layout.x[i] = layout.x[i].clamp(0.0, self.search.width - shape.w);
        }
    }

    fn put(&mut self, i: usize, shape: usize, x: f64, y: f64, len: f64) {
        let (w, h) = (self.search.shapes[shape].w, self.search.shapes[shape].h);
        let layout = &mut self.state.layout;
        layout.shape[i] = shape;
        layout.x[i] = x.clamp(0.0, self.search.width - w);
        layout.y[i] = y.clamp(0.0, (len - h).max(0.0));
    }

    /// Two large parts of different kinds trade places, and small parts under where one lands go where it was.
    fn disrupt(&mut self, large: &[usize], len: f64) {
        if large.len() < 2 {
            return;
        }
        let first = large[self.rng.below(large.len())];
        let kind = |run: &Self, i: usize| run.search.choices[i][0];
        let others: Vec<usize> = large.iter().copied().filter(|&i| kind(self, i) != kind(self, first)).collect();
        let second = if others.is_empty() {
            let mut k = self.rng.below(self.search.n - 1);
            if k >= first {
                k += 1;
            }
            k
        } else {
            others[self.rng.below(others.len())]
        };
        self.trade(first, second, len);
    }

    /// Two parts of different kinds trade places, more likely ones of like size.
    fn swap_like(&mut self, len: f64) {
        let n = self.search.n;
        let first = self.rng.below(n);
        let mut second = first;
        for _ in 0..200 {
            let other = self.rng.below(n);
            let (a, b) = (self.search.choices[first][0], self.search.choices[other][0]);
            if a == b {
                continue;
            }
            let (a, b) = (self.search.shapes[a].size, self.search.shapes[b].size);
            if self.rng.unit() < (a.min(b) / a.max(b)).powi(4) {
                second = other;
                break;
            }
        }
        if second != first {
            self.trade(first, second, len);
        }
    }

    fn trade(&mut self, first: usize, second: usize, len: f64) {
        let old = self.state.layout.clone();
        let centre = |search: &Search, i: usize| (old.x[i] + search.shapes[old.shape[i]].w / 2.0, old.y[i] + search.shapes[old.shape[i]].h / 2.0);
        let (ca, cb) = (centre(&self.search, first), centre(&self.search, second));
        for (part, to, from) in [(first, cb, ca), (second, ca, cb)] {
            let choice = self.search.choices[part][self.rng.below(self.search.choices[part].len())];
            let shape = if self.search.shapes[choice].h <= len { choice } else { old.shape[part] };
            let (w, h) = (self.search.shapes[shape].w, self.search.shapes[shape].h);
            self.put(part, shape, to.0 - w / 2.0, to.1 - h / 2.0, len);
            let (px, py) = (self.state.layout.x[part], self.state.layout.y[part]);
            for i in 0..self.search.n {
                if i == first || i == second {
                    continue;
                }
                let core = self.search.shapes[old.shape[i]].core;
                let at = (old.x[i] + core.0 - px, old.y[i] + core.1 - py);
                if contains(&self.search.shapes[shape].ring, at) {
                    self.put(i, old.shape[i], old.x[i] + from.0 - to.0, old.y[i] + from.1 - to.1, len);
                }
            }
        }
    }

    /// Shift all parts at once to the shortest strip nearby without overlap.
    /// Returns its length, with the layout in the state, or None (the state as it was).
    fn together(&mut self, below: f64) -> Option<f64> {
        let n = self.search.n;
        let unit = self.search.width;
        let before = self.state.layout.clone();
        let mut found: Option<(f64, Layout)> = None;
        let reach = 0.1 * self.search.shapes.iter().map(|s| s.w.min(s.h)).sum::<f64>() / self.search.shapes.len() as f64;
        let mut planes = Vec::new();
        for _ in 0..20 {
            self.report.programs += 1;
            let layout = &self.state.layout;
            // Along the strip, so that neighbours are close in the order.
            let mut order: Vec<usize> = (0..n).collect();
            order.sort_by(|&a, &b| layout.y[a].total_cmp(&layout.y[b]).then(a.cmp(&b)));
            let mut at = vec![0; n];
            for (k, &i) in order.iter().enumerate() {
                at[i] = 2 * k;
            }
            let mut rows: Vec<Row> = Vec::new();
            let r = reach / unit;
            for i in 0..n {
                let shape = &self.search.shapes[layout.shape[i]];
                let (x, y) = (layout.x[i], layout.y[i]);
                rows.push(Row::new(&[(at[i], 1.0)], (-x / unit).max(-r)));
                rows.push(Row::new(&[(at[i], -1.0)], (-(self.search.width - shape.w - x) / unit).max(-r)));
                rows.push(Row::new(&[(at[i] + 1, 1.0)], (-y / unit).max(-r)));
                rows.push(Row::new(&[(at[i] + 1, -1.0)], -r));
                rows.push(Row::new(&[(2 * n, 1.0), (at[i] + 1, -1.0)], (y + shape.h) / unit));
            }
            for i in 0..n {
                for j in i + 1..n {
                    let (mut a, mut b) = (i, j);
                    if layout.shape[a] > layout.shape[b] {
                        std::mem::swap(&mut a, &mut b);
                    }
                    let (dx, dy) = (layout.x[b] - layout.x[a], layout.y[b] - layout.y[a]);
                    planes.clear();
                    let nofit = self.search.nofit[layout.shape[a] * self.search.shapes.len() + layout.shape[b]].as_ref().unwrap();
                    nofit.hold_apart(dx, dy, 2.9 * reach, &mut planes);
                    for &(nx, ny, c) in &planes {
                        rows.push(Row::new(&[(at[b], nx), (at[b] + 1, ny), (at[a], -nx), (at[a] + 1, -ny)], (c - nx * dx - ny * dy) / unit));
                    }
                }
            }
            let mut z = vec![0.0; 2 * n + 1];
            z[2 * n] = self.used() / unit;
            let Some(z) = least_last(&rows, z, r, 1.01 * below / unit) else { break };
            for i in 0..n {
                let shape = &self.search.shapes[self.state.layout.shape[i]];
                let layout = &mut self.state.layout;
                layout.x[i] = (layout.x[i] + unit * z[at[i]]).clamp(0.0, self.search.width - shape.w);
                layout.y[i] = (layout.y[i] + unit * z[at[i] + 1]).max(0.0);
            }
            let len = self.used();
            self.search.refresh_all(&mut self.state);
            if self.search.total(&self.state) > 0.0 {
                break;
            }
            let gain = found.as_ref().map_or(f64::INFINITY, |f| f.0 - len);
            if gain > 0.0 {
                found = Some((len, self.state.layout.clone()));
            }
            // Going on pays while it shortens, and if it may still get below the mark.
            if gain < 1e-5 * len || len > below * 1.01 {
                break;
            }
        }
        match found {
            Some((len, layout)) => {
                self.state.layout = layout;
                self.search.refresh_all(&mut self.state);
                Some(len)
            }
            None => {
                self.state.layout = before;
                self.search.refresh_all(&mut self.state);
                None
            }
        }
    }

    /// After separate(): the length of the layout in the state if it is now
    /// free of overlap and shorter than `best`; else None, the state as it was.
    fn settle(&mut self, least: f64, best: f64) -> Option<f64> {
        let used = self.used();
        if !self.cfg.together {
            return (least == 0.0 && used < best).then_some(used);
        }
        let before = self.state.layout.clone();
        let len = self.together(best);
        if least > 0.0 {
            self.report.rescues_tried += 1;
        }
        match len {
            Some(len) if len < best && (least > 0.0 || len < used) => {
                self.report.rescues += (least > 0.0) as u64;
                Some(len)
            }
            _ => {
                self.state.layout = before;
                self.search.refresh_all(&mut self.state);
                (least == 0.0 && used < best).then_some(used)
            }
        }
    }

    fn used(&self) -> f64 {
        (0..self.search.n).map(|i| self.state.layout.y[i] + self.search.shapes[self.state.layout.shape[i]].h).fold(0.0, f64::max)
    }
}

/// Shorten a finished strip nest, with `runs` searches side by side (a thread
/// each) that differ in their random numbers. At `rounds` points of the
/// exploration they wait for each other, and the half that is behind goes on
/// from the layouts of the half that is ahead. `spent` is told how far a run
/// is and says what share of its budget is gone: evals over a number for a
/// result that is the same every time, or seconds over a limit. Returns the
/// nest handed in if nothing shorter is found.
pub fn separate_strip<F: Fn(&SeparateReport) -> f64 + Sync>(ctx: &NestContext, result: &NestResult, cfg: &SeparateConfig, runs: usize, rounds: usize, spent: F) -> (NestResult, SeparateReport) {
    if !can_separate(ctx, result) {
        return (result.clone(), SeparateReport::default());
    }
    let margin = ctx.margin;
    let width = ctx.inner_w_u;
    let tol = 1e-10 * width;
    let mut shapes: Vec<Shape> = Vec::new();
    let mut of_part: Vec<Vec<usize>> = Vec::new();
    for (part_index, part) in ctx.parts.iter().enumerate() {
        let mut mine: Vec<usize> = Vec::new();
        for &mirror in &ctx.mirrors {
            for rot in ctx.rotations_for(part_index) {
                let theta = rot * PI / 180.0;
                let (cos, sin) = (crate::trig::cos(theta), crate::trig::sin(theta));
                let turned: Vec<P2> = part.rings[0]
                    .iter()
                    .map(|p| {
                        let x = if mirror { -p.x } else { p.x };
                        (x * cos - p.y * sin, x * sin + p.y * cos)
                    })
                    .collect();
                let (x0, y0, x1, y1) = turned.iter().fold((f64::INFINITY, f64::INFINITY, f64::NEG_INFINITY, f64::NEG_INFINITY), |b, p| (b.0.min(p.0), b.1.min(p.1), b.2.max(p.0), b.3.max(p.1)));
                let moved: Vec<P2> = turned.iter().map(|p| (p.0 - x0, p.1 - y0)).collect();
                if x1 - x0 > width + tol {
                    continue;
                }
                let ring = clean_ring(&moved, tol);
                // A turn that gives the same outline again is no choice.
                let same = |a: &[P2], b: &[P2]| {
                    a.len() == b.len() && (0..a.len()).any(|s| (0..a.len()).all(|k| (a[k].0 - b[(k + s) % b.len()].0).abs() < 10.0 * tol && (a[k].1 - b[(k + s) % b.len()].1).abs() < 10.0 * tol))
                };
                if mine.iter().any(|&s| same(&shapes[s].ring, &ring)) {
                    continue;
                }
                let pieces = convex_pieces(&ring);
                let core = pieces
                    .iter()
                    .map(|piece| {
                        let m = piece.len();
                        let area: f64 = (0..m).map(|k| piece[k].0 * piece[(k + 1) % m].1 - piece[k].1 * piece[(k + 1) % m].0).sum();
                        (area, piece.iter().fold((0.0, 0.0), |c, p| (c.0 + p.0 / m as f64, c.1 + p.1 / m as f64)))
                    })
                    .max_by(|a, b| a.0.total_cmp(&b.0))
                    .unwrap()
                    .1;
                mine.push(shapes.len());
                shapes.push(Shape { theta, mirror, off_x: x0, off_y: y0, w: (x1 - x0).min(width), h: y1 - y0, size: hull_area(&ring).sqrt(), pieces, ring, core });
            }
        }
        of_part.push(mine);
    }
    let n = result.placements.len();
    let mut ids = Vec::new();
    let mut choices = Vec::new();
    let mut layout = Layout { shape: Vec::new(), x: Vec::new(), y: Vec::new() };
    for placement in &result.placements {
        let part_index = ctx.parts.iter().position(|p| p.id == placement.part_id).unwrap();
        let mine = &of_part[part_index];
        // The placed outline's box, and the kept shape that matches it best.
        let (cos, sin) = (crate::trig::cos(placement.theta), crate::trig::sin(placement.theta));
        let (mut x0, mut y0) = (f64::INFINITY, f64::INFINITY);
        let points: Vec<P2> = ctx.parts[part_index]
            .rings[0]
            .iter()
            .map(|p| {
                let x = if placement.mirror { -p.x } else { p.x };
                (x * cos - p.y * sin, x * sin + p.y * cos)
            })
            .collect();
        for p in &points {
            x0 = x0.min(p.0);
            y0 = y0.min(p.1);
        }
        let misfit = |s: &usize| -> f64 {
            shapes[*s].ring.iter().map(|q| points.iter().map(|p| (p.0 - x0 - q.0).abs() + (p.1 - y0 - q.1).abs()).fold(f64::INFINITY, f64::min)).sum()
        };
        let shape = *mine.iter().min_by(|a, b| misfit(a).total_cmp(&misfit(b))).unwrap();
        layout.shape.push(shape);
        layout.x.push((placement.tx + x0 - margin).clamp(0.0, width - shapes[shape].w));
        layout.y.push((placement.ty + y0 - margin).max(0.0));
        choices.push(mine.clone());
        ids.push(placement.part_id);
    }
    let count = shapes.len();
    let mut nofit: Vec<Option<NoFit>> = Vec::with_capacity(count * count);
    for a in 0..count {
        for b in 0..count {
            nofit.push((a <= b).then(|| NoFit::new(&shapes[a].pieces, &shapes[b].pieces, cfg.grid, tol)));
        }
    }
    let mut scale = vec![0.0; n * n];
    for i in 0..n {
        for j in 0..n {
            scale[i * n + j] = (shapes[choices[i][0]].size * shapes[choices[j][0]].size).sqrt();
        }
    }
    // Large parts: the biggest that make up three quarters of all hulls.
    let mut by_size: Vec<usize> = (0..n).collect();
    let hull = |i: usize| shapes[choices[i][0]].size.powi(2);
    by_size.sort_by(|&a, &b| hull(b).total_cmp(&hull(a)));
    let all: f64 = (0..n).map(hull).sum();
    let mut sum = 0.0;
    let mut cutoff = 0.0;
    for &i in &by_size {
        sum += hull(i);
        cutoff = hull(i);
        if sum > 0.75 * all {
            break;
        }
    }
    let large: Vec<usize> = (0..n).filter(|&i| hull(i) >= cutoff).collect();
    let floor_len = choices.iter().map(|c| c.iter().map(|&s| shapes[s].h).fold(f64::INFINITY, f64::min)).fold(0.0, f64::max);
    let area: f64 = result.placements.iter().map(|pl| ctx.parts.iter().find(|p| p.id == pl.part_id).unwrap().area).sum();
    let floor_len = floor_len.max(area / width);

    let half_turn = (0..count)
        .map(|s| {
            let mine = of_part.iter().find(|mine| mine.contains(&s)).unwrap();
            let shape = &shapes[s];
            let turned: Vec<P2> = shape.ring.iter().map(|p| (shape.w - p.0, shape.h - p.1)).collect();
            mine.iter().copied().find(|&t| {
                let ring = &shapes[t].ring;
                ring.len() == turned.len() && ring.iter().all(|a| turned.iter().any(|b| (a.0 - b.0).abs() + (a.1 - b.1).abs() < 1e-6 * width))
            })
        })
        .collect();
    let tables = Tables { n, shapes, choices, half_turn, nofit, scale, width, tol, large, floor_len };
    let start_len = (0..n).map(|i| layout.y[i] + tables.shapes[layout.shape[i]].h).fold(0.0, f64::max);
    let configs: Vec<SeparateConfig> = (0..runs.max(1) as u64).map(|k| SeparateConfig { seed: cfg.seed.wrapping_mul(1000).wrapping_add(k), ..cfg.clone() }).collect();
    let mut walkers: Vec<Run<F>> = configs
        .iter()
        .map(|cfg| Run {
            search: Search { tables: &tables, pushes: Vec::new(), evals: 0 },
            state: State { layout: layout.clone(), boxes: Boxes::new(n, 1e-6 * width.max(start_len)), loss: vec![0.0; n * n], weight: vec![1.0; n * n] },
            rng: Rng::new(cfg.seed),
            cfg,
            report: SeparateReport::default(),
            spent: &spent,
            until: 0.0,
            best: layout.clone(),
            best_len: start_len,
            len: start_len,
            failed: Vec::new(),
        })
        .collect();
    let rounds = rounds.max(1);
    for round in 0..=rounds {
        let last = round == rounds;
        let until = if last { 1.0 } else { cfg.explore * (round + 1) as f64 / rounds as f64 };
        let work = |run: &mut Run<F>| {
            run.until = until;
            if last {
                run.compress();
            } else if cfg.walk > 0.0 {
                run.walk();
            } else {
                run.explore();
            }
        };
        if walkers.len() == 1 {
            work(&mut walkers[0]);
        } else {
            std::thread::scope(|scope| {
                for run in walkers.iter_mut() {
                    scope.spawn(|| work(run));
                }
            });
        }
        walkers.sort_by(|a, b| a.best_len.total_cmp(&b.best_len).then(a.cfg.seed.cmp(&b.cfg.seed)));
        let ahead = walkers.len().div_ceil(2);
        if !last {
            for k in ahead..walkers.len() {
                let (best, best_len) = (walkers[k - ahead].best.clone(), walkers[k - ahead].best_len);
                if best_len < walkers[k].best_len {
                    walkers[k].adopt(&best, best_len);
                }
            }
        }
    }
    let mut report = SeparateReport { history: walkers[0].report.history.clone(), ..SeparateReport::default() };
    for run in &walkers {
        let part = &run.report;
        report.evals += run.search.evals;
        report.moves += part.moves;
        report.sweeps += part.sweeps;
        report.lengths_tried += part.lengths_tried;
        report.lengths_resolved += part.lengths_resolved;
        report.programs += part.programs;
        report.rescues_tried += part.rescues_tried;
        report.rescues += part.rescues;
        for (sum, tally) in report.kinds.iter_mut().zip(&part.kinds) {
            for (a, b) in sum.iter_mut().zip(tally) {
                *a += b;
            }
        }
    }
    let (best, best_len) = (walkers[0].best.clone(), walkers[0].best_len);
    let shapes = &tables.shapes;

    let placements: Vec<Placement> = (0..n)
        .map(|i| {
            let shape = &shapes[best.shape[i]];
            Placement { part_id: ids[i], sheet: 0, theta: shape.theta, mirror: shape.mirror, tx: margin + best.x[i] - shape.off_x, ty: margin + best.y[i] - shape.off_y }
        })
        .collect();
    let compact = compact_sharing(ctx.outlines.clone(), &ctx.parts, &placements, margin, 0.0);
    let slid = result_of(ctx, result, compact.placements, &compact.extents);
    let extent = |best: &Layout| (0..n).map(|i| best.x[i] + shapes[best.shape[i]].w).fold(0.0, f64::max);
    let plain = result_of(ctx, result, placements, &[(margin + extent(&best), margin + best_len)]);
    let better = |a: &NestResult, b: &NestResult| if a.sheets[0].used_h < b.sheets[0].used_h { a.clone() } else { b.clone() };
    let done = if crate::check::layout_faults(ctx, &slid, 1000.0).is_empty() { better(&slid, &plain) } else { plain };
    (better(&done, result), report)
}
