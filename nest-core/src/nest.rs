//! The grid engine: the data types of a nest, the context a nest is run in
//! (sheet sizing, resolution, the instance list, the candidate orders, the
//! cache of rasterized masks) and the grid half of a placement pass: finding
//! where a part fits among what has been stamped so far, and stamping. The
//! pass itself, and everything above it, is in driver.rs.

use crate::grid::{band_mask, collide, dilate, longest_run, next_room, or_into, overlap_count, rasterize, BitGrid, Pt as GPt, PX_EPS};
use crate::leftover::stock_leftover;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::f64::consts::PI;

#[derive(Deserialize, Clone, Copy, Debug, PartialEq)]
pub struct Pt {
    #[serde(deserialize_with = "number_or_nan")]
    pub x: f64,
    #[serde(deserialize_with = "number_or_nan")]
    pub y: f64,
}

/// A coordinate from JSON, where a broken one (NaN, infinite) arrives as
/// null: JSON has no way to write those, and the nester has to survive them.
fn number_or_nan<'de, D: serde::Deserializer<'de>>(deserializer: D) -> Result<f64, D::Error> {
    Ok(Option::<f64>::deserialize(deserializer)?.unwrap_or(f64::NAN))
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

impl NestPart {
    /// A part from its outlines, in any units and anywhere in the plane:
    /// `rings` are closed outlines (the outer one and any holes, in any order
    /// and direction; a ring inside an even number of others bounds material),
    /// `opens` open polylines that travel with the part. Size and area are
    /// worked out here. `count` copies are nested.
    pub fn new(id: i32, rings: Vec<Vec<Pt>>, opens: Vec<Vec<Pt>>, count: u32) -> NestPart {
        let (mut min_x, mut min_y, mut max_x, mut max_y) = (f64::INFINITY, f64::INFINITY, f64::NEG_INFINITY, f64::NEG_INFINITY);
        for p in rings.iter().chain(opens.iter()).flatten() {
            min_x = min_x.min(p.x);
            min_y = min_y.min(p.y);
            max_x = max_x.max(p.x);
            max_y = max_y.max(p.y);
        }
        let shoelace = |ring: &[Pt]| -> f64 {
            let mut sum = 0.0;
            for i in 0..ring.len() {
                let (a, b) = (ring[i], ring[(i + 1) % ring.len()]);
                sum += a.x * b.y - b.x * a.y;
            }
            (sum / 2.0).abs()
        };
        let inside = |p: Pt, ring: &[Pt]| -> bool {
            let mut hit = false;
            for i in 0..ring.len() {
                let (a, b) = (ring[i], ring[(i + ring.len() - 1) % ring.len()]);
                if ((a.y > p.y) != (b.y > p.y)) && p.x < ((b.x - a.x) * (p.y - a.y)) / (b.y - a.y) + a.x {
                    hit = !hit;
                }
            }
            hit
        };
        let mut area = 0.0;
        for (i, ring) in rings.iter().enumerate() {
            if ring.is_empty() {
                continue;
            }
            let depth = rings.iter().enumerate().filter(|(j, other)| *j != i && inside(ring[0], other)).count();
            area += if depth % 2 == 0 { shoelace(ring) } else { -shoelace(ring) };
        }
        let (width, height) = if min_x.is_finite() { (max_x - min_x, max_y - min_y) } else { (0.0, 0.0) };
        NestPart { id, rings, opens, width, height, area, count }
    }
}

#[derive(Deserialize, Clone, Default)]
#[serde(rename_all = "camelCase")]
pub struct NestOptions {
    /// Minimum distance between parts (0 = parts may touch / share cut lines).
    pub gap: f64,
    /// Clearance from sheet edges.
    pub margin: f64,
    /// Grid resolution in drawing units per pixel; None = chosen from the
    /// sheet and part sizes. Positions are exact either way; a finer grid
    /// finds tighter spots and takes longer.
    pub resolution: Option<f64>,
    /// Sheet width incl. margins; None = no sheet: a compact, roughly square nest.
    pub sheet_width: Option<f64>,
    /// Sheet height incl. margins: parts that do not fit go onto further
    /// sheets. None with a width = a strip of that width, as long as needed.
    pub sheet_height: Option<f64>,
    /// Allowed rotation step in degrees (0 = no rotation).
    pub rotation_step: f64,
    /// Also try mirrored placements.
    pub mirror: bool,
    /// Use the rotation steps only: no squared-up orientation for parts drawn askew.
    #[serde(default)]
    pub exact_rotations: bool,
    /// The smallest leftover worth keeping, as a share of the stock (default 0.03).
    #[serde(default)]
    pub min_offcut: Option<f64>,
    /// The narrowest leftover worth keeping, as a share of the stock's short side (default 0.1).
    #[serde(default)]
    pub min_offcut_width: Option<f64>,
    /// How leftover pieces compare: "larger" (default), "balanced" or "total".
    #[serde(default)]
    pub offcuts: Option<String>,
    /// With gap 0, what decides: "shared" (default: shared cut line weighed
    /// against the leftover, see driver::SHARED_WORTH) or "leftover" (the
    /// leftover first, shared cut line only between equals).
    #[serde(default)]
    pub prefer: Option<String>,
    /// Off by default: after the search, this many moves of push-apart
    /// (squeeze.rs), a slow mode that shortens a strip further, or without a
    /// sheet makes the nest's bounding box smaller; it does nothing on
    /// fixed-size sheets ("Tighten the nest" in the app, which runs it in
    /// chunks on a worker).
    #[serde(default)]
    pub squeeze: Option<u64>,
    /// With `squeeze`: that many runs of it, each with its own seed and the
    /// full budget, keeping the best (squeeze::squeeze_runs). Default 1; the
    /// app makes squeeze::TIGHTEN_RUNS, one per worker.
    #[serde(default)]
    pub squeeze_runs: Option<u32>,
}

/// One greedy placement pass: an instance order, a
/// position policy, optionally a target sheet per order entry, and how parts
/// are positioned and where they prefer to go.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PassSpec {
    pub order: Vec<usize>,
    pub policy: Policy,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub assign: Option<Vec<usize>>,
    /// Slide each part into its exact position as soon as it is placed.
    #[serde(default)]
    pub settle: Option<bool>,
    /// Prefer a position inside what the sheet already uses.
    #[serde(default)]
    pub fill: Option<bool>,
    /// With `fill`: also consider stacking squarely on what is there.
    #[serde(default)]
    pub stack: Option<bool>,
    /// Between orientations that fit a spot equally well, take the one with
    /// the part's weight lower, then further left, instead of the first of
    /// the part's orientations: the open side of a frame or a C then faces the
    /// room still free, however the part was drawn.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub level: Option<bool>,
}

