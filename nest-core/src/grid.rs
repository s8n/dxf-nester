//! Bit-grid primitives: a row-major 32-bit-word bitmap used as occupancy grid
//! and part masks, plus rasterization, dilation and the skip-reporting
//! collision test. Rounding is round-half-up throughout (js_round), as in the
//! TypeScript this was first written in, whose results it still reproduces.

#[derive(Clone, Copy)]
pub struct Pt {
    pub x: f64,
    pub y: f64,
}

/// JS Math.round: round half toward +Infinity (Rust's f64::round differs on -0.5).
#[inline]
pub fn js_round(v: f64) -> f64 {
    (v + 0.5).floor()
}

pub struct BitGrid {
    pub w: usize,
    pub words: usize,
    pub h: usize,
    pub data: Vec<u32>,
}

impl BitGrid {
    pub fn new(w: usize, h: usize) -> BitGrid {
        let w = w.max(1);
        let words = (w + 31) >> 5;
        let h = h.max(1);
        BitGrid { w, words, h, data: vec![0; words * h] }
    }

    pub fn ensure_rows(&mut self, h: usize) {
        if h <= self.h {
            return;
        }
        let nh = h.max(self.h * 2).max(64);
        self.data.resize(self.words * nh, 0);
        self.h = nh;
    }

    pub fn set(&mut self, x: i64, y: i64) {
        if x < 0 || y < 0 || x as usize >= self.w || y as usize >= self.h {
            return;
        }
        let (x, y) = (x as usize, y as usize);
        self.data[y * self.words + (x >> 5)] |= 1u32 << (x & 31);
    }

    pub fn get(&self, x: i64, y: i64) -> u32 {
        if x < 0 || y < 0 || x as usize >= self.w || y as usize >= self.h {
            return 0;
        }
        let (x, y) = (x as usize, y as usize);
        (self.data[y * self.words + (x >> 5)] >> (x & 31)) & 1
    }

    pub fn fill_span(&mut self, y: usize, x0: i64, x1: i64) {
        if y >= self.h {
            return;
        }
        let x0 = x0.max(0) as usize;
        let x1i = x1.min(self.w as i64 - 1);
        if x1i < 0 || x0 as i64 > x1i {
            return;
        }
        let x1 = x1i as usize;
        let row = y * self.words;
        let w0 = x0 >> 5;
        let w1 = x1 >> 5;
        let first = 0xffff_ffffu32 << (x0 & 31);
        let last_bits = x1 & 31;
        let last = if last_bits == 31 { 0xffff_ffffu32 } else { (1u32 << (last_bits + 1)) - 1 };
        if w0 == w1 {
            self.data[row + w0] |= first & last;
            return;
        }
        self.data[row + w0] |= first;
        for i in (w0 + 1)..w1 {
            self.data[row + i] = 0xffff_ffff;
        }
        self.data[row + w1] |= last;
    }
}

/// Pixel-space snapping tolerance.
pub const PX_EPS: f64 = 1e-7;

#[inline]
pub fn snap_px(v: f64) -> f64 {
    let r = js_round(v);
    if (v - r).abs() < PX_EPS {
        r
    } else {
        v
    }
}

