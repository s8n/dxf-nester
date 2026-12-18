//! The nesting pass runner: a direct port of src/nest/nester.ts's
//! createNestContext + runPassSpec. Pass planning (which orders/policies to
//! try, balanced sheet distribution) stays in TypeScript — this crate receives
//! PassSpecs whose `order` indexes into the instance list, so the context here
//! must derive the exact same deterministic instance ordering as the TS side.

use crate::grid::{band_mask, collide, dilate, longest_run, next_room, or_into, overlap_count, rasterize, BitGrid, Pt as GPt, PX_EPS};
use crate::leftover::stock_leftover;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::f64::consts::PI;

#[derive(Deserialize, Clone, Copy)]
pub struct Pt {
    pub x: f64,
    pub y: f64,
}

#[derive(Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct NestPart {
    pub id: i32,
    pub rings: Vec<Vec<Pt>>,
    pub opens: Vec<Vec<Pt>>,
    pub width: f64,
    pub height: f64,
    pub area: f64,
    pub count: u32,
}

#[derive(Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct NestOptions {
    pub gap: f64,
    pub margin: f64,
    pub resolution: Option<f64>,
    pub sheet_width: Option<f64>,
    pub sheet_height: Option<f64>,
    pub rotation_step: f64,
    pub mirror: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PassSpec {
    pub order: Vec<usize>,
    pub policy: Policy,
    #[serde(default)]
    pub assign: Option<Vec<usize>>,
}