#[derive(Serialize, Deserialize, Clone, Copy, PartialEq, Debug)]
pub enum Policy {
    #[serde(rename = "bl")]
    Bl,
    #[serde(rename = "contact")]
    Contact,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Placement {
    pub part_id: i32,
    pub sheet: usize,
    pub theta: f64,
    pub mirror: bool,
    pub tx: f64,
    pub ty: f64,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SheetInfo {
    pub used_w: f64,
    pub used_h: f64,
    pub placed: u32,
}

/// Outcome of one pass: enough to compare passes
/// and to build the final result from the winner.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PassResult {
    pub placements: Vec<Placement>,
    pub sheets: Vec<SheetInfo>,
    pub placed_area: f64,
    pub stock_area: f64,
    /// Sum of per-sheet used bounding areas.
    pub used_area: f64,
    /// The reusable free stock, as a score (leftover.rs).
    pub leftover_score: f64,
    /// Gap 0: length of cut line the parts share, in stock short sides; else 0.
    pub shared_cut: f64,
    /// Gap 0 and shared cut line preferred: it is weighed against the leftover.
    pub shared_first: bool,
    /// With shared_first: what a stock short side of shared cut line is worth
    /// in leftover score (see better_pass()).
    #[serde(default)]
    pub shared_worth: f64,
    pub failures: Vec<i32>,
    /// Fixed-size sheets: how far the parts' boxes reach across rows and columns.
    pub span_area: f64,
    pub settle: bool,
    pub fill: bool,
    pub stack: bool,
    /// PassSpec.level, as the pass was run.
    #[serde(default)]
    pub level: bool,
}

/// Pixels past the sheet's far edges an overhang search may reach.
const OVERHANG: usize = 2;

/// Most grid cells along either side of the sheet.
const MAX_GRID: f64 = 8000.0;

pub(crate) struct Mask {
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
    band_rows: usize,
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
    /// The mask's centre of mass, as sums over its cells of y and of x times
    /// the cell count's inverse: (height, then offset from the left). Decides
    /// between orientations that fit the same spot equally well.
    mass: (f64, f64),
}

/// How many extra rows of a mask find_fit() checks for room (Mask::probes).
const PROBES: usize = 8;

/// The row of `grid` (h rows, w columns) with the longest stretch of set
/// cells: (row, start column, length); the first such row, (0, 0, 0) if none.
fn key_run(grid: &BitGrid, w: usize, h: usize) -> (usize, usize, usize) {
    let (mut row, mut run) = (0usize, 0usize);
    for y in 0..h {
        let len = longest_run(grid, y, 0, w, true);
        if len > run {
            run = len;
            row = y;
        }
    }
    let col = if run > 0 { next_room(grid, row, 0, run, true).unwrap_or(0) } else { 0 };
    (row, col, run)
}

pub(crate) struct Sheet {
    occ: BitGrid,
    occ_c: BitGrid,
    contact_rows: usize,
    /// First empty nest-space row (px): all rows >= top_nest are guaranteed free.
    top_nest: usize,
    /// Last find_fit() result per mask index.
    fits: HashMap<usize, Option<(usize, usize)>>,
    /// The same for searches that may overhang the sheet's far edges.
    fits_over: HashMap<usize, Option<(usize, usize)>>,
    /// The same for searches capped to what the sheet already uses, with the
    /// cap they ran under: (cap x, cap y, result). One per kind of cap:
    /// [0] inside the used box, [1] its width only (cap y = usize::MAX).
    fits_cap: [HashMap<usize, (usize, usize, Option<(usize, usize)>)>; 2],
    /// Pixel extent of what has been stamped.
    used_w: usize,
    used_h: usize,
    /// Per pixel row / column: the first and one-past-last cell any stamped
    /// part's box covers (hi 0 = nothing there). See span_growth().
    row_lo: Vec<usize>,
    row_hi: Vec<usize>,
    col_lo: Vec<usize>,
    col_hi: Vec<usize>,
    /// Fill passes: the occupancy grid with, in every row, everything outside
    /// [row_lo, row_hi) marked occupied too.
    hull: Option<BitGrid>,
    /// Per occupancy row a stamp has touched: its longest unbroken free
    /// stretch (u32::MAX = untouched). A mask fits nowhere in a row where its own
    /// longest stretch (Mask::key_run) finds no room, so find_fit() skips such rows.
    free_run: Vec<u32>,
}

/// How much wider the nest gets row by row, and taller column by column, with
/// a w x h box at (x, y). A spot in a frame's window adds nothing; the slack
/// beside a staggered frame does, and is better left joined to the offcut.
fn span_growth(sheet: &Sheet, x: usize, y: usize, w: usize, h: usize) -> i64 {
    let line_growth = |lo: &[usize], hi: &[usize], i: usize, start: usize, len: usize| -> i64 {
        let cur_hi = hi.get(i).copied().unwrap_or(0);
        if cur_hi == 0 {
            len as i64
        } else {
            let cur_lo = lo[i];
            (cur_hi.max(start + len) - cur_lo.min(start)) as i64 - (cur_hi - cur_lo) as i64
        }
    };
    let mut sum = 0i64;
    for row in y..y + h {
        sum += line_growth(&sheet.row_lo, &sheet.row_hi, row, x, w);
    }
    for col in x..x + w {
        sum += line_growth(&sheet.col_lo, &sheet.col_hi, col, y, h);
    }
    sum
}

/// Record a stamped box in the per-row / per-column extents.
fn span_stamp(lo: &mut Vec<usize>, hi: &mut Vec<usize>, from: usize, to: usize, start: usize, end: usize) {
    if hi.len() < to {
        hi.resize(to, 0);
        lo.resize(to, 0);
    }
    for i in from..to {
        lo[i] = if hi[i] == 0 { start } else { lo[i].min(start) };
        hi[i] = hi[i].max(end);
    }
}

/// Where the grid search put a part.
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
    pub(crate) opts: NestOptions,
    pub(crate) rotations: Vec<f64>,
    pub(crate) mirrors: Vec<bool>,
    pub(crate) margin: f64,
    pub(crate) sheet_w: f64,
    pub(crate) sheet_h: Option<f64>,
    pub(crate) res: f64,
    pub(crate) scale: f64,
    pub(crate) inner_w_u: f64,
    pub(crate) inner_h_u: Option<f64>,
    pub(crate) total_area: f64,
    /// Ids of parts left out because a coordinate of theirs is not a number.
    pub(crate) broken: Vec<i32>,
    /// Candidate placement orders as indices into `instances`.
    pub(crate) orders: Vec<Vec<usize>>,
    /// Instances that are mostly empty inside and the rest, both biggest first.
    pub(crate) containers: Vec<usize>,
    pub(crate) fillers: Vec<usize>,
    /// The pass in progress: PassSpec.level.
    pub(crate) level: bool,
    /// Grid columns covering the usable width (the last one may be partial).
    pub(crate) inner_w: usize,
    /// Exact usable width / height in pixels.
    pub(crate) inner_w_px: f64,
    pub(crate) inner_h_px: Option<f64>,
    pub(crate) gap_px: usize,
    pub(crate) pad: usize,
    pub(crate) pad_c: usize,
    /// Placement instances (one entry per copy, referencing `parts`), biggest first.
    pub(crate) instances: Vec<usize>,
    pub(crate) parts: Vec<NestPart>,
    pub(crate) mask_cache: HashMap<(i32, u64, bool), Option<usize>>,
    /// The distinct masks built so far for each part id (see get_mask).
    pub(crate) part_masks: HashMap<i32, Vec<usize>>,
    pub(crate) masks: Vec<Mask>,
    pub(crate) part_rotations: HashMap<i32, Vec<f64>>,
    /// The pass in progress (begin_pass / place / stamp).
    pub(crate) policy: Policy,
    /// The pass in progress: 0 = no fill, 1 = PassSpec.fill, 2 = with PassSpec.stack.
    pub(crate) fill: u8,
    pub(crate) sheets: Vec<Sheet>,
}

