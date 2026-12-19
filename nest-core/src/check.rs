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
    let mut odd = false;
    for ring in rings {
        let n = ring.len();
        let mut j = n.wrapping_sub(1);
        for i in 0..n {
            let (ax, ay) = ring[j];
            let (bx, by) = ring[i];
            if (ay > y) != (by > y) && x < ax + (y - ay) * (bx - ax) / (by - ay) {
                odd = !odd;
            }
            j = i;
        }
    }
    odd
}

fn seg_dist(p: (f64, f64), a: (f64, f64), b: (f64, f64)) -> f64 {
    let (dx, dy) = (b.0 - a.0, b.1 - a.1);
    let len_sq = dx * dx + dy * dy;
    let along = if len_sq > 0.0 { (((p.0 - a.0) * dx + (p.1 - a.1) * dy) / len_sq).clamp(0.0, 1.0) } else { 0.0 };
    ((p.0 - a.0 - along * dx).powi(2) + (p.1 - a.1 - along * dy).powi(2)).sqrt()
}

/// Whether segments ab and cd cross at a point inside both: each has an end
/// more than `eps` to either side of the other's line (touching, or lying
/// along each other, does not count).
fn crosses(a: (f64, f64), b: (f64, f64), c: (f64, f64), d: (f64, f64), eps: f64) -> bool {
    let cross = |o: (f64, f64), p: (f64, f64), q: (f64, f64)| (p.0 - o.0) * (q.1 - o.1) - (p.1 - o.1) * (q.0 - o.0);
    let (d1, d2) = (cross(a, b, c), cross(a, b, d));
    let (d3, d4) = (cross(c, d, a), cross(c, d, b));
    let len_ab = ((b.0 - a.0).powi(2) + (b.1 - a.1).powi(2)).sqrt();
    let len_cd = ((d.0 - c.0).powi(2) + (d.1 - c.1).powi(2)).sqrt();
    let (eps_ab, eps_cd) = (eps * len_ab, eps * len_cd);
    ((d1 > eps_ab && d2 < -eps_ab) || (d1 < -eps_ab && d2 > eps_ab)) && ((d3 > eps_cd && d4 < -eps_cd) || (d3 < -eps_cd && d4 > eps_cd))
}

/// What is wrong with a nest of the context's parts, as messages; empty if
/// nothing is. `samples`: grid cells along the strip's width for the area test.
pub fn layout_faults(ctx: &NestContext, result: &NestResult, samples: f64) -> Vec<String> {
    let mut faults = Vec::new();
    let margin = ctx.margin;
    let gap = ctx.opts.gap.max(0.0);
    let size = ctx.sheet_w.max(1e-9);
    let eps = 1e-9 * size;
    let mut placed: Vec<Placed> = Vec::new();
    let mut counts: std::collections::HashMap<i32, u32> = std::collections::HashMap::new();
    for placement in &result.placements {
        let Some(part_index) = ctx.parts.iter().position(|p| p.id == placement.part_id) else {
            faults.push(format!("unknown part {}", placement.part_id));
            continue;
        };
        *counts.entry(placement.part_id).or_insert(0) += 1;
        let deg = placement.theta * 180.0 / PI;
        if !ctx.rotations_for(part_index).iter().any(|&rot| (rot - deg).abs() < 1e-6) || (placement.mirror && !ctx.mirrors.contains(&true)) {
            faults.push(format!("part {} turned {:.3} degrees{}, which it may not be", placement.part_id, deg, if placement.mirror { " and mirrored" } else { "" }));
        }
        let (cos, sin) = (crate::trig::cos(placement.theta), crate::trig::sin(placement.theta));
        let rings: Vec<Vec<(f64, f64)>> = ctx.parts[part_index]
            .rings
            .iter()
            .map(|ring| {
                ring.iter()
                    .map(|p| {
                        let x = if placement.mirror { -p.x } else { p.x };
                        (x * cos - p.y * sin + placement.tx, x * sin + p.y * cos + placement.ty)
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
            faults.push(format!("part {} reaches outside the sheet: x {:.4}..{:.4}, y {:.4}..{:.4}", placement.part_id, x0, x1, y0, y1));
        }
        placed.push(Placed { id: placement.part_id, rings, x0, y0, x1, y1 });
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
            if result.placements[i].sheet != result.placements[j].sheet {
                continue;
            }
            if b.x0 > a.x1 + gap || a.x0 > b.x1 + gap || b.y0 > a.y1 + gap || a.y0 > b.y1 + gap {
                continue;
            }
            // By area: sample the boxes' overlap on a fine grid, offset so
            // that edges on round coordinates do not pass through samples.
            let (over_x0, over_y0, over_x1, over_y1) = (a.x0.max(b.x0), a.y0.max(b.y0), a.x1.min(b.x1), a.y1.min(b.y1));
            let mut shared = 0usize;
            if over_x1 > over_x0 && over_y1 > over_y0 {
                let mut y = over_y0 + cell * 0.3713;
                while y < over_y1 {
                    let mut x = over_x0 + cell * 0.6187;
                    while x < over_x1 {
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
            for ring_a in &a.rings {
                for k in 0..ring_a.len() {
                    let (p, q) = (ring_a[k], ring_a[(k + 1) % ring_a.len()]);
                    for ring_b in &b.rings {
                        for m in 0..ring_b.len() {
                            let (u, v) = (ring_b[m], ring_b[(m + 1) % ring_b.len()]);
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
