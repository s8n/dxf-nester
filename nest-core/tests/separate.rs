//! The exact strip search: valid layouts, the same ones every time, exact fits.

use nest_core::check::layout_faults;
use nest_core::driver::{nest_in, NestResult};
use nest_core::nest::{NestContext, NestOptions, NestPart, Pt};
use nest_core::separate::{separate_strip, SeparateConfig};

fn part(id: i32, points: &[(f64, f64)], count: u32) -> NestPart {
    NestPart::new(id, vec![points.iter().map(|&(x, y)| Pt { x, y }).collect()], vec![], count)
}

fn shorten(parts: Vec<NestPart>, width: f64, step: f64, evals: f64, runs: usize) -> (f64, NestResult) {
    let opts = NestOptions { sheet_width: Some(width), rotation_step: step, exact_rotations: true, ..Default::default() };
    let mut ctx = NestContext::with_own_rotations(parts, opts).unwrap();
    let start = nest_in(&mut ctx, 5, &mut |_, _| {});
    let (best, _) = separate_strip(&ctx, &start, &SeparateConfig::default(), runs, 3, |report| report.evals as f64 / evals);
    assert_eq!(layout_faults(&ctx, &best, 2000.0), Vec::<String>::new());
    assert!(best.sheets[0].used_h <= start.sheets[0].used_h);
    (start.sheets[0].used_h, best)
}

fn mixed() -> Vec<NestPart> {
    vec![
        part(1, &[(0.0, 0.0), (10.0, 0.0), (10.0, 3.0), (3.0, 3.0), (3.0, 6.0), (10.0, 6.0), (10.0, 9.0), (0.0, 9.0)], 4),
        part(2, &[(0.0, 4.0), (3.0, 3.0), (4.0, 0.0), (5.0, 3.0), (8.0, 4.0), (5.0, 5.0), (4.0, 8.0), (3.0, 5.0)], 5),
        part(3, &[(0.0, 0.0), (6.0, 1.0), (2.0, 5.0)], 8),
    ]
}

#[test]
fn shortens_and_repeats() {
    let (before, once) = shorten(mixed(), 30.0, 90.0, 200_000.0, 3);
    let (_, again) = shorten(mixed(), 30.0, 90.0, 200_000.0, 3);
    assert!(once.sheets[0].used_h < 0.97 * before, "{} of {before}", once.sheets[0].used_h);
    assert_eq!(once, again);
}

#[test]
fn solves_a_jigsaw() {
    // A 10 x 10 square cut into five.
    let parts = vec![
        part(1, &[(0.0, 0.0), (6.0, 0.0), (4.0, 5.0), (0.0, 3.0)], 1),
        part(2, &[(6.0, 0.0), (10.0, 0.0), (10.0, 4.0), (4.0, 5.0)], 1),
        part(3, &[(0.0, 3.0), (4.0, 5.0), (3.0, 10.0), (0.0, 10.0)], 1),
        part(4, &[(4.0, 5.0), (10.0, 4.0), (8.0, 10.0), (3.0, 10.0)], 1),
        part(5, &[(10.0, 4.0), (10.0, 10.0), (8.0, 10.0)], 1),
    ];
    let (_, best) = shorten(parts, 10.0, 0.0, 300_000.0, 2);
    assert!(best.sheets[0].used_h < 10.0 + 1e-6, "{}", best.sheets[0].used_h);
}
