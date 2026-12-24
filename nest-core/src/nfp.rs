//! Exact no-fit regions, as a lookup: for two outlines A and B (each with its
//! box's lower-left corner at the origin) and an offset v of B from A, how deep
//! B sits in A: the length of the shortest shift of B that parts them, 0 if
//! they do not overlap.
//!
//! Both outlines are cut into convex pieces. A piece of A and a piece of B
//! overlap at the offsets inside their (convex) Minkowski difference, so A and
//! B overlap at the offsets strictly inside any of those. No union of polygons
//! is worked out: the region's border is what is left of every difference's
//! edges after taking away the stretches strictly inside another one. That
//! keeps exact fits, where the region has a crack of no width (a part that
//! slides in a slot of its own size) or a single free point (a jigsaw piece).
//!
//! A grid over the region then says, per cell, whether it is outside, inside,
//! or which half-planes decide, and which border stretches can be nearest.

pub type P2 = (f64, f64);

fn cross(o: P2, a: P2, b: P2) -> f64 {
    (a.0 - o.0) * (b.1 - o.1) - (a.1 - o.1) * (b.0 - o.0)
}

/// The outline counter-clockwise, without repeated points and points on a
/// straight line between their neighbours.
pub fn clean_ring(ring: &[P2], tol: f64) -> Vec<P2> {
    let mut points: Vec<P2> = ring.to_vec();
    let area: f64 = (0..points.len()).map(|i| cross((0.0, 0.0), points[i], points[(i + 1) % points.len()])).sum();
    if area < 0.0 {
        points.reverse();
    }
    let mut i = 0;
    let mut kept_in_a_row = 0;
    while points.len() > 3 && kept_in_a_row < points.len() {
        let n = points.len();
        i %= n;
        let (a, b, c) = (points[(i + n - 1) % n], points[i], points[(i + 1) % n]);
        let base = ((c.0 - a.0).powi(2) + (c.1 - a.1).powi(2)).sqrt();
        let short = ((b.0 - a.0).powi(2) + (b.1 - a.1).powi(2)).sqrt() <= tol;
        if short || cross(a, b, c).abs() <= tol * base {
            points.remove(i);
            kept_in_a_row = 0;
        } else {
            i += 1;
            kept_in_a_row += 1;
        }
    }
    points
}

/// Convex pieces (counter-clockwise) that make up a simple outline: ears cut
/// off, then pieces joined across a shared edge while the result is convex.
pub fn convex_pieces(ring: &[P2]) -> Vec<Vec<P2>> {
    let n = ring.len();
    let mut left: Vec<usize> = (0..n).collect();
    let mut pieces: Vec<Vec<usize>> = Vec::new();
    while left.len() > 3 {
        let m = left.len();
        let mut best: Option<(f64, usize)> = None;
        for k in 0..m {
            let (ia, ib, ic) = (left[(k + m - 1) % m], left[k], left[(k + 1) % m]);
            let (a, b, c) = (ring[ia], ring[ib], ring[ic]);
            let area = cross(a, b, c);
            if area <= 0.0 {
                continue;
            }
            let blocked = left.iter().any(|&q| {
                let p = ring[q];
                q != ia && q != ib && q != ic && p != a && p != b && p != c && cross(a, b, p) >= 0.0 && cross(b, c, p) >= 0.0 && cross(c, a, p) >= 0.0
            });
            if blocked {
                continue;
            }
            // The fattest ear: slivers make for poor pieces.
            let dist = |p: P2, q: P2| (p.0 - q.0).powi(2) + (p.1 - q.1).powi(2);
            let quality = area / (dist(a, b) + dist(b, c) + dist(c, a));
            if best.map_or(true, |(q, _)| quality > q) {
                best = Some((quality, k));
            }
        }
        // No ear left (numerically degenerate): cut any corner off.
        let k = best.map_or(0, |(_, k)| k);
        let m = left.len();
        if best.is_some() {
            pieces.push(vec![left[(k + m - 1) % m], left[k], left[(k + 1) % m]]);
        }
        left.remove(k);
    }
    pieces.push(left);
    // Join pieces.
    loop {
        let mut joined = None;
        'search: for i in 0..pieces.len() {
            for j in i + 1..pieces.len() {
                let (p, q) = (&pieces[i], &pieces[j]);
                for a in 0..p.len() {
                    for b in 0..q.len() {
                        if p[a] == q[(b + 1) % q.len()] && p[(a + 1) % p.len()] == q[b] {
                            let mut both: Vec<usize> = (0..p.len()).map(|k| p[(a + 1 + k) % p.len()]).collect();
                            both.extend((2..q.len()).map(|k| q[(b + k) % q.len()]));
                            let m = both.len();
                            if (0..m).all(|k| cross(ring[both[k]], ring[both[(k + 1) % m]], ring[both[(k + 2) % m]]) >= 0.0) {
                                joined = Some((i, j, both));
                                break 'search;
                            }
                        }
                    }
                }
            }
        }
        let Some((i, j, both)) = joined else { break };
        pieces[i] = both;
        pieces.remove(j);
    }
    pieces.iter().map(|piece| piece.iter().map(|&k| ring[k]).collect()).collect()
}

