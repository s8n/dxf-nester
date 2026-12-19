//! An independent check that a finished nest is valid, on the parts' real
//! outlines: every part placed as often as asked, in an orientation it may
//! take, inside the sheet or strip; no two parts overlapping (by area, sampled
//! on a fine grid, and by edges crossing); none closer than the spacing. Used
//! by the tests and by the push-apart measurements; the nester never calls it.

use crate::driver::NestResult;
use crate::nest::NestContext;
use std::f64::consts::PI;

struct Placed {
    id: i32,
    rings: Vec<Vec<(f64, f64)>>,
    x0: f64,
    y0: f64,
    x1: f64,
    y1: f64,
}

/// Even-odd point-in-outline over all rings.
fn inside(rings: &[Vec<(f64, f64)>], x: f64, y: f64) -> bool {
    let mut c = false;
    for r in rings {
        let n = r.len();
        let mut j = n.wrapping_sub(1);
        for i in 0..n {
            let (ax, ay) = r[j];
            let (bx, by) = r[i];
            if (ay > y) != (by > y) && x < ax + (y - ay) * (bx - ax) / (by - ay) {
                c = !c;
            }
            j = i;
        }
    }
    c
}

fn seg_dist(p: (f64, f64), a: (f64, f64), b: (f64, f64)) -> f64 {
    let (dx, dy) = (b.0 - a.0, b.1 - a.1);
    let l = dx * dx + dy * dy;
    let t = if l > 0.0 { (((p.0 - a.0) * dx + (p.1 - a.1) * dy) / l).clamp(0.0, 1.0) } else { 0.0 };
    ((p.0 - a.0 - t * dx).powi(2) + (p.1 - a.1 - t * dy).powi(2)).sqrt()
}

/// Whether segments ab and cd cross at a point inside both: each has an end
/// more than `eps` to either side of the other's line (touching, or lying
/// along each other, does not count).
fn crosses(a: (f64, f64), b: (f64, f64), c: (f64, f64), d: (f64, f64), eps: f64) -> bool {
    let cr = |o: (f64, f64), p: (f64, f64), q: (f64, f64)| (p.0 - o.0) * (q.1 - o.1) - (p.1 - o.1) * (q.0 - o.0);
    let (d1, d2) = (cr(a, b, c), cr(a, b, d));
    let (d3, d4) = (cr(c, d, a), cr(c, d, b));
    let l1 = ((b.0 - a.0).powi(2) + (b.1 - a.1).powi(2)).sqrt();
    let l2 = ((d.0 - c.0).powi(2) + (d.1 - c.1).powi(2)).sqrt();
    let (e1, e2) = (eps * l1, eps * l2);
    ((d1 > e1 && d2 < -e1) || (d1 < -e1 && d2 > e1)) && ((d3 > e2 && d4 < -e2) || (d3 < -e2 && d4 > e2))
}