/// Rasterize a part into exactly the pixels it reaches into: conservative (the
/// part never extends outside its mask) and tight (a pixel the part only
/// touches along its border is left clear). Closed rings are filled with the
/// even-odd rule at pixel centres and every ring edge marks each pixel whose
/// interior it passes through; open chains mark every pixel they touch.
pub fn rasterize(rings: &[Vec<Pt>], opens: &[Vec<Pt>], scale: f64, w: usize, h: usize) -> BitGrid {
    let mut grid = BitGrid::new(w, h);
    let mut xs: Vec<f64> = Vec::new();
    for y in 0..h {
        let sy = (y as f64 + 0.5) / scale;
        xs.clear();
        for ring in rings {
            let n = ring.len();
            if n == 0 {
                continue;
            }
            let mut j = n - 1;
            for i in 0..n {
                let a = ring[j];
                let b = ring[i];
                if (a.y > sy) != (b.y > sy) {
                    xs.push(a.x + ((sy - a.y) * (b.x - a.x)) / (b.y - a.y));
                }
                j = i;
            }
        }
        if xs.len() < 2 {
            continue;
        }
        xs.sort_by(|p, q| p.partial_cmp(q).unwrap());
        let mut k = 0;
        while k + 1 < xs.len() {
            let x0 = (xs[k] * scale - 0.5).ceil() as i64;
            let x1 = (xs[k + 1] * scale - 0.5).floor() as i64;
            grid.fill_span(y, x0, x1);
            k += 2;
        }
    }
    let mut stroke = |pts: &[Pt], closed: bool| {
        let n = pts.len();
        if n == 0 {
            return;
        }
        let segs = if closed { n } else { n - 1 };
        for i in 0..segs {
            let a = pts[i];
            let b = pts[(i + 1) % n];
            cover(
                &mut grid,
                snap_px(a.x * scale),
                snap_px(a.y * scale),
                snap_px(b.x * scale),
                snap_px(b.y * scale),
                closed,
            );
        }
    };
    for r in rings {
        stroke(r, true);
    }
    for o in opens {
        stroke(o, false);
    }
    grid
}

/// Mark the pixels a segment (pixel coordinates) passes through, row by row.
/// `tight`: only pixels whose open interior the segment enters; otherwise also
/// the pixel above/right of a boundary it lies on or ends at.
fn cover(grid: &mut BitGrid, mut x0: f64, mut y0: f64, mut x1: f64, mut y1: f64, tight: bool) {
    if y0 > y1 {
        std::mem::swap(&mut x0, &mut x1);
        std::mem::swap(&mut y0, &mut y1);
    }
    let xmin = x0.min(x1);
    let xmax = x0.max(x1);
    let w_last = grid.w as i64 - 1;
    let h_last = grid.h as i64 - 1;
    let span = |grid: &mut BitGrid, j: i64, xa: f64, xb: f64| {
        if j < 0 {
            return;
        }
        if tight {
            grid.fill_span(j as usize, xa.floor() as i64, xb.ceil() as i64 - 1);
        } else {
            grid.fill_span(j as usize, (xa.floor() as i64).min(w_last), (xb.floor() as i64).min(w_last));
        }
    };
    if y0 == y1 {
        let j = y0.floor();
        if !tight {
            span(grid, (j as i64).min(h_last), xmin, xmax);
        } else if j != y0 {
            span(grid, j as i64, xmin, xmax);
        }
        return;
    }
    let slope = (x1 - x0) / (y1 - y0);
    let j1 = if tight { y1.ceil() as i64 - 1 } else { (y1.floor() as i64).min(h_last) };
    let mut j = y0.floor() as i64;
    while j <= j1 {
        // The stretch of the segment inside this pixel row.
        let jf = j as f64;
        let mut xa = if jf <= y0 { x0 } else { snap_px(x0 + (jf - y0) * slope) };
        let mut xb = if jf + 1.0 >= y1 { x1 } else { snap_px(x0 + (jf + 1.0 - y0) * slope) };
        if xa > xb {
            std::mem::swap(&mut xa, &mut xb);
        }
        span(grid, j, xa.max(xmin), xb.min(xmax));
        j += 1;
    }
}

/// Morphological dilation by a (2g+1)² square kernel; result is padded by g on all sides.
pub fn dilate(src: &BitGrid, g: usize) -> BitGrid {
    let mut out = BitGrid::new(src.w + 2 * g, src.h + 2 * g);
    or_into(&mut out, src, g, g);
    if g == 0 {
        return out;
    }
    let words = out.words;
    // Horizontal: g passes of row |= row<<1 | row>>1.
    for _ in 0..g {
        for y in 0..out.h {
            let base = y * words;
            let mut carry_l = 0u32;
            // <<1 pass (left to right)
            for i in 0..words {
                let v = out.data[base + i];
                let prev_top = v >> 31;
                out.data[base + i] = v | ((v << 1) | carry_l);
                carry_l = prev_top;
            }
            // >>1 pass (right to left)
            let mut carry_r = 0u32;
            for i in (0..words).rev() {
                let v = out.data[base + i];
                let bottom = v & 1;
                out.data[base + i] = v | ((v >> 1) | (carry_r << 31));
                carry_r = bottom;
            }
        }
    }
    // Vertical: g passes of row |= rowAbove | rowBelow (using the previous pass snapshot).
    let mut prev = std::mem::take(&mut out.data);
    for _ in 0..g {
        let mut cur = prev.clone();
        for y in 0..out.h {
            let base = y * words;
            if y > 0 {
                let up = (y - 1) * words;
                for i in 0..words {
                    cur[base + i] |= prev[up + i];
                }
            }
            if y + 1 < out.h {
                let dn = (y + 1) * words;
                for i in 0..words {
                    cur[base + i] |= prev[dn + i];
                }
            }
        }
        prev = cur;
    }
    out.data = prev;
    out
}

