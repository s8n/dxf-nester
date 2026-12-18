//! Exact-geometry compaction.
//!
//! The grid search places parts on a pixel grid, so neighbours end up with up
//! to a pixel of slack on top of the requested spacing. Here parts slide on
//! their real outlines: down, then left, by the exact distance at which they
//! come within the spacing of another part (or reach the sheet margin), until
//! nothing moves. With spacing 0 parallel edges of neighbours end up truly
//! coincident; with a spacing, neighbours end up exactly that far apart. Parts
//! only ever move toward the bottom-left and never closer than the spacing, so
//! a valid nest stays valid.

use crate::nest::{NestPart, Placement, Pt};
use std::collections::HashMap;
use std::rc::Rc;

/// The length of (a, b), computed the way V8's Math.hypot does (scaled, with
/// Kahan summation) instead of by the platform's hypot, whose last digit
/// varies: lengths come out the same everywhere, and as they did when this
/// engine was written in TypeScript.
pub fn js_hypot(a: f64, b: f64) -> f64 {
    if a.is_nan() || b.is_nan() {
        return if a.is_infinite() || b.is_infinite() { f64::INFINITY } else { f64::NAN };
    }
    let (a, b) = (a.abs(), b.abs());
    let max = if b > a { b } else { a };
    if max == f64::INFINITY {
        return f64::INFINITY;
    }
    if max == 0.0 {
        return 0.0;
    }
    let mut sum = 0.0f64;
    let mut compensation = 0.0f64;
    for v in [a, b] {
        let n = v / max;
        let summand = n * n - compensation;
        let preliminary = sum + summand;
        compensation = (preliminary - sum) - summand;
        sum = preliminary;
    }
    sum.sqrt() * max
}

/// Math.min / Math.max for two finite-or-infinite numbers.
#[inline]
fn fmin(a: f64, b: f64) -> f64 {
    if b < a {
        b
    } else {
        a
    }
}
#[inline]
fn fmax(a: f64, b: f64) -> f64 {
    if b > a {
        b
    } else {
        a
    }
}

/// Signed area (positive = counter-clockwise): polygonArea() in geom.ts.
fn polygon_area(pts: &[Pt]) -> f64 {
    let mut s = 0.0;
    let n = pts.len();
    if n == 0 {
        return 0.0;
    }
    let mut j = n - 1;
    for i in 0..n {
        s += pts[j].x * pts[i].y - pts[i].x * pts[j].y;
        j = i;
    }
    s / 2.0
}

/// Even-odd ray-cast test: pointInPolygon() in geom.ts.
fn point_in_polygon(p: Pt, poly: &[Pt]) -> bool {
    let mut inside = false;
    let n = poly.len();
    if n == 0 {
        return false;
    }
    let mut j = n - 1;
    for i in 0..n {
        let a = poly[i];
        let b = poly[j];
        if ((a.y > p.y) != (b.y > p.y)) && p.x < ((b.x - a.x) * (p.y - a.y)) / (b.y - a.y) + a.x {
            inside = !inside;
        }
        j = i;
    }
    inside
}

/// One part orientation's segments prepared for sliding along one axis. `u`
/// is the coordinate across the motion, `v` the one along it (parts move
/// toward -v): sliding down uses (u, v) = (x, y), sliding left (y, x).
struct DirGeom {
    u_min: f64,
    u_max: f64,
    v_min: f64,
    v_max: f64,
    /// Segments with u-extent, stored with u0 < u1.
    n: usize,
    su0: Vec<f64>,
    sv0: Vec<f64>,
    su1: Vec<f64>,
    sv1: Vec<f64>,
    /// Which side the material is on: +1 = the +v side, -1 = the -v side, 0 = unknown.
    sm: Vec<i8>,
    bins: usize,
    bin_inv: f64,
    bin_start: Vec<usize>,
    bin_items: Vec<usize>,
    /// Segments parallel to the motion: u, and their v range.
    dn: usize,
    du: Vec<f64>,
    dv_lo: Vec<f64>,
    dv_hi: Vec<f64>,
    /// Vertices where the outline passes from one u-side to the other, sorted by u.
    tn: usize,
    tu: Vec<f64>,
    tv: Vec<f64>,
    tm: Vec<i8>,
}

struct Poly {
    pts: Vec<Pt>,
    closed: bool,
    /// +1 when material is to the left of the direction the points run in,
    /// -1 to the right, 0 for open profiles.
    inside: i8,
}

struct Shape {
    polys: Vec<Poly>,
    min_x: f64,
    min_y: f64,
    max_x: f64,
    max_y: f64,
    down: Option<Rc<DirGeom>>,
    left: Option<Rc<DirGeom>>,
    down_gap: Option<Rc<GapGeom>>,
    left_gap: Option<Rc<GapGeom>>,
}

/// A placed part inside an ExactLayout.
struct Item {
    shape: usize,
    tx: f64,
    ty: f64,
    sheet: usize,
    cx0: i64,
    cy0: i64,
    cx1: i64,
    cy1: i64,
    seen: u64,
    /// Needs (re)settling: it or something next to it has moved.
    dirty: bool,
    /// How often it has been settled so far.
    visits: u32,
}

/// Grid cells per axis an ItemGrid can address.
const CELL_SPAN: i64 = 1 << 20;

/// Uniform grid over one sheet's parts (by bounding box) for neighbour lookups.
struct ItemGrid {
    cell: f64,
    cells: HashMap<i64, Vec<usize>>,
    max_cx: i64,
    max_cy: i64,
    stamp: u64,
}

impl ItemGrid {
    fn new(cell: f64) -> ItemGrid {
        ItemGrid { cell, cells: HashMap::new(), max_cx: 0, max_cy: 0, stamp: 0 }
    }

    fn at(&self, v: f64) -> i64 {
        let c = (v / self.cell).floor();
        // Math.max(0, Math.min(CELL_SPAN - 1, c))
        let c = fmax(0.0, fmin((CELL_SPAN - 1) as f64, c));
        c as i64
    }