/// a + (-b) for convex counter-clockwise a and b.
fn minkowski_difference(a: &[P2], b: &[P2]) -> Vec<P2> {
    let flipped: Vec<P2> = b.iter().map(|p| (-p.0, -p.1)).collect();
    let lowest = |ring: &[P2]| (0..ring.len()).min_by(|&i, &j| ring[i].1.total_cmp(&ring[j].1).then(ring[i].0.total_cmp(&ring[j].0))).unwrap();
    let (la, lb) = (lowest(a), lowest(&flipped));
    let (n, m) = (a.len(), flipped.len());
    let mut out = Vec::with_capacity(n + m);
    let (mut i, mut j) = (0, 0);
    while i < n || j < m {
        let (p, q) = (a[(la + i) % n], flipped[(lb + j) % m]);
        out.push((p.0 + q.0, p.1 + q.1));
        let (p1, q1) = (a[(la + i + 1) % n], flipped[(lb + j + 1) % m]);
        let turn = (p1.0 - p.0) * (q1.1 - q.1) - (p1.1 - p.1) * (q1.0 - q.0);
        if j >= m || (i < n && turn > 0.0) {
            i += 1;
        } else if i >= n || turn < 0.0 {
            j += 1;
        } else {
            i += 1;
            j += 1;
        }
    }
    out
}

/// The area convex a and b (shifted) share: b cut by each side of a.
fn shared_area(a: &[P2], b: &[P2], dx: f64, dy: f64, scratch: &mut (Vec<P2>, Vec<P2>)) -> f64 {
    let (now, next) = scratch;
    now.clear();
    now.extend(b.iter().map(|p| (p.0 + dx, p.1 + dy)));
    for k in 0..a.len() {
        let (p, q) = (a[k], a[(k + 1) % a.len()]);
        next.clear();
        for m in 0..now.len() {
            let (u, v) = (now[m], now[(m + 1) % now.len()]);
            let (su, sv) = (cross(p, q, u), cross(p, q, v));
            if su >= 0.0 {
                next.push(u);
            }
            if (su > 0.0 && sv < 0.0) || (su < 0.0 && sv > 0.0) {
                let t = su / (su - sv);
                next.push((u.0 + t * (v.0 - u.0), u.1 + t * (v.1 - u.1)));
            }
        }
        std::mem::swap(now, next);
        if now.len() < 3 {
            return 0.0;
        }
    }
    let first = now[0];
    (1..now.len() - 1).map(|m| cross(first, now[m], now[m + 1])).sum::<f64>() / 2.0
}

/// A half-plane n.v < c.
#[derive(Clone, Copy)]
struct Plane {
    nx: f64,
    ny: f64,
    c: f64,
}

#[derive(Clone, Copy, Debug)]
pub struct Stretch {
    pub ax: f64,
    pub ay: f64,
    pub dx: f64,
    pub dy: f64,
    /// 1 / length squared; 0 for a single point.
    inv: f64,
}

