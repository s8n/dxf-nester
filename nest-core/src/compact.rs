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
use std::sync::{Arc, Mutex};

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
        let scaled = v / max;
        let summand = scaled * scaled - compensation;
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
    let mut sum = 0.0;
    let n = pts.len();
    if n == 0 {
        return 0.0;
    }
    let mut j = n - 1;
    for i in 0..n {
        sum += pts[j].x * pts[i].y - pts[i].x * pts[j].y;
        j = i;
    }
    sum / 2.0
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
    seg_count: usize,
    su0: Vec<f64>,
    sv0: Vec<f64>,
    su1: Vec<f64>,
    sv1: Vec<f64>,
    /// Which side the material is on: +1 = the +v side, -1 = the -v side, 0 = unknown.
    material_side: Vec<i8>,
    bins: usize,
    bin_inv: f64,
    bin_start: Vec<usize>,
    bin_items: Vec<usize>,
    /// Segments parallel to the motion: u, and their v range.
    parallel_count: usize,
    parallel_u: Vec<f64>,
    parallel_v_lo: Vec<f64>,
    parallel_v_hi: Vec<f64>,
    /// Vertices where the outline passes from one u-side to the other, sorted by u.
    through_count: usize,
    through_u: Vec<f64>,
    through_v: Vec<f64>,
    through_material: Vec<i8>,
}

struct Poly {
    pts: Vec<Pt>,
    closed: bool,
    /// +1 when material is to the left of the direction the points run in,
    /// -1 to the right, 0 for open profiles.
    inside: i8,
}

/// One part orientation's outlines, and which side of each the material is on.
struct Outline {
    polys: Vec<Poly>,
    min_x: f64,
    min_y: f64,
    max_x: f64,
    max_y: f64,
}

/// A part orientation: part id, turn (its bits), mirrored.
type OrientationKey = (i32, u64, bool);

/// The outlines worked out so far, for the layouts of one job to share: which
/// rings of a part are holes takes a point-in-polygon test per vertex, and the
/// answer is the same in every pass.
#[derive(Default)]
pub struct OutlineCache {
    outlines: Mutex<HashMap<OrientationKey, Arc<Outline>>>,
}

impl OutlineCache {
    fn get(&self, key: OrientationKey, part: &NestPart, theta: f64, mirror: bool) -> Arc<Outline> {
        let mut outlines = self.outlines.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        outlines.entry(key).or_insert_with(|| Arc::new(build_outline(part, theta, mirror))).clone()
    }
}