    fn insert(&mut self, id: usize, it: &mut Item, shape: &Shape) {
        it.cx0 = self.at(it.tx + shape.min_x);
        it.cx1 = self.at(it.tx + shape.max_x);
        it.cy0 = self.at(it.ty + shape.min_y);
        it.cy1 = self.at(it.ty + shape.max_y);
        if it.cx1 > self.max_cx {
            self.max_cx = it.cx1;
        }
        if it.cy1 > self.max_cy {
            self.max_cy = it.cy1;
        }
        for y in it.cy0..=it.cy1 {
            for x in it.cx0..=it.cx1 {
                self.cells.entry(y * CELL_SPAN + x).or_default().push(id);
            }
        }
    }

    fn remove(&mut self, id: usize, it: &Item) {
        for y in it.cy0..=it.cy1 {
            for x in it.cx0..=it.cx1 {
                let c = self.cells.get_mut(&(y * CELL_SPAN + x)).expect("grid cell");
                let at = c.iter().position(|&v| v == id).expect("item in cell");
                let last = c.len() - 1;
                c[at] = c[last];
                c.pop();
            }
        }
    }

    /// Every part whose bounding box may reach into the given box, cell by
    /// cell in a fixed order (results depend on it).
    fn query(&mut self, items: &mut [Item], x0: f64, y0: f64, x1: f64, y1: f64) -> Vec<usize> {
        let mut out = Vec::new();
        self.stamp += 1;
        let stamp = self.stamp;
        let cx1 = self.at(x1).min(self.max_cx);
        let cy1 = self.at(y1).min(self.max_cy);
        for y in self.at(y0)..=cy1 {
            for x in self.at(x0)..=cx1 {
                if let Some(c) = self.cells.get(&(y * CELL_SPAN + x)) {
                    for &id in c {
                        if items[id].seen != stamp {
                            items[id].seen = stamp;
                            out.push(id);
                        }
                    }
                }
            }
        }
        out
    }
}

fn bin_of(u: f64, u_min: f64, bin_inv: f64, bins: usize) -> usize {
    fmax(0.0, fmin((bins - 1) as f64, ((u - u_min) * bin_inv).floor())) as usize
}

fn build_dir_geom(shape: &Shape, swap: bool, eps: f64) -> DirGeom {
    let (mut su0, mut sv0, mut su1, mut sv1) = (Vec::new(), Vec::new(), Vec::new(), Vec::new());
    let (mut du, mut dv_lo, mut dv_hi) = (Vec::new(), Vec::new(), Vec::new());
    let mut sm: Vec<i8> = Vec::new();
    let mut through: Vec<(f64, f64, i8)> = Vec::new();
    let u_of = |p: Pt| if swap { p.y } else { p.x };
    let v_of = |p: Pt| if swap { p.x } else { p.y };
    for poly in &shape.polys {
        let pts = &poly.pts;
        let n = pts.len();
        if n == 0 {
            continue;
        }
        let segs = if poly.closed { n } else { n - 1 };
        // Material is left of travel for inside = +1; in this frame "left" of a
        // segment running toward +u is +v when sliding down, -v when sliding left.
        let facing: i8 = if swap { -poly.inside } else { poly.inside };
        for i in 0..segs {
            let a = pts[i];
            let b = pts[(i + 1) % n];
            let ua = u_of(a);
            let ub = u_of(b);
            if (ua - ub).abs() <= eps {
                du.push((ua + ub) / 2.0);
                dv_lo.push(fmin(v_of(a), v_of(b)));
                dv_hi.push(fmax(v_of(a), v_of(b)));
            } else if ua < ub {
                su0.push(ua);
                sv0.push(v_of(a));
                su1.push(ub);
                sv1.push(v_of(b));
                sm.push(facing);
            } else {
                su0.push(ub);
                sv0.push(v_of(b));
                su1.push(ua);
                sv1.push(v_of(a));
                sm.push(-facing);
            }
        }
        let (from, to) = if poly.closed { (0, n) } else { (1, n - 1) };
        for i in from..to {
            let u = u_of(pts[i]);
            let p = u_of(pts[(i + n - 1) % n]);
            let q = u_of(pts[(i + 1) % n]);
            if p < u - eps && q > u + eps {
                through.push((u, v_of(pts[i]), facing));
            } else if p > u + eps && q < u - eps {
                through.push((u, v_of(pts[i]), -facing));
            }
        }
    }
    through.sort_by(|a, b| a.0.partial_cmp(&b.0).unwrap_or(std::cmp::Ordering::Equal));

    let u_min = if swap { shape.min_y } else { shape.min_x };
    let u_max = if swap { shape.max_y } else { shape.max_x };
    let n = su0.len();
    let span = u_max - u_min;
    let bins = if span > eps { n.min(256).max(1) } else { 1 };
    let bin_inv = if span > eps { bins as f64 / span } else { 0.0 };
    let mut bin_start = vec![0usize; bins + 1];
    for i in 0..n {
        for k in bin_of(su0[i], u_min, bin_inv, bins)..=bin_of(su1[i], u_min, bin_inv, bins) {
            bin_start[k + 1] += 1;
        }
    }
    for k in 0..bins {
        bin_start[k + 1] += bin_start[k];
    }
    let mut bin_items = vec![0usize; bin_start[bins]];
    let mut fill: Vec<usize> = bin_start[..bins].to_vec();
    for i in 0..n {
        for k in bin_of(su0[i], u_min, bin_inv, bins)..=bin_of(su1[i], u_min, bin_inv, bins) {
            bin_items[fill[k]] = i;
            fill[k] += 1;
        }
    }
    DirGeom {
        u_min,
        u_max,
        v_min: if swap { shape.min_x } else { shape.min_y },
        v_max: if swap { shape.max_x } else { shape.max_y },
        n,
        su0,
        sv0,
        su1,
        sv1,
        sm,
        bins,
        bin_inv,
        bin_start,
        bin_items,
        dn: du.len(),
        du,
        dv_lo,
        dv_hi,
        tn: through.len(),
        tu: through.iter().map(|t| t.0).collect(),
        tv: through.iter().map(|t| t.1).collect(),
        tm: through.iter().map(|t| t.2).collect(),
    }
}