#[derive(Clone, Copy, Default)]
struct Cell {
    kind: u8,
    stretches: u16,
    pieces: u16,
    stretch_start: u32,
    piece_start: u32,
}

const OUTSIDE: u8 = 0;
const INSIDE: u8 = 1;
const MIXED: u8 = 2;

pub struct NoFit {
    x0: f64,
    y0: f64,
    x1: f64,
    y1: f64,
    inv_w: f64,
    inv_h: f64,
    across: usize,
    down: usize,
    cells: Vec<Cell>,
    /// Border stretches that can be nearest, cell after cell, as places in
    /// `border`: small, so that the lookups of a job stay in the cache.
    near: Vec<u16>,
    /// Per undecided piece of a cell where its planes are in `planes`.
    piece_planes: Vec<(u32, u32)>,
    /// Places in `all_planes`.
    planes: Vec<u16>,
    all_planes: Vec<Plane>,
    /// Area the parts share, at the cells' corners ((across + 1) x (down + 1)).
    shared: Vec<f32>,
    /// The convex differences' half-planes and boxes, for holding two parts
    /// apart by straight lines (hold_apart()).
    pieces: Vec<(Vec<Plane>, (f64, f64, f64, f64))>,
    /// All border stretches.
    pub border: Vec<Stretch>,
}