struct Shape {
    outline: Arc<Outline>,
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
        let index = (v / self.cell).floor();
        // Math.max(0, Math.min(CELL_SPAN - 1, index))
        let index = fmax(0.0, fmin((CELL_SPAN - 1) as f64, index));
        index as i64
    }

    fn insert(&mut self, id: usize, item: &mut Item, shape: &Shape) {
        item.cx0 = self.at(item.tx + shape.outline.min_x);
        item.cx1 = self.at(item.tx + shape.outline.max_x);
        item.cy0 = self.at(item.ty + shape.outline.min_y);
        item.cy1 = self.at(item.ty + shape.outline.max_y);
        if item.cx1 > self.max_cx {
            self.max_cx = item.cx1;
        }
        if item.cy1 > self.max_cy {
            self.max_cy = item.cy1;
        }
        for y in item.cy0..=item.cy1 {
            for x in item.cx0..=item.cx1 {
                self.cells.entry(y * CELL_SPAN + x).or_default().push(id);
            }
        }
    }

    fn remove(&mut self, id: usize, item: &Item) {
        for y in item.cy0..=item.cy1 {
            for x in item.cx0..=item.cx1 {
                let bucket = self.cells.get_mut(&(y * CELL_SPAN + x)).expect("grid cell");
                let index = bucket.iter().position(|&v| v == id).expect("item in cell");
                let last = bucket.len() - 1;
                bucket[index] = bucket[last];
                bucket.pop();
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
                if let Some(bucket) = self.cells.get(&(y * CELL_SPAN + x)) {
                    for &id in bucket {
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
    let (mut parallel_u, mut parallel_v_lo, mut parallel_v_hi) = (Vec::new(), Vec::new(), Vec::new());
    let mut material_side: Vec<i8> = Vec::new();
    let mut through: Vec<(f64, f64, i8)> = Vec::new();
    let u_of = |p: Pt| if swap { p.y } else { p.x };
    let v_of = |p: Pt| if swap { p.x } else { p.y };
    for poly in &shape.outline.polys {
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
                parallel_u.push((ua + ub) / 2.0);
                parallel_v_lo.push(fmin(v_of(a), v_of(b)));
                parallel_v_hi.push(fmax(v_of(a), v_of(b)));
            } else if ua < ub {
                su0.push(ua);
                sv0.push(v_of(a));
                su1.push(ub);
                sv1.push(v_of(b));
                material_side.push(facing);
            } else {
                su0.push(ub);
                sv0.push(v_of(b));
                su1.push(ua);
                sv1.push(v_of(a));
                material_side.push(-facing);
            }
        }
        let (from, to) = if poly.closed { (0, n) } else { (1, n - 1) };
        for i in from..to {
            let u = u_of(pts[i]);
            let u_prev = u_of(pts[(i + n - 1) % n]);
            let u_next = u_of(pts[(i + 1) % n]);
            if u_prev < u - eps && u_next > u + eps {
                through.push((u, v_of(pts[i]), facing));
            } else if u_prev > u + eps && u_next < u - eps {
                through.push((u, v_of(pts[i]), -facing));
            }
        }
    }
    through.sort_by(|a, b| a.0.partial_cmp(&b.0).unwrap_or(std::cmp::Ordering::Equal));

    let u_min = if swap { shape.outline.min_y } else { shape.outline.min_x };
    let u_max = if swap { shape.outline.max_y } else { shape.outline.max_x };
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
        v_min: if swap { shape.outline.min_x } else { shape.outline.min_y },
        v_max: if swap { shape.outline.max_x } else { shape.outline.max_y },
        seg_count: n,
        su0,
        sv0,
        su1,
        sv1,
        material_side,
        bins,
        bin_inv,
        bin_start,
        bin_items,
        parallel_count: parallel_u.len(),
        parallel_u,
        parallel_v_lo,
        parallel_v_hi,
        through_count: through.len(),
        through_u: through.iter().map(|t| t.0).collect(),
        through_v: through.iter().map(|t| t.1).collect(),
        through_material: through.iter().map(|t| t.2).collect(),
    }
}

/// v of segment i of geom at local u (u within the segment's range).
#[inline]
fn v_at(geom: &DirGeom, i: usize, u: f64) -> f64 {
    let t = (u - geom.su0[i]) / (geom.su1[i] - geom.su0[i]);
    geom.sv0[i] + (geom.sv1[i] - geom.sv0[i]) * (if t < 0.0 { 0.0 } else if t > 1.0 { 1.0 } else { t })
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
fn pair_dist(geom_a: &DirGeom, au: f64, av: f64, geom_b: &DirGeom, bu: f64, bv: f64, eps: f64, limit: f64) -> f64 {
    let lo = fmax(geom_a.u_min + au, geom_b.u_min + bu);
    let hi = fmin(geom_a.u_max + au, geom_b.u_max + bu);
    if hi < lo - eps {
        return limit;
    }
    if geom_b.v_min + bv >= geom_a.v_max + av - eps {
        return limit; // B is entirely beyond A's far side
    }
    let b_top = geom_b.v_max + bv;
    if geom_a.v_min + av - b_top >= limit {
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
    let bin_lo = |geom: &DirGeom, u: f64| fmax(0.0, fmin((geom.bins - 1) as f64, ((u - eps - geom.u_min) * geom.bin_inv).floor())) as usize;
    let bin_hi = |geom: &DirGeom, u: f64| fmax(0.0, fmin((geom.bins - 1) as f64, ((u + eps - geom.u_min) * geom.bin_inv).floor())) as usize;

    // Segments of A against segments of B.
    let mut i = 0;
    while i < geom_a.seg_count && best > 0.0 {
        let a0 = fmax(geom_a.su0[i] + au, lo);
        let a1 = fmin(geom_a.su1[i] + au, hi);
        if a1 - a0 <= eps || geom_a.material_side[i] < 0 || fmin(geom_a.sv0[i], geom_a.sv1[i]) + av - b_top >= best {
            i += 1;
            continue;
        }
        let last_bin = bin_hi(geom_b, a1 - bu);
        for k in bin_lo(geom_b, a0 - bu)..=last_bin {
            for slot in geom_b.bin_start[k]..geom_b.bin_start[k + 1] {
                let j = geom_b.bin_items[slot];
                if geom_b.material_side[j] > 0 {
                    continue;
                }
                let shared_lo = fmax(a0, geom_b.su0[j] + bu);
                let shared_hi = fmin(a1, geom_b.su1[j] + bu);
                if shared_hi - shared_lo <= eps {
                    continue;
                }
                let ahead_lo = v_at(geom_a, i, shared_lo - au) + av - (v_at(geom_b, j, shared_lo - bu) + bv);
                let ahead_hi = v_at(geom_a, i, shared_hi - au) + av - (v_at(geom_b, j, shared_hi - bu) + bv);
                consider!(fmin(ahead_lo, ahead_hi), fmax(ahead_lo, ahead_hi));
            }
        }
        i += 1;
    }
    // Motion-parallel segments of A against B.
    let mut i = 0;
    while i < geom_a.parallel_count && best > 0.0 {
        let seg_u = geom_a.parallel_u[i] + au;
        if seg_u < lo - eps || seg_u > hi + eps {
            i += 1;
            continue;
        }
        let a_lo = geom_a.parallel_v_lo[i] + av;
        let a_hi = geom_a.parallel_v_hi[i] + av;
        let u_in_b = seg_u - bu;
        let last_bin = bin_hi(geom_b, u_in_b);
        for k in bin_lo(geom_b, u_in_b)..=last_bin {
            for slot in geom_b.bin_start[k]..geom_b.bin_start[k + 1] {
                let j = geom_b.bin_items[slot];
                if geom_b.material_side[j] > 0 || u_in_b <= geom_b.su0[j] + eps || u_in_b >= geom_b.su1[j] - eps {
                    continue;
                }
                let vb = v_at(geom_b, j, u_in_b) + bv;
                consider!(a_lo - vb, a_hi - vb);
            }
        }
        let mut vertex = lower_bound(&geom_b.through_u, geom_b.through_count, u_in_b - eps);
        while vertex < geom_b.through_count && geom_b.through_u[vertex] <= u_in_b + eps {
            if geom_b.through_material[vertex] <= 0 {
                let vb = geom_b.through_v[vertex] + bv;
                consider!(a_lo - vb, a_hi - vb);
            }
            vertex += 1;
        }
        i += 1;
    }
    // Motion-parallel segments of B against A.
    let mut j = 0;
    while j < geom_b.parallel_count && best > 0.0 {
        let seg_u = geom_b.parallel_u[j] + bu;
        if seg_u < lo - eps || seg_u > hi + eps {
            j += 1;
            continue;
        }
        let b_lo = geom_b.parallel_v_lo[j] + bv;
        let b_hi = geom_b.parallel_v_hi[j] + bv;
        let u_in_a = seg_u - au;
        let last_bin = bin_hi(geom_a, u_in_a);
        for k in bin_lo(geom_a, u_in_a)..=last_bin {
            for slot in geom_a.bin_start[k]..geom_a.bin_start[k + 1] {
                let i = geom_a.bin_items[slot];
                if geom_a.material_side[i] < 0 || u_in_a <= geom_a.su0[i] + eps || u_in_a >= geom_a.su1[i] - eps {
                    continue;
                }
                let va = v_at(geom_a, i, u_in_a) + av;
                consider!(va - b_hi, va - b_lo);
            }
        }
        let mut vertex = lower_bound(&geom_a.through_u, geom_a.through_count, u_in_a - eps);
        while vertex < geom_a.through_count && geom_a.through_u[vertex] <= u_in_a + eps {
            if geom_a.through_material[vertex] >= 0 {
                let va = geom_a.through_v[vertex] + av;
                consider!(va - b_hi, va - b_lo);
            }
            vertex += 1;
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
    for poly in &shape.outline.polys {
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
            let seg_side: i8 = if du.abs() <= eps { 0 } else if du > 0.0 { facing } else { -facing };
            side.push(seg_side);
            let seg = if du >= 0.0 { [u_of(a), v_of(a), u_of(b), v_of(b)] } else { [u_of(b), v_of(b), u_of(a), v_of(a)] };
            if seg_side >= 0 {
                lead.push(seg);
            }
            if seg_side <= 0 {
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
    let u_min = if swap { shape.outline.min_y } else { shape.outline.min_x };
    let u_max = if swap { shape.outline.max_y } else { shape.outline.max_x };
    lead_pts.sort_by(|a, b| a.1.partial_cmp(&b.1).unwrap_or(std::cmp::Ordering::Equal));
    trail_pts.sort_by(|a, b| a.1.partial_cmp(&b.1).unwrap_or(std::cmp::Ordering::Equal));
    GapGeom {
        u_min,
        u_max,
        v_min: if swap { shape.outline.min_x } else { shape.outline.min_y },
        v_max: if swap { shape.outline.max_x } else { shape.outline.max_y },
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
    let mut offset = u - u0;
    if offset > -r && offset < r {
        let half = (r * r - offset * offset).sqrt();
        lo = v0 - half;
        hi = v0 + half;
    }
    offset = u - u1;
    if offset > -r && offset < r {
        let half = (r * r - offset * offset).sqrt();
        if v1 - half < lo {
            lo = v1 - half;
        }
        if v1 + half > hi {
            hi = v1 + half;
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
    seg_set: &SegSet,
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
        let local_u = pu - su;
        let side = if probe { 0.0 } else { gap };
        let first_bin = fmax(0.0, fmin((seg_set.bins - 1) as f64, ((local_u - side - seg_set.u_min) * seg_set.bin_inv).floor())) as usize;
        let last_bin = fmax(0.0, fmin((seg_set.bins - 1) as f64, ((local_u + side - seg_set.u_min) * seg_set.bin_inv).floor())) as usize;
        for k in first_bin..=last_bin {
            // Nothing in this bin is near enough to stop the vertex sooner.
            if (if moving { pv - (seg_set.bin_v_max[k] + sv) } else { seg_set.bin_v_min[k] + sv - pv }) - gap >= *best {
                continue;
            }
            for slot in seg_set.bin_start[k]..seg_set.bin_start[k + 1] {
                let j = seg_set.bin_items[slot];
                let u0 = seg_set.su0[j] + su;
                let u1 = seg_set.su1[j] + su;
                if pu <= u0 - gap || pu >= u1 + gap {
                    continue;
                }
                let v0 = seg_set.sv0[j] + sv;
                let v1 = seg_set.sv1[j] + sv;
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
                let distance = if moving { pv - hi } else { lo - pv };
                if distance < *best {
                    *best = if distance < 0.0 { 0.0 } else { distance };
                }
            }
        }
    }
}

/// Like pair_dist(), but with a clearance: how far A can move toward -v
/// before some point of it comes within `gap` of B, or `limit`. With `probe`
/// only the few nearest vertices of each part are tried (an upper bound).
#[allow(clippy::too_many_arguments)]
fn pair_dist_gap(geom_a: &GapGeom, au: f64, av: f64, geom_b: &GapGeom, bu: f64, bv: f64, gap: f64, eps: f64, limit: f64, probe: bool) -> f64 {
    if fmin(geom_a.u_max + au, geom_b.u_max + bu) < fmax(geom_a.u_min + au, geom_b.u_min + bu) - gap {
        return limit;
    }
    if geom_b.v_min + bv >= geom_a.v_max + av + gap {
        return limit; // B is entirely beyond A's far side
    }
    if geom_a.v_min + av - (geom_b.v_max + bv) - gap >= limit {
        return limit; // B is too far ahead to matter
    }
    let mut best = limit;
    let a_u0 = geom_a.u_min + au;
    let a_u1 = geom_a.u_max + au;
    let b_u0 = geom_b.u_min + bu;
    let b_u1 = geom_b.u_max + bu;
    sweep(&mut best, &geom_a.lead_u, &geom_a.lead_v, au, av, &geom_b.trail, bu, bv, geom_b.v_min + bv, geom_b.v_max + bv, b_u0, b_u1, true, gap, eps, probe);
    sweep(&mut best, &geom_b.trail_u, &geom_b.trail_v, bu, bv, &geom_a.lead, au, av, geom_a.v_min + av, geom_a.v_max + av, a_u0, a_u1, false, gap, eps, probe);
    best
}

fn build_outline(part: &NestPart, theta: f64, mirror: bool) -> Outline {
    let cos = crate::trig::cos(theta);
    let sin = crate::trig::sin(theta);
    let mut outline = Outline {
        polys: Vec::new(),
        min_x: f64::INFINITY,
        min_y: f64::INFINITY,
        max_x: f64::NEG_INFINITY,
        max_y: f64::NEG_INFINITY,
    };
    let add = |outline: &mut Outline, src: &[Pt], closed: bool| {
        let pts: Vec<Pt> = src
            .iter()
            .map(|pt| {
                let mirrored_x = if mirror { -pt.x } else { pt.x };
                let x = mirrored_x * cos - pt.y * sin;
                let y = mirrored_x * sin + pt.y * cos;
                if x < outline.min_x {
                    outline.min_x = x;
                }
                if y < outline.min_y {
                    outline.min_y = y;
                }
                if x > outline.max_x {
                    outline.max_x = x;
                }
                if y > outline.max_y {
                    outline.max_y = y;
                }
                Pt { x, y }
            })
            .collect();
        outline.polys.push(Poly { pts, closed, inside: 0 });
    };
    for ring in &part.rings {
        add(&mut outline, ring, true);
    }
    for open in &part.opens {
        add(&mut outline, open, false);
    }
    // Even-odd fill, as the nester rasterizes it: a ring inside an even number of
    // the part's other rings bounds material on its inside, otherwise it is a hole.
    let ring_count = part.rings.len();
    for i in 0..ring_count {
        let area = polygon_area(&outline.polys[i].pts);
        if area == 0.0 {
            continue;
        }
        // In how many of the part's other rings this one lies. By the majority
        // of its corners, not by one of them: two outlines of a part may touch
        // (shapes grouped by layer, drawn edge to edge), and a corner that lies
        // on the other outline can test as inside it. The outline would then
        // count as a hole, and other parts could be slid into it.
        let mut depth = 0;
        for j in 0..ring_count {
            if j == i {
                continue;
            }
            let pts = &outline.polys[i].pts;
            let within = pts.iter().filter(|&&p| point_in_polygon(p, &outline.polys[j].pts)).count();
            if 2 * within > pts.len() {
                depth += 1;
            }
        }
        outline.polys[i].inside = (if area > 0.0 { 1 } else { -1 }) * (if depth % 2 == 0 { 1 } else { -1 });
    }
    outline
}

/// A placed part inside an ExactLayout.
pub type ItemId = usize;

/// Placed parts as exact geometry, sheet by sheet, with the two operations the
/// nester needs: add a part, and slide a part down and left until it is
/// exactly `gap` from a neighbour (touching it, for gap 0) or reaches the
/// sheet margin.
pub struct ExactLayout {
    outlines: Arc<OutlineCache>,
    shapes: Vec<Shape>,
    shape_of: HashMap<OrientationKey, usize>,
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
        ExactLayout::sharing(Arc::default(), margin, gap, eps, cell)
    }

    /// new(), taking outlines from (and adding them to) those of other layouts
    /// of the same parts.
    pub fn sharing(outlines: Arc<OutlineCache>, margin: f64, gap: f64, eps: f64, cell: f64) -> ExactLayout {
        let spaced = gap > 100.0 * eps;
        ExactLayout {
            outlines,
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

    /// Register a placed part (`part` is the one `placement` places); None if it has
    /// no geometry.
    pub fn add(&mut self, placement: &Placement, part: &NestPart) -> Option<ItemId> {
        // -0 and 0 are the same turn.
        let key = (placement.part_id, (if placement.theta == 0.0 { 0.0 } else { placement.theta }).to_bits(), placement.mirror);
        let shape_index = match self.shape_of.get(&key) {
            Some(&shape_index) => shape_index,
            None => {
                let outline = self.outlines.get(key, part, placement.theta, placement.mirror);
                self.shapes.push(Shape { outline, down: None, left: None, down_gap: None, left_gap: None });
                self.shape_of.insert(key, self.shapes.len() - 1);
                self.shapes.len() - 1
            }
        };
        if !self.shapes[shape_index].outline.min_x.is_finite() {
            return None;
        }
        let mut item = Item { shape: shape_index, tx: placement.tx, ty: placement.ty, sheet: placement.sheet, cx0: 0, cy0: 0, cx1: 0, cy1: 0, seen: 0, dirty: true, visits: 0 };
        let cell = self.cell;
        let id = self.items.len();
        self.grids.entry(placement.sheet).or_insert_with(|| ItemGrid::new(cell)).insert(id, &mut item, &self.shapes[shape_index]);
        self.items.push(item);
        Some(id)
    }

    /// Take a part out again.
    pub fn remove(&mut self, id: ItemId) {
        let item = &self.items[id];
        self.grids.get_mut(&item.sheet).expect("sheet grid").remove(id, item);
    }

    /// Where a part is now.
    pub fn position(&self, id: ItemId) -> (f64, f64) {
        (self.items[id].tx, self.items[id].ty)
    }

    fn dir_geom(&mut self, shape_index: usize, leftward: bool) -> Rc<DirGeom> {
        let eps = self.eps;
        let shape = &mut self.shapes[shape_index];
        let slot = if leftward { &shape.left } else { &shape.down };
        if let Some(geom) = slot {
            return geom.clone();
        }
        let geom = Rc::new(build_dir_geom(shape, leftward, eps));
        if leftward {
            shape.left = Some(geom.clone());
        } else {
            shape.down = Some(geom.clone());
        }
        geom
    }

    fn gap_geom(&mut self, shape_index: usize, leftward: bool) -> Rc<GapGeom> {
        let eps = self.eps;
        let shape = &mut self.shapes[shape_index];
        let slot = if leftward { &shape.left_gap } else { &shape.down_gap };
        if let Some(geom) = slot {
            return geom.clone();
        }
        let geom = Rc::new(build_gap_geom(shape, leftward, eps));
        if leftward {
            shape.left_gap = Some(geom.clone());
        } else {
            shape.down_gap = Some(geom.clone());
        }
        geom
    }

    /// Distance `a` can slide along one axis. Only parts within reach can stop
    /// it, so look at the nearby ones first and widen the search only while
    /// nothing closer than the search reach has turned up.
    fn slide(&mut self, a: ItemId, leftward: bool) -> f64 {
        let (eps, gap, pad) = (self.eps, self.gap, self.pad);
        let (shape_index, a_tx, a_ty, sheet) = (self.items[a].shape, self.items[a].tx, self.items[a].ty, self.items[a].sheet);
        let (s_min_x, s_min_y, s_max_x, s_max_y) = {
            let shape = &self.shapes[shape_index];
            (shape.outline.min_x, shape.outline.min_y, shape.outline.max_x, shape.outline.max_y)
        };
        let au = if leftward { a_ty } else { a_tx };
        let av = if leftward { a_tx } else { a_ty };
        let mut distance = av + (if leftward { s_min_x } else { s_min_y }) - self.margin;
        let mut reach = self.grids[&sheet].cell;
        while distance > eps {
            let step = fmin(reach, distance);
            // Everything that could come within the spacing while moving step.
            let near = self.grids.get_mut(&sheet).expect("sheet grid").query(
                &mut self.items,
                a_tx + s_min_x - pad - (if leftward { step } else { 0.0 }),
                a_ty + s_min_y - pad - (if leftward { 0.0 } else { step }),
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
                let geom_a = self.gap_geom(shape_index, leftward);
                // A cheap probe of every neighbour first: a tight bound lets the
                // full run stop almost at once.
                for &b in &near {
                    if b != a && distance > eps {
                        let geom_b = self.gap_geom(self.items[b].shape, leftward);
                        let (bu, bv) = other(&self.items, b);
                        distance = pair_dist_gap(&geom_a, au, av, &geom_b, bu, bv, gap, eps, distance, true);
                    }
                }
                for &b in &near {
                    if b == a {
                        continue;
                    }
                    let geom_b = self.gap_geom(self.items[b].shape, leftward);
                    let (bu, bv) = other(&self.items, b);
                    distance = pair_dist_gap(&geom_a, au, av, &geom_b, bu, bv, gap, eps, distance, false);
                    if distance <= eps {
                        break;
                    }
                }
            } else {
                let geom_a = self.dir_geom(shape_index, leftward);
                for &b in &near {
                    if b == a {
                        continue;
                    }
                    let geom_b = self.dir_geom(self.items[b].shape, leftward);
                    let (bu, bv) = other(&self.items, b);
                    distance = pair_dist(&geom_a, au, av, &geom_b, bu, bv, eps, distance);
                    if distance <= eps {
                        break;
                    }
                }
            }
            if distance <= step {
                break;
            }
            reach *= 4.0;
        }
        distance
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
            let shape_index = self.items[a].shape;
            grid.insert(a, &mut self.items[a], &self.shapes[shape_index]);
        }
        if wake {
            self.mark(a, reach);
        }
    }

    fn mark(&mut self, a: ItemId, reach: f64) {
        let item = &self.items[a];
        let shape = &self.shapes[item.shape];
        let (x0, y0, x1, y1) = (item.tx + shape.outline.min_x - reach, item.ty + shape.outline.min_y - reach, item.tx + shape.outline.max_x + reach, item.ty + shape.outline.max_y + reach);
        let sheet = item.sheet;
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
    compact_sharing(Arc::default(), parts, placements, margin, gap)
}

/// compact_placements(), sharing outlines with other layouts of the same parts.
pub(crate) fn compact_sharing(outlines: Arc<OutlineCache>, parts: &[NestPart], placements: &[Placement], margin: f64, gap: f64) -> CompactResult {
    // Size the tolerance and the neighbour grid from what is actually placed.
    let mut by_id: HashMap<i32, &NestPart> = HashMap::new();
    for p in parts {
        by_id.insert(p.id, p);
    }
    let mut extent = 1.0f64;
    let mut size = 0.0f64;
    let mut count = 0usize;
    for placement in placements {
        let Some(part) = by_id.get(&placement.part_id) else { continue };
        let reach = js_hypot(part.width, part.height);
        extent = fmax(fmax(extent, placement.tx.abs() + reach), placement.ty.abs() + reach);
        size += (part.width + part.height) / 2.0;
        count += 1;
    }
    let cell = fmax(fmax(size / (count.max(1) as f64), extent / 256.0), 1e-9);
    let mut layout = ExactLayout::sharing(outlines, margin, gap, extent * 1e-9, cell);
    let items: Vec<Option<ItemId>> = placements.iter().map(|placement| by_id.get(&placement.part_id).and_then(|part| layout.add(placement, part))).collect();
    let mut sheet_count = 0usize;
    for placement in placements {
        sheet_count = sheet_count.max(placement.sheet + 1);
    }

    for sheet_index in 0..sheet_count {
        let sheet: Vec<ItemId> = items.iter().flatten().copied().filter(|&id| layout.items[id].sheet == sheet_index).collect();
        // Bottom-left parts settle first so the ones resting on them follow in
        // the same pass; later passes pick up parts that were held by one
        // settled after them. Parts nowhere near a change are left alone.
        for _ in 0..64 {
            let mut todo: Vec<ItemId> = sheet.iter().copied().filter(|&id| layout.items[id].dirty).collect();
            if todo.is_empty() {
                break;
            }
            todo.sort_by(|&a, &b| {
                let (item_a, item_b) = (&layout.items[a], &layout.items[b]);
                let (shape_a, shape_b) = (&layout.shapes[item_a.shape], &layout.shapes[item_b.shape]);
                let dy = item_a.ty + shape_a.outline.min_y - (item_b.ty + shape_b.outline.min_y);
                let order = if dy != 0.0 && !dy.is_nan() { dy } else { item_a.tx + shape_a.outline.min_x - (item_b.tx + shape_b.outline.min_x) };
                order.partial_cmp(&0.0).unwrap_or(std::cmp::Ordering::Equal)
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
        let item = &layout.items[*id];
        let shape = &layout.shapes[item.shape];
        let corner = &mut extents[item.sheet];
        corner.0 = fmax(corner.0, item.tx + shape.outline.max_x);
        corner.1 = fmax(corner.1, item.ty + shape.outline.max_y);
    }
    CompactResult {
        placements: placements
            .iter()
            .enumerate()
            .map(|(i, placement)| match items[i] {
                Some(id) => Placement { tx: layout.items[id].tx, ty: layout.items[id].ty, ..placement.clone() },
                None => placement.clone(),
            })
            .collect(),
        extents,
    }
}