/// v of segment i of g at local u (u within the segment's range).
#[inline]
fn v_at(g: &DirGeom, i: usize, u: f64) -> f64 {
    let t = (u - g.su0[i]) / (g.su1[i] - g.su0[i]);
    g.sv0[i] + (g.sv1[i] - g.sv0[i]) * (if t < 0.0 { 0.0 } else if t > 1.0 { 1.0 } else { t })
}

/// First index in the sorted list with arr[i] >= u.
fn lower_bound(arr: &[f64], n: usize, u: f64) -> usize {
    let (mut lo, mut hi) = (0usize, n);
    while lo < hi {
        let mid = (lo + hi) >> 1;
        if arr[mid] < u {
            lo = mid + 1;
        } else {
            hi = mid;
        }
    }
    lo
}

/// How far A can move toward -v before touching B, or `limit` (the distance
/// already known to be the most A can move) if B does not stop it sooner.
/// (au, av) / (bu, bv) are the parts' translations in this direction's (u, v)
/// frame.
///
/// First contact between two outlines always involves a vertex, so comparing
/// every pair of segments over their shared u-range at its two ends is exact.
/// A pair only counts when the shared u-range has real width: outlines that
/// merely graze (a part sliding along a wall it already touches) do not block.
/// Segments parallel to the motion have no u-range of their own; they block
/// only where they meet the interior of a segment, or a vertex the other
/// outline passes straight through (so a lone line still lands on a flat edge
/// that happens to have a vertex right below it).
///
/// Solid parts can only meet face to face: a leading face of A (material
/// behind it) against a trailing face of B (material ahead of it). Pairs
/// facing any other way are skipped, above all two coincident edges where A
/// is the one backing away, e.g. a frame sliding off a panel that rests
/// against its inner wall, which would otherwise read as a contact and pin
/// both parts.
#[allow(clippy::too_many_arguments)]
fn pair_dist(ga: &DirGeom, au: f64, av: f64, gb: &DirGeom, bu: f64, bv: f64, eps: f64, limit: f64) -> f64 {
    let lo = fmax(ga.u_min + au, gb.u_min + bu);
    let hi = fmin(ga.u_max + au, gb.u_max + bu);
    if hi < lo - eps {
        return limit;
    }
    if gb.v_min + bv >= ga.v_max + av - eps {
        return limit; // B is entirely beyond A's far side
    }
    let b_top = gb.v_max + bv;
    if ga.v_min + av - b_top >= limit {
        return limit; // B is too far ahead to matter
    }

    let mut best = limit;
    // A segment of A sits g_min..g_max ahead of one of B over their shared range.
    macro_rules! consider {
        ($g_min:expr, $g_max:expr) => {{
            let (g_min, g_max): (f64, f64) = ($g_min, $g_max);
            if g_min >= -eps {
                if g_min < best {
                    best = if g_min < 0.0 { 0.0 } else { g_min };
                }
            } else if g_max > eps {
                best = 0.0; // already crossing: leave it alone
            }
        }};
    }
    let bin_lo = |g: &DirGeom, u: f64| fmax(0.0, fmin((g.bins - 1) as f64, ((u - eps - g.u_min) * g.bin_inv).floor())) as usize;
    let bin_hi = |g: &DirGeom, u: f64| fmax(0.0, fmin((g.bins - 1) as f64, ((u + eps - g.u_min) * g.bin_inv).floor())) as usize;

    // Segments of A against segments of B.
    let mut i = 0;
    while i < ga.n && best > 0.0 {
        let a0 = fmax(ga.su0[i] + au, lo);
        let a1 = fmin(ga.su1[i] + au, hi);
        if a1 - a0 <= eps || ga.sm[i] < 0 || fmin(ga.sv0[i], ga.sv1[i]) + av - b_top >= best {
            i += 1;
            continue;
        }
        let k1 = bin_hi(gb, a1 - bu);
        for k in bin_lo(gb, a0 - bu)..=k1 {
            for s in gb.bin_start[k]..gb.bin_start[k + 1] {
                let j = gb.bin_items[s];
                if gb.sm[j] > 0 {
                    continue;
                }
                let l = fmax(a0, gb.su0[j] + bu);
                let h = fmin(a1, gb.su1[j] + bu);
                if h - l <= eps {
                    continue;
                }
                let gl = v_at(ga, i, l - au) + av - (v_at(gb, j, l - bu) + bv);
                let gh = v_at(ga, i, h - au) + av - (v_at(gb, j, h - bu) + bv);
                consider!(fmin(gl, gh), fmax(gl, gh));
            }
        }
        i += 1;
    }
    // Motion-parallel segments of A against B.
    let mut i = 0;
    while i < ga.dn && best > 0.0 {
        let c = ga.du[i] + au;
        if c < lo - eps || c > hi + eps {
            i += 1;
            continue;
        }
        let a_lo = ga.dv_lo[i] + av;
        let a_hi = ga.dv_hi[i] + av;
        let cb = c - bu;
        let k1 = bin_hi(gb, cb);
        for k in bin_lo(gb, cb)..=k1 {
            for s in gb.bin_start[k]..gb.bin_start[k + 1] {
                let j = gb.bin_items[s];
                if gb.sm[j] > 0 || cb <= gb.su0[j] + eps || cb >= gb.su1[j] - eps {
                    continue;
                }
                let vb = v_at(gb, j, cb) + bv;
                consider!(a_lo - vb, a_hi - vb);
            }
        }
        let mut t = lower_bound(&gb.tu, gb.tn, cb - eps);
        while t < gb.tn && gb.tu[t] <= cb + eps {
            if gb.tm[t] <= 0 {
                let vb = gb.tv[t] + bv;
                consider!(a_lo - vb, a_hi - vb);
            }
            t += 1;
        }
        i += 1;
    }
    // Motion-parallel segments of B against A.
    let mut j = 0;
    while j < gb.dn && best > 0.0 {
        let c = gb.du[j] + bu;
        if c < lo - eps || c > hi + eps {
            j += 1;
            continue;
        }
        let b_lo = gb.dv_lo[j] + bv;
        let b_hi = gb.dv_hi[j] + bv;
        let ca = c - au;
        let k1 = bin_hi(ga, ca);
        for k in bin_lo(ga, ca)..=k1 {
            for s in ga.bin_start[k]..ga.bin_start[k + 1] {
                let i = ga.bin_items[s];
                if ga.sm[i] < 0 || ca <= ga.su0[i] + eps || ca >= ga.su1[i] - eps {
                    continue;
                }
                let va = v_at(ga, i, ca) + av;
                consider!(va - b_hi, va - b_lo);
            }
        }
        let mut t = lower_bound(&ga.tu, ga.tn, ca - eps);
        while t < ga.tn && ga.tu[t] <= ca + eps {
            if ga.tm[t] >= 0 {
                let va = ga.tv[t] + av;
                consider!(va - b_hi, va - b_lo);
            }
            t += 1;
        }
        j += 1;
    }
    best
}