/// Vertical erosion for banded fit scanning: row j is the AND of `src` rows
/// j-st+1 .. j (rows below st-1 stay empty). Every set cell of the result sits
/// on a set cell of `src` shifted down by each of 0 .. st-1 rows, so if it
/// collides at (ox, oy) then `src` collides at every (ox, oy .. oy+st-1), and
/// collide()'s skip distances carry over to the whole band.
pub fn band_mask(src: &BitGrid, st: usize) -> BitGrid {
    let mut out = BitGrid::new(src.w, src.h);
    let words = src.words;
    for y in st.saturating_sub(1)..src.h {
        for i in 0..words {
            let mut v = u32::MAX;
            for k in 0..st {
                v &= src.data[(y - k) * words + i];
            }
            out.data[y * words + i] = v;
        }
    }
    out
}

/// Test whether `mask` placed with its origin at (ox, oy) overlaps set bits of `occ`.
/// Returns 0 when free; on collision returns a skip distance d >= 1 such that
/// placements at ox+1 .. ox+d-1 all collide too.
pub fn collide(occ: &BitGrid, mask: &BitGrid, ox: usize, oy: usize) -> usize {
    let s = ox & 31;
    let wi = ox >> 5;
    let mw = mask.words;
    let ow = occ.words;
    let mdata = &mask.data;
    let odata = &occ.data;
    for my in 0..mask.h {
        let mbase = my * mw;
        let obase = (oy + my) * ow + wi;
        let mut carry = 0u32;
        let mut conf_at: isize = -1;
        let mut conf_bits = 0u32;
        for i in 0..mw {
            let m = mdata[mbase + i];
            let bits: u32;
            if s == 0 {
                bits = m;
            } else {
                bits = (m << s) | carry;
                carry = m >> (32 - s);
            }
            let conf = bits & odata[obase + i];
            if conf != 0 {
                conf_at = i as isize;
                conf_bits = conf;
            }
        }
        if carry != 0 {
            let conf = carry & odata[obase + mw];
            if conf != 0 {
                conf_at = mw as isize;
                conf_bits = conf;
            }
        }
        if conf_at < 0 {
            continue;
        }
        // Rightmost conflicting occupancy column (absolute) and the mask column on it.
        let c = (((wi as isize + conf_at) as i64) << 5) + (31 - conf_bits.leading_zeros() as i64);
        let mcol = c - ox as i64;
        // Find the highest clear mask bit m0 below mcol in this row: every position
        // ox' in (ox, c - m0) still has a set mask bit landing on cell c.
        let mut m0: i64 = -1;
        if mcol > 0 {
            let mut w2 = ((mcol - 1) >> 5) as isize;
            let top = ((mcol - 1) & 31) as u32;
            let top_mask = if top == 31 { 0xffff_ffffu32 } else { (1u32 << (top + 1)) - 1 };
            let mut inv = !mdata[mbase + w2 as usize] & top_mask;
            loop {
                if inv != 0 {
                    m0 = ((w2 as i64) << 5) + (31 - inv.leading_zeros() as i64);
                    break;
                }
                w2 -= 1;
                if w2 < 0 {
                    break;
                }
                inv = !mdata[mbase + w2 as usize];
            }
        }
        // The occupied cells that follow c without a break are in the way just
        // the same: the mask's cells from m0+1 on have to get past the last one.
        let row_base = (oy + my) * ow;
        let mut e = c;
        let mut w3 = ((c + 1) >> 5) as usize;
        if w3 < ow {
            let mut free = !odata[row_base + w3] & (u32::MAX << ((c + 1) & 31) as u32);
            loop {
                if free != 0 {
                    e = ((w3 as i64) << 5) + free.trailing_zeros() as i64 - 1;
                    break;
                }
                w3 += 1;
                if w3 >= ow {
                    e = ((ow as i64) << 5) - 1;
                    break;
                }
                free = !odata[row_base + w3];
            }
        }
        return (e - m0 - ox as i64) as usize;
    }
    0
}