/// What is wrong with a nest of the context's parts, as messages; empty if
/// nothing is. `samples`: grid cells along the strip's width for the area test.
pub fn layout_faults(ctx: &NestContext, res: &NestResult, samples: f64) -> Vec<String> {
    let mut faults = Vec::new();
    let margin = ctx.margin;
    let gap = ctx.opts.gap.max(0.0);
    let size = ctx.sheet_w.max(1e-9);
    let eps = 1e-9 * size;
    let mut placed: Vec<Placed> = Vec::new();
    let mut counts: std::collections::HashMap<i32, u32> = std::collections::HashMap::new();
    for pl in &res.placements {
        let Some(pi) = ctx.parts.iter().position(|p| p.id == pl.part_id) else {
            faults.push(format!("unknown part {}", pl.part_id));
            continue;
        };
        *counts.entry(pl.part_id).or_insert(0) += 1;
        let deg = pl.theta * 180.0 / PI;
        if !ctx.rotations_for(pi).iter().any(|&r| (r - deg).abs() < 1e-6) || (pl.mirror && !ctx.mirrors.contains(&true)) {
            faults.push(format!("part {} turned {:.3} degrees{}, which it may not be", pl.part_id, deg, if pl.mirror { " and mirrored" } else { "" }));
        }
        let (c, s) = (crate::trig::cos(pl.theta), crate::trig::sin(pl.theta));
        let rings: Vec<Vec<(f64, f64)>> = ctx.parts[pi]
            .rings
            .iter()
            .map(|r| {
                r.iter()
                    .map(|p| {
                        let x = if pl.mirror { -p.x } else { p.x };
                        (x * c - p.y * s + pl.tx, x * s + p.y * c + pl.ty)
                    })
                    .collect()
            })
            .collect();
        let (mut x0, mut y0, mut x1, mut y1) = (f64::INFINITY, f64::INFINITY, f64::NEG_INFINITY, f64::NEG_INFINITY);
        for p in rings.iter().flatten() {
            x0 = x0.min(p.0);
            y0 = y0.min(p.1);
            x1 = x1.max(p.0);
            y1 = y1.max(p.1);
        }
        let far_y = ctx.sheet_h.map_or(f64::INFINITY, |h| h - margin);
        if x0 < margin - 1e-6 * size || x1 > ctx.sheet_w - margin + 1e-6 * size || y0 < margin - 1e-6 * size || y1 > far_y + 1e-6 * size {
            faults.push(format!("part {} reaches outside the sheet: x {:.4}..{:.4}, y {:.4}..{:.4}", pl.part_id, x0, x1, y0, y1));
        }
        placed.push(Placed { id: pl.part_id, rings, x0, y0, x1, y1 });
    }
    for p in &ctx.parts {
        let got = counts.get(&p.id).copied().unwrap_or(0);
        if got != p.count {
            faults.push(format!("part {} placed {} times, asked for {}", p.id, got, p.count));
        }
    }
    let cell = ctx.sheet_w / samples;
    for (i, a) in placed.iter().enumerate() {
        for (j, b) in placed.iter().enumerate().skip(i + 1) {
            if res.placements[i].sheet != res.placements[j].sheet {
                continue;
            }
            if b.x0 > a.x1 + gap || a.x0 > b.x1 + gap || b.y0 > a.y1 + gap || a.y0 > b.y1 + gap {
                continue;
            }
            // By area: sample the boxes' overlap on a fine grid, offset so
            // that edges on round coordinates do not pass through samples.
            let (bx0, by0, bx1, by1) = (a.x0.max(b.x0), a.y0.max(b.y0), a.x1.min(b.x1), a.y1.min(b.y1));
            let mut shared = 0usize;
            if bx1 > bx0 && by1 > by0 {
                let mut y = by0 + cell * 0.3713;
                while y < by1 {
                    let mut x = bx0 + cell * 0.6187;
                    while x < bx1 {
                        if inside(&a.rings, x, y) && inside(&b.rings, x, y) {
                            shared += 1;
                        }
                        x += cell;
                    }
                    y += cell;
                }
            }
            if shared > 0 {
                faults.push(format!("parts {} and {} overlap: about {:.3e} of area", a.id, b.id, shared as f64 * cell * cell));
            }
            // By edges: crossing, or closer than the spacing.
            let mut crossing = false;
            let mut nearest = f64::INFINITY;
            for ra in &a.rings {
                for k in 0..ra.len() {
                    let (p, q) = (ra[k], ra[(k + 1) % ra.len()]);
                    for rb in &b.rings {
                        for m in 0..rb.len() {
                            let (u, v) = (rb[m], rb[(m + 1) % rb.len()]);
                            if crosses(p, q, u, v, 1e-9 * size) {
                                crossing = true;
                            }
                            if gap > 0.0 {
                                nearest = nearest.min(seg_dist(p, u, v)).min(seg_dist(q, u, v)).min(seg_dist(u, p, q)).min(seg_dist(v, p, q));
                            }
                        }
                    }
                }
            }
            if crossing {
                faults.push(format!("parts {} and {}: edges cross", a.id, b.id));
            }
            if gap > 0.0 && nearest < gap - 1e-6 * size - eps {
                faults.push(format!("parts {} and {} are {:.6} apart, spacing {}", a.id, b.id, nearest, gap));
            }
        }
    }
    faults
}