impl NoFit {
    /// `pieces_*`: convex_pieces of the outlines; `tol`: a length that counts as nothing;
    /// `areas`: also work out the areas shared (shared()).
    pub fn new(pieces_a: &[Vec<P2>], pieces_b: &[Vec<P2>], grid: usize, tol: f64, areas: bool) -> NoFit {
        let mut polys: Vec<Vec<P2>> = Vec::new();
        for a in pieces_a {
            for b in pieces_b {
                polys.push(minkowski_difference(a, b));
            }
        }
        let planes_of = |poly: &Vec<P2>| -> Vec<Plane> {
            (0..poly.len())
                .filter_map(|k| {
                    let (p, q) = (poly[k], poly[(k + 1) % poly.len()]);
                    let len = ((q.0 - p.0).powi(2) + (q.1 - p.1).powi(2)).sqrt();
                    (len > tol).then(|| {
                        let (nx, ny) = ((q.1 - p.1) / len, -(q.0 - p.0) / len);
                        Plane { nx, ny, c: (nx * p.0 + ny * p.1).max(nx * q.0 + ny * q.1) }
                    })
                })
                .collect()
        };
        let poly_planes: Vec<Vec<Plane>> = polys.iter().map(planes_of).collect();
        let boxes: Vec<(f64, f64, f64, f64)> = polys
            .iter()
            .map(|poly| poly.iter().fold((f64::INFINITY, f64::INFINITY, f64::NEG_INFINITY, f64::NEG_INFINITY), |b, p| (b.0.min(p.0), b.1.min(p.1), b.2.max(p.0), b.3.max(p.1))))
            .collect();
        let (x0, y0, x1, y1) = boxes.iter().fold((f64::INFINITY, f64::INFINITY, f64::NEG_INFINITY, f64::NEG_INFINITY), |b, p| (b.0.min(p.0), b.1.min(p.1), b.2.max(p.2), b.3.max(p.3)));

        let mut border: Vec<Stretch> = Vec::new();
        let mut covered: Vec<(f64, f64)> = Vec::new();
        for (index, poly) in polys.iter().enumerate() {
            for k in 0..poly.len() {
                let (p, q) = (poly[k], poly[(k + 1) % poly.len()]);
                let (dx, dy) = (q.0 - p.0, q.1 - p.1);
                let len = (dx * dx + dy * dy).sqrt();
                if len <= tol {
                    continue;
                }
                covered.clear();
                for (other, planes) in poly_planes.iter().enumerate() {
                    let b = boxes[other];
                    if other == index || p.0.max(q.0) <= b.0 || p.0.min(q.0) >= b.2 || p.1.max(q.1) <= b.1 || p.1.min(q.1) >= b.3 {
                        continue;
                    }
                    // The stretch of the edge strictly inside the other one.
                    // (from a little before it to a little after, so that an end
                    // that is itself inside counts as covered).
                    let (mut from, mut to) = (-1e-3f64, 1.0 + 1e-3f64);
                    for plane in planes {
                        let at = plane.nx * p.0 + plane.ny * p.1 - plane.c + tol;
                        let slope = plane.nx * dx + plane.ny * dy;
                        if slope.abs() <= 1e-3 * tol {
                            if at >= 0.0 {
                                to = -1.0;
                            }
                        } else if slope > 0.0 {
                            to = to.min(-at / slope);
                        } else {
                            from = from.max(-at / slope);
                        }
                        if from >= to {
                            break;
                        }
                    }
                    if from < to {
                        covered.push((from, to));
                    }
                }
                covered.sort_by(|a, b| a.0.total_cmp(&b.0));
                let mut done = 0.0;
                let mut add = |from: f64, to: f64| {
                    let (from, to) = (from.max(0.0), to.min(1.0));
                    let point = (to - from) * len <= 8.0 * tol;
                    let (from, to) = if point { ((from + to) / 2.0, (from + to) / 2.0) } else { (from, to) };
                    let stretch = Stretch { ax: p.0 + from * dx, ay: p.1 + from * dy, dx: (to - from) * dx, dy: (to - from) * dy, inv: if point { 0.0 } else { 1.0 / ((to - from) * len).powi(2) } };
                    border.push(stretch);
                };
                for &(from, to) in &covered {
                    if from >= done {
                        add(done, from);
                    }
                    done = f64::max(done, to);
                }
                if done <= 1.0 {
                    add(done, 1.0);
                }
            }
        }
        // Points that lie on a stretch, and stretches found twice, say nothing new.
        let ends = |s: &Stretch| ((s.ax, s.ay), (s.ax + s.dx, s.ay + s.dy));
        let mut kept: Vec<Stretch> = Vec::new();
        border.sort_by(|a, b| (b.inv > 0.0).cmp(&(a.inv > 0.0)));
        for stretch in border {
            let (p, q) = ends(&stretch);
            if !kept.iter().any(|other| dist_sq(other, p.0, p.1).0 <= 100.0 * tol * tol && dist_sq(other, q.0, q.1).0 <= 100.0 * tol * tol) {
                kept.push(stretch);
            }
        }
        let border = kept;
        assert!(border.len() <= 1 << 16 && poly_planes.iter().map(|p| p.len()).sum::<usize>() <= 1 << 16, "outlines with too many corners");

        let (w, h) = (x1 - x0, y1 - y0);
        let (across, down) = (grid, grid);
        let (cell_w, cell_h) = (w / across as f64, h / down as f64);
        let radius = (cell_w * cell_w + cell_h * cell_h).sqrt() / 2.0;
        let mut nofit = NoFit {
            x0,
            y0,
            x1,
            y1,
            inv_w: 1.0 / cell_w,
            inv_h: 1.0 / cell_h,
            across,
            down,
            cells: Vec::with_capacity(across * down),
            near: Vec::new(),
            piece_planes: Vec::new(),
            planes: Vec::new(),
            all_planes: poly_planes.iter().flatten().copied().collect(),
            shared: Vec::new(),
            pieces: Vec::new(),
            border: Vec::new(),
        };
        let mut distances: Vec<f64> = Vec::new();
        for row in 0..down {
            for col in 0..across {
                let (cx, cy) = (x0 + (col as f64 + 0.5) * cell_w, y0 + (row as f64 + 0.5) * cell_h);
                let mut cell = Cell { kind: OUTSIDE, piece_start: nofit.piece_planes.len() as u32, stretch_start: nofit.near.len() as u32, ..Cell::default() };
                let mut place = 0;
                for planes in &poly_planes {
                    let first = nofit.planes.len();
                    let from = place;
                    place += planes.len();
                    let mut apart = false;
                    for (k, plane) in planes.iter().enumerate() {
                        let at = plane.nx * cx + plane.ny * cy - plane.c;
                        let reach = (plane.nx.abs() * cell_w + plane.ny.abs() * cell_h) * 0.5 + tol;
                        if at - reach >= 0.0 {
                            apart = true;
                            break;
                        }
                        if at + reach >= 0.0 {
                            nofit.planes.push((from + k) as u16);
                        }
                    }
                    if apart {
                        nofit.planes.truncate(first);
                    } else if nofit.planes.len() == first {
                        cell.kind = INSIDE;
                        break;
                    } else {
                        cell.kind = MIXED;
                        nofit.piece_planes.push((first as u32, nofit.planes.len() as u32));
                    }
                }
                if cell.kind == INSIDE {
                    nofit.piece_planes.truncate(cell.piece_start as usize);
                }
                cell.pieces = (nofit.piece_planes.len() - cell.piece_start as usize) as u16;
                if cell.kind != OUTSIDE {
                    distances.clear();
                    distances.extend(border.iter().map(|s| dist_sq(s, cx, cy).0.sqrt()));
                    let least = distances.iter().copied().fold(f64::INFINITY, f64::min);
                    for (k, &distance) in distances.iter().enumerate() {
                        if distance <= least + 2.0 * radius + tol {
                            nofit.near.push(k as u16);
                        }
                    }
                    cell.stretches = (nofit.near.len() - cell.stretch_start as usize) as u16;
                }
                nofit.cells.push(cell);
            }
        }
        let box_of = |ring: &Vec<P2>| ring.iter().fold((f64::INFINITY, f64::INFINITY, f64::NEG_INFINITY, f64::NEG_INFINITY), |b, p| (b.0.min(p.0), b.1.min(p.1), b.2.max(p.0), b.3.max(p.1)));
        let boxes_a: Vec<_> = pieces_a.iter().map(box_of).collect();
        let boxes_b: Vec<_> = pieces_b.iter().map(box_of).collect();
        let mut scratch = (Vec::new(), Vec::new());
        nofit.shared = vec![0.0; (across + 1) * (down + 1)];
        for row in if areas { 1..down } else { 0..0 } {
            for col in 1..across {
                let (dx, dy) = (x0 + col as f64 * cell_w, y0 + row as f64 * cell_h);
                let mut sum = 0.0;
                for (a, p) in pieces_a.iter().zip(&boxes_a) {
                    for (b, q) in pieces_b.iter().zip(&boxes_b) {
                        if q.0 + dx < p.2 && q.2 + dx > p.0 && q.1 + dy < p.3 && q.3 + dy > p.1 {
                            sum += shared_area(a, b, dx, dy, &mut scratch);
                        }
                    }
                }
                nofit.shared[row * (across + 1) + col] = sum as f32;
            }
        }
        nofit.border = border;
        nofit.pieces = poly_planes.into_iter().zip(boxes).collect();
        nofit
    }

