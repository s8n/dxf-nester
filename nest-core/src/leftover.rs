//! The reusable leftover of a sheet. The free space, windows inside parts
//! included, is taken apart into rectangles, the most valuable first. A
//! rectangle counts if it is at least `min_share` of the stock by area and
//! wider than `min_width` of the stock's short side; everything else is scrap
//! and counts for nothing. Measured on a coarse grid, on the safe side: a cell
//! a part touches is not free.

use crate::grid::{js_round, rasterize, Pt};

/// A piece counts in full from this many times the narrowest width that counts.
const WIDTH_FULL: f64 = 1.5;
/// Cells along the longer side of the grid the free space is measured on.
const GRID: f64 = 256.0;
/// Most pieces looked for per sheet.
const MAX_PIECES: usize = 16;

/// A rectangle of free stock worth keeping, in sheet units; `weight` (0..1)
/// says how much of its area counts, given how narrow it is.
pub struct Piece {
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
    pub weight: f64,
}

/// `parts`: the rings of every part on the sheet, in sheet coordinates.
pub fn stock_leftover(parts: &[Vec<Vec<Pt>>], stock_w: f64, stock_h: f64, min_share: f64, min_width: f64) -> Vec<Piece> {
    if !(stock_w > 0.0) || !(stock_h > 0.0) {
        return Vec::new();
    }
    let cell = stock_w.max(stock_h) / GRID;
    let grid_w = js_round(stock_w / cell).max(1.0) as usize;
    let grid_h = js_round(stock_h / cell).max(1.0) as usize;
    let cell_w = stock_w / grid_w as f64;
    let cell_h = stock_h / grid_h as f64;
    let mut occ = vec![false; grid_w * grid_h];
    for part in parts {
        let (mut x0, mut y0, mut x1, mut y1) = (f64::INFINITY, f64::INFINITY, f64::NEG_INFINITY, f64::NEG_INFINITY);
        for ring in part {
            for p in ring {
                x0 = x0.min(p.x / cell_w);
                y0 = y0.min(p.y / cell_h);
                x1 = x1.max(p.x / cell_w);
                y1 = y1.max(p.y / cell_h);
            }
        }
        if !(x1 >= x0) {
            continue;
        }
        let origin_x = (x0 + 1e-9).floor();
        let origin_y = (y0 + 1e-9).floor();
        let w = ((x1 - 1e-9).ceil() - origin_x).max(1.0) as usize;
        let h = ((y1 - 1e-9).ceil() - origin_y).max(1.0) as usize;
        let local: Vec<Vec<Pt>> =
            part.iter().map(|ring| ring.iter().map(|p| Pt { x: p.x / cell_w - origin_x, y: p.y / cell_h - origin_y }).collect()).collect();
        let grid = rasterize(&local, &[], 1.0, w, h);
        let (origin_x, origin_y) = (origin_x as i64, origin_y as i64);
        for y in 0..h {
            let grid_y = origin_y + y as i64;
            if grid_y < 0 || grid_y >= grid_h as i64 {
                continue;
            }
            for x in 0..w {
                let grid_x = origin_x + x as i64;
                if grid_x >= 0 && grid_x < grid_w as i64 && grid.get(x as i64, y as i64) != 0 {
                    occ[grid_y as usize * grid_w + grid_x as usize] = true;
                }
            }
        }
    }

    let min_area = min_share.max(0.0) * stock_w * stock_h;
    let narrow = min_width.max(0.0) * stock_w.min(stock_h);
    // 0 at the narrowest width that counts, 1 from WIDTH_FULL times that.
    let weight_of = |w: f64, h: f64| -> f64 {
        if narrow <= 0.0 {
            1.0
        } else {
            ((w.min(h) - narrow) / ((WIDTH_FULL - 1.0) * narrow)).max(0.0).min(1.0)
        }
    };
    let mut pieces: Vec<Piece> = Vec::new();
    let mut heights = vec![0i32; grid_w];
    let mut stack_x = vec![0i32; grid_w + 1];
    let mut stack_h = vec![0i32; grid_w + 1];
    while pieces.len() < MAX_PIECES {
        // The free rectangle worth most (area times weight): the histogram
        // method, which visits every maximal rectangle.
        heights.iter_mut().for_each(|v| *v = 0);
        let mut best = 0.0f64;
        let (mut best_x, mut best_y, mut best_w, mut best_h) = (0i32, 0i32, 0i32, 0i32);
        for y in 0..grid_h {
            let mut top = 0usize;
            for x in 0..=grid_w {
                let height = if x < grid_w {
                    heights[x] = if occ[y * grid_w + x] { 0 } else { heights[x] + 1 };
                    heights[x]
                } else {
                    0
                };
                let mut start = x as i32;
                while top > 0 && stack_h[top - 1] >= height {
                    top -= 1;
                    let rect_h = stack_h[top];
                    let rect_w = x as i32 - stack_x[top];
                    start = stack_x[top];
                    let cells = (rect_w * rect_h) as f64;
                    // No piece is worth more than its cells.
                    if cells <= best {
                        continue;
                    }
                    let worth = if cells * cell_w * cell_h >= min_area - 1e-9 { cells * weight_of(rect_w as f64 * cell_w, rect_h as f64 * cell_h) } else { 0.0 };
                    if worth > best {
                        best = worth;
                        best_x = start;
                        best_y = y as i32 - rect_h + 1;
                        best_w = rect_w;
                        best_h = rect_h;
                    }
                }
                stack_x[top] = start;
                stack_h[top] = height;
                top += 1;
            }
        }
        if best <= 0.0 {
            break;
        }
        pieces.push(Piece {
            x: best_x as f64 * cell_w,
            y: best_y as f64 * cell_h,
            w: best_w as f64 * cell_w,
            h: best_h as f64 * cell_h,
            weight: weight_of(best_w as f64 * cell_w, best_h as f64 * cell_h),
        });
        for y in best_y..best_y + best_h {
            for x in best_x..best_x + best_w {
                occ[y as usize * grid_w + x as usize] = true;
            }
        }
    }
    pieces
}
