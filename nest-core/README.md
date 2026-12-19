# nest-core

The nesting engine of [dxf-nester](..), as a Rust library: flat parts in, placements
out. It is the code the web app runs (compiled to WebAssembly there), so a program
that links this crate gets the same nests.

```rust
use nest_core::{nest, NestOptions, NestPart, Pt};

let rect = |w: f64, h: f64| vec![Pt { x: 0.0, y: 0.0 }, Pt { x: w, y: 0.0 }, Pt { x: w, y: h }, Pt { x: 0.0, y: h }];
let parts = vec![
    NestPart::new(1, vec![rect(120.0, 80.0)], vec![], 3), // id, closed outlines, open lines, copies
    NestPart::new(2, vec![rect(40.0, 40.0)], vec![], 6),
];
let opts = NestOptions {
    gap: 2.0,                   // spacing between parts; 0 lets them touch
    sheet_width: Some(300.0),   // None: no sheet, a compact nest of its own shape
    sheet_height: Some(200.0),  // None with a width: a strip of that width
    rotation_step: 90.0,        // degrees; 0 = parts keep their direction
    ..Default::default()
};
let result = nest(parts, opts, 100, |_done, _total| {});
for p in &result.placements {
    // On sheet p.sheet: the part mirrored in x if p.mirror, turned by p.theta
    // (radians) about its own origin, then moved by (p.tx, p.ty).
}
```

## What goes in

- **Parts** (`NestPart`): closed outlines as point lists (curves already flattened to
  short segments), holes included as further rings, plus optional open polylines that
  travel with the part. `NestPart::new` works out size and area. Coordinates are in
  whatever unit the drawing uses; everything else is in the same unit.
- **Options** (`NestOptions`): spacing, sheet margin, sheet size (fixed sheets, a strip
  of fixed width, or none), rotation step, mirroring, and what counts as leftover worth
  keeping (`min_offcut`, `min_offcut_width`, `offcuts`, `prefer`). Every field is
  described on `NestOptions` in `src/nest.rs`; `Default` gives no sheet, no spacing and
  no rotation.
- **`improve`**: how many more layouts to try after the planned passes. The app's
  default is 200; 0 gives the first nest, which is quick.

## What comes out

`NestResult`: one `Placement` per placed copy, the sheets used with the extent of what
is on each, the ids of parts that fit no sheet, the share of stock covered, the
reusable leftover as rectangles, and (with spacing 0) the length of cut line parts
share.

The result is deterministic: the same input gives the same nest, bit for bit, on any
platform. Sine and cosine are computed by the crate itself (`trig.rs`) so that this
does not depend on the platform's maths library.

## The steps, one by one

`nest()` runs one pass after the other. To spread passes over threads, or to show a
first result while more layouts are tried, call the steps yourself (`driver.rs`):

```rust
use nest_core::{better_pass, finalize, plan_improve, plan_stage1, run_pass, NestContext};

let mut ctx = NestContext::with_own_rotations(parts, opts).expect("something to nest");
let mut best = None;
for spec in plan_stage1(&ctx) {
    let pass = run_pass(&mut ctx, &spec, |_, _| {});
    if best.as_ref().map_or(true, |(b, _)| better_pass(&pass, b)) {
        best = Some((pass, spec));
    }
}
// ... plan_balanced() and plan_improve() give further specs from the best so far ...
let result = finalize(&mut ctx, &best.unwrap().0);
```

A pass depends only on the parts, the options and its spec, so each thread can build
its own `NestContext` from the same input and run any of the specs; results are folded
with `better_pass` in spec order. That is how the app's worker pool uses it.

## Tightening a nest

`NestOptions::squeeze: Some(moves)` has `nest()` finish with push-apart
(`squeeze.rs`), which the app calls "Tighten the nest": it lets parts overlap in a
strip that is too short and moves them apart, and keeps every shorter strip it
resolves. It works on a strip (a width and no height) and on a nest with no sheet
at all, where the nest's bounding box is the strip: its width is kept, its length
shortened, and the smaller box is what counts (`squeeze_measure()` gives the figure
it reduces in either case). A nest on fixed-size sheets comes back as it is. The budget is a number of moves, so the result is deterministic like the
rest.

To show progress or stop part-way, run it yourself in chunks. A `Squeeze` holds all
of its state; the nest it ends with is the same however the budget is cut up:

```rust
use nest_core::squeeze::{tighten_moves, tighten_recommended, Squeeze, SqueezeConfig};

let result = finalize(&mut ctx, &best);
if tighten_recommended(&ctx, &result) {
    let mut run = Squeeze::new(&ctx, &result, tighten_moves(&ctx, &result), SqueezeConfig::default());
    while !run.run(&ctx, 5_000) {
        let (done, budget) = run.progress();
        // run.best() is the shortest so far; run.improvements() changes with it.
    }
    let tightened = run.best().clone();
}
```

Every call takes the context the run started with, or one built from the same parts
and options (as on another thread). `tighten_recommended()` is the app's *Automatic*
setting (a strip the search left under 83 % dense, of fewer than 30 different parts)
and `tighten_moves()` its default budget (400 000 moves shared out over the
orientations a part can take). In the
WebAssembly interface the same run is `beginTighten`, `runPhase`, `phaseBest` and
`endPhase` on `NestSession`.

## Not in the crate

Reading and writing DXF, grouping drawing entities into parts, and merging coincident
cut lines on export are in the app's TypeScript (`src/dxf`, `src/parts.ts`).

## Building for the web

```sh
rustup target add wasm32-unknown-unknown
cargo install wasm-bindgen-cli   # the version of wasm-bindgen in Cargo.lock
npm run build:wasm               # from the repository root; writes nest-core/pkg
```

`src/lib.rs` holds the WebAssembly interface (`NestSession`, `nest`), which passes
everything as JSON. `src/nest/core.ts` in the repository declares those shapes as
TypeScript types and wraps the calls.

## Tests

`cargo test` runs the crate's own tests and the example above, among them that
tightening in chunks of any size gives the nest `nest()` gives and that tightened nests
pass the independent validity check in `check.rs` (overlap by area, spacing, bounds,
counts). The behaviour tests are
in the repository and run against the WebAssembly build (`npm test`): what nests into
what, spacing and margins held exactly, sheets counted, and a few nests recorded to the
last digit (`tests/golden.test.ts`).