impl NestContext {
    /// Build the shared per-nest context; None when there is nothing to place.
    /// `part_rotations`: each part's own allowed orientations in degrees, by
    /// part id; a part without an entry uses the rotation steps. See
    /// with_own_rotations() to have them worked out.
    pub fn new(parts: Vec<NestPart>, opts: NestOptions, part_rotations: HashMap<i32, Vec<f64>>) -> Option<NestContext> {
        // A part with a coordinate that is not a number cannot be placed: it
        // is left out here and reported as a failure by finalize().
        let sound = |part: &NestPart| {
            part.width.is_finite() && part.height.is_finite() && part.area.is_finite() && part.rings.iter().chain(part.opens.iter()).flatten().all(|q| q.x.is_finite() && q.y.is_finite())
        };
        let broken: Vec<i32> = parts.iter().filter(|p| p.count > 0 && !sound(p)).map(|p| p.id).collect();
        let usable: Vec<NestPart> = parts
            .into_iter()
            .filter(|p| p.count > 0 && (!p.rings.is_empty() || !p.opens.is_empty()) && sound(p))
            .collect();
        if usable.is_empty() {
            return None;
        }
        let mut rotations = vec![0.0f64];
        if opts.rotation_step > 0.0 {
            // Accumulated, not multiplied: results depend on these exact values.
            let mut angle = opts.rotation_step;
            while angle < 360.0 - 1e-9 {
                rotations.push(angle);
                angle += opts.rotation_step;
            }
        }
        let mirrors: Vec<bool> = if opts.mirror { vec![false, true] } else { vec![false] };

        let mut max_part_min_w = 0.0f64;
        let mut min_part_dim = f64::INFINITY;
        let mut total_area = 0.0f64;
        for part in &usable {
            let mut best = f64::INFINITY;
            for &rot in part_rotations.get(&part.id).unwrap_or(&rotations) {
                let (w, _h) = oriented_bbox(part, rot * PI / 180.0);
                if w < best {
                    best = w;
                }
            }
            max_part_min_w = max_part_min_w.max(best);
            min_part_dim = min_part_dim.min(part.width.min(part.height));
            total_area += part.area * part.count as f64;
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
        // Cap the grid at MAX_GRID cells along the sheet.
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

        // Instance list, biggest first (a stable sort: PassSpec orders index into it).
        let mut instances: Vec<usize> = Vec::new();
        for (part_index, part) in usable.iter().enumerate() {
            for _ in 0..part.count {
                instances.push(part_index);
            }
        }
        // A part drawn askew (one that gets a squared-up orientation, see
        // part_orientations()) is measured by its smallest bounding box, not
        // by the box it happens to have on the drawing: (area, longer side,
        // the latter rounded so that copies drawn at different angles count as
        // equally long).
        let boxes: Vec<(f64, f64)> = usable
            .iter()
            .map(|part| {
                let (_, area, long) = min_box(part);
                if part_orientations(part, &rotations, &opts).len() > rotations.len() { (area, (long * 1e6).round() / 1e6) } else { (part.width * part.height, part.width.max(part.height)) }
            })
            .collect();
        // Among parts of one area the longer goes first.
        let long_side: Vec<f64> = boxes.iter().map(|b| b.1).collect();
        instances.sort_by(|&a, &b| usable[b].area.partial_cmp(&usable[a].area).unwrap().then(long_side[b].partial_cmp(&long_side[a]).unwrap()));

        // Placement orders: plain biggest-first, plus orders that lead with
        // mostly-empty parts so that others can nest into them.
        // "Mostly empty" is judged on that box too: a solid part drawn askew
        // has a big box on the drawing and is no container.
        let void_of = |part_index: usize| (boxes[part_index].0 - usable[part_index].area).max(0.0);
        let is_container_at = |part_index: usize| void_of(part_index) >= usable[part_index].area;
        let could_nest = (0..usable.len()).filter(|&container| is_container_at(container)).any(|container| {
            usable[container].count > 1 || usable.iter().enumerate().any(|(part_index, part)| part_index != container && part.area <= void_of(container))
        });
        let base: Vec<usize> = (0..instances.len()).collect();
        let nesting = instances.len() > 1 && could_nest;
        let containers: Vec<usize> =
            if nesting { base.iter().copied().filter(|&i| is_container_at(instances[i])).collect() } else { Vec::new() };
        let fillers: Vec<usize> =
            if nesting { base.iter().copied().filter(|&i| !is_container_at(instances[i])).collect() } else { Vec::new() };
        let mut orders: Vec<Vec<usize>> = vec![base];
        for k in [containers.len(), 1, 2] {
            if let Some(order) = lead_order(&containers, &fillers, k) {
                add_order(&usable, &instances, &mut orders, order);
            }
        }

        Some(NestContext {
            opts,
            rotations,
            mirrors,
            margin,
            sheet_w,
            sheet_h,
            res,
            scale,
            inner_w_u,
            inner_h_u,
            total_area,
            broken,
            orders,
            containers,
            fillers,
            level: false,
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

    /// The same, with each part's orientations worked out here
    /// (part_orientations) instead of handed in.
    pub fn with_own_rotations(parts: Vec<NestPart>, opts: NestOptions) -> Option<NestContext> {
        let mut rotations = vec![0.0f64];
        if opts.rotation_step > 0.0 {
            let mut angle = opts.rotation_step;
            while angle < 360.0 - 1e-9 {
                rotations.push(angle);
                angle += opts.rotation_step;
            }
        }
        let by_id = parts
            .iter()
            .filter(|p| p.count > 0 && (!p.rings.is_empty() || !p.opens.is_empty()))
            .map(|p| (p.id, part_orientations(p, &rotations, &opts)))
            .collect();
        NestContext::new(parts, opts, by_id)
    }

    /// The orientations part `part_index` may take, in degrees.
    pub(crate) fn rotations_for(&self, part_index: usize) -> Vec<f64> {
        self.part_rotations.get(&self.parts[part_index].id).unwrap_or(&self.rotations).clone()
    }

    /// The grid resolution in use, in drawing units per pixel.
    pub fn resolution(&self) -> f64 {
        self.res
    }

    /// The orientations a part may take, in degrees (empty for an unknown id).
    pub fn rotations_of(&self, part_id: i32) -> Vec<f64> {
        match self.parts.iter().position(|p| p.id == part_id) {
            Some(part_index) => self.rotations_for(part_index),
            None => Vec::new(),
        }
    }

    /// How many distinct orientations of a part have been rasterized so far
    /// (a symmetric part looks the same in several, which are scanned once).
    pub fn mask_count(&self, part_id: i32) -> usize {
        self.part_masks.get(&part_id).map_or(0, |masks| masks.len())
    }

    pub fn instance_count(&self) -> usize {
        self.instances.len()
    }

    fn get_mask(&mut self, part_index: usize, rot: f64, mirrored: bool) -> Option<usize> {
        let key = (self.parts[part_index].id, rot.to_bits(), mirrored);
        if let Some(cached) = self.mask_cache.get(&key) {
            return *cached;
        }
        let mut built = build_mask(&self.parts[part_index], rot * PI / 180.0, mirrored, self.scale);
        if let Some(mask) = &built {
            if mask.w_px > self.inner_w_px + PX_EPS || self.inner_h_px.map_or(false, |inner_h| mask.h_px > inner_h + PX_EPS) {
                built = None;
            }
        }
        // An orientation whose mask and size repeat an earlier one of the same
        // part would find the same fit and lose the tie: drop it.
        let id = self.parts[part_index].id;
        if let Some(mask) = &built {
            let dup = self.part_masks.get(&id).map_or(false, |earlier| earlier.iter().any(|&other| same_mask(&self.masks[other], mask)));
            if dup {
                built = None;
            }
        }
        let mask_index = built.map(|mask| {
            self.masks.push(mask);
            self.masks.len() - 1
        });
        if let Some(index) = mask_index {
            self.part_masks.entry(id).or_default().push(index);
        }
        self.mask_cache.insert(key, mask_index);
        mask_index
    }
}

/// The order that places `lead` containers first, then everything else, then
/// the remaining containers; None if there are not that many containers.
pub(crate) fn lead_order(containers: &[usize], fillers: &[usize], lead: usize) -> Option<Vec<usize>> {
    if lead < 1 || lead > containers.len() {
        return None;
    }
    Some([&containers[..lead], fillers, &containers[lead..]].concat())
}

/// Add an order unless it places the same parts in the same sequence as one already there.
pub(crate) fn add_order(parts: &[NestPart], instances: &[usize], orders: &mut Vec<Vec<usize>>, order: Vec<usize>) {
    let same = |existing: &Vec<usize>| order.iter().enumerate().all(|(i, &entry)| parts[instances[entry]].id == parts[instances[existing[i]]].id);
    if !orders.iter().any(same) {
        orders.push(order);
    }
}

/// A squared-up orientation is added when it shrinks a part's bounding box to
/// this share of what the rotation steps manage, or less.
const SQUARE_UP_GAIN: f64 = 0.9;

/// A part's allowed orientations in degrees: the rotation steps, plus, for a
/// part drawn askew, the angle at which its bounding box is smallest and the
/// three quarter turns from there.
pub fn part_orientations(part: &NestPart, rotations: &[f64], opts: &NestOptions) -> Vec<f64> {
    if opts.exact_rotations || opts.rotation_step <= 0.0 || opts.rotation_step > 90.0 {
        return rotations.to_vec();
    }
    let (angle, area) = min_box_angle(part);
    let mut step_area = f64::INFINITY;
    for &rot in rotations {
        let (w, h) = oriented_bbox(part, rot * PI / 180.0);
        step_area = step_area.min(w * h);
    }
    if area > step_area * SQUARE_UP_GAIN {
        return rotations.to_vec();
    }
    let mut out = rotations.to_vec();
    for quarter in [0.0, 90.0, 180.0, 270.0] {
        // JavaScript's %, which keeps the sign of the dividend, twice over.
        out.push((((angle + quarter) % 360.0) + 360.0) % 360.0);
    }
    out
}

/// The rotation (degrees) that makes a part's bounding box smallest, and that
/// box's area: one of the turns that level an edge of the convex hull.
fn min_box_angle(part: &NestPart) -> (f64, f64) {
    let (angle, area, _) = min_box(part);
    (angle, area)
}

/// min_box_angle(), and the longer side of that box.
fn min_box(part: &NestPart) -> (f64, f64, f64) {
    let pts: Vec<Pt> = part.rings.iter().chain(part.opens.iter()).flatten().copied().collect();
    if pts.len() < 3 {
        return (0.0, part.width * part.height, part.width.max(part.height));
    }
    let mut best_long = part.width.max(part.height);
    let hull = convex_hull(&pts);
    let mut best_area = f64::INFINITY;
    let mut best = 0.0;
    for i in 0..hull.len() {
        let a = hull[i];
        let b = hull[(i + 1) % hull.len()];
        let turn = -(b.y - a.y).atan2(b.x - a.x);
        let cos = crate::trig::cos(turn);
        let sin = crate::trig::sin(turn);
        let (mut min_x, mut min_y, mut max_x, mut max_y) = (f64::INFINITY, f64::INFINITY, f64::NEG_INFINITY, f64::NEG_INFINITY);
        for corner in &hull {
            let x = corner.x * cos - corner.y * sin;
            let y = corner.x * sin + corner.y * cos;
            if x < min_x {
                min_x = x;
            }
            if x > max_x {
                max_x = x;
            }
            if y < min_y {
                min_y = y;
            }
            if y > max_y {
                max_y = y;
            }
        }
        let area = (max_x - min_x) * (max_y - min_y);
        if area < best_area - 1e-9 {
            best_area = area;
            best = (turn * 180.0) / PI;
            best_long = (max_x - min_x).max(max_y - min_y);
        }
    }
    (best, best_area, best_long)
}

/// The convex hull of points (Andrew's monotone chain), anticlockwise.
pub(crate) fn convex_hull(pts: &[Pt]) -> Vec<Pt> {
    let mut sorted = pts.to_vec();
    sorted.sort_by(|a, b| {
        let diff = if a.x - b.x != 0.0 { a.x - b.x } else { a.y - b.y };
        diff.partial_cmp(&0.0).unwrap_or(std::cmp::Ordering::Equal)
    });
    let cross = |o: Pt, a: Pt, b: Pt| (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);
    let half = |list: &[Pt]| -> Vec<Pt> {
        let mut out: Vec<Pt> = Vec::new();
        for &point in list {
            while out.len() >= 2 && cross(out[out.len() - 2], out[out.len() - 1], point) <= 0.0 {
                out.pop();
            }
            out.push(point);
        }
        out.pop();
        out
    };
    let mut hull = half(&sorted);
    sorted.reverse();
    hull.extend(half(&sorted));
    hull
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

pub(crate) fn oriented_bbox(part: &NestPart, theta: f64) -> (f64, f64) {
    let cos = crate::trig::cos(theta);
    let sin = crate::trig::sin(theta);
    let mut min_x = f64::INFINITY;
    let mut min_y = f64::INFINITY;
    let mut max_x = f64::NEG_INFINITY;
    let mut max_y = f64::NEG_INFINITY;
    let mut visit = |pt: &Pt| {
        let x = pt.x * cos - pt.y * sin;
        let y = pt.x * sin + pt.y * cos;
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
    for ring in &part.rings {
        for pt in ring {
            visit(pt);
        }
    }
    for open in &part.opens {
        for pt in open {
            visit(pt);
        }
    }
    if !min_x.is_finite() {
        return (0.0, 0.0);
    }
    (max_x - min_x, max_y - min_y)
}

fn build_mask(part: &NestPart, theta: f64, mirror: bool, scale: f64) -> Option<Mask> {
    let cos = crate::trig::cos(theta);
    let sin = crate::trig::sin(theta);
    let transform = |pt: &Pt| -> GPt {
        let x = if mirror { -pt.x } else { pt.x };
        GPt { x: x * cos - pt.y * sin, y: x * sin + pt.y * cos }
    };
    let mut min_x = f64::INFINITY;
    let mut min_y = f64::INFINITY;
    let mut max_x = f64::NEG_INFINITY;
    let mut max_y = f64::NEG_INFINITY;
    let mut rings: Vec<Vec<GPt>> = part.rings.iter().map(|ring| ring.iter().map(&transform).collect()).collect();
    let mut opens: Vec<Vec<GPt>> = part.opens.iter().map(|open| open.iter().map(&transform).collect()).collect();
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
    let band_rows = (w.min(h) / 6).clamp(1, 8);
    let band = band_mask(&grid, band_rows);
    let (key_row, key_col, key_run_len) = key_run(&grid, w, h);
    let (band_row, band_col, band_run) = key_run(&band, w, h);
    let mut probes: Vec<(usize, usize)> = Vec::new();
    for k in 0..PROBES {
        let row = (2 * k + 1) * h / (2 * PROBES);
        if row != key_row && probes.last().map_or(true, |probe| probe.0 != row) {
            probes.push((row, longest_run(&grid, row, 0, w, true)));
        }
    }
    let mass = {
        let (mut cells, mut sum_x, mut sum_y) = (0u64, 0u64, 0u64);
        for y in 0..h {
            for x in 0..w {
                if grid.get(x as i64, y as i64) == 1 {
                    cells += 1;
                    sum_x += x as u64;
                    sum_y += y as u64;
                }
            }
        }
        if cells > 0 { (sum_y as f64 / cells as f64, sum_x as f64 / cells as f64) } else { (0.0, 0.0) }
    };
    Some(Mask {
        mass,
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
        band_rows,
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
            Some(room_col) => x = room_col - pad - mask.key_col,
            None => return None,
        }
        if x > max_x {
            return None;
        }
        let skip = collide(occ, &mask.grid, x + pad, y + pad);
        if skip == 0 {
            return Some(x);
        }
        x += skip;
    }
    None
}

/// Bottom-left first fit: the lowest row, then leftmost column, where the mask
/// is free. Rows go in bands of mask.band_rows: sweeping the band mask proves every
/// position it rejects collides on all rows of the band, and a band with any
/// free position is refined row by row. collide()'s skip distances only jump
/// over positions proven to collide, so narrow slots are never skipped over.
/// Row top_nest is always free at x = 0, so the scan ends there at the latest.
/// Resumes from the mask's previous fit on this sheet (see `Sheet::fits`).
/// With `overhang` the position may reach OVERHANG pixels past the far edges.
/// Only reads the sheet: the grids must already have the rows it reads
/// (ensure_search_rows), and what it found is returned to be remembered
/// (FitMemo::remember), so that several searches can run at once.
fn search_fit(
    sheet: &Sheet,
    mask_index: usize,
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
) -> (Option<(usize, usize)>, FitMemo) {
    let overhang_px = if overhang { OVERHANG as f64 } else { 0.0 };
    // Positions are whole pixels, but the part's far edge is checked exactly.
    let max_x = (inner_w_px - mask.w_px + PX_EPS).floor() + overhang_px;
    if max_x < 0.0 {
        return (None, FitMemo::Nothing);
    }
    let mut max_x = max_x as usize;
    let mut y_limit: Option<usize> = match inner_h_px {
        Some(inner_h) => {
            let max_y = (inner_h - mask.h_px + PX_EPS).floor() + overhang_px;
            if max_y < 0.0 {
                return (None, FitMemo::Nothing);
            }
            Some(max_y as usize)
        }
        None => None,
    };
    if let Some((cap_x, cap_y)) = cap {
        max_x = max_x.min(cap_x);
        if cap_y != usize::MAX {
            y_limit = Some(y_limit.map_or(cap_y, |limit| limit.min(cap_y)));
        }
    }
    let slot = match cap {
        Some((_, cap_y)) if cap_y == usize::MAX => 1,
        _ => 0,
    };
    // A capped search can only resume from an earlier one under the same cap.
    let known = match cap {
        _ if hull => None,
        Some((cap_x, cap_y)) => match sheet.fits_cap[slot].get(&mask_index) {
            Some(&(known_cap_x, known_cap_y, pos)) if known_cap_x == cap_x && known_cap_y == cap_y => Some(pos),
            _ => None,
        },
        None => (if overhang { &sheet.fits_over } else { &sheet.fits }).get(&mask_index).copied(),
    };
    let prev = match known {
        Some(None) => return (None, FitMemo::Nothing),
        Some(Some(pos)) => Some(pos),
        None => None,
    };
    let top_nest = sheet.top_nest;
    let scan_top = match y_limit {
        Some(limit) => top_nest.min(limit),
        None => top_nest,
    };
    let found = {
    // Whether the mask's longest stretches of cells find room in the rows they
    // would land on (Sheet::free_run): if not, no position in row y is free.
    let free_run = &sheet.free_run;
    let room_in = |y: usize| -> bool {
        let room = |row: usize, len: usize| free_run.get(row).map_or(true, |&run| run == u32::MAX || run as usize >= len);
        room(y + pad + mask.key_row, mask.key_run) && mask.probes.iter().all(|&(row, len)| room(y + pad + row, len))
    };
    let grid: &BitGrid = if hull { sheet.hull.as_ref().expect("hull grid") } else { &sheet.occ };
    let mut found: Option<(usize, usize)> = None;
    let mut y = 0usize;
    if let Some((prev_x, prev_y)) = prev {
        if room_in(prev_y) {
            found = scan_row(grid, mask, max_x, pad, prev_y, prev_x).map(|x| (x, prev_y));
        }
        y = prev_y + 1;
    }
    while found.is_none() && y <= scan_top {
        let end = (y + mask.band_rows - 1).min(scan_top);
        if !(y..=end).any(|row| room_in(row)) {
            y = end + 1;
            continue;
        }
        let mut x = 0usize;
        while x <= max_x {
            // A cell of the band mask stands for a cell of the mask on every
            // row of the band, so where the band mask's longest stretch has
            // no room, no row of the band has a free position either.
            if mask.band_run > 0 {
                match next_room(grid, y + pad + mask.band_row, x + pad + mask.band_col, mask.band_run, false) {
                    Some(room_col) => x = room_col - pad - mask.band_col,
                    None => break,
                }
                if x > max_x {
                    break;
                }
            }
            let skip = collide(grid, &mask.band, x + pad, y + pad);
            if skip == 0 {
                // Everything left of x collides on every band row.
                let mut row = y;
                while row <= end && found.is_none() {
                    if room_in(row) {
                        found = scan_row(grid, mask, max_x, pad, row, x).map(|fit_x| (fit_x, row));
                    }
                    row += 1;
                }
                break;
            }
            x += skip;
        }
        y = end + 1;
    }
    found
    };
    let memo = if hull {
        FitMemo::Nothing
    } else if let Some((cap_x, cap_y)) = cap {
        FitMemo::Capped { slot, mask_index, cap_x, cap_y, found }
    } else {
        FitMemo::Plain { overhang, mask_index, found }
    };
    (found, memo)
}

/// What a fit search found, for the sheet's memory of where each mask fitted
/// last (Sheet::fits and the like), so that the next search resumes there.
enum FitMemo {
    Nothing,
    Plain { overhang: bool, mask_index: usize, found: Option<(usize, usize)> },
    Capped { slot: usize, mask_index: usize, cap_x: usize, cap_y: usize, found: Option<(usize, usize)> },
}

impl FitMemo {
    fn remember(self, sheet: &mut Sheet) {
        match self {
            FitMemo::Nothing => {}
            FitMemo::Plain { overhang, mask_index, found } => {
                (if overhang { &mut sheet.fits_over } else { &mut sheet.fits }).insert(mask_index, found);
            }
            FitMemo::Capped { slot, mask_index, cap_x, cap_y, found } => {
                sheet.fits_cap[slot].insert(mask_index, (cap_x, cap_y, found));
            }
        }
    }
}

/// Make the sheet's grids tall enough for any search of a mask `mask_h` rows
/// high: a search reads no row past the top of the nest plus the mask and the
/// padding (a resumed search starts at or below the top, and the scan stops
/// there). The rows added are empty, so this changes no answer.
fn ensure_search_rows(sheet: &mut Sheet, pad: usize, mask_h: usize) {
    let rows = sheet.top_nest + pad + mask_h + 1;
    sheet.occ.ensure_rows(rows);
    if let Some(hull) = sheet.hull.as_mut() {
        hull.ensure_rows(rows);
    }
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
fn best_on_sheet(ctx: &mut NestContext, part_index: usize, sheet: &mut Sheet, overhang: bool) -> Option<(usize, usize, usize)> {
    let policy = ctx.policy;
    let fill = ctx.fill;
    let strip = ctx.sheet_h.is_none() && ctx.opts.sheet_width.is_some();
    let mut sheet_best: Option<(usize, usize, usize)> = None;
    let mut best_contact: i64 = -1;
    let mut best_growth: i64 = i64::MAX;
    let mut best_span: i64 = i64::MAX;
    let rotations = ctx.rotations_for(part_index);
    let level = ctx.level;
    // The part's orientations, as masks, each once: two orientations with the
    // same mask find the same spots, and the second could never beat the first.
    let mut mask_indices: Vec<usize> = Vec::new();
    for mirror_index in 0..ctx.mirrors.len() {
        let mirrored = ctx.mirrors[mirror_index];
        for &rot in &rotations {
            if let Some(mask_index) = ctx.get_mask(part_index, rot, mirrored) {
                if !mask_indices.contains(&mask_index) {
                    mask_indices.push(mask_index);
                }
            }
        }
    }
    let (inner_w, pad, pad_c) = (ctx.inner_w, ctx.pad, ctx.pad_c);
    let (inner_w_px, inner_h_px) = (ctx.inner_w_px, ctx.inner_h_px);
    let tallest = mask_indices.iter().map(|&mask_index| ctx.masks[mask_index].h).max().unwrap_or(0);
    ensure_search_rows(sheet, pad, tallest);
    // Where each orientation could go: its lowest-left fit, and with fill the
    // spots inside what the sheet already uses. Searches only read the sheet,
    // so the orientations are searched at once where threads are available;
    // what they found is remembered and scored afterwards, in order, so the
    // nest is the same either way.
    let masks = &ctx.masks;
    let sheet_now: &Sheet = sheet;
    let search = |&mask_index: &usize| -> ([Option<(usize, usize)>; 4], Vec<FitMemo>) {
        let mask = &masks[mask_index];
        let mut memos = Vec::new();
        let mut candidates = [None, None, None, None];
        // PassSpec.fill: how much a position would add to what the sheet
        // already uses: length for a strip, bounding-box area otherwise.
        let growth = |x: usize, y: usize| -> i64 {
            let w = sheet_now.used_w.max(x + mask.w) as i64;
            let h = sheet_now.used_h.max(y + mask.h) as i64;
            if strip {
                h - sheet_now.used_h as i64
            } else {
                w * h - (sheet_now.used_w * sheet_now.used_h) as i64
            }
        };
        let (found, memo) = search_fit(sheet_now, mask_index, mask, inner_w_px, inner_h_px, pad, overhang, None, false);
        memos.push(memo);
        let Some(pos) = found else { return (candidates, memos) };
        candidates[0] = Some(pos);
        // The lowest spot may lie outside what is used so far while a hole
        // or gap inside it is free: look for one of those too.
        if fill > 0 && !strip && growth(pos.0, pos.1) > 0 && sheet_now.used_w >= mask.w && sheet_now.used_h >= mask.h {
            let cap = (sheet_now.used_w - mask.w, sheet_now.used_h - mask.h);
            let (found, memo) = search_fit(sheet_now, mask_index, mask, inner_w_px, inner_h_px, pad, false, Some(cap), false);
            candidates[1] = found;
            memos.push(memo);
        }
        // The lowest spot may also be slack beside the nest while a window is free.
        if fill > 0
            && !strip
            && sheet_now.hull.is_some()
            && sheet_now.used_w >= mask.w
            && sheet_now.used_h >= mask.h
            && span_growth(sheet_now, pos.0, pos.1, mask.w, mask.h) > 0
        {
            let cap = (sheet_now.used_w - mask.w, sheet_now.used_h - mask.h);
            candidates[3] = search_fit(sheet_now, mask_index, mask, inner_w_px, inner_h_px, pad, false, Some(cap), true).0;
        }
        // Or one that makes the nest taller but no wider (PassSpec.stack).
        if fill == 2 && !strip && growth(pos.0, pos.1) > 0 && sheet_now.used_w >= mask.w {
            let cap = (sheet_now.used_w - mask.w, usize::MAX);
            let (found, memo) = search_fit(sheet_now, mask_index, mask, inner_w_px, inner_h_px, pad, false, Some(cap), false);
            candidates[2] = found;
            memos.push(memo);
        }
        (candidates, memos)
    };
    let searched: Vec<([Option<(usize, usize)>; 4], Vec<FitMemo>)> = search_orientations(&mask_indices, search);
    let mut found_by_mask = Vec::with_capacity(searched.len());
    for (candidates, memos) in searched {
        for memo in memos {
            memo.remember(sheet);
        }
        found_by_mask.push(candidates);
    }
    for (&mask_index, candidates) in mask_indices.iter().zip(found_by_mask) {
        {
            let mask = &ctx.masks[mask_index];
            let growth = |sheet: &Sheet, x: usize, y: usize| -> i64 {
                let w = sheet.used_w.max(x + mask.w) as i64;
                let h = sheet.used_h.max(y + mask.h) as i64;
                if strip {
                    h - sheet.used_h as i64
                } else {
                    w * h - (sheet.used_w * sheet.used_h) as i64
                }
            };
            for (x, y) in candidates.into_iter().flatten() {
                let added = if fill > 0 { growth(sheet, x, y) } else { 0 };
                if sheet_best.is_some() && added > best_growth {
                    continue;
                }
                let span = if fill > 0 { span_growth(sheet, x, y, mask.w, mask.h) } else { 0 };
                let contact = if policy == Policy::Contact {
                    ensure_contact(sheet, y + pad_c + mask.h, pad_c, inner_w);
                    overlap_count(&sheet.occ_c, &mask.grid, x + pad_c, y + pad_c) as i64
                } else {
                    0
                };
                let better = match sheet_best {
                    None => true,
                    Some((_, best_x, best_y)) => {
                        added < best_growth
                            || span < best_span
                            || (span == best_span && (contact > best_contact || (contact == best_contact && (y < best_y || (y == best_y && x < best_x)))))
                            // PassSpec.level: the same spot, as good in
                            // every way; then the orientation with its weight
                            // lower, then further left.
                            || (level && added == best_growth && span == best_span && contact == best_contact && y == best_y && x == best_x && lower_mass(mask.mass, ctx.masks[sheet_best.unwrap().0].mass))
                    }
                };
                if better {
                    sheet_best = Some((mask_index, x, y));
                    best_contact = contact;
                    best_growth = added;
                    best_span = span;
                }
            }
        }
    }
    sheet_best
}

/// Run `search` on every mask, in order of the result. With the `threads`
/// feature the masks are searched on rayon's thread pool (on the web, threads
/// that share the WebAssembly memory); without it, one after another. The
/// result is the same.
fn search_orientations<T, F>(mask_indices: &[usize], search: F) -> Vec<T>
where
    T: Send,
    F: Fn(&usize) -> T + Sync,
{
    #[cfg(feature = "threads")]
    {
        use rayon::prelude::*;
        if mask_indices.len() > 1 {
            let search = &search;
            return mask_indices.par_iter().map(|mask_index| search(mask_index)).collect();
        }
    }
    mask_indices.iter().map(search).collect()
}

/// Whether centre of mass `a` lies clearly lower than `b`, or as low and
/// clearly further left (in cells; a hundredth of a cell counts as equal).
fn lower_mass(a: (f64, f64), b: (f64, f64)) -> bool {
    const EPS: f64 = 0.01;
    a.0 < b.0 - EPS || (a.0 <= b.0 + EPS && a.1 < b.1 - EPS)
}

/// The grid half of a placement pass: must give
/// the same answers as tsRaster() there.
impl NestContext {
    /// Start a pass with `pool` empty sheets already open.
    pub fn begin_pass(&mut self, policy: Policy, pool: usize, fill: u8) {
        self.policy = policy;
        self.fill = fill;
        self.level = false;
        self.sheets = Vec::new();
        while self.sheets.len() < pool {
            let sheet = new_sheet(self);
            self.sheets.push(sheet);
        }
    }

    /// The mask a placed part was placed with: (mask, offX, offY, wU, hU), or
    /// None if the instance has no such orientation. For putting a finished
    /// layout back on the grid.
    pub fn mask_of(&mut self, instance: usize, theta: f64, mirror: bool) -> Option<(usize, f64, f64, f64, f64)> {
        let part_index = self.instances[instance];
        let rotations = self.rotations_for(part_index);
        for mirror_index in 0..self.mirrors.len() {
            let mirrored = self.mirrors[mirror_index];
            for &rot in &rotations {
                if let Some(mask_index) = self.get_mask(part_index, rot, mirrored) {
                    let mask = &self.masks[mask_index];
                    if mask.mirror == mirror && (mask.theta - theta).abs() < 1e-12 {
                        return Some((mask_index, mask.off_x, mask.off_y, mask.w_u, mask.h_u));
                    }
                }
            }
        }
        None
    }

    /// Mark the pixels [x0, x1) x [y0, y1) of a sheet as taken, with no
    /// spacing around them.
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
        for row in y0 + pad..y1 + pad {
            sheet.occ.fill_span(row, (x0 + pad) as i64, (x1 + pad) as i64 - 1);
            sheet.free_run[row] = longest_run(&sheet.occ, row, pad, occ_w, false) as u32;
        }
        sheet.top_nest = sheet.top_nest.max(y1);
    }

    /// The leftover pieces of one sheet (leftover.rs). `placements`: per part
    /// [part id, mirrored (0/1), cos, sin, tx, ty], the turn given as its
    /// cosine and sine so that both engines use the very same values.
    /// Returns [x, y, w, h, weight] per piece.
    pub fn sheet_leftover(&self, placements: &[f64], w: f64, h: f64, min_share: f64, min_width: f64) -> Vec<f64> {
        let mut parts: Vec<Vec<Vec<GPt>>> = Vec::new();
        for placement in placements.chunks_exact(6) {
            let id = placement[0] as i32;
            let Some(part) = self.parts.iter().find(|p| p.id == id) else { continue };
            let (mirror, cos, sin, tx, ty) = (placement[1] != 0.0, placement[2], placement[3], placement[4], placement[5]);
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
        let part_index = self.instances[instance];
        // The sheets are taken out while searching: masks are built on demand,
        // which needs the rest of the context mutably.
        let mut sheets = std::mem::take(&mut self.sheets);
        let mut best: Option<(usize, usize, usize, usize)> = None; // (sheet, mask, x, y)
        if let Some(target_sheet) = target {
            if target_sheet < sheets.len() {
                if let Some((mask_index, x, y)) = best_on_sheet(self, part_index, &mut sheets[target_sheet], overhang) {
                    best = Some((target_sheet, mask_index, x, y));
                }
            }
        }
        let mut sheet_index = 0usize;
        while sheet_index < sheets.len() && best.is_none() {
            if Some(sheet_index) != target {
                if let Some((mask_index, x, y)) = best_on_sheet(self, part_index, &mut sheets[sheet_index], overhang) {
                    best = Some((sheet_index, mask_index, x, y));
                }
            }
            sheet_index += 1;
        }
        if best.is_none() {
            let mut fits_empty = false;
            let rotations = self.rotations_for(part_index);
            for mirror_index in 0..self.mirrors.len() {
                for &rot in &rotations {
                    let mirrored = self.mirrors[mirror_index];
                    if self.get_mask(part_index, rot, mirrored).is_some() {
                        fits_empty = true;
                    }
                }
            }
            if fits_empty {
                sheets.push(new_sheet(self));
                let sheet_index = sheets.len() - 1;
                if let Some((mask_index, x, y)) = best_on_sheet(self, part_index, &mut sheets[sheet_index], overhang) {
                    best = Some((sheet_index, mask_index, x, y));
                }
            }
        }
        self.sheets = sheets;
        best.map(|(sheet, mask_index, x, y)| {
            let mask = &self.masks[mask_index];
            Fit {
                sheet,
                mask: mask_index,
                x,
                y,
                part_id: self.parts[part_index].id,
                theta: mask.theta,
                mirror: mask.mirror,
                off_x: mask.off_x,
                off_y: mask.off_y,
                w_u: mask.w_u,
                h_u: mask.h_u,
            }
        })
    }

    /// Mark a placed part as occupied. (x, y) is the pixel its bounding-box min
    /// falls into; span_x / span_y say it sits between pixels on that axis and
    /// so also reaches into the pixels one further.
    pub fn stamp(&mut self, sheet: usize, mask_index: usize, x: usize, y: usize, span_x: bool, span_y: bool) {
        let gap_px = self.gap_px;
        let (pad_c, inner_w) = (self.pad_c, self.inner_w);
        let (fill, pad) = (self.fill, self.pad);
        let contact = self.policy == Policy::Contact;
        if self.masks[mask_index].dilated.is_none() {
            self.masks[mask_index].dilated = Some(dilate(&self.masks[mask_index].grid, gap_px));
        }
        if contact && self.masks[mask_index].dilated_c.is_none() {
            self.masks[mask_index].dilated_c = Some(dilate(&self.masks[mask_index].grid, gap_px + 1));
        }
        let mask = &self.masks[mask_index];
        let sheet = &mut self.sheets[sheet];
        // A part between pixels is covered by its whole-pixel mask at both
        // neighbouring positions.
        for dy in 0..=(span_y as usize) {
            for dx in 0..=(span_x as usize) {
                or_into(&mut sheet.occ, mask.dilated.as_ref().unwrap(), x + dx, y + dy);
                if contact {
                    let contact_zone = mask.dilated_c.as_ref().unwrap();
                    ensure_contact(sheet, y + dy + contact_zone.h, pad_c, inner_w);
                    or_into(&mut sheet.occ_c, contact_zone, x + dx, y + dy);
                }
            }
        }
        let occ_w = sheet.occ.w.min(pad + inner_w + OVERHANG + 1);
        let end = y + span_y as usize + mask.dilated.as_ref().unwrap().h;
        if sheet.free_run.len() < end {
            sheet.free_run.resize(end, u32::MAX);
        }
        for row in y..end {
            sheet.free_run[row] = longest_run(&sheet.occ, row, pad, occ_w, false) as u32;
        }
        sheet.top_nest = sheet.top_nest.max(y + span_y as usize + mask.h + gap_px);
        sheet.used_w = sheet.used_w.max(x + span_x as usize + mask.w);
        sheet.used_h = sheet.used_h.max(y + span_y as usize + mask.h);
        let (x1, y1) = (x + span_x as usize + mask.w, y + span_y as usize + mask.h);
        span_stamp(&mut sheet.row_lo, &mut sheet.row_hi, y, y1, x, x1);
        span_stamp(&mut sheet.col_lo, &mut sheet.col_hi, x, x1, y, y1);
        if fill > 0 {
            // Sheet::hull: redo every row this stamp touched, spacing halo included.
            let (w, words) = (sheet.occ.w, sheet.occ.words);
            let hull = sheet.hull.get_or_insert_with(|| BitGrid::new(w, 128));
            let end = sheet.used_h.min(y1 + gap_px);
            sheet.occ.ensure_rows(end + pad);
            hull.ensure_rows(end + pad);
            for row in y.saturating_sub(gap_px)..end {
                let word_start = (row + pad) * words;
                hull.data[word_start..word_start + words].copy_from_slice(&sheet.occ.data[word_start..word_start + words]);
                let hi = sheet.row_hi.get(row).copied().unwrap_or(0);
                if hi == 0 {
                    hull.fill_span(row + pad, 0, w as i64 - 1);
                } else {
                    hull.fill_span(row + pad, 0, (sheet.row_lo[row] + pad) as i64 - 1);
                    hull.fill_span(row + pad, (hi + pad) as i64, w as i64 - 1);
                }
            }
        }
    }
}
