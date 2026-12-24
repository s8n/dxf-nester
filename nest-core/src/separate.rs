//! Overlap minimisation on exact outlines, for strips at spacing 0 whose parts
//! have no holes: the slow counterpart of squeeze.rs. How much two parts
//! overlap is how deep one sits in the other (nfp.rs), looked up in tens of
//! nanoseconds, and positions are not bound to a grid. The search is built
//! like sparrow's (Gardeyn, Vanden Berghe, Wauters 2025): shorten the strip,
//! move overlapping parts one at a time to where they overlap least, make
//! stubborn pairs count for more, and after a length that cannot be resolved
//! swap two large parts and try again; at the end, small steps from the
//! shortest layout.

use crate::compact::compact_sharing;
use crate::driver::NestResult;
use crate::nest::{NestContext, Placement};
use crate::nfp::{clean_ring, convex_pieces, NoFit, P2};
use crate::squeeze::{can_squeeze, result_of};
use crate::together::{least_last, Row};
use std::f64::consts::PI;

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
    /// many rounds; 0: by random steps.
    pub press: usize,
    /// Overlap costs its depth to this power (0.5 or 1) times the pair's size.
    pub root: bool,
    /// Move all parts at once (together.rs): shorten every resolved layout
    /// that way, and try it on layouts that were nearly resolved.
    pub together: bool,
    /// While separating, try that at every new least overlap and every this many sweeps (0: only at the end).
    pub every: usize,
    /// Cells per side of each no-fit lookup.
    pub grid: usize,
    pub trace: bool,
}