    /// The cell v is in, if v is inside the region.
    #[inline(always)]
    fn hit(&self, x: f64, y: f64) -> Option<&Cell> {
        if !(x > self.x0 && x < self.x1 && y > self.y0 && y < self.y1) {
            return None;
        }
        let col = (((x - self.x0) * self.inv_w) as usize).min(self.across - 1);
        let row = (((y - self.y0) * self.inv_h) as usize).min(self.down - 1);
        let cell = &self.cells[row * self.across + col];
        match cell.kind {
            OUTSIDE => None,
            INSIDE => Some(cell),
            _ => {
                let start = cell.piece_start as usize;
                for &(from, to) in &self.piece_planes[start..start + cell.pieces as usize] {
                    if self.planes[from as usize..to as usize].iter().all(|&k| {
                        let p = &self.all_planes[k as usize];
                        p.nx * x + p.ny * y < p.c
                    }) {
                        return Some(cell);
                    }
                }
                None
            }
        }
    }

    /// How deep B at offset (x, y) sits in A.
    #[inline]
    pub fn depth(&self, x: f64, y: f64) -> f64 {
        let Some(cell) = self.hit(x, y) else { return 0.0 };
        let start = cell.stretch_start as usize;
        let mut least = f64::INFINITY;
        for &k in &self.near[start..start + cell.stretches as usize] {
            least = least.min(dist_sq(&self.border[k as usize], x, y).0);
        }
        least.sqrt()
    }

