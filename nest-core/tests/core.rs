use nest_core::grid::{band_mask, collide, overlap_count, rasterize, BitGrid, Pt as GPt};
use nest_core::driver::{nest, run_pass};
use nest_core::nest::{NestContext, NestOptions, NestPart, PassSpec, Policy, Pt};

fn rect_part(id: i32, w: f64, h: f64, count: u32) -> NestPart {
    NestPart {
        id,
        rings: vec![vec![
            Pt { x: 0.0, y: 0.0 },
            Pt { x: w, y: 0.0 },
            Pt { x: w, y: h },
            Pt { x: 0.0, y: h },
        ]],
        opens: vec![],
        width: w,
        height: h,
        area: w * h,
        count,
    }
}

fn opts() -> NestOptions {
    NestOptions {
        gap: 2.0,
        margin: 0.0,
        resolution: Some(0.5),
        sheet_width: Some(50.0),
        sheet_height: None,
        rotation_step: 90.0,
        mirror: false,
        ..Default::default()
    }
}

#[test]
fn collide_skip_is_sound() {
    let mut occ = BitGrid::new(160, 12);
    occ.fill_span(3, 40, 55);
    occ.fill_span(4, 90, 92);
    occ.fill_span(5, 10, 12);
    occ.fill_span(6, 120, 141);
    occ.set(63, 7);
    let mut mask = BitGrid::new(34, 5);
    mask.fill_span(0, 0, 33);
    for y in 1..5 {
        mask.fill_span(y, 0, 5);
        mask.fill_span(y, 28, 33);
    }
    let brute = |occ: &BitGrid, mask: &BitGrid, ox: usize, oy: usize| -> bool {
        for y in 0..mask.h {
            for x in 0..mask.w {
                if mask.get(x as i64, y as i64) != 0 && occ.get((ox + x) as i64, (oy + y) as i64) != 0 {
                    return true;
                }
            }
        }
        false
    };
    for oy in 0..=7usize {
        let mut ox = 0usize;
        while ox + mask.w <= occ.w {
            let d = nest_core::grid::collide(&occ, &mask, ox, oy);
            assert_eq!(d == 0, !brute(&occ, &mask, ox, oy), "at ox={ox} oy={oy}");
            if d == 0 {
                ox += 1;
            } else {
                for k in 1..d {
                    if ox + k + mask.w <= occ.w {
                        assert!(brute(&occ, &mask, ox + k, oy), "skipped free pos at ox={} oy={}", ox + k, oy);
                    }
                }
                ox += d;
            }
        }
    }
}

#[test]
fn places_all_rects_without_failures() {
    let parts = vec![rect_part(1, 20.0, 10.0, 4), rect_part(2, 15.0, 15.0, 2)];
    let mut ctx = NestContext::new(parts, opts(), Default::default()).unwrap();
    let n = ctx.instance_count();
    assert_eq!(n, 6);
    let spec = PassSpec { order: (0..n).collect(), policy: Policy::Contact, assign: None, settle: None, fill: None, stack: None };
    let result = run_pass(&mut ctx, &spec, |_, _| {});
    assert!(result.failures.is_empty());
    assert_eq!(result.placements.len(), 6);
    assert_eq!(result.sheets.len(), 1);
}

#[test]
fn nests_in_one_call_and_touches_exactly() {
    // Fixed sheets, no spacing: everything placed, on exact positions.
    let parts = vec![rect_part(1, 20.0, 10.0, 4), rect_part(2, 15.0, 15.0, 2)];
    let o = NestOptions { gap: 0.0, sheet_width: Some(60.0), sheet_height: Some(40.0), ..opts() };
    let result = nest(parts, o, 16, |_, _| {});
    assert!(result.failures.is_empty());
    assert_eq!(result.placements.len(), 6);
    assert_eq!(result.sheets.len(), 1);
    assert!(result.shared_cut.is_some_and(|s| s > 0.0));
    // Four 20 x 10 and two 15 x 15: 1250 square units on a 60 x 40 sheet.
    assert!((result.utilization - 1250.0 / 2400.0).abs() < 1e-9);
}

