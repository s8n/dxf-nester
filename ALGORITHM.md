# Nesting Algorithm & Architecture

This document covers how `nest-core` scores layouts, searches for placements, tightens strips, and keeps results deterministic across machines. For the crate API and WASM build details, see [`nest-core/README.md`](nest-core/README.md). For benchmark history and rejected ideas, see [`EXPERIMENTS.md`](EXPERIMENTS.md).

## Optimization goal and scoring

Layouts are ranked lexicographically:

1. **Parts placed** — every part placed beats any layout with unplaced parts.
2. **Material used** — fewest sheets (fixed-size) or shortest strip (fixed-width).
3. **Shared cut line vs. reusable leftover** (spacing `0` only) — shared straight-edge length is weighed against the leftover score: a shared edge as long as the sheet's short side is worth `0.4` sheets of leftover score (`SHARED_WORTH` in `nest-core/src/driver.rs`). If spacing is above `0`, shared cut line is ignored. Advanced settings can switch this to prioritize leftover outright.
4. **Reusable leftover** — continuous free space worth keeping across all sheets (including cutouts inside parts).

Because optimal 2D irregular nesting is NP-hard, these criteria guide comparison and selection rather than guaranteeing a global optimum.

### How metrics are computed

- **Leftover** (`nest-core/src/leftover.rs`): free space on each sheet is decomposed into rectangles, picking the highest-value rectangle first. Three settings control scoring:
  - *Smallest offcut worth keeping* (default `3%` of a sheet, or of the bounding box in Auto mode): smaller pieces score `0`.
  - *Narrowest offcut worth keeping* (default `10%` of the sheet's short side): thinner pieces score `0`; wider pieces ramp up linearly to full weight at `1.5×` that width.
  - *Offcuts: prefer*: by default (*Fewer, larger offcuts*), a piece of area share `s` scores `s^1.5`, so enlarging a big offcut can beat preserving two smaller ones. *Most leftover in total* scores plain area.
- **Shared cut line** (`shared_cut_length` in `nest-core/src/driver.rs`): total length where a straight edge of one part coincides with a straight edge of another.

### Known gap

The scoring rules select the best layout found, but constructive placement only approximates them (it favors touching edges and filling pockets over planning around future offcut rectangles). Small parts are explicitly moved out of offcuts during the tidy step below; larger parts rely on the pass variety and search.

## Constructive nesting (`nest.rs`, `grid.rs`)

### Rasterization and placement

1. Parts are rasterized onto a bitset grid with holes and pockets kept open, using a conservative outline so thin features never vanish.
2. Placement runs bottom-up. For each part, every allowed orientation's lowest valid position is found, and ties favor the placement with the most **touching perimeter** against already-placed parts or sheet edges. This pulls parts into corners, pockets, and interlocking shapes.
3. Spacing is enforced by morphologically dilating each placed footprint before writing it into the occupancy grid, so clearances hold for concave edges and holes.

### Grid search acceleration

For every row of the sheet, the engine tracks the longest free run. Rows shorter than the part's widest run are skipped entirely. Along a row, the search jumps directly to the next stretch wide enough to hold that run, and collisions advance past the entire occupied stretch. Collision checks and contact counts are written to auto-vectorize with WebAssembly SIMD (`.cargo/config.toml`). Free stretches are found a 32-cell word at a time, not cell by cell. These shortcuts produce identical placements to a brute-force scan in roughly a quarter of the time.

### Pass variety and background search

Multiple placement orders are evaluated:
- **Biggest-first** and **container-first** orders (promoting parts whose bounding box is mostly empty, like frames and C-channels, so pockets exist before smaller parts are placed). Leading with only one or two containers is also tried.
- **Bottom-left safety pass** and **fill passes** (preferring spots inside the current used area over lower spots that expand the bounding box; some stack large parts squarely).
- **Keep improving** (`driver.rs` `plan_improve`): after the initial passes, the search runs additional layouts (200 by default, planned in batches of 16). The first quarter are random reorderings of biggest-first; the rest hill-climb from the best order found so far by swapping two parts or moving one.

A per-pass tie-break option (`PassSpec.level`) breaks exact orientation ties by lower center of gravity, then further left.

### Exact compaction (`compact.rs`)

The grid only locates a feasible free spot; final coordinates are exact. Parts are slid together along their real outlines until separated by the exact requested spacing (or touching at `0`). A part's outline in each orientation, and which of its rings are holes, is worked out once per job and shared by all passes. Each pass is tried both compacting incrementally after each part (tighter rows and columns, fewer rounding losses) and compacting once at the end (leaving slack so interlocking shapes can drop into place).

## Fixed-sheet tidying (`driver.rs`)

After the winning layout is picked on fixed-size sheets, every part smaller than the minimum offcut size is tested for removal. If removing it frees leftover, it is re-placed in the lowest valid spot that lies outside any kept offcut (i.e., inside scrap space). Small parts on later sheets are also moved into scrap space on earlier sheets. Parts are compacted again, and the tidied layout is kept only if it ranks higher.

## Tightening (`squeeze.rs`)

*Tighten the nest* runs after constructive search on *Fixed width* strips and *Auto* nests (where the nest's bounding box is treated as a strip). It does not apply to fixed-size sheets.

1. The nest is mapped onto a dedicated coarse grid (~450 × 450 cells across the strip).
2. Repeatedly, the strip length is cut by a small step from the best feasible length so far (parts past a random cut line shift down).
3. Overlapping parts are moved one at a time along the x or y axis through their current position, in any allowed orientation, to the position with the lowest overlap cost.
4. Overlap is counted in shared cells with a square-root cost (so thin slivers still matter) and multiplicative pair weights that escalate on repeated overlaps (guided local search).
5. Whenever all overlaps clear, the layout is converted back to exact coordinates and compacted on real outlines; if shorter, it becomes the new best.
6. Failed attempts swap two large parts and continue, occasionally resetting to the shortest feasible layout.
7. The final 20% of the move budget switches to a finer grid (1000 cells across) for smaller compression steps.

The app executes **8 independent runs** with fixed seeds on its worker pool and keeps the best. Because the budget is counted in moves (default `800,000 / orientations`, so `200,000` at 90° steps) rather than wall time, results are deterministic and independent of worker count or chunk size. *Automatic* mode triggers tightening only when the constructive nest is under 83% dense and has fewer than 30 distinct part types.

## Worker pool and determinism

- The web app spawns up to 16 Web Workers (typically `hardwareConcurrency - 1`). Each worker builds its own `NestContext` and executes planned passes in `nest-core`; results fold back in deterministic spec order via `better_pass`.
- Finalization runs on a spare worker while improvement passes continue. Tightening runs its 8 seeded runs in chunks so progress can update and cancel cleanly.
- `nest-core/src/trig.rs` implements `sin`/`cos` directly (matching fdlibm) so floating-point results do not vary across platforms or math libraries.

## References

See the *Papers* section in [`README.md`](README.md#papers) for the core papers used, and [`EXPERIMENTS.md`](EXPERIMENTS.md#papers) for notes on all papers reviewed.
