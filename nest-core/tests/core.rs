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
            let skip = nest_core::grid::collide(&occ, &mask, ox, oy);
            assert_eq!(skip == 0, !brute(&occ, &mask, ox, oy), "at ox={ox} oy={oy}");
            if skip == 0 {
                ox += 1;
            } else {
                for k in 1..skip {
                    if ox + k + mask.w <= occ.w {
                        assert!(brute(&occ, &mask, ox + k, oy), "skipped free pos at ox={} oy={}", ox + k, oy);
                    }
                }
                ox += skip;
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
    let spec = PassSpec { order: (0..n).collect(), policy: Policy::Contact, assign: None, settle: None, fill: None, stack: None, level: None };
    let result = run_pass(&mut ctx, &spec, |_, _| {});
    assert!(result.failures.is_empty());
    assert_eq!(result.placements.len(), 6);
    assert_eq!(result.sheets.len(), 1);
}

#[test]
fn nests_in_one_call_and_touches_exactly() {
    // Fixed sheets, no spacing: everything placed, on exact positions.
    let parts = vec![rect_part(1, 20.0, 10.0, 4), rect_part(2, 15.0, 15.0, 2)];
    let options = NestOptions { gap: 0.0, sheet_width: Some(60.0), sheet_height: Some(40.0), ..opts() };
    let result = nest(parts, options, 16, |_, _| {});
    assert!(result.failures.is_empty());
    assert_eq!(result.placements.len(), 6);
    assert_eq!(result.sheets.len(), 1);
    assert!(result.shared_cut.is_some_and(|s| s > 0.0));
    // Four 20 x 10 and two 15 x 15: 1250 square units on a 60 x 40 sheet.
    assert!((result.utilization - 1250.0 / 2400.0).abs() < 1e-9);
}