impl Default for SeparateConfig {
    fn default() -> SeparateConfig {
        SeparateConfig {
            seed: 0,
            explore: 0.8,
            shrink: 0.001,
            max_stall: 200,
            strikes: 3,
            compress_from: 0.0005,
            compress_to: 0.00001,
            compress_stall: 100,
            compress_strikes: 5,
            near: 25,
            anywhere: 50,
            refine: 3,
            press: 8,
            root: false,
            together: true,
            every: 10,
            grid: 32,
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
    pub program_secs: f64,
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

struct State {
    layout: Layout,
    /// Per part x, y, x + w, y + h, as the layout has it (kept by Search::refresh).
    boxes: Vec<[f64; 4]>,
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

struct Search {
    pushes: Vec<Push>,
    n: usize,
    shapes: Vec<Shape>,
    choices: Vec<Vec<usize>>,
    /// nofit[a * shapes + b], for a <= b.
    nofit: Vec<Option<NoFit>>,
    /// Per pair of parts: the geometric mean of their sizes (times what makes the root's unit a length).
    scale: Vec<f64>,
    width: f64,
    root: bool,
    tol: f64,
    evals: u64,
}

impl Search {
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

    #[inline(always)]
    fn penalty(&self, depth: f64, pair: usize) -> f64 {
        (if self.root { depth.sqrt() } else { depth }) * self.scale[pair]
    }

    /// The weighted overlap of part i as `shape` at (x, y); some number above `limit` once it is known to be above.
    #[inline]
    fn cost(&mut self, state: &State, i: usize, shape: usize, x: f64, y: f64, limit: f64) -> f64 {
        self.evals += 1;
        let (w, h) = (self.shapes[shape].w, self.shapes[shape].h);
        let layout = &state.layout;
        let (x1, y1) = (x + w, y + h);
        let mut sum = 0.0;
        for (j, b) in state.boxes.iter().enumerate() {
            // One branch, rarely taken, instead of four that cannot be predicted.
            if !((b[0] < x1) & (b[1] < y1) & (b[2] > x) & (b[3] > y)) || j == i {
                continue;
            }
            let (dx, dy) = (b[0] - x, b[1] - y);
            let depth = self.depth(shape, layout.shape[j], dx, dy);
            if depth > 0.0 {
                let pair = i * self.n + j;
                sum += self.penalty(depth, pair) * state.weight[pair];
                if sum > limit {
                    return sum;
                }
            }
        }
        sum
    }

    fn box_of(&self, layout: &Layout, i: usize) -> [f64; 4] {
        let shape = &self.shapes[layout.shape[i]];
        [layout.x[i], layout.y[i], layout.x[i] + shape.w, layout.y[i] + shape.h]
    }

    fn refresh(&self, state: &mut State, i: usize) {
        state.boxes[i] = self.box_of(&state.layout, i);
        for j in 0..self.n {
            if j != i {
                let layout = &state.layout;
                let depth = self.depth(layout.shape[i], layout.shape[j], layout.x[j] - layout.x[i], layout.y[j] - layout.y[i]);
                let loss = if depth > 0.0 { self.penalty(depth, i * self.n + j) } else { 0.0 };
                state.loss[i * self.n + j] = loss;
                state.loss[j * self.n + i] = loss;
            }
        }
    }

    fn refresh_all(&self, state: &mut State) {
        for i in 0..self.n {
            self.refresh(state, i);
        }
    }

    fn total(&self, state: &State) -> f64 {
        state.loss.iter().sum::<f64>() / 2.0
    }

    /// Steps along the axes and diagonals from `spot` to lower cost, halving the step when none helps.
    fn descend(&mut self, state: &State, i: usize, mut spot: Spot, len: f64, step: f64, least: f64, rng: &mut Rng) -> Spot {
        let (mut step_x, mut step_y) = (step, step);
        let (max_x, max_y) = (self.width - self.shapes[spot.shape].w, len - self.shapes[spot.shape].h);
        while (step_x > least || step_y > least) && spot.cost > 0.0 {
            let axis = rng.below(4);
            let (dx, dy) = match axis {
                0 => (step_x, 0.0),
                1 => (0.0, step_y),
                2 => (step_x, step_y),
                _ => (step_x, -step_y),
            };
            let mut better = None;
            for sign in [1.0, -1.0] {
                let (x, y) = ((spot.x + sign * dx).clamp(0.0, max_x), (spot.y + sign * dy).clamp(0.0, max_y));
                let limit = better.map_or(spot.cost, |s: Spot| s.cost);
                let cost = self.cost(state, i, spot.shape, x, y, limit);
                if cost < limit {
                    better = Some(Spot { cost, x, y, ..spot });
                }
            }
            let factor = if better.is_some() { 1.1 } else { 0.5 };
            let factor = if axis >= 2 && better.is_none() { std::f64::consts::FRAC_1_SQRT_2 } else { factor };
            if axis != 1 {
                step_x *= factor;
            }
            if axis != 0 {
                step_y *= factor;
            }
            if let Some(spot_found) = better {
                spot = spot_found;
            }
        }
        spot
    }

    /// The way out of every part that i overlaps at the spot, as lines.
    fn push_out(&mut self, state: &State, i: usize, spot: &Spot) {
        self.evals += 1;
        let (w, h) = (self.shapes[spot.shape].w, self.shapes[spot.shape].h);
        let count = self.shapes.len();
        for (j, b) in state.boxes.iter().enumerate() {
            if !((b[0] < spot.x + w) & (b[1] < spot.y + h) & (b[2] > spot.x) & (b[3] > spot.y)) || j == i {
                continue;
            }
            let (dx, dy) = (b[0] - spot.x, b[1] - spot.y);
            let (one, two) = (spot.shape, state.layout.shape[j]);
            // The shift of i that parts them.
            let found = if one <= two {
                self.nofit[one * count + two].as_ref().unwrap().exit(dx, dy).map(|(depth, to)| (depth, dx - to.0, dy - to.1))
            } else {
                self.nofit[two * count + one].as_ref().unwrap().exit(-dx, -dy).map(|(depth, to)| (depth, to.0 + dx, to.1 + dy))
            };
            if let Some((depth, mx, my)) = found {
                if depth > self.tol {
                    let (nx, ny) = (mx / depth, my / depth);
                    let pair = i * self.n + j;
                    if self.pushes.len() == PUSHES {
                        self.pushes.remove(0);
                    }
                    self.pushes.push(Push { nx, ny, c: nx * spot.x + ny * spot.y + depth, price: self.scale[pair] * state.weight[pair] });
                }
            }
        }
    }

    /// Descend by solving for the best place: collect the lines that part i
    /// from what it overlaps, go to where the lines say the cost is least,
    /// add the lines found there, and so on while it gets better.
    fn press(&mut self, state: &State, i: usize, start: Spot, len: f64, rounds: usize) -> Spot {
        let (max_x, max_y) = (self.width - self.shapes[start.shape].w, len - self.shapes[start.shape].h);
        let mut best = start;
        let mut at = start;
        self.pushes.clear();
        for _ in 0..rounds {
            if best.cost == 0.0 {
                break;
            }
            self.push_out(state, i, &at);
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
            let mut least = (best.cost * (1.0 - 1e-6), f64::NAN, f64::NAN);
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
            let cost = self.cost(state, i, start.shape, least.1, least.2, f64::INFINITY);
            at = Spot { cost, x: least.1, y: least.2, shape: start.shape };
            if cost < best.cost {
                best = at;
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
            let found = if cfg.press > 0 { self.press(state, i, spot, len, cfg.press) } else { self.descend(state, i, spot, len, 0.25 * least_side, 0.02 * least_side, rng) };
            offer(&mut best, found);
        }
        let last = if cfg.press > 0 { best[0] } else { self.descend(state, i, best[0], len, 0.01 * least_side, 0.001 * least_side, rng) };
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

struct Run<'a, F: FnMut(&SeparateReport) -> f64> {
    search: Search,
    state: State,
    rng: Rng,
    cfg: &'a SeparateConfig,
    report: SeparateReport,
    /// Share of the budget spent so far.
    spent: F,
    until: f64,
}

impl<F: FnMut(&SeparateReport) -> f64> Run<'_, F> {
    fn over(&mut self) -> bool {
        self.report.evals = self.search.evals;
        (self.spent)(&self.report) >= self.until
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
                if self.cfg.together && every > 0 && total > 0.0 && (total < least || self.report.sweeps % every as u64 == 0) {
                    let kept = (self.state.layout.clone(), self.state.loss.clone());
                    let clock = std::time::Instant::now();
                    let found = self.together(mark);
                    self.report.program_secs += clock.elapsed().as_secs_f64();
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
                self.state.boxes[i] = self.search.box_of(&self.state.layout, i);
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
            let Some(z) = least_last(&rows, z) else { break };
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
        let clock = std::time::Instant::now();
        let before = self.state.layout.clone();
        let len = self.together(best);
        self.report.program_secs += clock.elapsed().as_secs_f64();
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

/// Shorten a finished strip nest. `spent` is told how far the run is and says
/// what share of the budget is gone (evals over a number for a repeatable run,
/// or seconds over a limit). Returns the nest handed in if nothing shorter is found.
pub fn separate_strip<F: FnMut(&SeparateReport) -> f64>(ctx: &NestContext, result: &NestResult, cfg: &SeparateConfig, spent: F) -> (NestResult, SeparateReport) {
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

    let search = Search { pushes: Vec::new(), n, shapes, choices, nofit, scale, width, root: cfg.root, tol, evals: 0 };
    let state = State { layout, boxes: vec![[0.0; 4]; n], loss: vec![0.0; n * n], weight: vec![1.0; n * n] };
    let mut run = Run { search, state, rng: Rng::new(cfg.seed), cfg, report: SeparateReport::default(), spent, until: cfg.explore };

    let mut best_len = run.used();
    let mut best = run.state.layout.clone();
    let mut len = best_len;
    let mut failed: Vec<(f64, Layout)> = Vec::new();
    // Explore.
    let next = |from: f64, share: f64| (from * (1.0 - share)).max(floor_len);
    let shorter = next(len, cfg.shrink);
    if shorter < len {
        let line = run.rng.unit() * len;
        run.cut(shorter, line, len - shorter);
        len = shorter;
        while !run.over() {
            let least = run.separate(len, best_len, cfg.max_stall, cfg.strikes);
            if let Some(shorter) = run.settle(least, best_len) {
                best_len = shorter;
                best.clone_from(&run.state.layout);
                failed.clear();
                run.report.evals = run.search.evals;
                run.report.history.push((run.report.evals, best_len + 2.0 * margin));
                if cfg.trace {
                    eprintln!("explore {:.4} {:.3}% at {} evals", best_len, 100.0 * area / (width * best_len), run.search.evals);
                }
                let shorter = next(best_len, cfg.shrink);
                if shorter >= best_len {
                    break;
                }
                run.state.weight.fill(1.0);
                let line = 0.5 * best_len;
                run.cut(shorter, line, best_len - shorter);
                len = shorter;
            } else {
                let at = failed.partition_point(|f| f.0 <= least);
                failed.insert(at, (least, run.state.layout.clone()));
                // The better ones more often: |normal(0, 0.25)| of the way down the list.
                let normal: f64 = (0..12).map(|_| run.rng.unit()).sum::<f64>() - 6.0;
                let pick = ((0.25 * normal).abs().min(0.999) * failed.len() as f64) as usize;
                let from = failed[pick].1.clone();
                run.load(&from);
                run.disrupt(&large, len);
            }
        }
    }
    // Compress.
    run.until = 1.0;
    while !run.over() && best_len > floor_len {
        let share = ((run.spent)(&run.report) - cfg.explore) / (1.0 - cfg.explore);
        let step = cfg.compress_from + (cfg.compress_to - cfg.compress_from) * share.clamp(0.0, 1.0);
        let shorter = next(best_len, step);
        run.load(&best);
        let line = run.rng.unit() * best_len;
        run.cut(shorter, line, best_len - shorter);
        let least = run.separate(shorter, best_len, cfg.compress_stall, cfg.compress_strikes);
        if let Some(shorter) = run.settle(least, best_len) {
            best_len = shorter;
            best.clone_from(&run.state.layout);
            run.report.history.push((run.search.evals, best_len + 2.0 * margin));
        }
    }
    run.report.evals = run.search.evals;

    let placements: Vec<Placement> = (0..n)
        .map(|i| {
            let shape = &run.search.shapes[best.shape[i]];
            Placement { part_id: ids[i], sheet: 0, theta: shape.theta, mirror: shape.mirror, tx: margin + best.x[i] - shape.off_x, ty: margin + best.y[i] - shape.off_y }
        })
        .collect();
    let compact = compact_sharing(ctx.outlines.clone(), &ctx.parts, &placements, margin, 0.0);
    let slid = result_of(ctx, result, compact.placements, &compact.extents);
    let extent = |best: &Layout| (0..n).map(|i| best.x[i] + run.search.shapes[best.shape[i]].w).fold(0.0, f64::max);
    let plain = result_of(ctx, result, placements, &[(margin + extent(&best), margin + best_len)]);
    let better = |a: &NestResult, b: &NestResult| if a.sheets[0].used_h < b.sheets[0].used_h { a.clone() } else { b.clone() };
    let done = if crate::check::layout_faults(ctx, &slid, 1000.0).is_empty() { better(&slid, &plain) } else { plain };
    (better(&done, result), run.report)
}