fn popcount(g: &BitGrid) -> usize {
    (0..g.h as i64).map(|y| (0..g.w as i64).filter(|&x| g.get(x, y) != 0).count()).sum()
}

#[test]
fn rasterize_gives_a_pixel_aligned_shape_exactly_its_own_pixels() {
    let rect = |w: f64| vec![GPt { x: 0.0, y: 0.0 }, GPt { x: w, y: 0.0 }, GPt { x: w, y: 2.0 }, GPt { x: 0.0, y: 2.0 }];
    assert_eq!(popcount(&rasterize(&[rect(5.0)], &[], 2.0, 10, 4)), 40);
    // Float noise on an edge must not spill into another pixel column.
    assert_eq!(popcount(&rasterize(&[rect(4.5 + 1e-13)], &[], 2.0, 10, 4)), 36);
}

#[test]
fn rasterize_covers_every_point_of_slanted_and_open_outlines() {
    let ring = vec![GPt { x: 0.0, y: 0.3 }, GPt { x: 9.7, y: 0.0 }, GPt { x: 7.1, y: 6.9 }, GPt { x: 2.2, y: 4.4 }];
    let open = vec![GPt { x: 0.4, y: 6.9 }, GPt { x: 9.7, y: 3.1 }];
    for scale in [1.0, 1.7, 3.3] {
        let w = (9.7f64 * scale).ceil() as usize;
        let h = (6.9f64 * scale).ceil() as usize;
        let grid = rasterize(&[ring.clone()], &[open.clone()], scale, w, h);
        let mut segs: Vec<(GPt, GPt)> = (0..ring.len()).map(|i| (ring[i], ring[(i + 1) % ring.len()])).collect();
        segs.push((open[0], open[1]));
        for (a, b) in segs {
            for k in 0..=400 {
                let x = (a.x + ((b.x - a.x) * k as f64) / 400.0) * scale;
                let y = (a.y + ((b.y - a.y) * k as f64) / 400.0) * scale;
                // A point on a pixel boundary may belong to either neighbour.
                let hit = [x - 1e-9, x + 1e-9]
                    .iter()
                    .any(|px| [y - 1e-9, y + 1e-9].iter().any(|py| grid.get(px.floor() as i64, py.floor() as i64) == 1));
                assert!(hit, "scale {scale}: ({x}, {y}) not covered");
            }
        }
    }
}

#[test]
fn band_mask_only_rejects_positions_where_every_row_collides() {
    let mut seed: u32 = 7;
    let mut rnd = || {
        seed = seed.wrapping_mul(1103515245).wrapping_add(12345);
        seed as f64 / 4294967296.0
    };
    for _ in 0..40 {
        let mut mask = BitGrid::new(5 + (rnd() * 40.0) as usize, 3 + (rnd() * 20.0) as usize);
        for y in 0..mask.h {
            for x in 0..mask.w {
                if rnd() < 0.8 {
                    mask.set(x as i64, y as i64);
                }
            }
        }
        let mut occ = BitGrid::new(90, 60);
        for _ in 0..12 {
            let (x, y) = ((rnd() * 90.0) as i64, (rnd() * 60.0) as i64);
            occ.set(x, y);
        }
        let st = 1 + (rnd() * 8.0) as usize;
        let band = band_mask(&mask, st);
        let mut oy = 0;
        while oy + mask.h + st - 1 <= occ.h {
            for ox in 0..=occ.w - mask.w {
                let d = collide(&occ, &band, ox, oy);
                if d == 0 {
                    continue;
                }
                for k in 0..st {
                    for j in 0..d {
                        if ox + j + mask.w <= occ.w {
                            assert!(collide(&occ, &mask, ox + j, oy + k) > 0);
                        }
                    }
                }
            }
            oy += 1;
        }
    }
}