    /// Roughly the area the parts share (between the grid's corners).
    #[inline]
    pub fn shared(&self, x: f64, y: f64) -> f64 {
        let (u, v) = ((x - self.x0) * self.inv_w, (y - self.y0) * self.inv_h);
        if !(u > 0.0 && v > 0.0 && u < self.across as f64 && v < self.down as f64) {
            return 0.0;
        }
        let (col, row) = (u as usize, v as usize);
        let (fu, fv) = (u - col as f64, v - row as f64);
        let at = row * (self.across + 1) + col;
        let below = &self.shared[at..at + 2];
        let above = &self.shared[at + self.across + 1..at + self.across + 3];
        (below[0] as f64 * (1.0 - fu) + below[1] as f64 * fu) * (1.0 - fv) + (above[0] as f64 * (1.0 - fu) + above[1] as f64 * fu) * fv
    }

    /// The nearest free offset to (x, y), if B overlaps A there, and the depth.
    #[inline]
    pub fn exit(&self, x: f64, y: f64) -> Option<(f64, P2)> {
        let cell = self.hit(x, y)?;
        let start = cell.stretch_start as usize;
        let mut best = (f64::INFINITY, (0.0, 0.0));
        for &k in &self.near[start..start + cell.stretches as usize] {
            let found = dist_sq(&self.border[k as usize], x, y);
            if found.0 < best.0 {
                best = found;
            }
        }
        Some((best.0.sqrt(), best.1))
    }

    /// The border stretch nearest to (x, y) and the point on it, whether or
    /// not (x, y) is inside; `None` for the stretch's own direction is up to the caller.
    pub fn nearest(&self, x: f64, y: f64) -> (usize, f64, P2) {
        let mut best = (0, f64::INFINITY, (0.0, 0.0));
        for (index, stretch) in self.border.iter().enumerate() {
            let (sq, at) = dist_sq(stretch, x, y);
            if sq < best.1 {
                best = (index, sq, at);
            }
        }
        (best.0, best.1.sqrt(), best.2)
    }

    /// Half-planes (nx, ny, c), n.v >= c, that together keep B off A, picked
    /// so that the offset (x, y), or the nearest free one, is within them.
    /// Those further than `reach` away are left out.
    pub fn hold_apart(&self, x: f64, y: f64, reach: f64, out: &mut Vec<(f64, f64, f64)>) {
        if x < self.x0 - reach || x > self.x1 + reach || y < self.y0 - reach || y > self.y1 + reach {
            return;
        }
        let (fx, fy) = if self.inside(x, y) { self.nearest(x, y).2 } else { (x, y) };
        for (planes, b) in &self.pieces {
            if fx < b.0 - reach || fx > b.2 + reach || fy < b.1 - reach || fy > b.3 + reach {
                continue;
            }
            let mut most = (f64::NEG_INFINITY, 0);
            for (index, plane) in planes.iter().enumerate() {
                let at = plane.nx * fx + plane.ny * fy - plane.c;
                if at > most.0 {
                    most = (at, index);
                }
            }
            if most.0 < reach {
                let plane = planes[most.1];
                out.push((plane.nx, plane.ny, plane.c));
            }
        }
    }

    pub fn inside(&self, x: f64, y: f64) -> bool {
        self.hit(x, y).is_some()
    }
}

