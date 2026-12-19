# What has been tried

A record of ideas for better or faster nesting that have been tested against the
benchmark, whether or not they were adopted, and of the papers read along the way. Its
purpose is to stop the same idea being tried twice. Add to it whenever something is
measured, including when the answer is no.

How to read the figures: "stock" is the benchmark's *stock consumed* (sheets minus
reusable leftover, or strip length; see the README), lower is better, compared as a
geometric mean over jobs. Unless it says otherwise a comparison is at the app's
default of 200 extra layouts. Results are deterministic, so a difference in stock is
real; times are rough, most were taken with other work on the machine. "Academic" is
the 16 ESICUP strip instances, "real" the 23 jobs on fixed sheets from open-hardware
projects and the repository's fixtures.

## Adopted

| What | Effect | Where |
|---|---|---|
| Grid search skips rows where a part's widest stretch has no room, jumps along a row to where it has, and moves past the whole occupied stretch on a collision | Same nests; plain benchmark 7.2 s → 1.6 s (academic), 51.7 s → 12.3 s (real) | `a510ad5..ded3ae9`, `nest.rs` `find_fit` |
| "Keep improving": first quarter random reorderings, then hill climbing from the best order (swap two parts, or move one), and 200 layouts by default | −2.2 % stock academic (14 better, 0 worse), −0.8 % real (10 better, 3 worse), against 100 random layouts, in less time | `ded3ae9`, `driver.rs` `plan_improve` |
| Tidy step: small parts moved out of the offcuts of the chosen layout, and from later sheets into scrap space on earlier ones | LifeTrac −1.4 %, Fisher −1.7 %, iTopie −1.9 %, none worse; under 0.4 s on the largest job | `853a9a9`, `driver.rs` `tidy_small_parts` |
| The whole pipeline in Rust, the TypeScript engine removed | Same nests; passes about 2× faster; plain benchmark 11.5 s → 8.3 s | `9a167eb`, `772d2cf` |
| Own sine and cosine (fdlibm's) | Nests identical on every platform; values are V8's, so nothing moved | `9a167eb`, `trig.rs` |
| An outline counts as a hole of another only if most of its corners lie in it | Bug fix: parts could be slid into a solid outline that touched another outline of the same part | `13f3dcf`, `compact.rs` `build_shape` |
| A squared-up orientation for parts drawn askew | 8 to 40 % less stock on such jobs, nothing else changed | `fe680a5` |
| Push-apart, as "Tighten the nest" (off by default; strips only) | Academic density 76.8 → 81.5 % on average in about 10 s, better than the ordinary search given the same time on 15 of 16 jobs; with it off nothing changes | `12c5aa8`, `6939047`, `squeeze.rs`; below |

### Push-apart (overlap minimisation): "Tighten the nest"

`nest-core/src/squeeze.rs`; in the app "Tighten the nest" under Advanced, off by
default (crate option `squeeze`: a budget in moves; with it off every nest is as
before, the golden records and the benchmark unchanged). Strips only. After the
ordinary search, the finished nest is put on a grid of its own; then the strip is
cut back one step at a time (from the shortest layout
resolved so far, everything beyond a random line slid down by the step), parts are
moved one at a time to where they overlap least until nothing overlaps, and every
layout without overlap is put back on exact positions and slid together on the
real outlines. The shortest is kept.

- **Representation.** Per part an orientation and a grid cell; per pair the cells
  they share (one mask dilated by the spacing), kept in an n x n matrix. Masks are
  stored as stretches of cells per row and per column, so the overlap of a part
  with a neighbour along a whole line across or along the strip is a sum of
  trapezoids, built with second differences (Egeblad's line search on a raster).
  A first version read overlaps from tables per pair of orientations and offset,
  filled in on demand: correct, but 5 to 10 times slower on jobs with large parts
  and heading for hundreds of MB.
- **A move** is one overlapping part tried at every position along the line across
  and the line along the strip through where it is, in each allowed orientation,
  and at the 8 cells around it.
- **Search: what works and what did not.** Egeblad/Umetani as written (overlap as
  area, weight of an overlapping pair raised at each local minimum, strip cut by
  2 % with cut-off parts dropped at random, lengthened 0.5 % on failure) gave
  nothing: on shapes0 it could not even put the starting nest back on the grid
  without making the strip 8 % longer. On a grid, parts that touch along a slanted
  edge share a cell or two, an overlap that area counts as next to nothing, so a
  layout stalls with a few single-cell overlaps that no weight lifts. A fixed
  penalty per overlapping pair (Egeblad's term) and trying the cells around the
  part helped a little. What made it work is sparrow's design: overlap costs the
  square root of the shared cells times the pair's size (a sliver counts), weights
  multiplied by 1.2 to 2 for overlapping pairs and decaying by 0.95 towards 1 for
  the rest after every sweep, an attempt ends after 200 sweeps without a new least
  overlap and a length is given up after 3 such attempts, steps of one cell
  (0.2 %), slid rather than scattered, and after a failure going on from the
  failed layout with two large parts swapped (back to the shortest after 8 failures
  in a row).
- **Resolution.** The grid has as many cells as a 450 x 450 square over the area of
  the strip handed in (so a short wide strip is not short of cells along it).
  Conservative masks make a tight nest need 0.5 to 3 % more length on the grid
  (shapes0: 2 % at 300 cells, 1 % at 450); finer grids cost moves. 300 and 450
  were measured on all 16 jobs: equal at 10 s, 450 better at 1 and 5 minutes
  (average 82.8 against 82.2 and 83.5 against 82.8). 150 was much worse (shapes0
  and jakobs1 never got below the start), 500 slower without being better on four
  jobs at 30 s.
- **Cost of a move**, native, at 450: 13 µs (dighe2) to 87 µs (jakobs1, jakobs2),
  25 to 50 µs on most jobs; in WASM 1.16x (shapes1) and 1.22x (jakobs2) that,
  with the same nest. Budgets for 10 s / 1 min / 5 min are about 120 k / 700 k /
  3.4 M moves on jakobs2 and 750 k / 4.5 M / 22 M on dighe2.

Measured natively (`nest-core/examples/squeeze.rs`, jobs dumped by
`bench/dump.ts`), 6 jobs at a time with another agent's work on the machine, so
seconds are rough. "Ordinary" is `nest` with N layouts, N chosen from the time of
200 layouts so that it takes as long as 200 layouts plus push-apart for the given
time (actual times came out 0.6 to 1.1 of the target). Density in percent; every
layout reported was checked by area and by edges (below): no faults.

| job | best published | 200 layouts | ordinary 10 s | 1 min | 5 min | push-apart 10 s | 1 min | 5 min |
|---|---|---|---|---|---|---|---|---|
| albano | 89.8 | 87.1 | 87.4 | 87.4 | 87.4 | 88.0 | 89.5 | 89.5 |
| blaz | 86.2 | 77.3 | 77.1 | 80.0 | 81.4 | 81.4 | 81.4 | 84.1 |
| dagli | 90.2 | 83.8 | 84.2 | 84.7 | 83.6 | 84.3 | 86.1 | 86.1 |
| dighe1 | 100 | 69.6 | 74.1 | 84.4 | 96.9 | 89.9 | 96.0 | 96.0 |
| dighe2 | 100 | 71.6 | 74.7 | 79.5 | 76.8 | 86.8 | 86.8 | 86.8 |
| fu | 92.4 | 86.4 | 86.4 | 85.2 | 87.2 | 86.9 | 89.1 | 89.9 |
| han | – | 67.8 | 71.3 | 72.8 | 73.1 | 77.3 | 78.6 | 79.3 |
| jakobs1 | 89.3 | 81.7 | 81.7 | 81.7 | 81.7 | 84.1 | 85.2 | 89.1 |
| jakobs2 | 87.7 | 72.1 | 74.2 | 74.2 | 74.2 | 78.8 | 79.5 | 80.4 |
| mao | 86.9 | 82.8 | 79.6 | 80.4 | 83.0 | 83.7 | 84.7 | 84.7 |
| marques | 92.0 | 84.8 | 85.2 | 86.1 | 86.3 | 88.3 | 89.2 | 89.8 |
| shapes0 | 70.0 | 60.9 | 62.8 | 63.3 | 64.3 | 62.3 | 63.7 | 64.7 |
| shapes1 | 76.7 | 66.5 | 67.0 | 68.7 | 67.6 | 69.4 | 70.7 | 70.8 |
| shirts | 90.9 | 84.4 | 83.6 | 84.8 | 84.5 | 84.7 | 85.1 | 85.3 |
| swim | 79.8 | 69.2 | 70.9 | 72.5 | 73.0 | 72.3 | 73.6 | 73.7 |
| trousers | 92.6 | 82.8 | 82.8 | 83.7 | 83.7 | 85.6 | 85.6 | 85.6 |
| average | | 76.8 | 77.7 | 79.4 | 80.3 | 81.5 | 82.8 | 83.5 |

Against the ordinary search for the same time: 15 better / 1 worse at 10 s, 16 / 0
at 1 minute, 15 / 1 at 5 minutes (the losses: shapes0 at 10 s, dighe1 at 5 minutes,
where 57 000 layouts of hill climbing found a 96.9 % jigsaw). Average density 83.5
against 80.3 at 5 minutes; on the 15 jobs with a published figure 83.8 against
80.8, with 88.3 published: 40 % of the way from the ordinary search to the best. Most of the gain comes in the first
minute; from 1 to 5 minutes the average moves 0.7 points.

Where it stalls: only 2 % (shirts, 4 of 253) to 15 % (dighe1) of shortened strips
are resolved; most are given up. What is left when a length is given up is small:
1 to 10 pairs sharing 0.01 % to 0.4 % of all part cells. The search spends its
time an inch short. Shirts (99 parts) and trousers barely move after the first
10 seconds.

Validity: `nest-core/src/check.rs` (used by the tests and the measuring example,
never by the nester) checks counts and allowed orientations, that every part is
inside the strip, and per pair of parts whose boxes meet: samples of the boxes'
overlap on a grid of 4000 cells across the strip in both outlines (catches one
part inside another), edges crossing, and with a spacing the least distance
between outlines. The first version of the check flagged a touching vertex as a
crossing (a distance of 1.5e-12 at coordinates of 10 000, an absolute tolerance
too small for them); it is now relative to the sheet. Densities above stay below
the published ones on every job.

**In the app.** A setting with three values, off (the default), automatic and
always, and the amount of work in moves. It runs after "keep improving" (or straight
after the first nest when extra layouts are 0) on one worker, in chunks of moves
that the main thread sizes to about 150 ms each; a chunk ends before a move and the
next goes on from there (`Squeeze` holds the whole state), so the nest is the same
however the budget is cut up, and the same on any machine. Every shorter strip is
shown as it is found; Stop keeps the shortest so far. On fixed sheets and in Auto
mode it does nothing, and the settings say so.

**Still provisional**, each in one place in the crate so that measured values drop
in without touching the app: the rule for *automatic* (`tighten_recommended()`:
a strip whose parts fill their convex hulls less than 0.9 on average, which picks 7
of the 16 academic jobs and misses dighe1, dighe2 and fu, convex parts that gain a
lot) and the default budget (`TIGHTEN_MOVES`, 120 000 moves: about 10 s natively on
jakobs2, the slowest job per move, and a second or two on the fastest).

Directions not tried: sparrow's compression phase
(smaller steps from the best at the end), sampling positions all over the strip
instead of only along lines through the part, a coarse-to-fine schedule of grids,
and starting from several layouts of the ordinary search instead of only the best.

**Fixed sheets** (not built): the same machinery fits two goals there. To enlarge
the offcut, treat the last sheet as a strip whose length is cut back along its
long side, with the other sheets left alone; the leftover is then one rectangle
across the sheet, which is the shape the leftover score favours. To save a whole
sheet, put the last sheet's parts on the others overlapping and separate (Faroe et
al.'s scheme for bin packing); the experiment with emptying the least-filled sheet
suggests the sheet count is mostly set by a few large parts, so the first use is
the likelier gain.

## Tried and not adopted

Each entry says what was measured and, where the code survives, where to find it.

### Order search

- **Hill climbing for the whole search**, or in alternate batches, instead of only
  after the first quarter. Mixed: at 100 layouts 10 better / 5 worse academic and
  9 / 8 real for the whole search; alternate batches 11 / 3 and 9 / 4 with real stock
  0.5 % worse. The first-quarter-random version was the only one with few losers.
- **Occasional large shuffles while climbing** (Burke et al.'s "N Opt": every tenth
  layout swaps up to half the parts). Noise: 4 better, 7 worse, each by a percent or
  two.
- **A longest-first starting order** next to biggest-first (Burke et al. sort by
  length as well as area). No job changed.
- **An extra order treating parts within 5 % in area as equal.** Two jobs better, two
  worse, 25 % more time. (`fe680a5`)
- **Jostling** (Dowsland et al. 1998): repack from the opposite corner in the order
  the parts lie in the previous layout, back and forth, as one layout in eight. Worse:
  0 better, 5 worse academic. A chain of 20 jostle passes was almost always longer
  than the layout it started from (shapes0: 68.5 at the start, then mostly 70 to 75).
  The paper compared it with random orders; here the search starts from biggest-first
  and climbs. It needed a pass that packs from the far corner (the sheet turned half
  a turn), which was built and removed again.

### Where a part goes

- **Choosing the orientation with the lowest top edge** instead of the lowest origin
  (the rule in the bottom-left-fill papers). 7 better, 7 worse on real jobs, academic
  unchanged.
- **A second candidate position per orientation** (leftmost-lowest next to
  lowest-left), chosen by contact. Worse: no job better, 11 worse by up to 13 %; a
  part against the left edge touches a lot of wall, so the contact score builds towers
  there. (`fe680a5`)
- **A pairing term as a tie-break behind contact.** No effect: one job of 31 changed.
  (`fe680a5`)
- **Not dealing small parts to a target sheet** when a pass deals parts across sheets
  (they go first-fit instead). LifeTrac −2.0 %, Fisher +0.4 %, and the largest job
  three times slower (194 s against 59 s). The tidy step fixes the same layouts
  without the cost.
- **Pairwise clustering** (Elkeran 2013): find pairs of parts that interlock, nest
  each pair as one part. Built in full (coarse-grid search for the position, refined
  on the nesting grid, closed up on the exact outlines), compared as "nest with pairs"
  against "nest singly":
  - pairs judged by convex-hull fill: 7 jobs form pairs; 2 better (jakobs2 −2.8 %,
    swim −1.8 %), 3 worse, 2 unchanged;
  - pairs judged by bounding-box fill: 17 jobs form pairs; 6 better, 9 worse; no real
    job gains;
  - made-up jobs with 20 to 30 identical L-brackets, triangles and U-channels: within
    1.5 % either way, triangles 17 % worse at spacing 0.

  Even with both tried and the better kept, about 1 % on the academic jobs that form
  pairs, for a doubled first nest. The touching-perimeter rule already finds these
  fits: on 24 L-brackets pairing changes nothing.

- **Placing big parts for the offcut** (the gap the README admits to): on fixed
  sheets, a part of at least 10 % of a sheet goes to whichever candidate position
  (lowest fit, a fit inside the used box, a stacked fit, per orientation) leaves the
  sheet the highest leftover score; the pass's usual rule decides only between
  candidates within 0.002 of each other. As two extra first passes and half of the
  random improvement orders; dealing passes never use it.
  - First nest: stock 2 better, 2 worse, 19 unchanged; the engine's own leftover score
    5 better, 0 worse. The two "worse" jobs have a clearly larger largest offcut
    (jpl-rover 0.19 → 0.35 of a sheet, case-skewed 0.37 → 0.55) and less leftover in
    total: the benchmark counts area, the engine ranks by share^1.5.
  - 200 layouts: stock 3 better (skylark-kit −1.0 %, skylark-roof −1.4 %, voron0
    −0.8 %), 0 worse, 20 unchanged. A control that changed the same half of the random
    orders in another way moved the two Skylark jobs by as much (and made four jobs
    worse), so part of that is the search landing elsewhere, not the rule.
  - Cost: a first nest +16 %, a 200-layout run +37 % on fixed-sheet jobs, up to 3× on
    small ones (every climbing layout pays for scoring candidates).
  - Variants that were worse: a threshold of 3 % of a sheet; a strict tie (tiny
    leftover gains overrode contact and LifeTrac's score fell); scoring candidates by
    area instead of score, or letting dealing passes use the rule (case-x3 went from 3
    sheets to 4).
  - The drawings show the rule doing what it should (panels stood up as columns,
    one full-height offcut) and its short sight (a plate turned for a gain of 0.003
    that cost a strip later parts could have used).

  Not adopted as it stands: the gain is small and partly luck, the cost is not. Worth
  returning to only with cheaper scoring (fewer pieces, or a coarser leftover grid) and
  after deciding whether the benchmark should count leftover the way the engine ranks
  it. Branch `idea/offcut-aware-placement`, `650ab38`.

### After the search

- **Emptying the least-filled sheet**: moving all its parts into free space on the
  other sheets, with a fallback that re-nests a receiving sheet around a part that
  does not fit. 0 better, 0 worse, 39 unchanged, and 1 to 6 s more in finalizing. The
  sheet count is set by a few large parts (Voron's panels fit two to a sheet, iTopie's
  plates three), not by free area; on `case-x3`, `fancase` and `risha` any two sheets
  hold more than one sheet's worth; where parts could move (Fisher, 21 of 23) the
  leftover got worse. Branch `idea/empty-last-sheet`, `280758b`.

### Speed

- **Searching on a coarser grid, finishing on the fine one**: the extra layouts on a
  grid half as fine, the best four re-run at full resolution. Worse at equal layouts
  (+1.2 % stock, 6 better / 17 worse, 43 % of the time) and at equal time (400 coarse
  layouts: +1.6 %, 10 / 21). A plain search with 90 layouts beats both in a third of
  the time. Two reasons: a pass on the coarser grid is only about 2× faster, since
  exact positioning, compaction and scoring do not get cheaper; and the coarse grid
  ranks hill-climbing moves poorly (rank correlation with the fine grid 0.79 at the
  median, near zero on skylark-kit, skylark-roof and iTopie). Branch
  `idea/coarse-search`, `e3418b5`, with the measuring script `bench/coarse.ts`.

## Not tried

- **Several strip widths in Auto mode**, keeping the smallest bounding area. The
  benchmark has no Auto-mode job, so there is nothing to measure it with yet.
- **Multi-core nesting inside the crate** (`nest_parallel` on standard threads, a
  native benchmark runner). Deferred; a job is nested on one core, the app spreads
  passes over workers.
- **Solving small jobs exactly**: for a job of 6 to 12 parts, enumerating orders and
  orientations with pruning instead of sampling 200 layouts. It would be a second
  solver picked for small jobs, next to the main one. Parked on purpose (2026-12-18)
  until there is less in flight on the main solver. The two jigsaw instances (dighe1,
  dighe2: perfect answer 100 %, about 70 % today) are the obvious test.
- **Dynamic choice of the next part** (TOPOS and its revision by Bennell & Song: at
  each step pick the part and position that score best, instead of following an
  order), and **beam search** or a **genetic algorithm** over the order (Bennell &
  Song; Mundim et al.). The papers run thousands of layouts per job; at 200 they are
  not expected to beat hill climbing, but this has not been measured.

## Lessons for the next experiment

- **Check validity before believing a number.** A layout denser than the best
  published one is a bug: shapes1 once showed 79.8 % against a published 76.7 %,
  because pair members were being taken for holes and parts overlapped. An overlap
  check by area (fill both outlines on a fine grid, count cells in both) is more
  reliable than testing corners, which misreads parts that touch along an edge.
- **Take a reference run first**, on the unchanged code at the same settings, and
  compare stock job by job. `npm run bench -- --improve 200 --parallel N`.
- **At spacing 0 the ranking prefers shared cut line to leftover**, so "stock" on
  those real jobs can get worse while the layout the user asked for gets better.
- **The benchmark's "stock" and the engine's ranking are not the same measure.** Stock
  subtracts the leftover's area (weighted for narrowness); the engine ranks layouts by
  each piece's share of a sheet to the power 1.5, so one big offcut beats two that add
  up to more. A change that does what the engine is asked to do can show as "worse"
  in stock. Report both when a change is about offcuts.
- **Look at the drawings** (`npm run bench:show`) when a job moves, in either
  direction.
- A constructive nester with a few hundred layouts sits 3 to 15 points of density
  below the best published results on the academic instances. Nothing in the
  ordinary search closes that; letting parts overlap (push-apart, under Adopted) closes
  about a third of it in a minute or five.
- **On a grid, small overlaps must cost more than their area.** Parts touching
  along a slanted edge share a cell or two; with overlap counted as area, overlap
  minimisation stalled on such slivers. A cost that grows like the square root of
  the overlap (sparrow's) fixed that.
- **Compare a slow mode with the ordinary search given the same time**, not with
  200 layouts: given 5 minutes, hill climbing alone solved dighe1 to 96.9 %.

## Papers

What was read, how closely, and whether it is worth going back to. "Used" means the
code follows it; those two are also listed at the end of the README.

| Paper | Read | Verdict |
|---|---|---|
| Burke, Hellier, Kendall, Whitwell (2006). *A new bottom-left-fill heuristic algorithm for the two-dimensional irregular packing problem.* Oper. Res. 54(3). doi:10.1287/opre.1060.0293 | The algorithm summary and local search sections | **Used**: hill climbing over the order. Its other ideas (N Opt, a length-sorted start, lowest-top orientation) were tested and gave nothing. Tabu search (move to the best of five neighbours even when worse) is untested. Nothing more to get from it. |
| Chehrazad, Roose, Wauters (2021). *A fast and scalable bottom-left-fill algorithm ... using a semi-discrete representation.* arXiv:2103.08739 | Placement, rotation and comparison sections | **Used**: the idea of testing against stretches of cells, and resuming a copy where the last went. Its own numbers (a pass in a millisecond or two) show what a pass can cost; worth rereading if pass time matters again. |
| Gardeyn, Vanden Berghe, Wauters (2025). *An open-source heuristic to reboot 2D nesting research* (sparrow). arXiv:2509.13329 | In full; reread for push-apart (its overlap proxy, weights and schedule) | The state of the art, with source code in Rust (not copied). **Used** in push-apart (`squeeze.rs`): overlap cost growing like a square root, multiplicative weights with decay, small strip steps, strikes, swapping two large parts after a failure. These are what made push-apart work on a grid. Its compression phase, position sampling and pole-based proxy are not used yet; the first two are the next things to try. |
| Gardeyn, Vanden Berghe, Wauters (2025). *Decoupling geometry from optimization in 2D irregular cutting and packing problems* (jagua-rs). arXiv:2508.08341 | Not read beyond the abstract | sparrow's collision engine. Read together with sparrow if that route is taken. |
| Umetani, Murakami (2022). *Coordinate descent heuristics for the irregular strip packing problem of rasterized shapes.* arXiv:2104.04525 | Formulation and method sections | Overlap minimisation on a pixel grid, the closest of that family to this engine's representation. Time limits of 1200 s and up. Relevant only for a slow mode. |
| Sato, Martins, Gomes, Tsuzuki (2019). *Raster penetration map applied to the irregular packing problem.* EJOR 279. doi:10.1016/j.ejor.2019.06.008 | The penetration map and the performance discussion | The same family: penetration depths precomputed per pair of parts on a grid. About 480 s per instance. Relevant only for a slow mode; with Umetani & Murakami the one to read for a raster version. Not reread for push-apart; its idea of a table per pair of orientations by offset was the first representation in push-apart (cell counts, not depths) and was dropped for memory and the cost of filling it. |
| Elkeran (2013). *A new approach for sheet nesting problem using guided cuckoo search and pairwise clustering.* EJOR 231. doi:10.1016/j.ejor.2013.06.020 | The clustering section and the results summary | Pairwise clustering was tested and not adopted (above). The rest is overlap minimisation again. No need to return to the clustering part. |
| Dowsland, Dowsland, Bennell (1998). *Jostling for position: local improvement for irregular cutting patterns.* JORS 49. doi:10.1057/palgrave.jors.2600563 | Method and conclusions | Jostling was tested and not adopted (above). Done with. |
| Bennell, Song (2010). *A beam search implementation for the irregular shape packing problem.* J. Heuristics 16. doi:10.1007/s10732-008-9095-x | The revised TOPOS section | Untested here. Its placement criteria (strip length, overlap of bounding rectangles, rectangle enclosure, each in an "incentive" and a "balance" form) are the place to start if dynamic choice of the next part is ever tried. |
| Kierkosz, Łuczak (2019). *A one-pass heuristic for nesting problems.* Oper. Res. Decis. 29(1). doi:10.5277/ord190103 | The algorithm and the fitting functions | Chooses the next part and position by how little feasible placement area for the remaining parts it destroys. Interesting as a scoring idea; costly on a grid (a full fit map per remaining part per candidate). Untested. |
| Mundim, Andretta, de Queiroz (2017). *A biased random key genetic algorithm for open dimension nesting problems using no-fit raster.* Expert Syst. Appl. 81. doi:10.1016/j.eswa.2017.03.059 | Skimmed: outline and the heuristics' description | A genetic algorithm over the order with bottom-left on a raster, and a "bottom-left rectangle" rule for nests with two open dimensions (pick the point that keeps the enclosing rectangle smallest), which is what the fill passes do in Auto mode. Low priority. |
| Egeblad, Nielsen, Odgaard (2007). *Fast neighborhood search for two- and three-dimensional nesting problems.* EJOR 183. doi:10.1016/j.ejor.2005.11.063 | Method outline, local search, guided local search, results | The simplest statement of overlap minimisation: shorten the strip, then repeatedly slide ONE part along x or along y to the position of least overlap with the others (overlap measured as area), with penalties on pairs that keep overlapping to escape local minima. 10 minutes per run in the paper. The move is the natural one for a pixel grid (overlap along a line is a count of shared cells per offset), so this is the paper to start from for a push-apart step. **Used** in push-apart (`squeeze.rs`): its move, and its line search as sums of trapezoids over runs of cells. Its penalty scheme as written did not escape the single-cell overlaps of a grid. |
| Umetani, Yagiura, Imahori, Imamichi, Nonobe, Ibaraki (2009). *Solving the irregular strip packing problem via guided local search for overlap minimization.* Int. Trans. Oper. Res. 16. doi:10.1111/j.1475-3995.2009.00707.x | Outline of the whole algorithm | The outer loop the later papers reuse: if the layout is feasible shorten the strip by a rate and drop the protruding parts at random places, else lengthen it a little; resolve overlap in between. 1200 s per instance. Read with Egeblad. Tried in push-apart with its parameters (2 % / 0.5 %, weights raised by overlap over the largest): nothing gained on a grid; sparrow's schedule replaced it. |
| Imamichi, Yagiura, Nagamochi (2009). *An iterated local search algorithm based on nonlinear programming for the irregular strip packing problem.* Discrete Optim. 6. doi:10.1016/j.disopt.2009.04.002 | The overlap-minimisation and separation sections | Swaps two parts, then moves ALL parts at once to reduce overlap, by a quasi-Newton method on penetration depths from no-fit polygons. Needs no-fit polygons and a continuous optimiser; far from this engine. Low priority. |
| Gomes, Oliveira (2006). *Solving irregular strip packing problems by hybridising simulated annealing and linear programming.* EJOR 171(3). doi:10.1016/j.ejor.2004.09.008 | The hybrid algorithm section | Never accepts an overlapping layout: a move swaps two parts in the layout, then compaction and separation (linear programs over no-fit polygons) repair it, under simulated annealing. In spirit a ruin-and-recreate of two parts with a worse-result-now-and-then acceptance rule, which supports trying that here. 22 s to 173 minutes per run. The linear programs themselves need no-fit polygons. |
| Schrimpf, Schneider, Stamm-Wilbrandt, Dueck (2000). *Record breaking optimization results using the ruin and recreate principle.* J. Comput. Phys. 159(2). doi:10.1006/jcph.1999.6413 | Given to the agent on `idea/ruin-and-recreate`; not read by the main session | See that branch's entry. |
| Pisinger, Ropke (2007). *A general heuristic for vehicle routing problems.* Comput. Oper. Res. 34(8). doi:10.1016/j.cor.2005.09.012 | As above | Adaptive choice among several ways to ruin. See that branch's entry. |
| Duin, Voß (1999). *The pilot method: a strategy for heuristic repetition with application to the Steiner problem in graphs.* Networks 34(3). doi:10.1002/(SICI)1097-0037(199910)34:3<181::AID-NET2>3.0.CO;2-Y | Given to the agent on `idea/pilot-lookahead`; not read by the main session | See that branch's entry. |
| Liu, Fu, Zhou, Mao, Fu (2026). *MergeDJD: a fast constructive algorithm with piece merging for the two-dimensional irregular bin packing problem.* arXiv:2603.00484 | Not read | Found in the search, title only. Bin packing (fixed sheets) with piece merging, so possibly relevant to multi-sheet jobs; given how clustering fared, expectations are low. |
| Andrade, Birgin, Morabito (2013). *Two-stage two-dimensional guillotine cutting stock problems with usable leftover.* | Not read | Found in the search. Rectangles and guillotine cuts; of interest only for how usable leftover is defined. |
| Abeysooriya, Bennell, Martinez-Sykora (2018). *Jostle heuristics for the 2D-irregular shapes bin packing problems with free rotation.* Int. J. Prod. Econ. | Not obtained | Jostling on several bins with hole filling. After the jostle result above, not worth fetching. |