/// A set of segments in a (u, v) frame, stored with u0 <= u1 and binned by u.
struct SegSet {
    su0: Vec<f64>,
    sv0: Vec<f64>,
    su1: Vec<f64>,
    sv1: Vec<f64>,
    u_min: f64,
    bins: usize,
    bin_inv: f64,
    bin_start: Vec<usize>,
    bin_items: Vec<usize>,
    /// Lowest and highest v of the segments in each bin.
    bin_v_min: Vec<f64>,
    bin_v_max: Vec<f64>,
}

fn build_seg_set(segs: &[[f64; 4]], u_min: f64, u_max: f64) -> SegSet {
    let n = segs.len();
    let span = u_max - u_min;
    let bins = if span > 0.0 { n.min(256).max(1) } else { 1 };
    let bin_inv = if span > 0.0 { bins as f64 / span } else { 0.0 };
    let mut bin_start = vec![0usize; bins + 1];
    for g in segs {
        for k in bin_of(g[0], u_min, bin_inv, bins)..=bin_of(g[2], u_min, bin_inv, bins) {
            bin_start[k + 1] += 1;
        }
    }
    for k in 0..bins {
        bin_start[k + 1] += bin_start[k];
    }
    let mut bin_items = vec![0usize; bin_start[bins]];
    let mut fill: Vec<usize> = bin_start[..bins].to_vec();
    let mut bin_v_min = vec![f64::INFINITY; bins];
    let mut bin_v_max = vec![f64::NEG_INFINITY; bins];
    for (i, g) in segs.iter().enumerate() {
        for k in bin_of(g[0], u_min, bin_inv, bins)..=bin_of(g[2], u_min, bin_inv, bins) {
            bin_items[fill[k]] = i;
            fill[k] += 1;
            bin_v_min[k] = fmin(fmin(bin_v_min[k], g[1]), g[3]);
            bin_v_max[k] = fmax(fmax(bin_v_max[k], g[1]), g[3]);
        }
    }
    SegSet {
        su0: segs.iter().map(|g| g[0]).collect(),
        sv0: segs.iter().map(|g| g[1]).collect(),
        su1: segs.iter().map(|g| g[2]).collect(),
        sv1: segs.iter().map(|g| g[3]).collect(),
        u_min,
        bins,
        bin_inv,
        bin_start,
        bin_items,
        bin_v_min,
        bin_v_max,
    }
}

/// One part orientation prepared for sliding with a clearance: the outline
/// split by which way it faces.
struct GapGeom {
    u_min: f64,
    u_max: f64,
    v_min: f64,
    v_max: f64,
    lead: SegSet,
    trail: SegSet,
    /// Vertices of each side, sorted by v ascending.
    lead_u: Vec<f64>,
    lead_v: Vec<f64>,
    trail_u: Vec<f64>,
    trail_v: Vec<f64>,
}

fn build_gap_geom(shape: &Shape, swap: bool, eps: f64) -> GapGeom {
    let mut lead: Vec<[f64; 4]> = Vec::new();
    let mut trail: Vec<[f64; 4]> = Vec::new();
    let mut lead_pts: Vec<(f64, f64)> = Vec::new();
    let mut trail_pts: Vec<(f64, f64)> = Vec::new();
    let u_of = |p: Pt| if swap { p.y } else { p.x };
    let v_of = |p: Pt| if swap { p.x } else { p.y };
    for poly in &shape.polys {
        let pts = &poly.pts;
        let n = pts.len();
        if n == 0 {
            continue;
        }
        let segs = if poly.closed { n } else { n - 1 };
        let facing: i8 = if swap { -poly.inside } else { poly.inside }; // as in build_dir_geom
        // Which way each segment faces: +1 leading, -1 trailing, 0 both.
        let mut side: Vec<i8> = Vec::with_capacity(segs);
        for i in 0..segs {
            let a = pts[i];
            let b = pts[(i + 1) % n];
            let du = u_of(b) - u_of(a);
            let m: i8 = if du.abs() <= eps { 0 } else if du > 0.0 { facing } else { -facing };
            side.push(m);
            let seg = if du >= 0.0 { [u_of(a), v_of(a), u_of(b), v_of(b)] } else { [u_of(b), v_of(b), u_of(a), v_of(a)] };
            if m >= 0 {
                lead.push(seg);
            }
            if m <= 0 {
                trail.push(seg);
            }
        }
        if segs == 0 {
            // A single point: JS reads side[...] as undefined, and no comparison holds.
            continue;
        }
        for i in 0..n {
            // The segments meeting at vertex i (an open profile's ends have one).
            let before = if poly.closed || i > 0 { side[(i + segs - 1) % segs] } else { side[0] };
            let after = if poly.closed || i < segs { side[i % segs] } else { side[segs - 1] };
            if before >= 0 || after >= 0 {
                lead_pts.push((u_of(pts[i]), v_of(pts[i])));
            }
            if before <= 0 || after <= 0 {
                trail_pts.push((u_of(pts[i]), v_of(pts[i])));
            }
        }
    }
    let u_min = if swap { shape.min_y } else { shape.min_x };
    let u_max = if swap { shape.max_y } else { shape.max_x };
    lead_pts.sort_by(|a, b| a.1.partial_cmp(&b.1).unwrap_or(std::cmp::Ordering::Equal));
    trail_pts.sort_by(|a, b| a.1.partial_cmp(&b.1).unwrap_or(std::cmp::Ordering::Equal));
    GapGeom {
        u_min,
        u_max,
        v_min: if swap { shape.min_x } else { shape.min_y },
        v_max: if swap { shape.max_x } else { shape.max_y },
        lead: build_seg_set(&lead, u_min, u_max),
        trail: build_seg_set(&trail, u_min, u_max),
        lead_u: lead_pts.iter().map(|p| p.0).collect(),
        lead_v: lead_pts.iter().map(|p| p.1).collect(),
        trail_u: trail_pts.iter().map(|p| p.0).collect(),
        trail_v: trail_pts.iter().map(|p| p.1).collect(),
    }
}