#[inline(always)]
fn dist_sq(s: &Stretch, x: f64, y: f64) -> (f64, P2) {
    let along = (((x - s.ax) * s.dx + (y - s.ay) * s.dy) * s.inv).max(0.0).min(1.0);
    let (px, py) = (s.ax + along * s.dx, s.ay + along * s.dy);
    ((x - px) * (x - px) + (y - py) * (y - py), (px, py))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn inside(ring: &[P2], x: f64, y: f64) -> bool {
        let mut odd = false;
        for i in 0..ring.len() {
            let (a, b) = (ring[i], ring[(i + 1) % ring.len()]);
            if (a.1 > y) != (b.1 > y) && x < a.0 + (y - a.1) * (b.0 - a.0) / (b.1 - a.1) {
                odd = !odd;
            }
        }
        odd
    }

    /// Whether the outlines share area, by sampling.
    fn share(a: &[P2], b: &[P2], dx: f64, dy: f64, step: f64) -> bool {
        let mut y = step * 0.37;
        while y < 12.0 {
            let mut x = step * 0.61;
            while x < 12.0 {
                if inside(a, x, y) && inside(b, x - dx, y - dy) {
                    return true;
                }
                x += step;
            }
            y += step;
        }
        false
    }

    #[test]
    fn depth_is_the_shortest_way_apart() {
        let c_shape = vec![(0.0, 0.0), (10.0, 0.0), (10.0, 3.0), (3.0, 3.0), (3.0, 6.0), (10.0, 6.0), (10.0, 9.0), (0.0, 9.0)];
        let star = vec![(0.0, 4.0), (3.0, 3.0), (4.0, 0.0), (5.0, 3.0), (8.0, 4.0), (5.0, 5.0), (4.0, 8.0), (3.0, 5.0)];
        let bar = vec![(0.0, 0.0), (5.0, 0.0), (5.0, 3.0), (0.0, 3.0)];
        let wedge = vec![(0.0, 0.0), (6.0, 1.0), (2.0, 5.0)];
        let rings = [c_shape, star, bar, wedge];
        let pieces: Vec<_> = rings.iter().map(|r| convex_pieces(&clean_ring(r, 1e-9))).collect();
        for (piece, ring) in pieces.iter().zip(&rings) {
            let area = |r: &[P2]| (0..r.len()).map(|i| cross((0.0, 0.0), r[i], r[(i + 1) % r.len()])).sum::<f64>();
            assert!((piece.iter().map(|p| area(p)).sum::<f64>() - area(ring)).abs() < 1e-9);
        }
        let mut seed = 7u64;
        let mut unit = || {
            seed = seed.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
            (seed >> 33) as f64 / (1u64 << 31) as f64
        };
        for a in 0..rings.len() {
            for b in 0..rings.len() {
                let nofit = NoFit::new(&pieces[a], &pieces[b], 32, 1e-9, true);
                for _ in 0..150 {
                    let (x, y) = (unit() * 20.0 - 10.0, unit() * 20.0 - 10.0);
                    let depth = nofit.depth(x, y);
                    let overlap = share(&rings[a], &rings[b], x, y, 0.05);
                    if depth > 0.2 {
                        assert!(overlap, "{a} {b} at {x} {y}: depth {depth} without overlap");
                    }
                    if overlap {
                        assert!(depth > 0.0, "{a} {b} at {x} {y}: overlap without depth");
                        // Shifting less than the depth never parts them; shifting to the nearest border does.
                        let angle = unit() * 6.28;
                        assert!(nofit.inside(x + 0.999 * depth * angle.cos(), y + 0.999 * depth * angle.sin()));
                        let to = nofit.nearest(x, y).2;
                        assert!(nofit.depth(x + (to.0 - x) * 1.000001, y + (to.1 - y) * 1.000001) < 1e-5);
                    }
                }
            }
            let own = NoFit::new(&pieces[a], &pieces[a], 32, 1e-9, true);
            assert!(own.depth(0.0, 0.0) > 0.5, "a part on itself: {}", own.depth(0.0, 0.0));
        }
        // The bar fits the C's mouth exactly: free along a crack of no width.
        let nofit = NoFit::new(&pieces[0], &pieces[2], 32, 1e-9, true);
        assert_eq!(nofit.depth(4.0, 3.0), 0.0);
        assert!((nofit.depth(4.0, 3.01) - 0.01).abs() < 1e-9);
    }
}
