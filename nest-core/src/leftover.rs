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
    let gw = js_round(stock_w / cell).max(1.0) as usize;
    let gh = js_round(stock_h / cell).max(1.0) as usize;
    let cx = stock_w / gw as f64;
    let cy = stock_h / gh as f64;
    let mut occ = vec![false; gw * gh];
    for part in parts {
        let (mut x0, mut y0, mut x1, mut y1) = (f64::INFINITY, f64::INFINITY, f64::NEG_INFINITY, f64::NEG_INFINITY);
        for ring in part {
            for p in ring {
                x0 = x0.min(p.x / cx);
                y0 = y0.min(p.y / cy);
                x1 = x1.max(p.x / cx);
                y1 = y1.max(p.y / cy);
            }
        }
        if !(x1 >= x0) {
            continue;
        }
        let ox = (x0 + 1e-9).floor();
        let oy = (y0 + 1e-9).floor();
        let w = ((x1 - 1e-9).ceil() - ox).max(1.0) as usize;
        let h = ((y1 - 1e-9).ceil() - oy).max(1.0) as usize;
        let local: Vec<Vec<Pt>> =
            part.iter().map(|ring| ring.iter().map(|p| Pt { x: p.x / cx - ox, y: p.y / cy - oy }).collect()).collect();
        let grid = rasterize(&local, &[], 1.0, w, h);
        let (ox, oy) = (ox as i64, oy as i64);
        for y in 0..h {
            let gy = oy + y as i64;
            if gy < 0 || gy >= gh as i64 {
                continue;
            }
            for x in 0..w {
                let gx = ox + x as i64;
                if gx >= 0 && gx < gw as i64 && grid.get(x as i64, y as i64) != 0 {
                    occ[gy as usize * gw + gx as usize] = true;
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
    let mut heights = vec![0i32; gw];
    let mut stack_x = vec![0i32; gw + 1];
    let mut stack_h = vec![0i32; gw + 1];
    while pieces.len() < MAX_PIECES {
        // The free rectangle worth most (area times weight): the histogram
        // method, which visits every maximal rectangle.
        heights.iter_mut().for_each(|v| *v = 0);
        let mut best = 0.0f64;
        let (mut bx, mut by, mut bw, mut bh) = (0i32, 0i32, 0i32, 0i32);
        for y in 0..gh {
            let mut top = 0usize;
            for x in 0..=gw {
                let hgt = if x < gw {
                    heights[x] = if occ[y * gw + x] { 0 } else { heights[x] + 1 };
                    heights[x]
                } else {
                    0
                };
                let mut start = x as i32;
                while top > 0 && stack_h[top - 1] >= hgt {
                    top -= 1;
                    let rh = stack_h[top];
                    let rw = x as i32 - stack_x[top];
                    start = stack_x[top];
                    let cells = (rw * rh) as f64;
                    let worth = if cells * cx * cy >= min_area - 1e-9 { cells * weight_of(rw as f64 * cx, rh as f64 * cy) } else { 0.0 };
                    if worth > best {
                        best = worth;
                        bx = start;
                        by = y as i32 - rh + 1;
                        bw = rw;
                        bh = rh;
                    }
                }
                stack_x[top] = start;
                stack_h[top] = hgt;
                top += 1;
            }
        }
        if best <= 0.0 {
            break;
        }
        pieces.push(Piece {
            x: bx as f64 * cx,
            y: by as f64 * cy,
            w: bw as f64 * cx,
            h: bh as f64 * cy,
            weight: weight_of(bw as f64 * cx, bh as f64 * cy),
        });
        for y in by..by + bh {
            for x in bx..bx + bw {
                occ[y as usize * gw + x as usize] = true;
            }
        }
    }
    pieces
}