/// Work limits: slides each time a part is settled, and
/// times a part is settled.
const MAX_ROUNDS: usize = 3;
const MAX_VISITS: u32 = 6;

/// Vertices per part and side tried by a pair_dist_gap() probe.
const PROBE_VERTICES: usize = 6;

/// The v-range, at coordinate u, of all points within r of the segment
/// (u0, v0)-(u1, v1), u0 <= u1: a capsule. None if the line u misses it.
fn capsule_span(u: f64, u0: f64, v0: f64, u1: f64, v1: f64, r: f64) -> Option<(f64, f64)> {
    let mut lo = f64::INFINITY;
    let mut hi = f64::NEG_INFINITY;
    let mut d = u - u0;
    if d > -r && d < r {
        let h = (r * r - d * d).sqrt();
        lo = v0 - h;
        hi = v0 + h;
    }
    d = u - u1;
    if d > -r && d < r {
        let h = (r * r - d * d).sqrt();
        if v1 - h < lo {
            lo = v1 - h;
        }
        if v1 + h > hi {
            hi = v1 + h;
        }
    }
    let du = u1 - u0;
    let dv = v1 - v0;
    let len = js_hypot(du, dv);
    if len > 0.0 {
        // Points of the swept band are e0 + s*(du, dv) + w*n with s in [0, 1],
        // w in [-r, r] and n = (-dv, du) / len. At a given u that pins s to w.
        let tu = du / len;
        let tv = dv / len;
        let mut w0 = -r;
        let mut w1 = r;
        if tv == 0.0 {
            if u < u0 || u > u1 {
                w0 = 1.0;
                w1 = -1.0;
            }
        } else if tu == 0.0 {
            // Segment parallel to the motion: the band is u0 +- r wide, v0..v1 long.
            if u - u0 > -r && u - u0 < r {
                let a = fmin(v0, v1);
                let b = fmax(v0, v1);
                if a < lo {
                    lo = a;
                }
                if b > hi {
                    hi = b;
                }
            }
            w0 = 1.0;
            w1 = -1.0;
        } else {
            let wa = (u0 - u) / tv;
            let wb = (u1 - u) / tv;
            w0 = fmax(w0, fmin(wa, wb));
            w1 = fmin(w1, fmax(wa, wb));
        }
        if w0 <= w1 {
            let base = v0 + ((u - u0) * tv) / tu;
            if base + w0 / tu < lo {
                lo = base + w0 / tu;
            }
            if base + w1 / tu > hi {
                hi = base + w1 / tu;
            }
        }
    }
    if lo > hi {
        None
    } else {
        Some((lo, hi))
    }
}

/// `count` vertices of one part against the other's capsules. `moving`: the
/// vertices are A's, descending onto B; otherwise B's, with A's capsules
/// descending onto them. Returns false once `best` has dropped to 0 for good.
#[allow(clippy::too_many_arguments)]
fn sweep(
    best: &mut f64,
    pt_u: &[f64],
    pt_v: &[f64],
    pu0: f64,
    pv0: f64,
    gs: &SegSet,
    su: f64,
    sv: f64,
    s_v_min: f64,
    s_v_max: f64,
    s_u_min: f64,
    s_u_max: f64,
    moving: bool,
    gap: f64,
    eps: f64,
    probe: bool,
) {
    let thin = gap - eps;
    let count = pt_u.len();
    let u_lo = s_u_min - gap;
    let u_hi = s_u_max + gap;
    // Nearest vertices first (A's lowest, B's highest): they find the contact
    // early, and once the rest are too far to beat it the scan stops.
    let mut tries = if probe { PROBE_VERTICES } else { usize::MAX };
    let mut n = 0;
    while n < count && *best > 0.0 && tries > 0 {
        let i = if moving { n } else { count - 1 - n };
        n += 1;
        let pv = pt_v[i] + pv0;
        if (if moving { pv - s_v_max } else { s_v_min - pv }) - gap >= *best {
            break;
        }
        let pu = pt_u[i] + pu0;
        if pu <= u_lo || pu >= u_hi {
            continue;
        }
        tries -= 1;
        // A probe only looks straight ahead of the vertex, not a gap to either side.
        let lu = pu - su;
        let side = if probe { 0.0 } else { gap };
        let k0 = fmax(0.0, fmin((gs.bins - 1) as f64, ((lu - side - gs.u_min) * gs.bin_inv).floor())) as usize;
        let k1 = fmax(0.0, fmin((gs.bins - 1) as f64, ((lu + side - gs.u_min) * gs.bin_inv).floor())) as usize;
        for k in k0..=k1 {
            // Nothing in this bin is near enough to stop the vertex sooner.
            if (if moving { pv - (gs.bin_v_max[k] + sv) } else { gs.bin_v_min[k] + sv - pv }) - gap >= *best {
                continue;
            }
            for t in gs.bin_start[k]..gs.bin_start[k + 1] {
                let j = gs.bin_items[t];
                let u0 = gs.su0[j] + su;
                let u1 = gs.su1[j] + su;
                if pu <= u0 - gap || pu >= u1 + gap {
                    continue;
                }
                let v0 = gs.sv0[j] + sv;
                let v1 = gs.sv1[j] + sv;
                // Too far ahead to beat the best so far, or already behind the vertex.
                let ahead = if moving { pv - fmax(v0, v1) } else { fmin(v0, v1) - pv };
                let behind = if moving { fmin(v0, v1) - pv } else { pv - fmax(v0, v1) };
                if ahead - gap >= *best || behind - gap >= 0.0 {
                    continue;
                }
                let Some((span_lo, span_hi)) = capsule_span(pu, u0, v0, u1, v1, thin) else { continue };
                // The vertex is inside the thin capsule for travel in (enter, leave).
                let enter = if moving { pv - span_hi } else { span_lo - pv };
                let leave = if moving { pv - span_lo } else { span_hi - pv };
                if leave <= eps {
                    continue; // already past it
                }
                if enter < -eps {
                    *best = 0.0; // closer than the gap already: leave it alone
                    return;
                }
                // The full capsule holds whatever the thin one does; should
                // rounding make the line miss it all the same, the thin span stands.
                let (lo, hi) = capsule_span(pu, u0, v0, u1, v1, gap).unwrap_or((span_lo, span_hi));
                let d = if moving { pv - hi } else { lo - pv };
                if d < *best {
                    *best = if d < 0.0 { 0.0 } else { d };
                }
            }
        }
    }
}