#[test]
fn overlap_count_counts_coinciding_bits_across_word_boundaries() {
    let mut occ = BitGrid::new(96, 8);
    for x in 28..40 {
        for y in 2..6 {
            occ.set(x, y);
        }
    }
    let mut mask = BitGrid::new(10, 4);
    for x in 0..10 {
        for y in 0..4 {
            mask.set(x, y);
        }
    }
    assert_eq!(overlap_count(&occ, &mask, 29, 2), 40); // fully inside the block
    assert_eq!(overlap_count(&occ, &mask, 22, 2), 16); // across its left edge and a word boundary
    assert_eq!(overlap_count(&occ, &mask, 30, 4), 20); // rows partly outside the band
    assert_eq!(overlap_count(&occ, &mask, 50, 2), 0);
}

fn tri_part(id: i32, w: f64, h: f64, count: u32) -> NestPart {
    NestPart::new(id, vec![vec![Pt { x: 0.0, y: 0.0 }, Pt { x: w, y: 0.0 }, Pt { x: w * 0.3, y: h }]], vec![], count)
}

#[test]
fn layout_check_finds_overlap_and_accepts_touching() {
    use nest_core::check::layout_faults;
    let parts = vec![rect_part(1, 10.0, 10.0, 2)];
    let o = NestOptions { gap: 0.0, sheet_width: Some(30.0), ..opts() };
    let ctx = NestContext::with_own_rotations(parts.clone(), o.clone()).unwrap();
    let mut res = nest(parts, o, 0, |_, _| {});
    assert!(layout_faults(&ctx, &res, 2000.0).is_empty());
    // Side by side, touching: fine. Pushed half a unit into each other: not.
    res.placements[0].tx = 0.0;
    res.placements[0].ty = 0.0;
    res.placements[0].theta = 0.0;
    res.placements[1] = nest_core::Placement { tx: 10.0, ..res.placements[0].clone() };
    assert!(layout_faults(&ctx, &res, 2000.0).is_empty());
    res.placements[1].tx = 9.5;
    assert!(!layout_faults(&ctx, &res, 2000.0).is_empty());
    // One inside the other, no edges crossing: found by area.
    res.placements[1].tx = 0.0;
    assert!(!layout_faults(&ctx, &res, 2000.0).is_empty());
}

#[test]
fn squeeze_is_off_by_default_and_keeps_strips_valid() {
    use nest_core::check::layout_faults;
    use nest_core::squeeze::squeeze;
    let parts = vec![tri_part(1, 9.0, 7.0, 6), rect_part(2, 6.0, 4.0, 5), tri_part(3, 5.0, 8.0, 4)];
    let o = NestOptions { gap: 0.5, sheet_width: Some(25.0), resolution: None, ..opts() };
    let plain = nest(parts.clone(), o.clone(), 20, |_, _| {});
    // The option is off unless set: the same nest as without it.
    let off = nest(parts.clone(), NestOptions { squeeze: Some(0), ..o.clone() }, 20, |_, _| {});
    assert_eq!(serde_json::to_string(&plain).unwrap(), serde_json::to_string(&off).unwrap());
    let ctx = NestContext::with_own_rotations(parts.clone(), o.clone()).unwrap();
    let a = squeeze(&ctx, &plain, 20_000);
    let b = squeeze(&ctx, &plain, 20_000);
    assert_eq!(serde_json::to_string(&a).unwrap(), serde_json::to_string(&b).unwrap(), "deterministic");
    assert!(layout_faults(&ctx, &a, 2000.0).is_empty(), "{:?}", layout_faults(&ctx, &a, 2000.0));
    assert!(a.sheets[0].used_h <= plain.sheets[0].used_h + 1e-9);
    // Through the option, the same.
    let via = nest(parts, NestOptions { squeeze: Some(20_000), ..o }, 20, |_, _| {});
    assert_eq!(serde_json::to_string(&a).unwrap(), serde_json::to_string(&via).unwrap());
}