#[derive(Deserialize, Clone, Copy, PartialEq)]
pub enum Policy {
    #[serde(rename = "bl")]
    Bl,
    #[serde(rename = "contact")]
    Contact,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Placement {
    pub part_id: i32,
    pub sheet: usize,
    pub theta: f64,
    pub mirror: bool,
    pub tx: f64,
    pub ty: f64,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct SheetInfo {
    pub used_w: f64,
    pub used_h: f64,
    pub placed: u32,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct PassResult {
    pub placements: Vec<Placement>,
    pub sheets: Vec<SheetInfo>,
    pub placed_area: f64,
    pub stock_area: f64,
    pub used_area: f64,
    pub failures: Vec<i32>,
}

/// Pixels past the sheet's far edges an overhang search may reach (OVERHANG in nester.ts).
const OVERHANG: usize = 2;

/// Most grid cells along either side of the sheet (MAX_GRID in nester.ts).
const MAX_GRID: f64 = 8000.0;

struct Mask {
    grid: BitGrid,
    w: usize,
    h: usize,
    /// Exact extent in pixels (w and h are these rounded up).
    w_px: f64,
    h_px: f64,
    off_x: f64,
    off_y: f64,
    w_u: f64,
    h_u: f64,
    theta: f64,
    mirror: bool,
    dilated: Option<BitGrid>,
    /// find_fit() row band height and the matching band_mask() of `grid`.
    st: usize,
    band: BitGrid,
    /// Mask dilated by gap+1 px: the "contact zone" stamped into Sheet.occ_c.
    dilated_c: Option<BitGrid>,
    /// The mask row with the longest unbroken stretch of cells, where that
    /// stretch starts, and its length (see Sheet::free_run).
    key_row: usize,
    key_col: usize,
    key_run: usize,
    /// A few more rows spread over the mask's height, as (row, longest stretch).
    probes: Vec<(usize, usize)>,
    /// The same as key_* for the band mask (band_run 0 if it is empty).
    band_row: usize,
    band_col: usize,
    band_run: usize,
}

/// How many extra rows of a mask find_fit() checks for room (Mask::probes).
const PROBES: usize = 8;

/// The row of `grid` (h rows, w columns) with the longest stretch of set
/// cells: (row, start column, length); the first such row, (0, 0, 0) if none.
fn key_run(grid: &BitGrid, w: usize, h: usize) -> (usize, usize, usize) {
    let (mut row, mut run) = (0usize, 0usize);
    for r in 0..h {
        let l = longest_run(grid, r, 0, w, true);
        if l > run {
            run = l;
            row = r;
        }
    }
    let col = if run > 0 { next_room(grid, row, 0, run, true).unwrap_or(0) } else { 0 };
    (row, col, run)
}

struct Sheet {
    occ: BitGrid,
    occ_c: BitGrid,
    contact_rows: usize,
    /// First empty nest-space row (px): all rows >= top_nest are guaranteed free.
    top_nest: usize,
    /// Last find_fit() result per mask index (see `fits` in nester.ts).
    fits: HashMap<usize, Option<(usize, usize)>>,
    /// The same for searches that may overhang the sheet's far edges.
    fits_over: HashMap<usize, Option<(usize, usize)>>,
    /// The same for searches capped to what the sheet already uses, with the
    /// cap they ran under: (cap x, cap y, result). One per kind of cap:
    /// [0] inside the used box, [1] its width only (cap y = usize::MAX).
    fits_cap: [HashMap<usize, (usize, usize, Option<(usize, usize)>)>; 2],
    /// Pixel extent of what has been stamped (usedW / usedH in nester.ts).
    used_w: usize,
    used_h: usize,
    /// Per pixel row / column: the first and one-past-last cell any stamped
    /// part's box covers (hi 0 = nothing there). rowLo.. in nester.ts.
    row_lo: Vec<usize>,
    row_hi: Vec<usize>,
    col_lo: Vec<usize>,
    col_hi: Vec<usize>,
    /// Fill passes: the occupancy grid with, in every row, everything outside
    /// [row_lo, row_hi) marked occupied too (Sheet.hull in nester.ts).
    hull: Option<BitGrid>,
    /// Per occupancy row a stamp has touched: its longest unbroken free
    /// stretch (u32::MAX = untouched). Sheet.freeRun in nester.ts.
    free_run: Vec<u32>,
}

/// How much wider the nest gets row by row, and taller column by column, with
/// a w x h box at (x, y): spanGrowth() in nester.ts.
fn span_growth(sheet: &Sheet, x: usize, y: usize, w: usize, h: usize) -> i64 {
    let one = |lo: &[usize], hi: &[usize], i: usize, a: usize, len: usize| -> i64 {
        let cur_hi = hi.get(i).copied().unwrap_or(0);
        if cur_hi == 0 {
            len as i64
        } else {
            let cur_lo = lo[i];
            (cur_hi.max(a + len) - cur_lo.min(a)) as i64 - (cur_hi - cur_lo) as i64
        }
    };
    let mut sum = 0i64;
    for r in y..y + h {
        sum += one(&sheet.row_lo, &sheet.row_hi, r, x, w);
    }
    for c in x..x + w {
        sum += one(&sheet.col_lo, &sheet.col_hi, c, y, h);
    }
    sum
}

/// Record a stamped box in the per-row / per-column extents.
fn span_stamp(lo: &mut Vec<usize>, hi: &mut Vec<usize>, from: usize, to: usize, a: usize, b: usize) {
    if hi.len() < to {
        hi.resize(to, 0);
        lo.resize(to, 0);
    }
    for i in from..to {
        lo[i] = if hi[i] == 0 { a } else { lo[i].min(a) };
        hi[i] = hi[i].max(b);
    }
}

/// Where the grid search put a part (RasterFit in nester.ts).
#[derive(Clone, Copy)]
pub struct Fit {
    pub sheet: usize,
    /// Orientation handle to pass back to stamp().
    pub mask: usize,
    pub x: usize,
    pub y: usize,
    pub part_id: i32,
    pub theta: f64,
    pub mirror: bool,
    pub off_x: f64,
    pub off_y: f64,
    pub w_u: f64,
    pub h_u: f64,
}

pub struct NestContext {
    opts: NestOptions,
    rotations: Vec<f64>,
    mirrors: Vec<bool>,
    margin: f64,
    sheet_w: f64,
    sheet_h: Option<f64>,
    res: f64,
    scale: f64,
    /// Grid columns covering the usable width (the last one may be partial).
    inner_w: usize,
    /// Exact usable width / height in pixels.
    inner_w_px: f64,
    inner_h_px: Option<f64>,
    gap_px: usize,
    pad: usize,
    pad_c: usize,
    /// Placement instances (one entry per copy, referencing `parts`), biggest first.
    instances: Vec<usize>,
    parts: Vec<NestPart>,
    mask_cache: HashMap<(i32, u64, bool), Option<usize>>,
    /// The distinct masks built so far for each part id (see get_mask).
    part_masks: HashMap<i32, Vec<usize>>,
    masks: Vec<Mask>,
    part_rotations: HashMap<i32, Vec<f64>>,
    /// The pass in progress (begin_pass / place / stamp).
    policy: Policy,
    /// The pass in progress: 0 = no fill, 1 = PassSpec.fill, 2 = with PassSpec.stack.
    fill: u8,
    sheets: Vec<Sheet>,
}

impl NestContext {
    /// Build the shared per-nest context; None when there is nothing to place.
    /// Must mirror createNestContext() in nester.ts exactly.
    /// `part_rotations`: each part's own allowed orientations in degrees, by
    /// part id (worked out on the TS side, see partOrientations in nester.ts);
    /// a part without an entry uses the rotation steps.
    pub fn new(parts: Vec<NestPart>, opts: NestOptions, part_rotations: HashMap<i32, Vec<f64>>) -> Option<NestContext> {
        let usable: Vec<NestPart> = parts
            .into_iter()
            .filter(|p| p.count > 0 && (!p.rings.is_empty() || !p.opens.is_empty()))
            .collect();
        if usable.is_empty() {
            return None;
        }
        let mut rotations = vec![0.0f64];
        if opts.rotation_step > 0.0 {
            // Same f64 accumulation loop as the TS code.
            let mut a = opts.rotation_step;
            while a < 360.0 - 1e-9 {
                rotations.push(a);
                a += opts.rotation_step;
            }
        }
        let mirrors: Vec<bool> = if opts.mirror { vec![false, true] } else { vec![false] };

        let mut max_part_min_w = 0.0f64;
        let mut min_part_dim = f64::INFINITY;
        let mut total_area = 0.0f64;
        for p in &usable {
            let mut best = f64::INFINITY;
            for &rot in part_rotations.get(&p.id).unwrap_or(&rotations) {
                let (w, _h) = oriented_bbox(p, rot * PI / 180.0);
                if w < best {
                    best = w;
                }
            }
            max_part_min_w = max_part_min_w.max(best);
            min_part_dim = min_part_dim.min(p.width.min(p.height));
            total_area += p.area * p.count as f64;
        }

        let margin = opts.margin.max(0.0);
        let sheet_w = match opts.sheet_width {
            Some(w) => w,
            None => (total_area * 1.8).sqrt().max(max_part_min_w * 1.02 + 2.0 * opts.gap) + 2.0 * margin,
        };
        let sheet_h = if opts.sheet_width.is_some() { opts.sheet_height } else { None };
        let inner_w_u = (sheet_w - 2.0 * margin).max(1e-6);
        let inner_h_u = sheet_h.map(|h| (h - 2.0 * margin).max(1e-6));

        let mut res = opts.resolution.unwrap_or_else(|| auto_resolution(inner_w_u, min_part_dim));
        // Cap the grid at MAX_GRID cells along the sheet (see nester.ts).
        res = res.max(1e-4).max(inner_w_u / MAX_GRID).max(inner_h_u.unwrap_or(0.0) / MAX_GRID);
        let scale = 1.0 / res;

        // Fits are decided on exact pixel extents (see find_fit).
        let inner_w_px = inner_w_u * scale;
        let inner_h_px = inner_h_u.map(|h| h * scale);
        let inner_w = (inner_w_px - PX_EPS).ceil().max(1.0) as usize;
        // Round up so the pixel gap never undercuts the requested clearance.
        let gap_px = (opts.gap * scale - 1e-9).ceil().max(0.0) as usize;
        let pad = gap_px;
        let pad_c = pad + 1;

        // Instance list, biggest first — the same stable sort as the TS side, so
        // PassSpec order indices line up.
        let mut instances: Vec<usize> = Vec::new();
        for (pi, p) in usable.iter().enumerate() {
            for _ in 0..p.count {
                instances.push(pi);
            }
        }
        instances.sort_by(|&ai, &bi| {
            let a = &usable[ai];
            let b = &usable[bi];
            b.area
                .partial_cmp(&a.area)
                .unwrap()
                .then(b.width.max(b.height).partial_cmp(&a.width.max(a.height)).unwrap())
        });

        Some(NestContext {
            opts,
            rotations,
            mirrors,
            margin,
            sheet_w,
            sheet_h,
            res,
            scale,
            inner_w,
            inner_w_px,
            inner_h_px,
            gap_px,
            pad,
            pad_c,
            instances,
            parts: usable,
            mask_cache: HashMap::new(),
            part_masks: HashMap::new(),
            masks: Vec::new(),
            part_rotations,
            policy: Policy::Bl,
            fill: 0,
            sheets: Vec::new(),
        })
    }

    /// The orientations part `pi` may take, in degrees.
    fn rotations_for(&self, pi: usize) -> Vec<f64> {
        self.part_rotations.get(&self.parts[pi].id).unwrap_or(&self.rotations).clone()
    }

    pub fn instance_count(&self) -> usize {
        self.instances.len()
    }

    fn get_mask(&mut self, pi: usize, rot: f64, mir: bool) -> Option<usize> {
        let key = (self.parts[pi].id, rot.to_bits(), mir);
        if let Some(m) = self.mask_cache.get(&key) {
            return *m;
        }
        let mut built = build_mask(&self.parts[pi], rot * PI / 180.0, mir, self.scale);
        if let Some(m) = &built {
            if m.w_px > self.inner_w_px + PX_EPS || self.inner_h_px.map_or(false, |ih| m.h_px > ih + PX_EPS) {
                built = None;
            }
        }
        // An orientation whose mask and size repeat an earlier one of the same
        // part would find the same fit and lose the tie: drop it (see nester.ts).
        let id = self.parts[pi].id;
        if let Some(m) = &built {
            let dup = self.part_masks.get(&id).map_or(false, |v| v.iter().any(|&o| same_mask(&self.masks[o], m)));
            if dup {
                built = None;
            }
        }
        let idx = built.map(|m| {
            self.masks.push(m);
            self.masks.len() - 1
        });
        if let Some(i) = idx {
            self.part_masks.entry(id).or_default().push(i);
        }
        self.mask_cache.insert(key, idx);
        idx
    }
}

fn same_mask(a: &Mask, b: &Mask) -> bool {
    a.w == b.w
        && a.h == b.h
        && (a.w_px - b.w_px).abs() <= PX_EPS
        && (a.h_px - b.h_px).abs() <= PX_EPS
        && a.grid.data == b.grid.data
}

fn auto_resolution(inner_w_u: f64, min_part_dim: f64) -> f64 {
    let base = inner_w_u / 900.0;
    let floor = inner_w_u / 4000.0;
    let fine = if min_part_dim.is_finite() && min_part_dim > 0.0 { min_part_dim / 6.0 } else { base };
    floor.max(base.min(fine))
}

fn oriented_bbox(p: &NestPart, theta: f64) -> (f64, f64) {
    let c = theta.cos();
    let s = theta.sin();
    let mut min_x = f64::INFINITY;
    let mut min_y = f64::INFINITY;
    let mut max_x = f64::NEG_INFINITY;
    let mut max_y = f64::NEG_INFINITY;
    let mut visit = |pt: &Pt| {
        let x = pt.x * c - pt.y * s;
        let y = pt.x * s + pt.y * c;
        if x < min_x {
            min_x = x;
        }
        if y < min_y {
            min_y = y;
        }
        if x > max_x {
            max_x = x;
        }
        if y > max_y {
            max_y = y;
        }
    };
    for r in &p.rings {
        for pt in r {
            visit(pt);
        }
    }
    for o in &p.opens {
        for pt in o {
            visit(pt);
        }
    }
    if !min_x.is_finite() {
        return (0.0, 0.0);
    }
    (max_x - min_x, max_y - min_y)
}

fn build_mask(p: &NestPart, theta: f64, mirror: bool, scale: f64) -> Option<Mask> {
    let c = theta.cos();
    let s = theta.sin();
    let xf = |pt: &Pt| -> GPt {
        let px = if mirror { -pt.x } else { pt.x };
        GPt { x: px * c - pt.y * s, y: px * s + pt.y * c }
    };
    let mut min_x = f64::INFINITY;
    let mut min_y = f64::INFINITY;
    let mut max_x = f64::NEG_INFINITY;
    let mut max_y = f64::NEG_INFINITY;
    let mut rings: Vec<Vec<GPt>> = p.rings.iter().map(|r| r.iter().map(&xf).collect()).collect();
    let mut opens: Vec<Vec<GPt>> = p.opens.iter().map(|o| o.iter().map(&xf).collect()).collect();
    for poly in rings.iter().chain(opens.iter()) {
        for pt in poly {
            if pt.x < min_x {
                min_x = pt.x;
            }
            if pt.y < min_y {
                min_y = pt.y;
            }
            if pt.x > max_x {
                max_x = pt.x;
            }
            if pt.y > max_y {
                max_y = pt.y;
            }
        }
    }
    if !min_x.is_finite() {
        return None;
    }
    for poly in rings.iter_mut().chain(opens.iter_mut()) {
        for pt in poly.iter_mut() {
            pt.x -= min_x;
            pt.y -= min_y;
        }
    }
    let w_u = max_x - min_x;
    let h_u = max_y - min_y;
    let w_px = w_u * scale;
    let h_px = h_u * scale;
    let w = (w_px - PX_EPS).ceil().max(1.0) as usize;
    let h = (h_px - PX_EPS).ceil().max(1.0) as usize;
    if w * h > 64_000_000 {
        return None; // pathological resolution/part combination
    }
    let grid = rasterize(&rings, &opens, scale, w, h);
    let st = (w.min(h) / 6).clamp(1, 8);
    let band = band_mask(&grid, st);
    let (key_row, key_col, key_run_len) = key_run(&grid, w, h);
    let (band_row, band_col, band_run) = key_run(&band, w, h);
    let mut probes: Vec<(usize, usize)> = Vec::new();
    for k in 0..PROBES {
        let r = (2 * k + 1) * h / (2 * PROBES);
        if r != key_row && probes.last().map_or(true, |p| p.0 != r) {
            probes.push((r, longest_run(&grid, r, 0, w, true)));
        }
    }
    Some(Mask {
        grid,
        w,
        h,
        w_px,
        h_px,
        off_x: min_x,
        off_y: min_y,
        w_u,
        h_u,
        theta,
        mirror,
        dilated: None,
        st,
        band,
        dilated_c: None,
        key_row,
        key_col,
        key_run: key_run_len,
        probes,
        band_row,
        band_col,
        band_run,
    })
}

/// Leftmost free x >= x0 in row y (see find_fit).
fn scan_row(occ: &BitGrid, mask: &Mask, max_x: usize, pad: usize, y: usize, x0: usize) -> Option<usize> {
    let key_y = y + pad + mask.key_row;
    let mut x = x0;
    while x <= max_x {
        // On to where the mask's longest stretch of cells next finds room.
        match next_room(occ, key_y, x + pad + mask.key_col, mask.key_run, false) {
            Some(c) => x = c - pad - mask.key_col,
            None => return None,
        }
        if x > max_x {
            return None;
        }
        let d = collide(occ, &mask.grid, x + pad, y + pad);
        if d == 0 {
            return Some(x);
        }
        x += d;
    }
    None
}

/// Bottom-left first fit: the lowest row, then leftmost column, where the mask
/// is free. Rows go in bands of mask.st: sweeping the band mask proves every
/// position it rejects collides on all rows of the band, and a band with any
/// free position is refined row by row. collide()'s skip distances only jump
/// over positions proven to collide, so narrow slots are never skipped over.
/// Row top_nest is always free at x = 0, so the scan ends there at the latest.
/// Resumes from the mask's previous fit on this sheet (see `Sheet::fits`).
/// With `overhang` the position may reach OVERHANG pixels past the far edges.
fn find_fit(
    sheet: &mut Sheet,
    mi: usize,
    mask: &Mask,
    inner_w_px: f64,
    inner_h_px: Option<f64>,
    pad: usize,
    overhang: bool,
    // Only positions up to this column and row (to search inside what is
    // already used); row usize::MAX = no row limit.
    cap: Option<(usize, usize)>,
    // Search Sheet::hull instead of the plain occupancy (needs `cap`; not remembered).
    hull: bool,
) -> Option<(usize, usize)> {
    let over = if overhang { OVERHANG as f64 } else { 0.0 };
    // Positions are whole pixels, but the part's far edge is checked exactly.
    let max_x = (inner_w_px - mask.w_px + PX_EPS).floor() + over;
    if max_x < 0.0 {
        return None;
    }
    let mut max_x = max_x as usize;
    let mut y_limit: Option<usize> = match inner_h_px {
        Some(ih) => {
            let yl = (ih - mask.h_px + PX_EPS).floor() + over;
            if yl < 0.0 {
                return None;
            }
            Some(yl as usize)
        }
        None => None,
    };
    if let Some((cx, cy)) = cap {
        max_x = max_x.min(cx);
        if cy != usize::MAX {
            y_limit = Some(y_limit.map_or(cy, |yl| yl.min(cy)));
        }
    }
    let slot = match cap {
        Some((_, cy)) if cy == usize::MAX => 1,
        _ => 0,
    };
    // A capped search can only resume from an earlier one under the same cap.
    let known = match cap {
        _ if hull => None,
        Some((cx, cy)) => match sheet.fits_cap[slot].get(&mi) {
            Some(&(px, py, pos)) if px == cx && py == cy => Some(pos),
            _ => None,
        },
        None => (if overhang { &sheet.fits_over } else { &sheet.fits }).get(&mi).copied(),
    };
    let prev = match known {
        Some(None) => return None,
        Some(Some(p)) => Some(p),
        None => None,
    };
    let top_nest = sheet.top_nest;
    let scan_top = match y_limit {
        Some(yl) => top_nest.min(yl),
        None => top_nest,
    };
    let found = {
    // Whether the mask's longest stretches of cells find room in the rows they
    // would land on (Sheet::free_run): if not, no position in row y is free.
    let free_run = &sheet.free_run;
    let room_in = |y: usize| -> bool {
        let room = |row: usize, len: usize| free_run.get(row).map_or(true, |&r| r == u32::MAX || r as usize >= len);
        room(y + pad + mask.key_row, mask.key_run) && mask.probes.iter().all(|&(r, len)| room(y + pad + r, len))
    };
    let grid: &mut BitGrid = if hull { sheet.hull.as_mut().expect("hull grid") } else { &mut sheet.occ };
    let mut found: Option<(usize, usize)> = None;
    let mut y = 0usize;
    if let Some((px, py)) = prev {
        if room_in(py) {
            grid.ensure_rows(py + pad + mask.h);
            found = scan_row(&*grid, mask, max_x, pad, py, px).map(|x| (x, py));
        }
        y = py + 1;
    }
    while found.is_none() && y <= scan_top {
        let end = (y + mask.st - 1).min(scan_top);
        if !(y..=end).any(|fy| room_in(fy)) {
            y = end + 1;
            continue;
        }
        grid.ensure_rows(end + pad + mask.h);
        let mut x = 0usize;
        while x <= max_x {
            // A cell of the band mask stands for a cell of the mask on every
            // row of the band, so where the band mask's longest stretch has
            // no room, no row of the band has a free position either.
            if mask.band_run > 0 {
                match next_room(&*grid, y + pad + mask.band_row, x + pad + mask.band_col, mask.band_run, false) {
                    Some(c) => x = c - pad - mask.band_col,
                    None => break,
                }
                if x > max_x {
                    break;
                }
            }
            let d = collide(&*grid, &mask.band, x + pad, y + pad);
            if d == 0 {
                // Everything left of x collides on every band row.
                let mut fy = y;
                while fy <= end && found.is_none() {
                    if room_in(fy) {
                        found = scan_row(&*grid, mask, max_x, pad, fy, x).map(|fx| (fx, fy));
                    }
                    fy += 1;
                }
                break;
            }
            x += d;
        }
        y = end + 1;
    }
    found
    };
    if hull {
        return found;
    }
    if let Some((cx, cy)) = cap {
        sheet.fits_cap[slot].insert(mi, (cx, cy, found));
    } else if overhang {
        sheet.fits_over.insert(mi, found);
    } else {
        sheet.fits.insert(mi, found);
    }
    found
}

fn new_sheet(ctx: &NestContext) -> Sheet {
    let mut occ_c = BitGrid::new(ctx.inner_w + 2 * ctx.pad_c + OVERHANG + 1, (ctx.pad_c + 1).max(128));
    // Sheet floor counts as contact.
    for y in 0..=ctx.pad_c {
        let w = occ_c.w;
        occ_c.fill_span(y, 0, w as i64 - 1);
    }
    Sheet {
        occ: BitGrid::new(ctx.inner_w + 2 * ctx.pad + OVERHANG + 1, 128),
        occ_c,
        contact_rows: 0,
        top_nest: 0,
        fits: HashMap::new(),
        fits_cap: [HashMap::new(), HashMap::new()],
        used_w: 0,
        used_h: 0,
        row_lo: Vec::new(),
        row_hi: Vec::new(),
        col_lo: Vec::new(),
        col_hi: Vec::new(),
        hull: None,
        free_run: Vec::new(),
        fits_over: HashMap::new(),
    }
}

/// Keep occ_c's left/right sheet-edge columns marked as rows grow.
fn ensure_contact(sheet: &mut Sheet, rows: usize, pad_c: usize, inner_w: usize) {
    sheet.occ_c.ensure_rows(rows);
    if sheet.contact_rows < sheet.occ_c.h {
        for y in sheet.contact_rows..sheet.occ_c.h {
            let w = sheet.occ_c.w;
            sheet.occ_c.fill_span(y, 0, pad_c as i64);
            sheet.occ_c.fill_span(y, (pad_c + inner_w - 1) as i64, w as i64 - 1);
        }
        sheet.contact_rows = sheet.occ_c.h;
    }
}

/// Best position for any allowed orientation of the part on one sheet: the
/// policy picks among each orientation's lowest-left fit. Returns (mask, x, y).
fn best_on_sheet(ctx: &mut NestContext, pi: usize, sheet: &mut Sheet, overhang: bool) -> Option<(usize, usize, usize)> {
    let policy = ctx.policy;
    let fill = ctx.fill;
    let strip = ctx.sheet_h.is_none() && ctx.opts.sheet_width.is_some();
    let mut sheet_best: Option<(usize, usize, usize)> = None;
    let mut best_contact: i64 = -1;
    let mut best_growth: i64 = i64::MAX;
    let mut best_span: i64 = i64::MAX;
    let rotations = ctx.rotations_for(pi);
    for mir_i in 0..ctx.mirrors.len() {
        let mir = ctx.mirrors[mir_i];
        for &rot in &rotations {
            let Some(mi) = ctx.get_mask(pi, rot, mir) else { continue };
            let (inner_w, pad, pad_c) = (ctx.inner_w, ctx.pad, ctx.pad_c);
            let (inner_w_px, inner_h_px) = (ctx.inner_w_px, ctx.inner_h_px);
            let mask = &ctx.masks[mi];
            // PassSpec.fill: how much a position would add to what the sheet
            // already uses: length for a strip, bounding-box area otherwise.
            let growth = |sheet: &Sheet, x: usize, y: usize| -> i64 {
                let w = sheet.used_w.max(x + mask.w) as i64;
                let h = sheet.used_h.max(y + mask.h) as i64;
                if strip {
                    h - sheet.used_h as i64
                } else {
                    w * h - (sheet.used_w * sheet.used_h) as i64
                }
            };
            let Some(pos) = find_fit(sheet, mi, mask, inner_w_px, inner_h_px, pad, overhang, None, false) else { continue };
            let mut candidates = [Some(pos), None, None, None];
            // The lowest spot may lie outside what is used so far while a hole
            // or gap inside it is free: look for one of those too.
            if fill > 0 && !strip && growth(sheet, pos.0, pos.1) > 0 && sheet.used_w >= mask.w && sheet.used_h >= mask.h {
                let cap = (sheet.used_w - mask.w, sheet.used_h - mask.h);
                candidates[1] = find_fit(sheet, mi, mask, inner_w_px, inner_h_px, pad, false, Some(cap), false);
            }
            // The lowest spot may also be slack beside the nest while a window is free.
            if fill > 0
                && !strip
                && sheet.hull.is_some()
                && sheet.used_w >= mask.w
                && sheet.used_h >= mask.h
                && span_growth(sheet, pos.0, pos.1, mask.w, mask.h) > 0
            {
                let cap = (sheet.used_w - mask.w, sheet.used_h - mask.h);
                candidates[3] = find_fit(sheet, mi, mask, inner_w_px, inner_h_px, pad, false, Some(cap), true);
            }
            // Or one that makes the nest taller but no wider (PassSpec.stack).
            if fill == 2 && !strip && growth(sheet, pos.0, pos.1) > 0 && sheet.used_w >= mask.w {
                let cap = (sheet.used_w - mask.w, usize::MAX);
                candidates[2] = find_fit(sheet, mi, mask, inner_w_px, inner_h_px, pad, false, Some(cap), false);
            }
            for (x, y) in candidates.into_iter().flatten() {
                let g = if fill > 0 { growth(sheet, x, y) } else { 0 };
                if sheet_best.is_some() && g > best_growth {
                    continue;
                }
                let sp = if fill > 0 { span_growth(sheet, x, y, mask.w, mask.h) } else { 0 };
                let c = if policy == Policy::Contact {
                    ensure_contact(sheet, y + pad_c + mask.h, pad_c, inner_w);
                    overlap_count(&sheet.occ_c, &mask.grid, x + pad_c, y + pad_c) as i64
                } else {
                    0
                };
                let better = match sheet_best {
                    None => true,
                    Some((_, bx, by)) => {
                        g < best_growth
                            || sp < best_span
                            || (sp == best_span && (c > best_contact || (c == best_contact && (y < by || (y == by && x < bx)))))
                    }
                };
                if better {
                    sheet_best = Some((mi, x, y));
                    best_contact = c;
                    best_growth = g;
                    best_span = sp;
                }
            }
        }
    }
    sheet_best
}

/// The grid half of a placement pass (RasterEngine in nester.ts): must give
/// the same answers as tsRaster() there.
impl NestContext {
    /// Start a pass with `pool` empty sheets already open.
    pub fn begin_pass(&mut self, policy: Policy, pool: usize, fill: u8) {
        self.policy = policy;
        self.fill = fill;
        self.sheets = Vec::new();
        while self.sheets.len() < pool {
            let sheet = new_sheet(self);
            self.sheets.push(sheet);
        }
    }

    /// The mask a placed part was placed with: (mask, offX, offY, wU, hU), or
    /// None if the instance has no such orientation. maskOf() in nester.ts.
    pub fn mask_of(&mut self, instance: usize, theta: f64, mirror: bool) -> Option<(usize, f64, f64, f64, f64)> {
        let pi = self.instances[instance];
        let rotations = self.rotations_for(pi);
        for mir_i in 0..self.mirrors.len() {
            let mir = self.mirrors[mir_i];
            for &rot in &rotations {
                if let Some(mi) = self.get_mask(pi, rot, mir) {
                    let m = &self.masks[mi];
                    if m.mirror == mirror && (m.theta - theta).abs() < 1e-12 {
                        return Some((mi, m.off_x, m.off_y, m.w_u, m.h_u));
                    }
                }
            }
        }
        None
    }

    /// Mark the pixels [x0, x1) x [y0, y1) of a sheet as taken, with no
    /// spacing around them. block() in nester.ts.
    pub fn block(&mut self, sheet: usize, x0: usize, y0: usize, x1: usize, y1: usize) {
        let (pad, inner_w) = (self.pad, self.inner_w);
        let sheet = &mut self.sheets[sheet];
        let x1 = x1.min(inner_w + OVERHANG);
        if x1 <= x0 || y1 <= y0 {
            return;
        }
        sheet.occ.ensure_rows(y1 + pad);
        let occ_w = sheet.occ.w.min(pad + inner_w + OVERHANG + 1);
        if sheet.free_run.len() < y1 + pad {
            sheet.free_run.resize(y1 + pad, u32::MAX);
        }
        for r in y0 + pad..y1 + pad {
            sheet.occ.fill_span(r, (x0 + pad) as i64, (x1 + pad) as i64 - 1);
            sheet.free_run[r] = longest_run(&sheet.occ, r, pad, occ_w, false) as u32;
        }
        sheet.top_nest = sheet.top_nest.max(y1);
    }

    /// The leftover pieces of one sheet (leftover.rs). `placements`: per part
    /// [part id, mirrored (0/1), cos, sin, tx, ty], the turn given as its
    /// cosine and sine so that both engines use the very same values.
    /// Returns [x, y, w, h, weight] per piece.
    pub fn sheet_leftover(&self, placements: &[f64], w: f64, h: f64, min_share: f64, min_width: f64) -> Vec<f64> {
        let mut parts: Vec<Vec<Vec<GPt>>> = Vec::new();
        for pl in placements.chunks_exact(6) {
            let id = pl[0] as i32;
            let Some(part) = self.parts.iter().find(|p| p.id == id) else { continue };
            let (mirror, cos, sin, tx, ty) = (pl[1] != 0.0, pl[2], pl[3], pl[4], pl[5]);
            parts.push(
                part.rings
                    .iter()
                    .map(|ring| {
                        ring.iter()
                            .map(|p| {
                                let x = if mirror { -p.x } else { p.x };
                                GPt { x: x * cos - p.y * sin + tx, y: x * sin + p.y * cos + ty }
                            })
                            .collect()
                    })
                    .collect(),
            );
        }
        let mut out = Vec::new();
        for piece in stock_leftover(&parts, w, h, min_share, min_width) {
            out.extend_from_slice(&[piece.x, piece.y, piece.w, piece.h, piece.weight]);
        }
        out
    }

    pub fn sheet_count(&self) -> usize {
        self.sheets.len()
    }

    /// Best free position for an instance: on sheet `target` if it fits there,
    /// else on the first sheet with room, else on a new sheet. Does not stamp.
    pub fn place(&mut self, instance: usize, target: Option<usize>, overhang: bool) -> Option<Fit> {
        let pi = self.instances[instance];
        // The sheets are taken out while searching: masks are built on demand,
        // which needs the rest of the context mutably.
        let mut sheets = std::mem::take(&mut self.sheets);
        let mut best: Option<(usize, usize, usize, usize)> = None; // (sheet, mask, x, y)
        if let Some(t) = target {
            if t < sheets.len() {
                if let Some((mi, x, y)) = best_on_sheet(self, pi, &mut sheets[t], overhang) {
                    best = Some((t, mi, x, y));
                }
            }
        }
        let mut si = 0usize;
        while si < sheets.len() && best.is_none() {
            if Some(si) != target {
                if let Some((mi, x, y)) = best_on_sheet(self, pi, &mut sheets[si], overhang) {
                    best = Some((si, mi, x, y));
                }
            }
            si += 1;
        }
        if best.is_none() {
            let mut fits_empty = false;
            let rotations = self.rotations_for(pi);
            for mir_i in 0..self.mirrors.len() {
                for &rot in &rotations {
                    let mir = self.mirrors[mir_i];
                    if self.get_mask(pi, rot, mir).is_some() {
                        fits_empty = true;
                    }
                }
            }
            if fits_empty {
                sheets.push(new_sheet(self));
                let si = sheets.len() - 1;
                if let Some((mi, x, y)) = best_on_sheet(self, pi, &mut sheets[si], overhang) {
                    best = Some((si, mi, x, y));
                }
            }
        }
        self.sheets = sheets;
        best.map(|(sheet, mi, x, y)| {
            let m = &self.masks[mi];
            Fit {
                sheet,
                mask: mi,
                x,
                y,
                part_id: self.parts[pi].id,
                theta: m.theta,
                mirror: m.mirror,
                off_x: m.off_x,
                off_y: m.off_y,
                w_u: m.w_u,
                h_u: m.h_u,
            }
        })
    }

    /// Mark a placed part as occupied. (x, y) is the pixel its bounding-box min
    /// falls into; span_x / span_y say it sits between pixels on that axis and
    /// so also reaches into the pixels one further.
    pub fn stamp(&mut self, sheet: usize, mask: usize, x: usize, y: usize, span_x: bool, span_y: bool) {
        let gap_px = self.gap_px;
        let (pad_c, inner_w) = (self.pad_c, self.inner_w);
        let (fill, pad) = (self.fill, self.pad);
        let contact = self.policy == Policy::Contact;
        if self.masks[mask].dilated.is_none() {
            self.masks[mask].dilated = Some(dilate(&self.masks[mask].grid, gap_px));
        }
        if contact && self.masks[mask].dilated_c.is_none() {
            self.masks[mask].dilated_c = Some(dilate(&self.masks[mask].grid, gap_px + 1));
        }
        let m = &self.masks[mask];
        let sheet = &mut self.sheets[sheet];
        // A part between pixels is covered by its whole-pixel mask at both
        // neighbouring positions.
        for dy in 0..=(span_y as usize) {
            for dx in 0..=(span_x as usize) {
                or_into(&mut sheet.occ, m.dilated.as_ref().unwrap(), x + dx, y + dy);
                if contact {
                    let dc = m.dilated_c.as_ref().unwrap();
                    ensure_contact(sheet, y + dy + dc.h, pad_c, inner_w);
                    or_into(&mut sheet.occ_c, dc, x + dx, y + dy);
                }
            }
        }
        let occ_w = sheet.occ.w.min(pad + inner_w + OVERHANG + 1);
        let end = y + span_y as usize + m.dilated.as_ref().unwrap().h;
        if sheet.free_run.len() < end {
            sheet.free_run.resize(end, u32::MAX);
        }
        for r in y..end {
            sheet.free_run[r] = longest_run(&sheet.occ, r, pad, occ_w, false) as u32;
        }
        sheet.top_nest = sheet.top_nest.max(y + span_y as usize + m.h + gap_px);
        sheet.used_w = sheet.used_w.max(x + span_x as usize + m.w);
        sheet.used_h = sheet.used_h.max(y + span_y as usize + m.h);
        let (x1, y1) = (x + span_x as usize + m.w, y + span_y as usize + m.h);
        span_stamp(&mut sheet.row_lo, &mut sheet.row_hi, y, y1, x, x1);
        span_stamp(&mut sheet.col_lo, &mut sheet.col_hi, x, x1, y, y1);
        if fill > 0 {
            // Sheet::hull: redo every row this stamp touched, spacing halo included.
            let (w, words) = (sheet.occ.w, sheet.occ.words);
            let hull = sheet.hull.get_or_insert_with(|| BitGrid::new(w, 128));
            let end = sheet.used_h.min(y1 + gap_px);
            sheet.occ.ensure_rows(end + pad);
            hull.ensure_rows(end + pad);
            for r in y.saturating_sub(gap_px)..end {
                let row = (r + pad) * words;
                hull.data[row..row + words].copy_from_slice(&sheet.occ.data[row..row + words]);
                let hi = sheet.row_hi.get(r).copied().unwrap_or(0);
                if hi == 0 {
                    hull.fill_span(r + pad, 0, w as i64 - 1);
                } else {
                    hull.fill_span(r + pad, 0, (sheet.row_lo[r] + pad) as i64 - 1);
                    hull.fill_span(r + pad, (hi + pad) as i64, w as i64 - 1);
                }
            }
        }
    }
}

/// A grid-only placement pass, for using the crate without the TypeScript
/// driver: every part stays at the pixel position the search gives it (the
/// app's runPassSpec() additionally slides parts on their exact geometry).
pub fn run_pass<F: FnMut(usize, usize)>(ctx: &mut NestContext, spec: &PassSpec, mut on_progress: F) -> PassResult {
    let total = spec.order.len();
    let pool = spec.assign.as_ref().map_or(0, |a| a.iter().map(|&si| si + 1).max().unwrap_or(0));
    ctx.begin_pass(spec.policy, pool, 0);

    let mut fits: Vec<Fit> = Vec::new();
    let mut failures: Vec<i32> = Vec::new();
    let mut placed_area = 0.0f64;
    for (oi, &ii) in spec.order.iter().enumerate() {
        let pi = ctx.instances[ii];
        let target = spec.assign.as_ref().map(|a| a[oi]);
        match ctx.place(ii, target, false) {
            Some(fit) => {
                ctx.stamp(fit.sheet, fit.mask, fit.x, fit.y, false, false);
                fits.push(fit);
                placed_area += ctx.parts[pi].area;
            }
            None => {
                let id = ctx.parts[pi].id;
                if !failures.contains(&id) {
                    failures.push(id);
                }
            }
        }
        on_progress(oi + 1, total);
    }

    // Per-sheet stats; sheets that ended up empty (possible with `assign`) are
    // dropped and the rest renumbered.
    let mut used: Vec<(f64, f64, u32)> = vec![(0.0, 0.0, 0); ctx.sheet_count()];
    for f in &fits {
        let u = &mut used[f.sheet];
        u.0 = u.0.max(ctx.margin + f.x as f64 * ctx.res + f.w_u);
        u.1 = u.1.max(ctx.margin + f.y as f64 * ctx.res + f.h_u);
        u.2 += 1;
    }
    let mut remap: HashMap<usize, usize> = HashMap::new();
    let mut sheet_infos: Vec<SheetInfo> = Vec::new();
    for (i, u) in used.iter().enumerate() {
        if u.2 > 0 {
            remap.insert(i, sheet_infos.len());
            sheet_infos.push(SheetInfo { used_w: u.0 + ctx.margin, used_h: u.1 + ctx.margin, placed: u.2 });
        }
    }
    let placements: Vec<Placement> = fits
        .iter()
        .map(|f| Placement {
            part_id: f.part_id,
            sheet: remap[&f.sheet],
            theta: f.theta,
            mirror: f.mirror,
            tx: ctx.margin + f.x as f64 * ctx.res - f.off_x,
            ty: ctx.margin + f.y as f64 * ctx.res - f.off_y,
        })
        .collect();
    let mut stock_area = 0.0f64;
    let mut used_area = 0.0f64;
    for s in &sheet_infos {
        stock_area += match ctx.sheet_h {
            Some(sh) => ctx.sheet_w * sh,
            None => (if ctx.opts.sheet_width.is_some() { ctx.sheet_w } else { s.used_w }) * s.used_h,
        };
        used_area += s.used_w * s.used_h;
    }
    PassResult { placements, sheets: sheet_infos, placed_area, stock_area, used_area, failures }
}