/// Like pair_dist(), but with a clearance: how far A can move toward -v
/// before some point of it comes within `gap` of B, or `limit`. With `probe`
/// only the few nearest vertices of each part are tried (an upper bound).
#[allow(clippy::too_many_arguments)]
fn pair_dist_gap(ga: &GapGeom, au: f64, av: f64, gb: &GapGeom, bu: f64, bv: f64, gap: f64, eps: f64, limit: f64, probe: bool) -> f64 {
    if fmin(ga.u_max + au, gb.u_max + bu) < fmax(ga.u_min + au, gb.u_min + bu) - gap {
        return limit;
    }
    if gb.v_min + bv >= ga.v_max + av + gap {
        return limit; // B is entirely beyond A's far side
    }
    if ga.v_min + av - (gb.v_max + bv) - gap >= limit {
        return limit; // B is too far ahead to matter
    }
    let mut best = limit;
    let a_u0 = ga.u_min + au;
    let a_u1 = ga.u_max + au;
    let b_u0 = gb.u_min + bu;
    let b_u1 = gb.u_max + bu;
    sweep(&mut best, &ga.lead_u, &ga.lead_v, au, av, &gb.trail, bu, bv, gb.v_min + bv, gb.v_max + bv, b_u0, b_u1, true, gap, eps, probe);
    sweep(&mut best, &gb.trail_u, &gb.trail_v, bu, bv, &ga.lead, au, av, ga.v_min + av, ga.v_max + av, a_u0, a_u1, false, gap, eps, probe);
    best
}

fn build_shape(part: &NestPart, theta: f64, mirror: bool) -> Shape {
    let c = crate::trig::cos(theta);
    let s = crate::trig::sin(theta);
    let mut shape = Shape {
        polys: Vec::new(),
        min_x: f64::INFINITY,
        min_y: f64::INFINITY,
        max_x: f64::NEG_INFINITY,
        max_y: f64::NEG_INFINITY,
        down: None,
        left: None,
        down_gap: None,
        left_gap: None,
    };
    let add = |shape: &mut Shape, src: &[Pt], closed: bool| {
        let pts: Vec<Pt> = src
            .iter()
            .map(|pt| {
                let px = if mirror { -pt.x } else { pt.x };
                let x = px * c - pt.y * s;
                let y = px * s + pt.y * c;
                if x < shape.min_x {
                    shape.min_x = x;
                }
                if y < shape.min_y {
                    shape.min_y = y;
                }
                if x > shape.max_x {
                    shape.max_x = x;
                }
                if y > shape.max_y {
                    shape.max_y = y;
                }
                Pt { x, y }
            })
            .collect();
        shape.polys.push(Poly { pts, closed, inside: 0 });
    };
    for r in &part.rings {
        add(&mut shape, r, true);
    }
    for o in &part.opens {
        add(&mut shape, o, false);
    }
    // Even-odd fill, as the nester rasterizes it: a ring inside an even number of
    // the part's other rings bounds material on its inside, otherwise it is a hole.
    let rings = part.rings.len();
    for i in 0..rings {
        let area = polygon_area(&shape.polys[i].pts);
        if area == 0.0 {
            continue;
        }
        // In how many of the part's other rings this one lies. By the majority
        // of its corners, not by one of them: two outlines of a part may touch
        // (shapes grouped by layer, drawn edge to edge), and a corner that lies
        // on the other outline can test as inside it. The outline would then
        // count as a hole, and other parts could be slid into it.
        let mut depth = 0;
        for j in 0..rings {
            if j == i {
                continue;
            }
            let pts = &shape.polys[i].pts;
            let within = pts.iter().filter(|&&p| point_in_polygon(p, &shape.polys[j].pts)).count();
            if 2 * within > pts.len() {
                depth += 1;
            }
        }
        shape.polys[i].inside = (if area > 0.0 { 1 } else { -1 }) * (if depth % 2 == 0 { 1 } else { -1 });
    }
    shape
}

/// A placed part inside an ExactLayout.
pub type ItemId = usize;

/// Placed parts as exact geometry, sheet by sheet, with the two operations the
/// nester needs: add a part, and slide a part down and left until it is
/// exactly `gap` from a neighbour (touching it, for gap 0) or reaches the
/// sheet margin.
pub struct ExactLayout {
    shapes: Vec<Shape>,
    shape_of: HashMap<(i32, u64, bool), usize>,
    grids: HashMap<usize, ItemGrid>,
    items: Vec<Item>,
    margin: f64,
    gap: f64,
    pub eps: f64,
    cell: f64,
    /// A spacing too small to tell from float noise is treated as touching.
    spaced: bool,
    pad: f64,
}

