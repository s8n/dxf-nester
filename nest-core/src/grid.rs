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
        let new_h = h.max(self.h * 2).max(64);
        self.data.resize(self.words * new_h, 0);
        self.h = new_h;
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
        let first_word = x0 >> 5;
        let last_word = x1 >> 5;
        let first = 0xffff_ffffu32 << (x0 & 31);
        let last_bits = x1 & 31;
        let last = if last_bits == 31 { 0xffff_ffffu32 } else { (1u32 << (last_bits + 1)) - 1 };
        if first_word == last_word {
            self.data[row + first_word] |= first & last;
            return;
        }
        self.data[row + first_word] |= first;
        for i in (first_word + 1)..last_word {
            self.data[row + i] = 0xffff_ffff;
        }
        self.data[row + last_word] |= last;
    }
}

/// Pixel-space snapping tolerance.
pub const PX_EPS: f64 = 1e-7;

#[inline]
pub fn snap_px(v: f64) -> f64 {
    let rounded = js_round(v);
    if (v - rounded).abs() < PX_EPS {
        rounded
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
        let scan_y = (y as f64 + 0.5) / scale;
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
                if (a.y > scan_y) != (b.y > scan_y) {
                    xs.push(a.x + ((scan_y - a.y) * (b.x - a.x)) / (b.y - a.y));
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
    for ring in rings {
        stroke(ring, true);
    }
    for open in opens {
        stroke(open, false);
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
    let span = |grid: &mut BitGrid, row: i64, xa: f64, xb: f64| {
        if row < 0 {
            return;
        }
        if tight {
            grid.fill_span(row as usize, xa.floor() as i64, xb.ceil() as i64 - 1);
        } else {
            grid.fill_span(row as usize, (xa.floor() as i64).min(w_last), (xb.floor() as i64).min(w_last));
        }
    };
    if y0 == y1 {
        let row = y0.floor();
        if !tight {
            span(grid, (row as i64).min(h_last), xmin, xmax);
        } else if row != y0 {
            span(grid, row as i64, xmin, xmax);
        }
        return;
    }
    let slope = (x1 - x0) / (y1 - y0);
    let last_row = if tight { y1.ceil() as i64 - 1 } else { (y1.floor() as i64).min(h_last) };
    let mut row = y0.floor() as i64;
    while row <= last_row {
        // The stretch of the segment inside this pixel row.
        let row_f = row as f64;
        let mut xa = if row_f <= y0 { x0 } else { snap_px(x0 + (row_f - y0) * slope) };
        let mut xb = if row_f + 1.0 >= y1 { x1 } else { snap_px(x0 + (row_f + 1.0 - y0) * slope) };
        if xa > xb {
            std::mem::swap(&mut xa, &mut xb);
        }
        span(grid, row, xa.max(xmin), xb.min(xmax));
        row += 1;
    }
}

/// Morphological dilation by a (2·radius+1)² square kernel; result is padded by radius on all sides.
pub fn dilate(src: &BitGrid, radius: usize) -> BitGrid {
    let mut out = BitGrid::new(src.w + 2 * radius, src.h + 2 * radius);
    or_into(&mut out, src, radius, radius);
    if radius == 0 {
        return out;
    }
    let words = out.words;
    // Horizontal: radius passes of row |= row<<1 | row>>1.
    for _ in 0..radius {
        for y in 0..out.h {
            let base = y * words;
            let mut carry_l = 0u32;
            // <<1 pass (left to right)
            for i in 0..words {
                let word = out.data[base + i];
                let prev_top = word >> 31;
                out.data[base + i] = word | ((word << 1) | carry_l);
                carry_l = prev_top;
            }
            // >>1 pass (right to left)
            let mut carry_r = 0u32;
            for i in (0..words).rev() {
                let word = out.data[base + i];
                let bottom = word & 1;
                out.data[base + i] = word | ((word >> 1) | (carry_r << 31));
                carry_r = bottom;
            }
        }
    }
    // Vertical: radius passes of row |= rowAbove | rowBelow (using the previous pass snapshot).
    let mut prev = std::mem::take(&mut out.data);
    for _ in 0..radius {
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
                let down = (y + 1) * words;
                for i in 0..words {
                    cur[base + i] |= prev[down + i];
                }
            }
        }
        prev = cur;
    }
    out.data = prev;
    out
}

/// Vertical erosion for banded fit scanning: row j is the AND of `src` rows
/// j-band_rows+1 .. j (rows below band_rows-1 stay empty). Every set cell of the result sits
/// on a set cell of `src` shifted down by each of 0 .. band_rows-1 rows, so if it
/// collides at (ox, oy) then `src` collides at every (ox, oy .. oy+band_rows-1), and
/// collide()'s skip distances carry over to the whole band.
pub fn band_mask(src: &BitGrid, band_rows: usize) -> BitGrid {
    let mut out = BitGrid::new(src.w, src.h);
    let words = src.words;
    for y in band_rows.saturating_sub(1)..src.h {
        for i in 0..words {
            let mut word = u32::MAX;
            for k in 0..band_rows {
                word &= src.data[(y - k) * words + i];
            }
            out.data[y * words + i] = word;
        }
    }
    out
}

/// Word `i` of a mask row moved right by `shift` bits (0 to 31) within the
/// row: its own bits shifted up, plus what spills over from the word before.
#[inline(always)]
fn shifted_word(row: &[u32], i: usize, shift: usize) -> u32 {
    if shift == 0 {
        row[i]
    } else if i == 0 {
        row[0] << shift
    } else {
        (row[i] << shift) | (row[i - 1] >> (32 - shift))
    }
}

/// The OR over a row of the mask's words (moved right by `shift` bits) ANDed
/// with the occupancy's: non-zero if any cell collides. Not counting the word
/// the last one spills into. Written as plain loops over zipped slices, with
/// no state carried from word to word, so that the compiler vectorizes them
/// (with the simd128 target feature on WebAssembly).
#[inline(always)]
fn row_conflicts(mask_row: &[u32], occ_row: &[u32], shift: usize) -> u32 {
    let n = mask_row.len();
    let occ_row = &occ_row[..n];
    if shift == 0 {
        return mask_row.iter().zip(occ_row).fold(0, |acc, (m, o)| acc | (m & o));
    }
    let back = 32 - shift;
    let first = (mask_row[0] << shift) & occ_row[0];
    mask_row[1..]
        .iter()
        .zip(&mask_row[..n - 1])
        .zip(&occ_row[1..])
        .fold(first, |acc, ((m, before), o)| acc | (((m << shift) | (before >> back)) & o))
}

/// The number of a row's mask cells (moved right by `shift` bits) on set
/// occupancy cells, not counting the word the last one spills into.
#[inline(always)]
fn row_overlap(mask_row: &[u32], occ_row: &[u32], shift: usize) -> u32 {
    let n = mask_row.len();
    let occ_row = &occ_row[..n];
    if shift == 0 {
        return mask_row.iter().zip(occ_row).map(|(m, o)| (m & o).count_ones()).sum();
    }
    let back = 32 - shift;
    let first = ((mask_row[0] << shift) & occ_row[0]).count_ones();
    first
        + mask_row[1..]
            .iter()
            .zip(&mask_row[..n - 1])
            .zip(&occ_row[1..])
            .map(|((m, before), o)| (((m << shift) | (before >> back)) & o).count_ones())
            .sum::<u32>()
}

/// Test whether `mask` placed with its origin at (ox, oy) overlaps set bits of `occ`.
/// Returns 0 when free; on collision returns a skip distance d >= 1 such that
/// placements at ox+1 .. ox+d-1 all collide too.
pub fn collide(occ: &BitGrid, mask: &BitGrid, ox: usize, oy: usize) -> usize {
    let shift = ox & 31;
    let word_offset = ox >> 5;
    let mask_words = mask.words;
    let occ_words = occ.words;
    let mask_data = &mask.data;
    let occ_data = &occ.data;
    for mask_y in 0..mask.h {
        let mask_base = mask_y * mask_words;
        let occ_base = (oy + mask_y) * occ_words + word_offset;
        let mask_row = &mask_data[mask_base..mask_base + mask_words];
        let occ_row = &occ_data[occ_base..occ_base + mask_words];
        // First whether anything in the row collides, in one pass the compiler
        // can vectorize; only then where the rightmost collision is.
        let carry = if shift == 0 { 0 } else { mask_row[mask_words - 1] >> (32 - shift) };
        let carry_conflict = if carry != 0 { carry & occ_data[occ_base + mask_words] } else { 0 };
        if carry_conflict == 0 && row_conflicts(mask_row, occ_row, shift) == 0 {
            continue;
        }
        let (conf_at, conf_bits) = if carry_conflict != 0 {
            (mask_words as isize, carry_conflict)
        } else {
            let mut i = mask_words - 1;
            loop {
                let conflict = shifted_word(mask_row, i, shift) & occ_row[i];
                if conflict != 0 {
                    break (i as isize, conflict);
                }
                i -= 1;
            }
        };
        // Rightmost conflicting occupancy column (absolute) and the mask column on it.
        let conflict_col = (((word_offset as isize + conf_at) as i64) << 5) + (31 - conf_bits.leading_zeros() as i64);
        let mask_col = conflict_col - ox as i64;
        // Find the highest clear mask bit m0 below mask_col in this row: every position
        // ox' in (ox, conflict_col - m0) still has a set mask bit landing on cell conflict_col.
        let mut m0: i64 = -1;
        if mask_col > 0 {
            let mut mask_word_index = ((mask_col - 1) >> 5) as isize;
            let top = ((mask_col - 1) & 31) as u32;
            let top_mask = if top == 31 { 0xffff_ffffu32 } else { (1u32 << (top + 1)) - 1 };
            let mut inv = !mask_data[mask_base + mask_word_index as usize] & top_mask;
            loop {
                if inv != 0 {
                    m0 = ((mask_word_index as i64) << 5) + (31 - inv.leading_zeros() as i64);
                    break;
                }
                mask_word_index -= 1;
                if mask_word_index < 0 {
                    break;
                }
                inv = !mask_data[mask_base + mask_word_index as usize];
            }
        }
        // The occupied cells that follow conflict_col without a break are in the way just
        // the same: the mask's cells from m0+1 on have to get past the last one.
        let row_base = (oy + mask_y) * occ_words;
        let mut run_end = conflict_col;
        let mut occ_word_index = ((conflict_col + 1) >> 5) as usize;
        if occ_word_index < occ_words {
            let mut free = !occ_data[row_base + occ_word_index] & (u32::MAX << ((conflict_col + 1) & 31) as u32);
            loop {
                if free != 0 {
                    run_end = ((occ_word_index as i64) << 5) + free.trailing_zeros() as i64 - 1;
                    break;
                }
                occ_word_index += 1;
                if occ_word_index >= occ_words {
                    run_end = ((occ_words as i64) << 5) - 1;
                    break;
                }
                free = !occ_data[row_base + occ_word_index];
            }
        }
        return (run_end - m0 - ox as i64) as usize;
    }
    0
}

/// The longest unbroken stretch of cells in row y, columns [x0, x1), that are
/// set (`bit` true) or clear. A row past the grid's end is all clear.
pub fn longest_run(grid: &BitGrid, y: usize, x0: usize, x1: usize, bit: bool) -> usize {
    if y >= grid.h {
        return if bit { 0 } else { x1.saturating_sub(x0) };
    }
    if x0 >= x1 {
        return 0;
    }
    let row = &grid.data[y * grid.words..(y + 1) * grid.words];
    // Flipped so that the cells looked for are the set bits.
    let flip = if bit { 0 } else { u32::MAX };
    let (first_word, last_word) = (x0 >> 5, (x1 - 1) >> 5);
    let (mut best, mut run) = (0usize, 0usize);
    for word_index in first_word..=last_word {
        let mut word = row[word_index] ^ flip;
        if word_index == first_word {
            word &= u32::MAX << (x0 & 31);
        }
        if word_index == last_word {
            word &= u32::MAX >> (31 - ((x1 - 1) & 31));
        }
        if word == u32::MAX {
            run += 32;
            continue;
        }
        // The stretch from the words before ends in this one ...
        best = best.max(run + word.trailing_ones() as usize);
        // ... another may start at its top ...
        run = word.leading_ones() as usize;
        // ... and what lies between is measured by taking a cell off every
        // stretch until none is left.
        let mut inside = word & (word + 1) & (u32::MAX >> run);
        let mut length = 0;
        while inside != 0 {
            inside &= inside << 1;
            length += 1;
        }
        best = best.max(length);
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
    if from >= w {
        return None;
    }
    let row = &grid.data[y * grid.words..(y + 1) * grid.words];
    // Flipped so that the cells in the way are the set bits.
    let flip = if bit { u32::MAX } else { 0 };
    // At least one cell is looked at, also for a stretch of none.
    let len = len.max(1);
    let mut start = from;
    let mut word_index = from >> 5;
    let mut blocked = (row[word_index] ^ flip) & (u32::MAX << (from & 31));
    loop {
        // The stretches between the blocked cells of this word.
        while blocked != 0 {
            let first = blocked.trailing_zeros() as usize;
            let column = (word_index << 5) + first;
            if column >= w {
                break;
            }
            if column - start >= len {
                return Some(start);
            }
            // Past the whole blocked stretch.
            let stretch = (blocked >> first).trailing_ones() as usize;
            start = column + stretch;
            if start + len > w {
                return None;
            }
            blocked = if first + stretch >= 32 { 0 } else { blocked & (u32::MAX << (first + stretch)) };
        }
        word_index += 1;
        let seen = (word_index << 5).min(w);
        if seen >= start + len {
            return Some(start);
        }
        if seen == w {
            return None;
        }
        blocked = row[word_index] ^ flip;
    }
}

/// Count set bits of `mask` (placed at ox, oy) that coincide with set bits of `occ`.
pub fn overlap_count(occ: &BitGrid, mask: &BitGrid, ox: usize, oy: usize) -> u32 {
    let shift = ox & 31;
    let word_offset = ox >> 5;
    let mask_words = mask.words;
    let occ_words = occ.words;
    let mask_data = &mask.data;
    let occ_data = &occ.data;
    let mut count = 0u32;
    for mask_y in 0..mask.h {
        let mask_base = mask_y * mask_words;
        let occ_base = (oy + mask_y) * occ_words + word_offset;
        let mask_row = &mask_data[mask_base..mask_base + mask_words];
        let occ_row = &occ_data[occ_base..occ_base + mask_words];
        count += row_overlap(mask_row, occ_row, shift);
        if shift != 0 {
            let carry = mask_row[mask_words - 1] >> (32 - shift);
            if carry != 0 {
                count += (carry & occ_data[occ_base + mask_words]).count_ones();
            }
        }
    }
    count
}

/// OR `src` into `dst` at (ox, oy).
pub fn or_into(dst: &mut BitGrid, src: &BitGrid, ox: usize, oy: usize) {
    let shift = ox & 31;
    let word_offset = ox >> 5;
    let src_words = src.words;
    let dst_words = dst.words;
    dst.ensure_rows(oy + src.h);
    for src_y in 0..src.h {
        let src_base = src_y * src_words;
        let dst_base = (oy + src_y) * dst_words + word_offset;
        let mut carry = 0u32;
        for i in 0..src_words {
            let src_word = src.data[src_base + i];
            if shift == 0 {
                dst.data[dst_base + i] |= src_word;
            } else {
                dst.data[dst_base + i] |= (src_word << shift) | carry;
                carry = src_word >> (32 - shift);
            }
        }
        if carry != 0 {
            dst.data[dst_base + src_words] |= carry;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// longest_run() and next_room() go word by word; the answers are those of
    /// looking at one cell after the other.
    #[test]
    fn runs_match_a_cell_by_cell_count() {
        let mut state = 1u32;
        let mut random = |below: usize| -> usize {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state as usize % below
        };
        for w in [1usize, 31, 32, 33, 64, 100, 170] {
            for round in 0..200 {
                let mut grid = BitGrid::new(w, 1);
                for _ in 0..random(8) {
                    let from = random(w);
                    grid.fill_span(0, from as i64, (from + random(if round % 2 == 0 { 4 } else { 70 })) as i64);
                }
                for bit in [true, false] {
                    let is = |x: usize| (grid.get(x as i64, 0) == 1) == bit;
                    let (x0, x1) = (random(w), random(w + 1));
                    let (mut longest, mut run) = (0, 0);
                    for x in x0..x1 {
                        run = if is(x) { run + 1 } else { 0 };
                        longest = longest.max(run);
                    }
                    assert_eq!(longest_run(&grid, 0, x0, x1, bit), longest, "w {w} [{x0}, {x1}) {bit}");
                    for len in [1, 2, 5, 31, 32, 33, 1 + random(w)] {
                        let room = (x0..w).find(|&start| start + len <= w && (start..start + len).all(is));
                        assert_eq!(next_room(&grid, 0, x0, len, bit), room, "w {w} from {x0} len {len} {bit}");
                    }
                }
            }
        }
    }
}