fn popcount(grid: &BitGrid) -> usize {
    (0..grid.h as i64).map(|y| (0..grid.w as i64).filter(|&x| grid.get(x, y) != 0).count()).sum()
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
        let band_rows = 1 + (rnd() * 8.0) as usize;
        let band = band_mask(&mask, band_rows);
        let mut oy = 0;
        while oy + mask.h + band_rows - 1 <= occ.h {
            for ox in 0..=occ.w - mask.w {
                let skip = collide(&occ, &band, ox, oy);
                if skip == 0 {
                    continue;
                }
                for k in 0..band_rows {
                    for j in 0..skip {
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
    let options = NestOptions { gap: 0.0, sheet_width: Some(30.0), ..opts() };
    let ctx = NestContext::with_own_rotations(parts.clone(), options.clone()).unwrap();
    let mut result = nest(parts, options, 0, |_, _| {});
    assert!(layout_faults(&ctx, &result, 2000.0).is_empty());
    // Side by side, touching: fine. Pushed half a unit into each other: not.
    result.placements[0].tx = 0.0;
    result.placements[0].ty = 0.0;
    result.placements[0].theta = 0.0;
    result.placements[1] = nest_core::Placement { tx: 10.0, ..result.placements[0].clone() };
    assert!(layout_faults(&ctx, &result, 2000.0).is_empty());
    result.placements[1].tx = 9.5;
    assert!(!layout_faults(&ctx, &result, 2000.0).is_empty());
    // One inside the other, no edges crossing: found by area.
    result.placements[1].tx = 0.0;
    assert!(!layout_faults(&ctx, &result, 2000.0).is_empty());
}

#[test]
fn squeeze_is_off_by_default_and_keeps_strips_valid() {
    use nest_core::check::layout_faults;
    use nest_core::squeeze::squeeze;
    let parts = vec![tri_part(1, 9.0, 7.0, 6), rect_part(2, 6.0, 4.0, 5), tri_part(3, 5.0, 8.0, 4)];
    let options = NestOptions { gap: 0.5, sheet_width: Some(25.0), resolution: None, ..opts() };
    let plain = nest(parts.clone(), options.clone(), 20, |_, _| {});
    // The option is off unless set: the same nest as without it.
    let off = nest(parts.clone(), NestOptions { squeeze: Some(0), ..options.clone() }, 20, |_, _| {});
    assert_eq!(serde_json::to_string(&plain).unwrap(), serde_json::to_string(&off).unwrap());
    let ctx = NestContext::with_own_rotations(parts.clone(), options.clone()).unwrap();
    let a = squeeze(&ctx, &plain, 20_000);
    let b = squeeze(&ctx, &plain, 20_000);
    assert_eq!(serde_json::to_string(&a).unwrap(), serde_json::to_string(&b).unwrap(), "deterministic");
    assert!(layout_faults(&ctx, &a, 2000.0).is_empty(), "{:?}", layout_faults(&ctx, &a, 2000.0));
    assert!(a.sheets[0].used_h <= plain.sheets[0].used_h + 1e-9);
    // Through the option, the same.
    let via = nest(parts, NestOptions { squeeze: Some(20_000), ..options }, 20, |_, _| {});
    assert_eq!(serde_json::to_string(&a).unwrap(), serde_json::to_string(&via).unwrap());
}

/// Parts that interlock: right triangles, L-brackets and a notched plate,
/// the kind push-apart (squeeze.rs) finds fits for that the search misses.
fn interlocking_parts() -> Vec<NestPart> {
    let poly = |pts: &[(f64, f64)]| pts.iter().map(|&(x, y)| Pt { x, y }).collect::<Vec<Pt>>();
    vec![
        NestPart::new(1, vec![poly(&[(0.0, 0.0), (23.0, 0.0), (0.0, 17.0)])], vec![], 5),
        NestPart::new(2, vec![poly(&[(0.0, 0.0), (21.0, 0.0), (21.0, 6.0), (6.0, 6.0), (6.0, 15.0), (0.0, 15.0)])], vec![], 4),
        NestPart::new(3, vec![poly(&[(0.0, 0.0), (18.0, 0.0), (18.0, 12.0), (12.0, 12.0), (12.0, 5.0), (6.0, 5.0), (6.0, 12.0), (0.0, 12.0)])], vec![], 3),
    ]
}

fn strip_opts(gap: f64) -> NestOptions {
    NestOptions { gap, margin: 1.5, resolution: None, sheet_width: Some(60.0), sheet_height: None, rotation_step: 90.0, mirror: false, ..Default::default() }
}

/// Tightening run in chunks, on a context of its own (as the app runs it on
/// a worker), gives the nest that nest() gives with the option set, however
/// the budget is cut up; and that nest is shorter than the one it started from.
#[test]
fn tightening_in_chunks_gives_the_same_nest() {
    use nest_core::driver::nest_in;
    use nest_core::squeeze::{Squeeze, SqueezeConfig};
    let budget = 2000;
    let direct = nest(interlocking_parts(), NestOptions { squeeze: Some(budget), ..strip_opts(1.0) }, 8, |_, _| {});
    let mut planning = NestContext::with_own_rotations(interlocking_parts(), strip_opts(1.0)).unwrap();
    let start = nest_in(&mut planning, 8, &mut |_, _| {});
    assert!(direct.sheets[0].used_h < start.sheets[0].used_h - 1e-6, "tightening shortened nothing: {} from {}", direct.sheets[0].used_h, start.sheets[0].used_h);
    for chunk in [1u64, 7, 250, 1023, budget] {
        let worker = NestContext::with_own_rotations(interlocking_parts(), strip_opts(1.0)).unwrap();
        let mut run = Squeeze::new(&worker, &start, budget, SqueezeConfig::default());
        let mut calls = 0;
        while !run.run(&worker, chunk) {
            calls += 1;
            assert!(calls <= budget, "a chunk made no progress");
        }
        assert_eq!(run.progress().0, budget, "chunks of {chunk}: stopped early");
        assert_eq!(run.best(), &direct, "chunks of {chunk}");
    }
}

/// After tightening no two parts overlap (by area and by edges), none is
/// closer than the spacing, all are inside the strip and all are placed;
/// with spacing and without.
#[test]
fn tightened_nests_are_valid() {
    use nest_core::check::layout_faults;
    let mut shortened = 0;
    for gap in [0.0, 1.0, 2.5] {
        let options = NestOptions { squeeze: Some(3000), ..strip_opts(gap) };
        let ctx = NestContext::with_own_rotations(interlocking_parts(), options.clone()).unwrap();
        let plain = nest(interlocking_parts(), strip_opts(gap), 8, |_, _| {});
        let tight = nest(interlocking_parts(), options, 8, |_, _| {});
        assert_eq!(tight.placements.len(), 12);
        assert!(tight.sheets[0].used_h <= plain.sheets[0].used_h);
        if tight.sheets[0].used_h < plain.sheets[0].used_h - 1e-6 {
            shortened += 1;
        }
        let faults = layout_faults(&ctx, &tight, 4000.0);
        assert!(faults.is_empty(), "gap {gap}: {faults:?}");
    }
    // Else the test would test nothing.
    assert!(shortened >= 2, "tightening shortened {shortened} of 3");
}

/// On fixed sheets tightening leaves the nest as it is.
#[test]
fn tightening_leaves_fixed_sheets_alone() {
    let options = NestOptions { sheet_width: Some(60.0), sheet_height: Some(60.0), ..strip_opts(1.0) };
    let plain = nest(interlocking_parts(), options.clone(), 4, |_, _| {});
    let tight = nest(interlocking_parts(), NestOptions { squeeze: Some(4000), ..options }, 4, |_, _| {});
    assert_eq!(plain, tight);
}

/// With no sheet at all the nest's bounding box gets smaller, never wider or
/// longer than it was, the nest stays valid, and chunks give the same nest.
#[test]
fn tightening_without_a_sheet_shrinks_the_bounding_box() {
    use nest_core::check::layout_faults;
    use nest_core::driver::nest_in;
    use nest_core::squeeze::{squeeze_measure, Squeeze, SqueezeConfig};
    let mut smaller = 0;
    for gap in [0.0, 1.0, 2.5] {
        let options = NestOptions { sheet_width: None, margin: 0.0, ..strip_opts(gap) };
        let mut ctx = NestContext::with_own_rotations(interlocking_parts(), options.clone()).unwrap();
        let plain = nest_in(&mut ctx, 8, &mut |_, _| {});
        let tight = nest(interlocking_parts(), NestOptions { squeeze: Some(3000), ..options.clone() }, 8, |_, _| {});
        assert_eq!(tight.placements.len(), 12);
        assert!(tight.sheets[0].used_w <= plain.sheets[0].used_w + 1e-9, "gap {gap}: wider");
        assert!(tight.sheets[0].used_h <= plain.sheets[0].used_h + 1e-9, "gap {gap}: longer");
        let (before, after) = (squeeze_measure(&ctx, &plain), squeeze_measure(&ctx, &tight));
        assert_eq!(before, plain.sheets[0].used_w * plain.sheets[0].used_h);
        if after < before - 1e-6 {
            smaller += 1;
        }
        let faults = layout_faults(&ctx, &tight, 4000.0);
        assert!(faults.is_empty(), "gap {gap}: {faults:?}");
        let worker = NestContext::with_own_rotations(interlocking_parts(), options).unwrap();
        let mut run = Squeeze::new(&worker, &plain, 3000, SqueezeConfig::default());
        while !run.run(&worker, 333) {}
        assert_eq!(run.best(), &tight, "gap {gap}: chunks");
    }
    // Else the test would test nothing.
    assert!(smaller >= 1, "tightening made none of 3 smaller");
}

/// The "automatic" rule says yes to a loosely packed strip, no to a tight one
/// and to anything but a strip; the default budget follows the orientations.
#[test]
fn tightening_is_recommended_only_for_loosely_packed_strips() {
    use nest_core::squeeze::{tighten_moves, tighten_recommended};
    let poly = |pts: &[(f64, f64)]| pts.iter().map(|&(x, y)| Pt { x, y }).collect::<Vec<Pt>>();
    let combs = vec![NestPart::new(1, vec![poly(&[(0.0, 0.0), (20.0, 0.0), (20.0, 12.0), (16.0, 12.0), (16.0, 3.0), (12.0, 3.0), (12.0, 12.0), (8.0, 12.0), (8.0, 3.0), (4.0, 3.0), (4.0, 12.0), (0.0, 12.0)])], vec![], 6)];
    let rects = vec![rect_part(1, 20.0, 10.0, 6)];
    let fixed = NestOptions { sheet_height: Some(200.0), ..strip_opts(1.0) };
    // Six 20 x 10 rectangles tile a 60-wide strip with nothing to spare.
    let tight = NestOptions { gap: 0.0, margin: 0.0, ..strip_opts(0.0) };
    for (parts, options, want) in [(combs.clone(), strip_opts(1.0), true), (rects, tight, false), (combs, fixed, false)] {
        let mut ctx = NestContext::with_own_rotations(parts, options).unwrap();
        let result = nest_core::driver::nest_in(&mut ctx, 0, &mut |_, _| {});
        assert_eq!(tighten_recommended(&ctx, &result), want);
    }
    // Quarter turns: a rectangle looks the same at 0 and 180 degrees, but may
    // take four orientations, so a quarter of the work goes to each move.
    let mut ctx = NestContext::with_own_rotations(vec![rect_part(1, 20.0, 10.0, 6)], strip_opts(1.0)).unwrap();
    let result = nest_core::driver::nest_in(&mut ctx, 0, &mut |_, _| {});
    assert_eq!(tighten_moves(&ctx, &result), 100_000);
    let none = NestOptions { rotation_step: 0.0, ..strip_opts(1.0) };
    let mut ctx = NestContext::with_own_rotations(vec![rect_part(1, 20.0, 10.0, 6)], none).unwrap();
    let result = nest_core::driver::nest_in(&mut ctx, 0, &mut |_, _| {});
    assert_eq!(tighten_moves(&ctx, &result), 400_000);
}

/// A part that alone sets the strip's length, standing upright though it
/// could lie flat, with loose parts beside it: every shorter length leaves
/// it sticking out and overlapping nothing. Tightening must still end, and
/// must lay it flat.
#[test]
fn tightening_ends_when_one_upright_part_sets_the_length() {
    use nest_core::driver::nest_in;
    use nest_core::squeeze::{Squeeze, SqueezeConfig};
    let parts = || vec![rect_part(1, 10.0, 50.0, 1), rect_part(2, 8.0, 8.0, 3)];
    let upright = NestOptions { rotation_step: 0.0, ..strip_opts(1.0) };
    let mut ctx = NestContext::with_own_rotations(parts(), upright).unwrap();
    let start = nest_in(&mut ctx, 0, &mut |_, _| {});
    let turning = NestContext::with_own_rotations(parts(), strip_opts(1.0)).unwrap();
    let mut run = Squeeze::new(&turning, &start, 5000, SqueezeConfig::default());
    let mut calls = 0;
    while !run.run(&turning, 500) {
        calls += 1;
        assert!(calls <= 5000, "a chunk made no progress");
    }
    assert!(run.best().sheets[0].used_h < start.sheets[0].used_h - 20.0, "{} from {}", run.best().sheets[0].used_h, start.sheets[0].used_h);
}