impl ExactLayout {
    /// `eps`: tolerance, far above float noise at the drawing's scale and far
    /// below anything real. `cell`: neighbour-grid cell size, about one part.
    pub fn new(margin: f64, gap: f64, eps: f64, cell: f64) -> ExactLayout {
        let spaced = gap > 100.0 * eps;
        ExactLayout {
            shapes: Vec::new(),
            shape_of: HashMap::new(),
            grids: HashMap::new(),
            items: Vec::new(),
            margin,
            gap,
            eps,
            cell,
            spaced,
            pad: if spaced { gap } else { 0.0 },
        }
    }

    /// Register a placed part (`part` is the one `pl` places); None if it has
    /// no geometry.
    pub fn add(&mut self, pl: &Placement, part: &NestPart) -> Option<ItemId> {
        // -0 and 0 are the same turn.
        let key = (pl.part_id, (if pl.theta == 0.0 { 0.0 } else { pl.theta }).to_bits(), pl.mirror);
        let si = match self.shape_of.get(&key) {
            Some(&si) => si,
            None => {
                self.shapes.push(build_shape(part, pl.theta, pl.mirror));
                self.shape_of.insert(key, self.shapes.len() - 1);
                self.shapes.len() - 1
            }
        };
        if !self.shapes[si].min_x.is_finite() {
            return None;
        }
        let mut item = Item { shape: si, tx: pl.tx, ty: pl.ty, sheet: pl.sheet, cx0: 0, cy0: 0, cx1: 0, cy1: 0, seen: 0, dirty: true, visits: 0 };
        let cell = self.cell;
        let id = self.items.len();
        self.grids.entry(pl.sheet).or_insert_with(|| ItemGrid::new(cell)).insert(id, &mut item, &self.shapes[si]);
        self.items.push(item);
        Some(id)
    }

    /// Take a part out again.
    pub fn remove(&mut self, id: ItemId) {
        let it = &self.items[id];
        self.grids.get_mut(&it.sheet).expect("sheet grid").remove(id, it);
    }

    /// Where a part is now.
    pub fn position(&self, id: ItemId) -> (f64, f64) {
        (self.items[id].tx, self.items[id].ty)
    }

    fn dir_geom(&mut self, si: usize, leftward: bool) -> Rc<DirGeom> {
        let eps = self.eps;
        let s = &mut self.shapes[si];
        let slot = if leftward { &s.left } else { &s.down };
        if let Some(g) = slot {
            return g.clone();
        }
        let g = Rc::new(build_dir_geom(s, leftward, eps));
        if leftward {
            s.left = Some(g.clone());
        } else {
            s.down = Some(g.clone());
        }
        g
    }

    fn gap_geom(&mut self, si: usize, leftward: bool) -> Rc<GapGeom> {
        let eps = self.eps;
        let s = &mut self.shapes[si];
        let slot = if leftward { &s.left_gap } else { &s.down_gap };
        if let Some(g) = slot {
            return g.clone();
        }
        let g = Rc::new(build_gap_geom(s, leftward, eps));
        if leftward {
            s.left_gap = Some(g.clone());
        } else {
            s.down_gap = Some(g.clone());
        }
        g
    }

    /// Distance `a` can slide along one axis. Only parts within reach can stop
    /// it, so look at the nearby ones first and widen the search only while
    /// nothing closer than the search reach has turned up.
    fn slide(&mut self, a: ItemId, leftward: bool) -> f64 {
        let (eps, gap, pad) = (self.eps, self.gap, self.pad);
        let (si, a_tx, a_ty, sheet) = (self.items[a].shape, self.items[a].tx, self.items[a].ty, self.items[a].sheet);
        let (s_min_x, s_min_y, s_max_x, s_max_y) = {
            let s = &self.shapes[si];
            (s.min_x, s.min_y, s.max_x, s.max_y)
        };
        let au = if leftward { a_ty } else { a_tx };
        let av = if leftward { a_tx } else { a_ty };
        let mut d = av + (if leftward { s_min_x } else { s_min_y }) - self.margin;
        let mut reach = self.grids[&sheet].cell;
        while d > eps {
            let r = fmin(reach, d);
            // Everything that could come within the spacing while moving r.
            let near = self.grids.get_mut(&sheet).expect("sheet grid").query(
                &mut self.items,
                a_tx + s_min_x - pad - (if leftward { r } else { 0.0 }),
                a_ty + s_min_y - pad - (if leftward { 0.0 } else { r }),
                a_tx + s_max_x + pad,
                a_ty + s_max_y + pad,
            );
            let other = |items: &[Item], b: usize| -> (f64, f64) {
                if leftward {
                    (items[b].ty, items[b].tx)
                } else {
                    (items[b].tx, items[b].ty)
                }
            };
            if self.spaced {
                let ga = self.gap_geom(si, leftward);
                // A cheap probe of every neighbour first: a tight bound lets the
                // full run stop almost at once.
                for &b in &near {
                    if b != a && d > eps {
                        let gb = self.gap_geom(self.items[b].shape, leftward);
                        let (bu, bv) = other(&self.items, b);
                        d = pair_dist_gap(&ga, au, av, &gb, bu, bv, gap, eps, d, true);
                    }
                }
                for &b in &near {
                    if b == a {
                        continue;
                    }
                    let gb = self.gap_geom(self.items[b].shape, leftward);
                    let (bu, bv) = other(&self.items, b);
                    d = pair_dist_gap(&ga, au, av, &gb, bu, bv, gap, eps, d, false);
                    if d <= eps {
                        break;
                    }
                }
            } else {
                let ga = self.dir_geom(si, leftward);
                for &b in &near {
                    if b == a {
                        continue;
                    }
                    let gb = self.dir_geom(self.items[b].shape, leftward);
                    let (bu, bv) = other(&self.items, b);
                    d = pair_dist(&ga, au, av, &gb, bu, bv, eps, d);
                    if d <= eps {
                        break;
                    }
                }
            }
            if d <= r {
                break;
            }
            reach *= 4.0;
        }
        d
    }