/// The longest unbroken stretch of cells in row y, columns [x0, x1), that are
/// set (`bit` true) or clear. A row past the grid's end is all clear.
pub fn longest_run(grid: &BitGrid, y: usize, x0: usize, x1: usize, bit: bool) -> usize {
    if y >= grid.h {
        return if bit { 0 } else { x1.saturating_sub(x0) };
    }
    let base = y * grid.words;
    let full = if bit { u32::MAX } else { 0 };
    let (mut best, mut run) = (0usize, 0usize);
    let mut x = x0;
    while x < x1 {
        let word = grid.data[base + (x >> 5)];
        if x & 31 == 0 && x + 32 <= x1 && word == full {
            run += 32;
            x += 32;
        } else {
            if ((word >> (x & 31)) & 1 == 1) == bit {
                run += 1;
            } else {
                best = best.max(run);
                run = 0;
            }
            x += 1;
        }
    }
    best.max(run)
}

/// The first column c >= from at which row y has `len` cells in a row that are
/// clear (or set, with `bit`), or None if there is no such stretch before the
/// grid's right edge. A row past the grid's end is all clear.
pub fn next_room(grid: &BitGrid, y: usize, from: usize, len: usize, bit: bool) -> Option<usize> {
    let w = grid.w;
    if from + len > w {
        return None;
    }
    if y >= grid.h {
        return if bit { None } else { Some(from) };
    }
    let base = y * grid.words;
    let full = if bit { u32::MAX } else { 0 };
    let mut start = from;
    let mut x = from;
    while x < w {
        let word = grid.data[base + (x >> 5)];
        if x & 31 == 0 && word == full {
            x += 32;
        } else if ((word >> (x & 31)) & 1 == 1) == bit {
            x += 1;
        } else {
            x += 1;
            start = x;
            if start + len > w {
                return None;
            }
            continue;
        }
        if x - start >= len {
            return Some(start);
        }
    }
    None
}

/// Count set bits of `mask` (placed at ox, oy) that coincide with set bits of `occ`.
pub fn overlap_count(occ: &BitGrid, mask: &BitGrid, ox: usize, oy: usize) -> u32 {
    let s = ox & 31;
    let wi = ox >> 5;
    let mw = mask.words;
    let ow = occ.words;
    let mdata = &mask.data;
    let odata = &occ.data;
    let mut n = 0u32;
    for my in 0..mask.h {
        let mbase = my * mw;
        let obase = (oy + my) * ow + wi;
        let mut carry = 0u32;
        for i in 0..mw {
            let m = mdata[mbase + i];
            let v: u32;
            if s == 0 {
                v = m & odata[obase + i];
            } else {
                v = ((m << s) | carry) & odata[obase + i];
                carry = m >> (32 - s);
            }
            n += v.count_ones();
        }
        if carry != 0 {
            n += (carry & odata[obase + mw]).count_ones();
        }
    }
    n
}

/// OR `src` into `dst` at (ox, oy).
pub fn or_into(dst: &mut BitGrid, src: &BitGrid, ox: usize, oy: usize) {
    let s = ox & 31;
    let wi = ox >> 5;
    let sw = src.words;
    let dw = dst.words;
    dst.ensure_rows(oy + src.h);
    for sy in 0..src.h {
        let sbase = sy * sw;
        let dbase = (oy + sy) * dw + wi;
        let mut carry = 0u32;
        for i in 0..sw {
            let m = src.data[sbase + i];
            if s == 0 {
                dst.data[dbase + i] |= m;
            } else {
                dst.data[dbase + i] |= (m << s) | carry;
                carry = m >> (32 - s);
            }
        }
        if carry != 0 {
            dst.data[dbase + sw] |= carry;
        }
    }
}