    /// Move a part. With `wake`, whatever was resting against it (and whatever
    /// it now rests against) is marked for another look.
    fn move_to(&mut self, a: ItemId, tx: f64, ty: f64, wake: bool) {
        let reach = self.pad + self.eps;
        let sheet = self.items[a].sheet;
        if wake {
            self.mark(a, reach);
        }
        {
            let grid = self.grids.get_mut(&sheet).expect("sheet grid");
            grid.remove(a, &self.items[a]);
            self.items[a].tx = tx;
            self.items[a].ty = ty;
            let si = self.items[a].shape;
            grid.insert(a, &mut self.items[a], &self.shapes[si]);
        }
        if wake {
            self.mark(a, reach);
        }
    }

    fn mark(&mut self, a: ItemId, reach: f64) {
        let it = &self.items[a];
        let s = &self.shapes[it.shape];
        let (x0, y0, x1, y1) = (it.tx + s.min_x - reach, it.ty + s.min_y - reach, it.tx + s.max_x + reach, it.ty + s.max_y + reach);
        let sheet = it.sheet;
        let near = self.grids.get_mut(&sheet).expect("sheet grid").query(&mut self.items, x0, y0, x1, y1);
        for b in near {
            if self.items[b].visits < MAX_VISITS {
                self.items[b].dirty = true;
            }
        }
    }

    /// Slide one part down and left until it rests, leaving the others alone.
    pub fn settle(&mut self, a: ItemId, wake: bool) {
        for _ in 0..MAX_ROUNDS {
            let dy = self.slide(a, false);
            if dy > self.eps {
                let (tx, ty) = (self.items[a].tx, self.items[a].ty);
                self.move_to(a, tx, ty - dy, wake);
            }
            let dx = self.slide(a, true);
            if dx > self.eps {
                let (tx, ty) = (self.items[a].tx, self.items[a].ty);
                self.move_to(a, tx - dx, ty, wake);
            }
            if dy <= self.eps && dx <= self.eps {
                break;
            }
        }
    }
}

pub struct CompactResult {
    /// Same order as the input placements, with tx/ty moved.
    pub placements: Vec<Placement>,
    /// Per sheet: the far corner (max x, max y) of the bounding box of everything on it.
    pub extents: Vec<(f64, f64)>,
}

/// Slide every placed part down and left until it is exactly `gap` from a
/// neighbour (touching it, for gap 0) or reaches the sheet margin.
/// `placements` must be a valid nest: no overlaps, nothing closer than `gap`.
pub fn compact_placements(parts: &[NestPart], placements: &[Placement], margin: f64, gap: f64) -> CompactResult {
    // Size the tolerance and the neighbour grid from what is actually placed.
    let mut by_id: HashMap<i32, &NestPart> = HashMap::new();
    for p in parts {
        by_id.insert(p.id, p);
    }
    let mut extent = 1.0f64;
    let mut size = 0.0f64;
    let mut count = 0usize;
    for pl in placements {
        let Some(part) = by_id.get(&pl.part_id) else { continue };
        let reach = js_hypot(part.width, part.height);
        extent = fmax(fmax(extent, pl.tx.abs() + reach), pl.ty.abs() + reach);
        size += (part.width + part.height) / 2.0;
        count += 1;
    }
    let cell = fmax(fmax(size / (count.max(1) as f64), extent / 256.0), 1e-9);
    let mut layout = ExactLayout::new(margin, gap, extent * 1e-9, cell);
    let items: Vec<Option<ItemId>> = placements.iter().map(|pl| by_id.get(&pl.part_id).and_then(|part| layout.add(pl, part))).collect();
    let mut sheet_count = 0usize;
    for pl in placements {
        sheet_count = sheet_count.max(pl.sheet + 1);
    }

    for si in 0..sheet_count {
        let sheet: Vec<ItemId> = items.iter().flatten().copied().filter(|&id| layout.items[id].sheet == si).collect();
        // Bottom-left parts settle first so the ones resting on them follow in
        // the same pass; later passes pick up parts that were held by one
        // settled after them. Parts nowhere near a change are left alone.
        for _ in 0..64 {
            let mut todo: Vec<ItemId> = sheet.iter().copied().filter(|&id| layout.items[id].dirty).collect();
            if todo.is_empty() {
                break;
            }
            todo.sort_by(|&a, &b| {
                let (ia, ib) = (&layout.items[a], &layout.items[b]);
                let (sa, sb) = (&layout.shapes[ia.shape], &layout.shapes[ib.shape]);
                let dy = ia.ty + sa.min_y - (ib.ty + sb.min_y);
                let d = if dy != 0.0 && !dy.is_nan() { dy } else { ia.tx + sa.min_x - (ib.tx + sb.min_x) };
                d.partial_cmp(&0.0).unwrap_or(std::cmp::Ordering::Equal)
            });
            for a in todo {
                layout.items[a].visits += 1;
                layout.settle(a, true);
                // Settled as far as it goes for now; a neighbour moving wakes it again.
                layout.items[a].dirty = false;
            }
        }
    }

    let mut extents = vec![(0.0f64, 0.0f64); sheet_count];
    for id in items.iter().flatten() {
        let it = &layout.items[*id];
        let s = &layout.shapes[it.shape];
        let e = &mut extents[it.sheet];
        e.0 = fmax(e.0, it.tx + s.max_x);
        e.1 = fmax(e.1, it.ty + s.max_y);
    }
    CompactResult {
        placements: placements
            .iter()
            .enumerate()
            .map(|(i, pl)| match items[i] {
                Some(id) => Placement { tx: layout.items[id].tx, ty: layout.items[id].ty, ..pl.clone() },
                None => pl.clone(),
            })
            .collect(),
        extents,
    }
}
