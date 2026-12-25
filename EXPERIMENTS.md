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
projects and the repository's fixtures. Academic figures from before 2026-12-24 were
measured with some instances laid the wrong way round in the strip; see "Exact shapes:
our own search on no-fit regions".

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
| At spacing 0, shared cut line weighed against the leftover instead of always deciding first | 0.6 % less stock on the spacing-0 sheet jobs for 1.5 % less shared line; LifeTrac at spacing 0 −5.9 % | `driver.rs` `SHARED_WORTH`; see below |
| Ties between orientations decided by the part's weight, as a per-pass option (`PassSpec.level`); parts drawn askew measured by their smallest box | `case-skewed` 2 sheets → 1 (−6.9 %); real jobs on sheets unchanged; see below | `nest.rs`, `driver.rs` |
| Grid search's collision check and contact count written as loops with nothing carried from word to word, and WebAssembly SIMD switched on (`.cargo/config.toml`) | Same nests; 24 benchmark jobs 41.9 s → 34.2 s from the rewrite alone, → 29.6 s with SIMD (−29 %); SIMD on the old loops: 40.5 s | `grid.rs` `row_conflicts`, `row_overlap`; see Speed below |
| The extra layouts planned 16 at a time instead of 8 (`IMPROVE_BATCH`), and the app's workers capped at 16 instead of 8 | So that 16 threads have work in the search. At 200 layouts: stock −0.01 % over all jobs (academic −0.17 %, 5 better / 1 worse; real +0.03 %, 16 / 17; lifetrac-plates-gap0 +7.1 %, reprappro-mendel −4.2 %): a wash | `driver.rs` `IMPROVE_BATCH`, `main.ts` `maxWorkers` |
| Push-apart budget doubled, to 800 000 moves / orientations | Best of 3 seeds: academic 6.56 → 7.03 points of density gained, real strips 2.48 → 2.74 (12 better, 1 worse of 30); about the time the old code took for half of it | `squeeze.rs` `TIGHTEN_WORK`; see Speed below |
| Outlines shared between passes; the bit grid's longest-stretch and next-room searches done a word at a time; push-apart's line search on flat arrays | Same nests; 34 benchmark jobs at 200 layouts in WebAssembly 406 s → 190 s, push-apart about 1.8× as fast | `compact.rs` `OutlineCache`, `grid.rs`, `squeeze.rs`; see Speed below |
| Push-apart in 8 runs with their own seeds, keeping the best | Gain over the nest handed in: academic 4.98 → 6.39 points of density, real strips 1.60 → 2.18; best of 4 gets most of it (6.21, 2.11). In the app one run per worker, so on 8 workers the same wall time | `squeeze.rs` `TIGHTEN_RUNS`, `squeeze_runs`; below |
| Push-apart, as "Tighten the nest" (in the app: Automatic by default, so only where its rule expects a gain; off in the crate's own options; strips only) | Academic density 76.8 → 81.5 % on average in about 10 s, better than the ordinary search given the same time on 15 of 16 jobs; with it off nothing changes | `12c5aa8`, `6939047`, `squeeze.rs`; below |

### Which way a part faces when two orientations fit equally well

The case fixture nests on one sheet as drawn and took two with every part drawn
askew, or simply with every part turned half a turn on the drawing. The squared-up
orientations were exact; the difference was a tie. A half-frame fits the first corner
equally well opening up or down, the first of the part's orientations won, and that
list starts from the drawing. Opening down, nothing can go inside it, and the search
only reorders parts.

- **Adopted:** a per-pass option, `PassSpec.level`: on an exact tie (same spot, same
  growth, same contact) the orientation with the part's weight lower, then further
  left, wins. The first nest runs the orders that lead with mostly-empty parts once
  more with it, and where such orders exist half of the random orders of "keep
  improving" use it; climbing inherits it from the best pass. Parts that get a
  squared-up orientation are also measured by their smallest bounding box when
  deciding what is "mostly empty" and which of two equal-area parts is longer (the box
  on the drawing made every askew part look like a frame). At 200 layouts against the
  run before: case-skewed 2 sheets → 1; the 19 real jobs on sheets unchanged; strips
  and no-sheet jobs within 0.2 %; academic 1 better, 2 worse (fu +4.5 %, from the
  different random orders); voron0-skewed +1.2 % and lasersaur-skewed +2.5 %. Same
  time.
- **Not adopted: the same tie-break as a fixed rule** for every pass. It fixed
  case-skewed too, but real strips got 1.8 % worse (1 better, 8 worse) and no-sheet
  jobs 0.6 %: on most jobs the orientation a part is drawn in is as good a choice as
  any, and changing every tie only reshuffles the search.
- **Not adopted: the rule for mostly-empty parts only.** It changed few jobs and did
  not fix case-skewed: the panels' ties matter there as well.
- **Still open:** a part drawn within a few degrees of square gets no squared-up
  orientation (the box must shrink to 90 % for that), so the case fixture with one
  panel turned 88° still takes two sheets.

### At spacing 0: how much leftover a shared cut line is worth

At spacing 0 a nest with more shared cut line beat any nest with less, whatever it
cost in leftover. Two jobs showed the price: LifeTrac and the askew Lasersaur parts
took more stock at spacing 0 than with spacing, because a looser nest with more shared
line was ranked first. Now the two are added up: a stock short side of shared line
counts as `SHARED_WORTH` of leftover score. Measured on the 23 spacing-0 jobs on
sheets, 200 layouts, against shared line always first (one run per weight; neighbouring
weights differ by search luck as well):

| Weight | Stock | Better / worse | Shared line | LifeTrac | Lasersaur askew |
|---|---|---|---|---|---|
| always first (before) | – | – | – | 2.987 | 0.525 |
| 1 | −0.24 % | 7 / 2 | −0.8 % | 2.826 | 0.556 |
| 0.6 | −0.20 % | 6 / 4 | −1.3 % | 2.826 | 0.542 |
| **0.4** | −0.58 % | 8 / 3 | −1.5 % | 2.811 | 0.503 |
| 0.3 | −0.46 % | 7 / 4 | −2.3 % | 2.871 | 0.503 |
| 0.2 | −0.72 % | 8 / 5 | −4.3 % | 2.871 | 0.485 |
| 0.1 | −0.96 % | 10 / 3 | −7.3 % | 2.871 | 0.485 |
| 0.05 | −1.37 % | 12 / 3 | −7.5 % | 2.871 | 0.462 |
| 0.02 | −1.71 % | 12 / 4 | −11.2 % | 2.892 | 0.462 |
| leftover first | −1.84 % | 13 / 3 | −14.9 % | 2.892 | 0.462 |

0.4 was chosen: the last weight before the shared line starts to go, and LifeTrac's
best. With spacing the two jobs take 2.878 and 0.480, so LifeTrac is now better at
spacing 0 and the askew Lasersaur parts are not yet: that one needs 0.05, which
gives up almost all of its shared line (1.06 short sides to 0.11) and 7.5 % of
everyone's.

### Push-apart (overlap minimisation): "Tighten the nest"

`nest-core/src/squeeze.rs`; in the app "Tighten the nest" under Advanced settings, Automatic
by default there (crate option `squeeze`, off by default: a budget in moves; with it off every nest is as
before, the golden records and the benchmark unchanged). For strips and for nests
without a sheet (see "Push-apart without a sheet" below). After the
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
shown as it is found; Stop keeps the shortest so far. On fixed sheets it does
nothing, and the settings say so.

On fixed sheets the same machinery was tried for enlarging the offcut and not
adopted: see "Push-apart on fixed sheets" under "After the search" below.

The rule for *automatic* (`tighten_recommended()`) and the default budget
(`tighten_moves()`) are the measured ones of the next section.

### Push-apart: how much work by default, and when to run it unasked

Measured on the 16 academic strips and on 14 real jobs put
on a strip for this (`<job>-strip` in the manifest: the same drawings, spacing and
rotations, on a strip as wide as the short side of the job's sheet; 6 to 85 parts).
One native run per job of 2 million moves after 200 layouts
(`nest-core/examples/squeeze.rs`; the history of new bests gives the whole curve of
density against moves from that one run, and a run cut off at B moves gives the
same nest as a budget of B). Every new best was checked with `check.rs`: no faults.
Seconds are native, on an AMD Ryzen 7 9700X, from a separate 4-second run per job
with nothing else of mine running (a move's cost under load was within 5 % of that);
the WASM benchmark (`npm run bench -- --improve 200 --squeeze N`) gave the same strip
length as the native run on all 30 jobs, at about 1.2 times the time.

**The curves.** Average density after the given number of moves:

| moves | 0 | 2k | 8k | 32k | 128k | 512k | 1M | 2M |
|---|---|---|---|---|---|---|---|---|
| academic (16) | 76.8 | 78.1 | 78.6 | 79.4 | 80.7 | 81.8 | 82.6 | 82.8 |
| real strips (14) | 71.8 | 72.7 | 73.0 | 73.1 | 73.6 | 73.9 | 74.0 | 74.1 |

No knee: per job the curve is a staircase, long flat stretches and then a jump
(dighe1 82.9 from 100k to 200k moves, then 89.5; albano 88.0 from 16k to 1M, then
89.5), and on average the academic jobs gain about half a point per doubling up
to a million moves. The real jobs are different: what they gain mostly comes in
the first 4k to 16k moves (opentrons-ot1 +7.4 in 100 moves, mendel90-frame +5.1 in
1.4k, lifetrac-plates +2.2 in 14k: a part left sticking out of the end of the
strip that a single move tucks in) and little after. Five of the 14 gain nothing
in 2M moves (voron0-panels, jpl-rover-body, skylark-wall, skylark-roof, reprappro-
fisher), and itopie-plates gains 1.2 only after 790k.

**What a move costs.** 13 to 120 µs natively, and that spread is mostly the
number of orientations a part may take: a move tries each. Per move and
orientation it is 10 to 30 µs (dighe1, shapes0, han with 1 orientation: 13 to 19
µs a move; jakobs, mearm, lasersaur with 4: 84 to 112). The same job with its
allowed rotations changed confirms it (jakobs2: 33 / 66 / 123 / 269 µs a move at 1
/ 2 / 4 / 8 orientations, under load). The number of parts does not predict the
moves a job needs: moves to 90 % of the 2M-move gain per part range from 4 to
72 000, shirts (99 parts) is done at 320k and dighe1 (16) needs 570k.

**Budget policies at equal time** (seconds native, mean / max over the 30 jobs;
"share" is of the gain the job reaches in 2M moves, summed over the group):

| budget | academic | real | share acad. / real | mean s | max s |
|---|---|---|---|---|---|
| none (200 layouts) | 76.79 | 71.80 | 0 / 0 % | 0 | 0 |
| 100k moves | 80.40 | 73.42 | | 5.6 | 12.0 |
| 200k moves | 81.18 | 73.65 | | 11.2 | 24.0 |
| 2000 moves per part | 79.85 | 73.19 | | 3.6 | 11.2 |
| 4000 moves per part | 80.38 | 73.40 | | 7.2 | 22.5 |
| 300k / orientations | 81.13 | 73.42 | 72 / 71 % | 5.3 | 9.0 |
| **400k / orientations** | **81.30** | **73.42** | **74 / 71 %** | **7.1** | **12.0** |
| 600k / orientations | 81.91 | 73.64 | 84 / 80 % | 10.7 | 18.0 |
| stop after 50k moves without a shorter strip | 80.39 | 73.56 | | 4.5 | 18.8 |
| stop after 100k moves without a shorter strip | 81.17 | 73.65 | | 8.5 | 24.8 |
| stop after 200k / orient. without a shorter strip, at most 800k / orient. | 81.15 | 73.56 | | 5.6 | 18.8 |
| stop after 400k / orient. without a shorter strip, at most 800k / orient. | 81.91 | 73.65 | | 10.4 | 24.0 |

A budget divided by the mean
number of orientations per part does better than a constant at the same mean
time and has half the worst case: it gives single-orientation jobs, whose moves
are cheap, more of them. Scaling by the number of parts does worse than a
constant. An early stop ("no shorter strip for N moves") is little better than a
fixed budget of the same mean time (at about 5.5 s: 81.15 / 73.56 against 81.13 /
73.42): the staircases have long flat steps before a
jump, so an N small enough to save time on jobs that are done also gives up on
jobs about to jump; it only pays on jobs that never gain, which the rule below
leaves out anyway. Counting new bests on the search grid instead of exact ones
(the grid often resolves shorter strips before the exact length moves) changes
nothing to speak of.

**Recommended default:** 400 000 / (mean number of orientations a placed part may
take), i.e. 100k moves with quarter turns, 200k with half turns, 400k with none.
About 7 s natively on this machine (4 to 12 s), so about 8.5 s in the browser here
and somewhat more on an ordinary laptop. It reaches 74 % (academic) and 71 % (real)
of what 2M moves reach. 600k / orientations gets 84 / 80 % for 50 % more time.
No early stop. Untested beyond 4 orientations (45° steps: 50k moves). The mean is
over the placed parts, counting mirror images; the squared-up orientation for parts
drawn askew adds one for some parts (4.06 to 4.30 on four real jobs, which changed
no result; `squeeze.rs --orientations` prints it).

**When it is worth running.** At that budget, per job (gain in points of density;
"kinds" is the number of different parts, `ctx.parts.len()`; fills are averages
over the parts; curved = share of parts with an outline of 30 or more vertices,
rectangles = share filling 99 % of their smallest enclosing rectangle, holes =
area of holes over area of outlines):

| job | parts | kinds | orient. | µs/move | 200 layouts | moves | s | density | gain | at 2M moves | hull fill (by count / by area) | box fill | curved / rectangles / holes | rule |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| dighe1 | 16 | 16 | 1 | 18 | 69.6 | 400k | 7.0 | 89.5 | +19.9 | 96.0 | 0.98 / 0.97 | 0.53 | 0.00 / 0.00 / 0.00 | yes |
| dighe2 | 10 | 10 | 1 | 13 | 71.6 | 400k | 5.3 | 86.8 | +15.2 | 86.8 | 0.99 / 0.99 | 0.69 | 0.00 / 0.00 / 0.00 | yes |
| han | 23 | 20 | 1 | 18 | 67.8 | 400k | 7.3 | 77.3 | +9.5 | 78.6 | 0.85 / 0.88 | 0.71 | 0.00 / 0.22 / 0.00 | yes |
| opentrons-ot1-strip | 23 | 23 | 4 | 53 | 78.8 | 100k | 5.3 | 86.2 | +7.4 | 86.2 | 0.89 / 0.92 | 0.91 | 0.26 / 0.35 / 0.09 | yes |
| mendel90-frame-strip | 6 | 6 | 4 | 41 | 78.2 | 100k | 4.1 | 83.3 | +5.1 | 83.3 | 0.91 / 0.90 | 0.90 | 0.83 / 0.67 / 0.01 | yes |
| jakobs2 | 25 | 25 | 4 | 84 | 72.1 | 100k | 8.4 | 77.2 | +5.1 | 79.5 | 0.88 / 0.91 | 0.70 | 0.00 / 0.12 / 0.00 | yes |
| blaz | 28 | 7 | 2 | 32 | 77.3 | 200k | 6.4 | 81.4 | +4.2 | 82.0 | 0.90 / 0.89 | 0.72 | 0.00 / 0.14 / 0.00 | yes |
| marques | 24 | 8 | 4 | 60 | 84.8 | 100k | 6.0 | 88.2 | +3.4 | 89.2 | 0.89 / 0.94 | 0.88 | 0.00 / 0.25 / 0.00 | no |
| swim | 48 | 10 | 2 | 42 | 69.2 | 200k | 8.4 | 72.0 | +2.8 | 73.6 | 0.81 / 0.79 | 0.56 | 0.12 / 0.00 / 0.00 | yes |
| trousers | 64 | 17 | 2 | 46 | 82.8 | 200k | 9.2 | 85.6 | +2.8 | 85.6 | 0.98 / 0.94 | 0.79 | 0.00 / 0.25 / 0.00 | yes |
| lasersaur-parts-strip | 27 | 27 | 4 | 112 | 60.6 | 100k | 11.2 | 63.2 | +2.6 | 63.9 | 0.83 / 0.73 | 0.57 | 0.48 / 0.07 / 0.09 | yes |
| jakobs1 | 25 | 25 | 4 | 85 | 81.7 | 100k | 8.5 | 84.1 | +2.4 | 85.7 | 0.92 / 0.93 | 0.78 | 0.00 / 0.24 / 0.00 | yes |
| case-x3-strip | 24 | 8 | 4 | 120 | 57.0 | 100k | 12.0 | 59.4 | +2.4 | 65.6 | 0.52 / 0.71 | 0.71 | 1.00 / 0.50 / 0.12 | yes |
| risha-compartments-x4-strip | 8 | 2 | 4 | 74 | 71.7 | 100k | 7.4 | 74.1 | +2.3 | 74.1 | 0.83 / 0.83 | 0.81 | 0.50 / 0.50 / 0.10 | yes |
| shapes1 | 43 | 4 | 2 | 40 | 66.5 | 200k | 7.9 | 68.7 | +2.2 | 70.7 | 0.67 / 0.72 | 0.52 | 0.00 / 0.16 / 0.00 | yes |
| lifetrac-plates-strip | 19 | 19 | 4 | 58 | 82.7 | 100k | 5.8 | 84.9 | +2.2 | 84.9 | 0.91 / 0.93 | 0.80 | 0.63 / 0.37 / 0.02 | yes |
| shapes0 | 43 | 4 | 1 | 19 | 60.9 | 400k | 7.6 | 62.3 | +1.4 | 63.4 | 0.67 / 0.72 | 0.52 | 0.00 / 0.16 / 0.00 | yes |
| albano | 24 | 8 | 2 | 26 | 87.1 | 200k | 5.2 | 88.0 | +1.0 | 89.5 | 0.91 / 0.95 | 0.86 | 0.00 / 0.25 / 0.00 | no |
| mao | 20 | 9 | 4 | 68 | 82.8 | 100k | 6.8 | 83.7 | +0.9 | 84.7 | 0.95 / 0.91 | 0.75 | 0.00 / 0.10 / 0.00 | yes |
| fu | 12 | 12 | 4 | 54 | 86.4 | 100k | 5.4 | 86.9 | +0.5 | 89.1 | 1.00 / 1.00 | 0.82 | 0.00 / 0.42 / 0.00 | no |
| dagli | 30 | 10 | 2 | 34 | 83.8 | 200k | 6.9 | 84.3 | +0.5 | 86.1 | 0.96 / 0.98 | 0.78 | 0.00 / 0.10 / 0.00 | no |
| mearm-v2-strip | 35 | 35 | 4 | 85 | 67.7 | 100k | 8.5 | 68.1 | +0.4 | 68.1 | 0.76 / 0.80 | 0.68 | 0.86 / 0.00 / 0.11 | no |
| openrov-2.7-strip | 30 | 30 | 4 | 81 | 64.0 | 100k | 8.1 | 64.3 | +0.3 | 65.6 | 0.77 / 0.78 | 0.68 | 0.80 / 0.00 / 0.12 | no |
| shirts | 99 | 8 | 2 | 36 | 84.4 | 200k | 7.2 | 84.7 | +0.3 | 85.1 | 0.96 / 0.93 | 0.82 | 0.00 / 0.30 / 0.00 | no |
| itopie-plates-strip | 63 | 63 | 4 | 87 | 65.2 | 100k | 8.7 | 65.2 | +0.0 | 66.4 | 0.93 / 0.70 | 0.63 | 0.97 / 0.03 / 0.20 | no |
| jpl-rover-body-strip | 14 | 7 | 4 | 53 | 86.0 | 100k | 5.3 | 86.0 | +0.0 | 86.0 | 0.95 / 0.96 | 0.96 | 0.71 / 0.14 / 0.03 | no |
| reprappro-fisher-strip | 38 | 38 | 4 | 91 | 62.6 | 100k | 9.1 | 62.6 | +0.0 | 62.6 | 0.70 / 0.58 | 0.57 | 0.74 / 0.00 / 0.35 | no |
| skylark-roof-strip | 85 | 85 | 4 | 66 | 71.7 | 100k | 6.6 | 71.7 | +0.0 | 71.7 | 0.98 / 0.91 | 0.90 | 0.15 / 0.33 / 0.01 | no |
| skylark-wall-strip | 45 | 45 | 4 | 43 | 75.3 | 100k | 4.3 | 75.3 | +0.0 | 75.3 | 0.99 / 0.92 | 0.91 | 0.11 / 0.22 / 0.01 | no |
| voron0-panels-strip | 11 | 11 | 4 | 42 | 83.6 | 100k | 4.2 | 83.6 | +0.0 | 83.6 | 0.98 / 0.99 | 0.99 | 0.27 / 0.82 / 0.00 | no |

The single best threshold on any one quantity gets 7 of 30 wrong (density after
the search below 0.83, or hull fill below 0.92), and a threshold chosen on 29 jobs
misjudges the 30th 19 times in 30: no single quantity separates them. Two
together do much better:

**Rule:** run it when the density after the ordinary search is below 0.83 AND the
job has fewer than 30 kinds of parts. Wrong on 2 of 30: marques (84.8 %, +3.4)
missed, mao (82.8 %, +0.9) run for little; albano (+1.0) is on the line and left
out. Picked: 17 jobs, average gain 5.2 points in 7.6 s; left out: 13 jobs, 0.5.
Chosen with one job held out in turn, the best pair of thresholds misjudges the
held-out job 5 times in 30, so expect it to be wrong on about one job in six.
- Density after the search is what catches dighe1, dighe2 (and han): convex
  parts (hull fill 0.97 to 0.99) that fill only 70 % of the strip, a jigsaw the
  constructive search does not solve. Hull fill alone misses them, as the
  provisional rule did; fu (convex, 86 %) gains only 0.5 at this budget and 2.7
  only after 250k moves.
- Many parts is the wrong way round, as suspected: every real job with more than
  30 parts gained under half a point (mearm 35, reprappro-fisher 38, skylark-wall
  45, itopie 63, skylark-roof 85), and the academic job with most parts (shirts,
  99) least. Many curved parts does not predict it either: "more than 40 parts or
  more than half curved" is wrong on 17 of 30; curved share alone on 18.
- Why many kinds of part gain little is not established. All five real jobs above
  30 kinds have a spacing and a grid cell of 0.7 to 7 mm; on two (itopie, skylark-
  roof) the nest needs 3 % more length just to sit on the search grid, and on
  mearm and itopie the first 47k to 68k moves go into putting the start on the grid
  at all. Kinds and "real job with many parts" coincide in this set (no academic job
  has more than 25 kinds), so the rule may be standing in for the grid's cost.
- It rests on 30 jobs, 17 of them gaining a point or more, with both thresholds
  fitted to them; treat 0.83 and 30 as rough.

As code (`ctx`, the finished `result`; density as the benchmark measures it, part
area over strip width times used length):

```rust
pub const TIGHTEN_WORK: u64 = 400_000; // moves x orientations
pub fn tighten_moves(ctx: &NestContext, result: &NestResult) -> u64 {
    let per: f64 = result.placements.iter().map(|pl| {
        let pi = ctx.parts.iter().position(|p| p.id == pl.part_id).unwrap();
        (ctx.rotations_for(pi).len() * ctx.mirrors.len()) as f64
    }).sum::<f64>() / result.placements.len().max(1) as f64;
    (TIGHTEN_WORK as f64 / per.max(1.0)).round() as u64
}
pub fn tighten_recommended(ctx: &NestContext, result: &NestResult) -> bool {
    let area: f64 = result.placements.iter().map(|pl| ctx.parts.iter().find(|p| p.id == pl.part_id).map_or(0.0, |p| p.area)).sum();
    let used = result.sheets[0].used_h;
    can_squeeze(ctx, result) && area / (ctx.opts.sheet_width.unwrap() * used) < 0.83 && ctx.parts.len() < 30
}
```

Leads not followed: the grid's cost on long strips with a spacing (above); and
fu, albano and dagli, which gain 2 to 3 points but only after 250k to 1M moves.

### Push-apart without a sheet (the app's Auto mode)

With no sheet given the engine nests into a strip of a width it picks from the part
area and judges the nest by its bounding box, so push-apart applies with one change:
the strip is the nest's own bounding box, its width kept and its length shortened, and
a layout is better when its box is smaller. Measured on 14 real jobs with no sheet
(`<job>-auto` in the manifest: the drawings, spacing and rotations of the real jobs),
200 layouts and then 100 000 moves; natively and through the WASM benchmark, with the
same nests; every layout checked, no faults.

| | Bounding area |
|---|---|
| case-x3 | −17.3 % |
| lasersaur | −3.8 % |
| lifetrac | −2.0 % |
| voron0 | −1.9 % |
| skylark-roof | −1.6 % |
| mearm | −1.1 % |
| itopie | −0.9 % |
| mendel90, risha, skylark-wall, openrov, jpl-rover, opentrons, fisher | unchanged |
| Mean | −2.05 %, 8 jobs smaller, none larger |

- **Leaving the width at the sheet's** (the strip the engine nested into, which the
  nest rarely fills: iTopie's is 390 wide in a strip of 1041) is wrong here: the
  strip gets shorter by spreading the parts sideways, and the box grew by 5.6 % on
  average.
- **Shortening along the width as well** (half the budget along the length, then half
  on the transposed nest) gained nothing: −1.98 % against −2.05 %. Not kept.
- **The automatic rule was derived on strips** and is used here as it is. On these
  jobs it runs 3 of the 14 (case-x3 and lasersaur, which gain, and risha, which does
  not) and leaves out five that gain 1 to 2 %. Not re-derived: the gains it misses are
  small and the setting is off by default.
- One run per job; see the next section for how much of a single run is luck.
- Seen on the way: with no sheet some nests come out very long and narrow (risha
  146 × 2144, jpl-rover 254 × 2106, itopie 390 × 2220), though the README says Auto
  aims for a roughly square box. Not looked into.

### Push-apart: the search grid's size, and how much of a result is luck

Two experiments pointed at the search grid as what holds real jobs back: on jobs with
many kinds of parts and a small spacing, the nest handed in needs up to 3 % more
length just to sit on the grid without overlap. Measured natively on the 14 real strip
jobs at 400, 450 (the default), 500, 700, 900, 1000, 1100 and 1500 cells, for 4, 8
and 16 seconds of push-apart each (12 to 14 jobs at a time, so the seconds are rough),
and on the 16 academic strips at 450 and 1000. Every layout checked: no faults.

| Cells | 400 | 450 | 500 | 700 | 900 | 1000 | 1100 | 1500 |
|---|---|---|---|---|---|---|---|---|
| Real strips, mean gain in points of density at 16 s | 1.86 | 1.67 | 2.48 | 1.49 | 2.01 | 1.98 | 1.88 | 1.86 |

- **The grid's size is not the obstacle.** A finer grid does remove the start's extra
  length (skylark-roof 3.2 % at 450, none at 1000; case-x3 4.8 % to none), but the
  mean gain does not rise with the cell count: 500 cells is the best column and 700
  the worst.
- **Neighbouring sizes differ as much as distant ones**, so a grid size acts as a
  random seed. case-x3 gains 7.6, 2.4, 10.5, 0.1, 0.6, 3.2, 2.2 and 0.2 points across
  the eight sizes; itopie gains 3.5 at 900 and nothing at 450, 500, 700 and 1000;
  skylark-roof gains 2.0 to 2.6 at five sizes and nothing at three. A single run's
  result on a real job is mostly luck.
- **Academic strips at equal time**: 1000 cells 6.09 points against 5.19 at 16 s (11
  jobs better, 5 worse; dighe2 alone is half of the difference), though a move costs
  about twice as much. Not enough to change the default, and the default budget is
  calibrated to 450.
- **What follows from it**: the best of the eight runs per job averages 3.0 points on
  the real strips, against 1.67 for the default alone. Several runs from the same
  start that differ only in their random numbers, one per worker, keeping the
  shortest, should get much of that in the same wall time. Not built yet; it stays
  deterministic if the number of runs is fixed rather than taken from the core
  count.

### Push-apart: several runs, keeping the best

Built after the above: `SqueezeConfig::seed` seeds the random numbers (the order of
each sweep, where a restart cuts, which large parts swap), and the app runs
`TIGHTEN_RUNS` = 8 runs of the full default budget, seeds 0 to 7, one per worker,
keeping the smallest (of equals, the lowest seed). The crate's `nest()` does the same
with `squeeze_runs` set. Measured natively on the 16 academic and 14 real strip jobs:
200 layouts, then 8 runs at the default budget each (`examples/squeeze.rs --seeds 8`),
every result checked, no faults. Gain in points of density over the nest handed in:

| | seed 0 | best of 2 | best of 4 | best of 8 | mean single run |
|---|---|---|---|---|---|
| Academic (16) | 4.98 | 5.94 | 6.21 | 6.39 | 4.89 |
| Real strips (14) | 1.60 | 1.88 | 2.11 | 2.18 | 1.78 |

The extra runs gain where push-apart gains at all: dighe1 +19.9 → +27.8, case-x3
+2.4 → +7.6, han +9.6 → +11.5, jakobs1 +2.4 → +4.8; the seven real jobs that gain
nothing from one run gain nothing from eight (at most 0.17). Best of 4 gets most of
it, but 8 keeps a machine with 8 workers busy at no cost in wall time. On fewer
workers the runs queue: 3 workers take about three times as long as one run.

### Push-apart: a compression phase on a finer grid

From the sparrow paper, which spends the last 20 % of its time shortening the best
layout in ever smaller steps. Ours: once `compress_at` = 0.8 of the budget is spent,
a new run starts from the shortest layout on a grid of `compress_cells` = 1000 cells
across (instead of 450) for the rest. Measured natively, 8 seeds per job at the
default budget, batch-16 start nests, every result checked, no faults. Gain in points
of density over the nest handed in:

| | mean run | best of 8 | s per run |
|---|---|---|---|
| Academic (16), before | +4.75 | +6.33 | 6.8 |
| Academic, before with 25 % more moves | +4.95 | +6.35 | 8.8 |
| Academic, compression 0.8 / 1000 | +5.83 | **+7.23** | 8.3 |
| Academic, compression 0.7 / 1400 | +6.16 | +7.22 | 10.8 |
| Real strips (27), before | +1.92 | +2.24 | 7.6 |
| Real strips, compression 0.8 / 1000 | +2.16 | **+2.48** | 9.2 |

More moves on the coarse grid gain nothing, so the gain is the grid, not the time.
The jigsaws gain most (dighe2 87.0 → 95.2 %, dighe1 97.4 → 98.6 %); on the academic
jobs 11 of 16 are better or equal, albano −0.4 the worst. On the real strips 10 are
better, 2 worse (case-x3 −0.95, lifetrac −0.01), the rest equal; skylark-roof
+2.5. Adopted as the default (0.8 / 1000); the finer 0.7 / 1400 costs 30 % more for
nothing.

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
- **Climbing from the best two or three nests in turn** instead of only the best (the
  best few different nests of the random orders, each climbed from in its own batches).
  Tried because iTopie at spacing 0 came out with a poor leftover after a change of
  ranking rule, though a better nest under the same rule was known. All 113 jobs at 200
  layouts, with the default random numbers and three other sets, each compared with
  one chain on the same numbers (stock better / worse):

  | | Fixed sheets | Academic strips | Real strips | No sheet |
  |---|---|---|---|---|
  | 2 chains, default numbers | −0.33 %, 11 / 6 | −0.59 %, 7 / 3 | +0.21 %, 3 / 7 | 0.00 %, 5 / 10 |
  | 2 chains, all four sets | −0.15 %, 40 / 41 | −0.25 %, 26 / 19 | −0.06 %, 23 / 19 | +0.22 %, 23 / 32 |

  On the default numbers alone it looked like a gain on sheets; over four sets it is
  a wash (the leftover score on sheets: 35 better, 35 worse). Three chains were no
  better than two. iTopie's poor nest was luck: two of the three other sets of random
  numbers find the good one with a single chain.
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

- - **Matching parts to holes before nesting**: decide up front which parts go into
  which window (closed inner ring) of a frame, nest them there, and nest the frame
  with its fillers as one composite part. Measured first how much there is to gain
  (`bench/windows.ts`), then built as a prototype outside the crate
  (`bench/holes.ts`): frames in order of window area, largest first; each frame alone
  on a sheet its own size with the unused parts that could fit, every planned pass
  run, and the pass that puts the most area wholly inside the windows kept.
  - The academic jobs have no holes. Of the 23 real jobs, 14 have windows nothing
    fits into (`case`, `fancase`, `risha`, `jpl-rover`: the windows are cut-outs,
    the panels are bigger). Window area ranges from under 0.1 % of the part area
    (Voron) to 52 % (Fisher, with many large windows few parts fit); the nests at 200
    layouts already fill iTopie's windows 32 %, Fisher's 26 %, MeArm's 20 %.
  - A ceiling, each window nested with every part it could take (no part used up):
    iTopie 0.056 sheets, filled today 0.055; Fisher close to its bounding-box bound
    (0.134, filled 0.125); MeArm at most 0.018 sheets more, OpenROV 0.013, Opentrons
    0.010, Skylark 0.004. Under 1 % of the stock on every job, and a part moved into a
    window frees space elsewhere that only counts if it joins an offcut.
  - The prototype on the 9 jobs where it formed composites. First nest: stock 4
    better, 2 worse, 3 unchanged; the engine's ranking 3 better (OpenROV one sheet
    instead of two, Fisher, lasersaur-skewed), 2 worse (lasersaur, MeArm). 200
    layouts: stock 3 better (skylark-floor −1.2 %, skylark-kit −0.6 %, Opentrons
    −0.7 %), 4 worse (lasersaur +1.3 %, Fisher +1.2 %, lasersaur-skewed +2.6 %,
    iTopie: same stock, leftover score 0.567 → 0.512), 2 unchanged. The Skylark gains
    are 5 to 10 times the area that went into windows (0.004 sheets): the search
    landing elsewhere, not the windows. (A control that turned the same frames into
    parts of their own without fillers changed nothing, so it is the composites.)
  - Made-up jobs where it should matter (`--synth`): two window sizes, with small
    frames that fit the big window and panels meant for it, −7 % stock at 200
    layouts (0.738 → 0.685; the plain nest puts two small frames into the big window
    and leaves the big panel outside). Fan panels with round windows and discs
    −13 %, but that is the grid: at the auto resolution a disc with 3 units of
    clearance does not fit the window; on a grid twice as fine the plain nest puts
    the discs in and beats the prototype on stock (0.604 against 0.631). Picture
    frames with one panel each: the same at 200 layouts.
  - Valid throughout: no overlap by area, and frames and fillers exactly the spacing
    apart. Composites cost an extra 10 to 50 % of a first nest; keeping the better of
    both nests would double the search.

  Not built in the crate: the real jobs have too little window area to gain from,
  and the engine already fills what there is. Worth reviving only with jobs of many
  frames whose windows take other frames or panels. Two leads from it: the grid can
  be too coarse for a tight fit in a window (a finer grid inside windows, or for
  candidate fillers, might be cheap); and the composite path works (fillers stay
  material, the gap around them stays free) should another idea need it. Branch
  `idea/match-parts-to-holes`, `70e8461`.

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

#### Push-apart on fixed sheets: cutting a sheet back to enlarge the offcut

Branch `idea/push-apart-sheets`, `nest-core/src/squeeze/sheet.rs`, reached through
the same option as on strips (`squeeze`, a budget in moves; on fixed sheets it now
calls `squeeze_sheets`). Off by default; with it unset the benchmark is unchanged
on all 39 jobs and the golden record passes, and with it set the 16 strips come
out as on `main`.

- **What it does.** Each sheet in turn (last first) is treated as a strip of its
  own: its parts go on the push-apart grid, the region they may use is the whole
  sheet across and a length that is cut back step by step from what they use now,
  and overlap is resolved with the strip version's moves, weights and schedule
  (`separate`, `swap_large`, `Search` reused as they are). The length runs along
  the sheet's height, or, with every mask transposed (its runs by row and by
  column swapped), along its width; both sides are tried, the budget shared
  equally. Every layout without overlap is put back on exact positions, slid
  together and ranked against the best so far with `better_pass`; the other
  sheets are not touched. Only the sheet that changed is measured again. Runs
  after `finalize`, so after the tidy step. A control mode keeps the length the
  parts use and only moves them about (two large parts swapped, then pushed
  apart, over and over).
- **Two things the first version got wrong.** (1) Ranking with `better_pass`'s
  last tie-breaks (the boxes' area) let a run of layouts each slightly worse in
  leftover, too little to count, but in a smaller box, be taken one after another:
  mendel90 ended below where it started. The tie-breaks are now left out, and a
  result that does not rank above the nest handed in is not returned. (2) A part
  taller than the cut-back length in its current orientation, overlapping nothing,
  counted as resolved; the length never went down (the strip version can do the
  same, rarely). Such a part now turns to an orientation that fits.

Measured natively (`nest-core/examples/squeeze_sheets.rs`, jobs dumped by
`bench/dump.ts`), 12 jobs at a time on 16 cores with nothing else running. Per
job: A = 200 layouts; B = A, then push-apart for T seconds (split equally over
the sheet sides, a side that ends early leaving its time to the rest); C = the
control for as long; D = the ordinary search for A's and B's time together (N
layouts, corrected from the time it took; 0.85 to 1.15 of the target on all but a
few). Two figures per nest: "consumed" (the benchmark's: sheets minus leftover
worth keeping, by area; lower is better) and the engine's ranking (`better_pass`,
the leftover score of share^1.5, at spacing 0 shared cut line first). Jobs where
anything moved, at 60 s, consumed / leftover score, then the ranking of B against
A, C against A and B against D:

| job | A (200) | B push-apart | C control | D ordinary | B:A C:A B:D |
|---|---|---|---|---|---|
| case-skewed (spacing 0) | 0.824 / 0.675 | 0.803 / 0.842 | 0.824 / 0.675 | 0.824 / 0.675 | + = + |
| itopie-plates | 1.262 / 0.567 | 1.251 / 0.570 | 1.231 / 0.576 | 1.274 / 0.567 | + + + |
| jpl-rover-body | 2.439 / 0.352 | 2.481 / 0.363 | 2.439 / 0.352 | 2.439 / 0.352 | + = + |
| lasersaur-parts-skewed | 0.468 / 0.388 | 0.453 / 0.404 | 0.456 / 0.401 | 0.480 / 0.375 | + + + |
| lasersaur-parts | 0.468 / 0.388 | 0.445 / 0.413 | 0.456 / 0.401 | 0.456 / 0.401 | + + + |
| lifetrac-plates | 2.878 / 0.696 | 2.909 / 0.708 | 2.787 / 0.755 | 2.862 / 0.775 | + + − |
| mearm-v2 | 1.789 / 0.097 | 1.754 / 0.122 | 1.766 / 0.113 | 1.772 / 0.109 | + + + |
| mendel90-frame (and -skewed) | 0.773 / 0.088 | 0.773 / 0.088 | 0.773 / 0.088 | 0.748 / 0.091 | = = − |
| openrov-2.7 | 1.000 / 0.000 | 1.000 / 0.000 | 1.000 / 0.000 | 0.961 / 0.008 | = = − |
| reprappro-mendel | 0.736 / 0.135 | 0.702 / 0.163 | 0.736 / 0.135 | 0.736 / 0.135 | + = + |
| skylark-floor | 1.847 / 0.904 | 1.847 / 0.904 | 1.839 / 0.907 | 1.807 / 0.922 | = + − |
| skylark-kit | 6.418 / 1.448 | 6.418 / 1.448 | 6.350 / 1.469 | 6.359 / 1.491 | = + − |
| skylark-roof | 3.021 / 1.134 | 3.005 / 1.142 | 2.996 / 1.139 | 2.978 / 1.234 | + + − |
| voron0-panels | 1.603 / 0.912 | 1.605 / 0.932 | 1.605 / 0.932 | 1.608 / 0.932 | + + = |
| voron0-panels-skewed | 1.608 / 0.958 | 1.608 / 0.958 | 1.608 / 0.958 | 1.604 / 0.963 | = = − |

Counts over the 23 jobs (better / worse / unchanged):

| | 10 s | 60 s |
|---|---|---|
| B against A, ranking | 9 / 0 / 14 | 10 / 0 / 13 |
| B against A, consumed | 5 / 4 / 14 | 7 / 3 / 13 |
| control C against A, ranking | 7 / 0 / 16 | 9 / 0 / 14 |
| B against C, ranking | 7 / 3 / 13 | 7 / 4 / 12 |
| B against D (equal time), ranking | 7 / 10 / 6 | 7 / 8 / 8 |
| B against D, consumed | 7 / 11 / 5 | 10 / 9 / 4 |

- **The control explains most of it.** Moving the parts about without cutting
  anything back ranks above A on 9 jobs at 60 s against B's 10; on itopie,
  lifetrac and the Skylark jobs the control does better than cutting back. The
  ordinary search given the same time wins at least as often as push-apart. What
  is left for the cutting back: single dense sheets and half-empty last sheets
  (both Lasersaur jobs, mearm, reprappro-mendel, jpl-rover's last sheet,
  case-skewed), where B beats both C and D.
- **Which sheet, which side.** Of the 15 sheet sides that gained at 60 s, 9 were
  on the last sheet (5 cut along the height, 4 along the width), 6 on the other
  sheets (equally split). Of 56 sheets, 9 hold a single part, and on 9 of the 23
  jobs the last sheet is one of them, so "last sheet only" does nothing on those:
  at 10 s it ranks above A on 6 jobs (control 3), against D 6 better / 4 worse.
  The parts of 6 of the 56 sheets reach both far edges.
- **How often it cannot cut a sheet back.** Of the 94 sheet sides with two or
  more parts, at 60 s: 35 never resolved a single step shorter than the start, 44
  resolved shorter lengths that did not rank higher, 15 gained. Putting a sheet's
  parts on the search grid without overlap (the nest as it is, before any
  cutting back) cost a median of about 70 moves and a median of 0 % more length,
  but on full sheets with many kinds of parts it is the obstacle: skylark-kit's
  full sheets needed 1 to 4 % more length than they use (so more than the sheet
  has, and no cut-back is possible) after 44 000 to 93 000 moves, openrov 0.9 %
  after 31 000, skylark-wall 1 % after 14 000; one half-empty voron0-skewed sheet
  needed 31 % more but had the room. At 10 s, 7 sides (5 on skylark-kit, one each
  on lifetrac and voron0-skewed) ran out of time before the start was on the grid
  at all. This matches what the strip measurements found on real jobs: the grid's
  conservative masks cost a crowded sheet more than it has to spare.
- **Spacing 0.** case and case-x3: nothing moves (no layout ranks higher; their
  shared cut line is already long). case-skewed: shared cut line 1720 → 2028 and
  leftover score 0.675 → 0.842 at 60 s; at 10 s the ranking improved the same way
  but consumed got worse (0.824 → 0.883), the disagreement the lessons warn about.
- **The drawings** show it doing what it was meant to: Lasersaur's parts packed
  into the left two thirds of the sheet with one full-height offcut where there
  was a full-width one; jpl-rover's last sheet with its three plates stood up as
  columns and one large offcut where there were two (higher score, more consumed
  stock); reprappro-mendel's brackets moved from the right edge to the left so
  that the top strip runs the full width.
- **Cost.** A move costs 5 to 220 µs natively, as on strips, but ranking a
  resolved layout (sliding together, leftover, and at spacing 0 the shared cut
  line) costs up to several hundred ms on large or spacing-0 sheets, and a sheet
  with room resolves many steps in a row. A budget in moves is therefore a poor
  measure of time here: a budget calibrated from a 1 s sample ran from 0.6 to 8
  times its target (case-skewed: 82 s for "10 s"). The measurements above are by
  time; the option still counts moves (each round counts at least one), so a
  wiring into the app would need its own time check.
- **Validity.** `check.rs` now also checks that every part is on a sheet the
  nest has and that each sheet's count of parts is right; with that, every new
  best of B and C and every final nest was checked (area on a grid of 4000 across
  the sheet, edges, spacing, margin, orientations): no faults. A unit test runs it
  at spacing 0 and 2 and checks that the result is valid, never ranks lower, and
  is deterministic.
- **Saving a sheet** (the parts of the emptiest sheet put on the others,
  overlapping, then separated) was not tried: cutting back did not clear the bar
  that would have justified it, and the earlier experiment with emptying the
  least-filled sheet already found that the sheet count is set by a few large
  parts.

Not adopted: the gain over the ordinary search given the same time is no better
than even, and most of it is the search landing somewhere else. If push-apart
goes into the app for strips anyway, the narrow case where it helps (a single
dense sheet, or a last sheet with several parts and room) could ride along
behind the same switch at little extra code; it should then be measured by time,
not moves.

### Refining the best layout at the end of the search

Two ideas that work on the best layout once most of the search is done, both for jobs
on several fixed sheets, measured first on branches of their own and then together on
branch `idea/final-phase`. There they are one experiment behind one switch,
`NestOptions.finalPhase` (off by default; with it off every one of the 39 jobs is
bit for bit what `main` gives). When it is on and the planned passes need more than
one fixed sheet, the last quarter of the layouts (50 of 200) goes to a final phase
instead of climbing: `finalOrder` names the refinements and their order, `finalSplit`
the share of the time the first one gets. The code is `nest-core/src/refine.rs`.
The phase's time is counted in ticks, three to a layout: a ruin-and-recreate step
is one tick, a pilot pass four (timed: a pilot pass costs about a third more than a
climbing layout; at three ticks the pilot ran 4 % over on the whole search). Whatever the pilot leaves unspent goes to the
next refinement, or back to climbing after the last one. The figures below are on
the 23 fixed-sheet jobs at 200 layouts against `main` unless they say otherwise;
"engine" is the engine's own ranking (`better_pass`: sheets, then shared cut line at
spacing 0, then the leftover score). Strip jobs never run the phase, and no job
placed fewer parts in any variant.

- **Ruin and recreate** (Schrimpf et al. 2000; several ruin kinds as in Pisinger &
  Ropke 2007, chosen at random, not adaptively): take 2 to 20 % of the parts out of
  the best layout (at random, the ones nearest a random part, or the ones nearest a
  random part on the last sheet), leave the rest where they are, put the ones taken
  out back with the pass's own placement rule, biggest first give or take, each slid
  onto its exact outline. Keep the new layout if it ranks better, or ranks the same
  and its parts sit lower (area-weighted height, later sheets higher), so the walk
  can cross layouts the ranking cannot tell apart. Measured first on branch
  `idea/ruin-and-recreate` (`7162fff` with the tuning knobs, `df3c189`), now
  `refine.rs` `Ruin`.
  - **Strips: worse.** As a replacement for the climbing (random quarter, then R&R)
    at about equal time: academic 4 to 5 better, 8 to 10 worse, stock +0.7 to +1.0 %,
    across ruin sizes (10 to 100 % of the parts), ruin kinds, acceptance (no worse /
    length then gravity / threshold accepting) and sliding the parts that stay into
    the room first. Over 93 % of steps give a longer strip; improvements are about
    1 step in 65. As a polish after 150 climbing layouts: still 4 better, 8 worse.
    Refilling the holes greedily rarely beats a fresh order on a strip.
  - **Several fixed sheets**, as the last quarter of the layouts (150 climbing
    layouts, then 3 steps per remaining layout): stock −0.20 %, 6 better / 2 worse;
    engine 6 better / 0 worse (lifetrac −2.0 % and a much larger offcut, itopie
    −1.4 %, skylark-kit −0.8 %, skylark-roof −0.8 %, mearm −0.7 %; voron +0.8 % and
    fisher +0.3 % in stock, with a better or equal score). Reproduced exactly on
    `idea/final-phase`. **But it depends on the random stream:** with the steps
    numbered from 1000, 2000 and 3000 instead of 0 it gave stock +0.06 %, +0.04 %,
    −0.01 % (3 or 4 better, 3 worse each), engine 4 / 1, 4 / 0, 5 / 0, which is
    hardly more than the climbing controls (below). The branch had reported −0.1 %
    and engine 5 / 0 for two other streams. More steps (5 or 8 per layout) gained
    next to nothing; pure R&R after the random quarter was worse than this hybrid
    (engine 6 better, 5 worse). At 100 layouts −0.02 % (engine 2 / 3), at 300
    −0.08 % (engine 5 / 0).
  - On one sheet it found nothing and only cost time (reprappro-mendel lost what the
    last 50 climbing layouts find).
  - Cost: a step is 0.2 to 0.5 of a layout on the multi-sheet jobs (lifetrac 1.6 ms
    against 8.3 ms, itopie 42 ms against 127 ms), so three steps a layout take about
    the time of the climbing they replace. Rebuilding the grid at first cost 70 % of
    a step: the grid can only be added to, so a step rebuilds only the sheets it
    touches and copies the others, keeps the parts' exact outlines between steps
    (`ExactLayout::clear`), and re-measures the leftover only on sheets that changed.

- **Looking ahead for the big parts** (the pilot method, Duin & Voß 1999): for the
  first k parts of the best order, each candidate position the pass already
  computes (per orientation the lowest fit, a fit inside the used box, a fit in a
  window, a stacked fit; on every sheet with parts, and on one empty sheet) is tried
  with the rest of the pass greedy, the finished layouts are ranked with
  `better_pass`, and the winner's choice is fixed before the next part is looked at.
  A pass is told where to put a part by `PassSpec.pick`, pairs of (instance,
  candidate number), and reports how many candidates each such part had in
  `PassResult.choices`; candidate numbers are stable because everything before the
  part is the same. Candidates the policy would have chosen anyway are skipped.
  Measured first on branch `idea/pilot-lookahead` (`c769c9f`), with experiment
  options for k, the candidates, the budget and where it runs; now `refine.rs`
  `Pilot` with k = 16 and 16 candidates, the branch's best setting.
  - Where it sits matters. Before the improvement layouts it is noise (k = 4: stock
    +0.2 % real, 2 better / 2 worse by the engine's ranking). As the last quarter
    of the search (k = 16, at most 16 candidates per part, at most 50 passes), on
    every job: stock −0.56 %, 8 better / 1 worse, engine 6 better / 1 worse;
    academic −0.02 %, 3 / 3. Reproduced exactly. Of that, −0.24 points is one
    single-sheet job, reprappro-mendel (−5.4 %, an engine tie); run only where the
    planned passes need several sheets, as on `idea/final-phase`: stock −0.32 %,
    7 better / 1 worse, engine 6 / 1, every multi-sheet job as on the branch. At
    equal time (four ticks a pass, so 37 passes instead of 50): stock −0.35 %,
    7 better / 1 worse, engine 6 / 1 (skylark-kit −1.45 % instead of −0.8 %, the
    rest the same).
  - It has no random part: with the climbing that follows it shifted to other
    random streams (1000, 2000, 3000) all 23 jobs came out the same. At 100
    layouts nothing: −0.14 %, engine 3 better / 3 worse (at equal time −0.12 %,
    3 / 3). At 300: −0.50 %, engine 7 / 0 (at equal time −0.48 %, 6 / 0).
  - Controls on the branch: the same number of passes with every big part's
    candidate drawn at random gave −0.12 %, engine 4 / 0.
  - Jobs that gain at 200 layouts: skylark-roof −1.2 %, itopie −1.9 %, case-skewed
    −3.1 % (shared cut line up 1.5 %; the half-frames lie side by side instead of
    interlocked), skylark-kit −0.8 %, voron0 −0.2 %; the one loser by the engine is
    mearm-v2 (score 0.097 → 0.088, stock −0.7 %): the pilot ranks passes, the
    engine's final figure comes after tidying. The drawings show sensible moves: on
    skylark-roof a long plate stood up in the middle so the right side of the sheet
    stays clear; on iTopie a bar moved from the second sheet to the first, leaving
    the second one offcut.
  - Strip jobs: the candidates are only the orientations (1 to 4), so the pilot
    spends 1 to 25 passes and hands the rest back to climbing. Nothing gained.
  - On top of the first nest (k = 16, up to 50 extra passes), against the same
    number of plain improvement layouts: academic 7 better / 2 worse, real 9 / 6 by
    the engine, real stock −0.16 %. Not worth its time there.
  - Cost: a pass with a big part forced somewhere unusual costs more than a
    climbing pass, 2 to 15 % more for the whole search on the branch. k = 8, 16
    and 32 and a cap of 8 or 16 candidates gave much the same; 100 passes instead
    of 50, or only parts of at least 5 % of a sheet, were weaker.

- **Both together.** The order that makes sense is the pilot first, then ruin and
  recreate from the pilot's best layout: the pilot re-runs passes from a spec, so
  after ruin and recreate it walks from the spec, not from the refined layout, and
  only the better of the two survives. Measured both ways, the 50 layouts' worth of
  ticks shared out:

  | Variant (share of the 50 layouts) | Stock | Stock better / worse | Engine better / worse |
  |---|---|---|---|
  | `main`, climbing with other random streams (3 controls) | −0.04, −0.07, −0.05 % | 3 / 1, 3 / 0, 3 / 0 | 3 / 1, 2 / 1, 2 / 1 |
  | Ruin and recreate alone (4 streams) | −0.20, +0.06, +0.04, −0.01 % | 6 / 2 … 3 / 3 | 6 / 0, 4 / 1, 4 / 0, 5 / 0 |
  | Pilot alone (equal time; no random part) | −0.35 % | 7 / 1 | 6 / 1 |
  | Pilot 50 %, then R&R (equal time, 4 streams) | −0.31, −0.18, −0.10, −0.16 % | 7 / 1 … 5 / 2 | 6 / 0, 5 / 1, 5 / 0, 6 / 0 |
  | Pilot 75 %, then R&R (equal time, 4 streams) | −0.24, −0.27, −0.15, −0.21 % | 6 / 1 … 4 / 3 | 5 / 1, 5 / 1, 5 / 1, 6 / 0 |
  | R&R 25 %, then pilot (equal time) | −0.24 % | 5 / 2 | 5 / 1 |

  With the pilot pass at three ticks (the pilot then about 4 % over time on the
  whole search) the splits were also measured: pilot 25 / 50 / 60 / 67 / 75 % then
  R&R −0.26, −0.32, −0.21, −0.21, −0.38 %; R&R 25 / 50 / 75 % then pilot −0.37,
  −0.25, −0.21 %; engine 5 or 6 better and 0 or 1 worse in every case. Pilot 75 %
  then R&R over four streams −0.38, −0.36, −0.29, −0.35 %.
  - **The gains do not stack.** Every combination is the pilot's layout on most
    jobs, plus or minus what ruin and recreate does to one or two others, and which
    those are depends on the split and the random stream in jumps (lifetrac −1.7 %
    with pilot 50 % then R&R, +0.6 % with 75 %; case-skewed's −3.1 % comes late in
    the pilot's walk and is lost whenever the pilot gets fewer than about 35
    passes). Averaged over the random streams, every combination at equal time
    does worse than the pilot alone (−0.19 % and −0.22 % against −0.35 %), since
    what it gives ruin and recreate it takes from the pilot.
  - Per job, the pilot alone at equal time: itopie −1.91 %, skylark-kit −1.45 %,
    skylark-roof −1.24 %, case-skewed −3.07 % (shared cut line +1.5 %), voron0
    −0.21 %, skylark-floor −0.10 % (engine tie), lifetrac +0.70 % (score 0.696 →
    0.707, engine better), mearm −0.66 % (score 0.097 → 0.088, engine worse); the
    other 15 unchanged.
  - At 100 layouts nothing is left for any of them: pilot alone −0.12 %, engine
    3 / 3; pilot 50 % then R&R +0.05 %, engine 2 / 3; controls −0.20, −0.03,
    −0.05 % (engine 4 / 0, 2 / 0, 3 / 0). At 300: pilot alone −0.48 %, engine
    6 / 0; pilot 50 % then R&R −0.46 %, engine 7 / 0; R&R alone −0.08 %, engine
    5 / 0; controls −0.04, −0.09, +0.05 % (engine 2 / 1, 3 / 0, 1 / 0).
  - Time, natively, best of three, the 16 multi-sheet jobs, on a quiet machine:
    the whole 200-layout nest with the pilot alone −2.5 % against `main` (every job
    within ±5 % but skylark-kit, −6 %), ruin and recreate alone −6.3 % (case-x3
    +13 %, risha +18 %, skylark-kit −26 %), pilot 50 % then R&R −4.2 %, pilot 75 %
    then R&R −3.2 %. So the final phase fits in the time of the layouts it replaces.
  - Valid: `bench/check.ts` (overlap by area, closest edges, margins) passed on
    every job for the pilot alone at equal time, pilot 50 % and 75 % then R&R, and
    R&R 25 % then pilot.

  Not adopted: the app does not run it. If anything is adopted, it is the pilot
  alone (the switch's default order): about −0.35 % stock on multi-sheet jobs at
  200 layouts and −0.5 % at 300, none at 100, one engine loser, no random part,
  and the smaller piece of code. Ruin and recreate adds nothing the pilot does not
  give at the same time. The crate side for the app is in place
  (`FinalPhase`, run in chunks on one worker, the walk the same however it is
  chunked; WASM `finalLayouts`, `beginFinal`, `runFinal`, `finalBest`); see
  `refine.rs`. Branch `idea/final-phase`.

### Speed

- **Threads inside a pass**: a part's orientations searched at once (the fit search
  split into a read-only search and a step that records what it found, then scored in
  order, so the nest is the same), with rayon natively. The first nest of eight large
  jobs (iTopie, Skylark kit, Lasersaur, Fisher, case ×3, swim, shirts, iTopie on a
  strip): 10.20 s on one thread, 9.93 s on two, 10.27 s on four, and the small jobs
  slower. One part's searches take microseconds, too little for threads to pay, and
  much of a pass is not the search. The web build would have needed a nightly
  toolchain, threaded WebAssembly and cross-origin isolation headers on top, so it
  went no further. Not adopted; the app already runs passes, not parts, side by side
  on its workers.
- **WebAssembly SIMD**: switching on `simd128` alone changed nothing (24 jobs: 41.5 s
  → 42.0 s), because the collision check's inner loop carried bits from one word to
  the next and remembered the last collision, which the compiler does not vectorize.
  Rewritten as a pass that only asks whether a row collides (each word from its own
  and the previous mask word, ORed together) and, only then, a scan back for the last
  collision, it is 18 % faster as plain code and 29 % with SIMD, nests identical.
  Adopted (see above).
- **Searching on a coarser grid, finishing on the fine one**: the extra layouts on a
  grid half as fine, the best four re-run at full resolution. Worse at equal layouts
  (+1.2 % stock, 6 better / 17 worse, 43 % of the time) and at equal time (400 coarse
  layouts: +1.6 %, 10 / 21). A plain search with 90 layouts beats both in a third of
  the time. Two reasons: a pass on the coarser grid is only about 2× faster, since
  exact positioning, compaction and scoring do not get cheaper; and the coarse grid
  ranks hill-climbing moves poorly (rank correlation with the fine grid 0.79 at the
  median, near zero on skylark-kit, skylark-roof and iTopie). Branch
  `idea/coarse-search`, `e3418b5`, with the measuring script `bench/coarse.ts`.

- **Work repeated in every pass** (adopted). A CPU profile of the native build showed three
  places that took most of the time. All 113 jobs give the same nests bit for bit after the
  changes (20 layouts, and push-apart for 6 000 moves; 10 jobs also at the full push-apart
  budget).
  - Which of a part's rings are holes takes a point-in-polygon test per vertex, and every
    pass did it again for every orientation: 58 % of the time on case-x3, 36 % on iTopie,
    33 % on LifeTrac. The context now keeps the outlines (`OutlineCache`).
  - `longest_run` and `next_room` looked at one cell at a time: 60 % on shirts, 73 % on
    skylark-roof. They now go through a 32-cell word at a time.
  - Push-apart spent 80 to 90 % of its time in the line search and the overlap count. The
    stretches of cells are in one array per mask instead of one per row, counts are 32-bit,
    the square roots are taken in a loop the compiler vectorizes, and parts that lie side by
    side are skipped.

  Natively, 20 layouts on all 113 jobs: 94.1 s → 39.6 s of CPU time. What is left is spread
  out: the collision check (half of iTopie), the leftover measure (up to a quarter), sliding.
- **Spending the time saved on more work** (the larger push-apart budget adopted, the layouts left at 200; one set of random
  numbers for the layouts, three seeds for push-apart, times taken with other work running).
  - 400 layouts instead of 200: stock −0.27 % over the 113 jobs (41 better, 19 worse) for
    2.2 times the time.
  - Twice the push-apart budget (800 000 / orientations), best of 3 seeds, gain in points of
    density over the nest handed in: academic 6.56 → 7.03, real strips (the 14 with spacing)
    2.48 → 2.74; 12 jobs better, 1 worse, for about twice the time, so about what the old
    code took for the default budget.
    Adopted: `TIGHTEN_WORK` is now 800 000. Older sections here that speak of the default
    budget mean 400 000.

### Push-apart: random positions anywhere, then polished

Also from sparrow: a move also tries `samples` random positions anywhere in the strip
and polishes the best `polish` with a line search across and along, so a part can
jump to a gap on the far side. With 16 samples and 2 polished, on the 16 academic
jobs: mean run +5.79 against +4.75, best of 8 +6.71 against +6.33, but 17.6 s per run
against 6.8 s. The 8 runs already find most of what one better run would, and the
time is better spent elsewhere. Not adopted; the options stay, off
(`SqueezeConfig::samples`, `polish`; `examples/squeeze.rs --samples --polish`).

### Exact shapes: sparrow itself as a reference

To see what exact collision checks (instead of our grids) would be worth, sparrow
0.3.0 (MIT, on jagua-rs 2.0.0, MPL-2.0) was run natively on the same jobs: one worker,
seed 0, from its own first nest, against our best of 8 tightening runs (about 8 × 8 s,
compression on). Densities in %, mean over the jobs:

| | ours | sparrow 60 s | sparrow 600 s |
|---|---|---|---|
| Academic (16) | 83.88 | 84.76 | 85.74 |
| Real strips (27) | 76.09 | 75.37 | |

On the academic jobs sparrow is ahead at about the same time, most on the jigsaws
(dighe2 95.2 against 99.9) and trousers (86.7 against 90.0); ours is ahead on albano,
blaz, han and mao. On the real jobs ours is ahead: jagua-rs refuses parts with holes,
so they went in as their outlines only, and nothing can sit in a cut-out
(reprappro-fisher 62.6 against 56.0, mearm gap 0 73.1 against 69.7); sparrow is ahead
on skylark-roof at gap 0 (84.0 against 87.4). The real jobs had spacing as
`min_item_separation` and the edge margin as a narrower strip.

Sparrow builds for wasm32 without shared-memory threads, so it could run one seed per
web worker. Not adopted as the engine: the real jobs, which are what the app is for,
come out worse without holes. Left open: sparrow as an extra run on strip jobs
started from our nest, keeping the shorter, which only pays where holes do not matter.

### Exact shapes: our own search on no-fit regions (academic strips, branch experiment)

`nest-core/src/separate.rs`, with `nfp.rs` and `together.rs`; measured with
`nest-core/examples/separate.rs`. Not used by the app or the WebAssembly module. It takes
strips at spacing 0 whose parts have a single outline (no holes), which the academic
instances are and most real jobs are not.

**The benchmark was wrong first.** The ESICUP files fix the strip's height (y) and leave
its length (x) open. The loader took that height as our strip width (x) without turning
the pieces, so pieces that may not turn by 90 degrees lay the wrong way in the strip:
another problem than the published one, on albano, blaz, dagli, dighe1, dighe2, han,
shapes0, shapes1, shirts, swim and trousers. It came out because every variant of the new
search stalled at 86 % on trousers, where sparrow (given the original files) passed 88 %
in three seconds. Fixed in `bench/lib.ts` with a quarter turn. **Academic densities and
stock elsewhere in this file, from before the fix, compare our versions with each other
but not with published figures or with sparrow.**

How it works:

- **No-fit regions as a lookup** (`nfp.rs`). How much two parts overlap is how deep one
  sits in the other: the shortest shift that parts them. Outlines are cut into convex
  pieces; the region's border is what is left of the pieces' Minkowski differences after
  taking away what lies inside another one, so no polygon union is needed, and slots and
  single points of an exact fit survive. A 32 x 32 grid per pair of shapes says which few
  half-planes and border stretches matter.
- **The outer search is sparrow's**: shorten, move overlapping parts one at a time, raise
  the weight of pairs that go on overlapping, swap two large parts after a failure.
- **The best place is solved for** (`Search::press`). Near a position each overlap is a
  straight line the part should be beyond, so the least weighted overlap is at a crossing
  of two such lines; go there, add the lines found there, repeat. Replaces random steps
  along the axes.
- **All parts at once** (`together.rs`). Every pair is held apart by straight lines and a
  linear program finds the shifts that make the strip shortest (Li & Milenkovic; Gomes &
  Oliveira). A small interior point solver, about 0.2 ms a program. It is run on every
  resolved layout and also *during* separation: a layout with small overlaps left often
  comes out free of them and shorter than the best, though not at the length aimed at.
- Several runs on threads share the tables; at four points the half that is behind goes
  on from the layouts of the half that is ahead. With a budget in evaluations a result is
  the same every time (byte for byte, tested), whatever the threads do.

Density in %, 4 threads, one job at a time on the same 4-core machine, every one of our
layouts checked with `check.rs`, no faults. "Before" is best of 8 tightening runs at the
default budget, about 84 s of CPU time a job; ours and sparrow (0.3.0, 4 workers) had
60 s of wall time, 240 s of CPU time; two seeds each, their mean, and our better one.
"Paper" is sparrow's mean over its published runs of 1200 s on a faster machine.

| job | before | sparrow 60 s | ours 60 s | ours, better seed | paper, 1200 s | best published |
|---|---|---|---|---|---|---|
| albano | 87.82 | 88.51 | 89.07 | 89.24 | 89.46 | 89.82 |
| blaz | 81.10 | 83.04 | 84.22 | 84.49 | 84.67 | 86.23 |
| dagli | 87.04 | 86.64 | 89.54 | 89.78 | 89.23 | 90.17 |
| dighe1 | 98.71 | 99.91 | 100.00 | 100.00 | – | 100.00 |
| dighe2 | 98.82 | 99.95 | 100.00 | 100.00 | – | 100.00 |
| fu | 89.59 | 90.44 | 92.17 | 92.40 | 92.25 | 92.41 |
| han | 78.67 | 80.66 | 82.36 | 82.42 | – | – |
| jakobs1 | 88.05 | 89.08 | 89.09 | 89.09 | 89.08 | 89.26 |
| jakobs2 | 80.42 | 83.91 | 85.18 | 85.57 | 84.89 | 87.73 |
| mao | 83.39 | 84.19 | 85.54 | 86.60 | 86.09 | 86.87 |
| marques | 89.18 | 89.40 | 90.78 | 90.81 | 90.91 | 92.02 |
| shapes0 | 66.26 | 67.18 | 68.79 | 68.79 | 68.58 | 69.98 |
| shapes1 | 71.25 | 73.86 | 75.28 | 75.28 | 75.74 | 76.73 |
| shirts | 86.59 | 88.61 | 88.17 | 88.23 | 89.72 | 90.92 |
| swim | 74.15 | 77.02 | 76.73 | 76.78 | 78.30 | 79.83 |
| trousers | 90.09 | 90.67 | 91.36 | 91.53 | 91.79 | 92.62 |
| **average** | 84.45 | 85.82 | 86.77 | 86.94 | | |

- Against sparrow at equal time: ahead on 14 of 16 by the mean of two seeds (jakobs1 by
  next to nothing), behind on shirts and swim, the jobs with the most evaluations to do.
- Against sparrow's published 1200 s, on the 13 jobs with a figure: 85.07 against 85.44.
- Only the jigsaws reach the best published figure. In single runs while tuning, jakobs2
  (87.73) and shapes1 (76.73) equalled it and one shapes0 run printed 70.00 (69.98
  published), but those layouts were not saved, so they are not claimed.
- "Before" had about a third of the CPU time. On one core for 8 s a job, an early version
  of the new search already averaged 85.26.
- The first version run at 60 s averaged 86.98 (one seed), no worse than the final one
  here: the tuning after it, chosen on 15 to 20 s runs, shows no gain at 60 s.

What was tried on the way (8 to 30 s a run, 2 to 4 seeds, corrected instances unless
said otherwise). Two sets of runs with the same settings differed by up to 0.3 points
on the mean of the 16 jobs, so less than that says nothing:

| Idea | Result |
|---|---|
| Overlap costs the square root of its depth (sparrow's root) | Worse than plain depth on 6 hard jobs, 80.3 against 80.8; without press() too (before the fix: 84.2 against 84.8) |
| Without the linear program | Worst of 8 variants on swim and shirts, 80.6 against 81.0 |
| Shared area added to the depth, so that long overlaps cost more | Nothing (81.28 with, 81.28 without); removed |
| Starting from random positions in a loose strip | Worse, 80.8 against 81.3 |
| Giving a length up after 1 attempt without progress, not 3 | Better on swim and shirts, 81.5 against 81.0; adopted |
| Patience 50, 100 or 200 sweeps; steps of 0.2, 0.5 or 1 %; 3, 6 or 10 spots refined | All within the noise |
| Other ways to disturb a stuck layout: the strip's halves trade places; a few parts scattered | Nothing that held up with 3 seeds; removed |
| Swapping parts drawn by how hard they press in the linear program (its dual values), so that swaps hit what holds the length | 80.7 against 81.1; removed |
| Runs sharing their best 0, 3 or 11 times on the way | 81.8, 82.1, 81.7; 4 rounds kept |

#### Second version: walking between valid layouts

Aimed at shirts and swim, the two jobs behind sparrow. The old exploration sat on one
length for most of its budget (shirts at 88.04 from 20 % to 80 % of a 240 s run), while
the short compression after it still gained 0.7 points. Now (`Run::walk`) every step
starts from a layout without overlap: shorten it until that fails twice in a row, then
disturb it, and accept a result up to 0.3 % longer than the best (falling to 0).

60 s on 4 threads, two seeds, as in the table above; no faults:

| job | before | sparrow 60 s | ours 60 s | ours, better seed | paper, 1200 s | best published |
|---|---|---|---|---|---|---|
| albano | 87.82 | 88.51 | 89.08 | 89.60 | 89.46 | 89.82 |
| blaz | 81.10 | 83.04 | 84.45 | 84.52 | 84.67 | 86.23 |
| dagli | 87.04 | 86.64 | 88.82 | 88.87 | 89.23 | 90.17 |
| dighe1 | 98.71 | 99.91 | 100.00 | 100.00 | – | 100.00 |
| dighe2 | 98.82 | 99.95 | 100.00 | 100.00 | – | 100.00 |
| fu | 89.59 | 90.44 | 92.17 | 92.40 | 92.25 | 92.41 |
| han | 78.67 | 80.66 | 82.96 | 83.50 | – | – |
| jakobs1 | 88.05 | 89.08 | 89.09 | 89.09 | 89.08 | 89.26 |
| jakobs2 | 80.42 | 83.91 | 85.71 | 86.94 | 84.89 | 87.73 |
| mao | 83.39 | 84.19 | 85.73 | 86.88 | 86.09 | 86.87 |
| marques | 89.18 | 89.40 | 90.81 | 91.02 | 90.91 | 92.02 |
| shapes0 | 66.26 | 67.18 | 68.79 | 68.79 | 68.58 | 69.98 |
| shapes1 | 71.25 | 73.86 | 76.73 | 76.73 | 75.74 | 76.73 |
| shirts | 86.59 | 88.61 | 88.22 | 88.48 | 89.72 | 90.92 |
| swim | 74.15 | 77.02 | 76.39 | 76.85 | 78.30 | 79.83 |
| trousers | 90.09 | 90.67 | 91.12 | 91.29 | 91.79 | 92.62 |
| **average** | 84.45 | 85.82 | 86.88 | 87.19 | | |

- Mean 86.77 → 86.88: within the noise of two seeds. shapes1 +1.45, han +0.60 and
  jakobs2 +0.53; dagli -0.72, swim -0.34, trousers -0.24.
- **The aim was missed:** shirts (88.22) and swim (76.39) are still behind sparrow (88.61
  and 77.02). Earlier 60 s runs of the walk without the repeated shortening gave 88.13 and
  77.72 with 3 seeds (best swim 78.76), the old exploration 87.76 and 76.96 beside it.
- shapes1 equals the best published figure in both runs, mao in one (86.878 against a
  published 86.87).

Tried on shirts and swim only, mean of both, one thread a run, 4 to 12 seeds. The same
settings gave 81.68, 81.78 and 81.74 with 4 runs each, but single runs differ by 1 to 2
points:

| Idea | Result |
|---|---|
| One search of 240 s instead of four of 60 s | shirts 88.5, swim 76.7, against 88.2 and 76.7: depth is not what lacks |
| Share of the budget spent exploring 0.8, 0.5, 0.2, 0.05 | 81.97, 81.96, 81.70, 81.34; 0.8 kept |
| Walk, accepting 0.2, 0.5, 1 % longer | 82.09, 82.18, 81.77, against 81.97 without |
| Kinds of step, new bests per 10^9 evaluations (shirts / swim) | shorten 6336 / 12787, shake a spot 771 / 670, swap two of like size 476 / 657, swap two large 156 / 209, trade sections 87 / 346, turn a section by 180 degrees 87 / 231; the local ones now come most often |
| Shorten until 1 or 2 failures in a row, instead of at random | 81.84, 81.88, against 81.51; 2 adopted |
| Fewer random positions, programs less often, less patience, on the walk | 81.2 to 81.7 against 81.7: nothing |
| 12 exchanges between threads instead of 4 | shirts 88.69, swim 76.84 with 2 seeds: undecided |
| Compiling for the machine's own CPU (AVX2, AVX-512) | Same results, no faster |

Speed, same results at a fixed number of evaluations: linear programs are given up once
their dual shows they cannot beat the best length (only 1 in 150 did), overlaps are
refreshed only for parts whose boxes meet, and each lookup cell is one run of memory.
Together shirts 11.3 → about 8.6 s and swim 17.4 → about 14 s.

Not done: spacing (the outlines would have to grow by half of it, with round corners),
holes, wiring into the app (threads there are web workers), a WebAssembly timing.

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
- **One run of the search is one draw.** With other random numbers for the improvement
  orders and nothing else changed, stock on the fixed-sheet jobs moved by 0.0, +0.3 and
  +0.7 % on average, and a third to a half of the jobs moved either way. A change to
  the search that shows less than that on the default numbers has shown nothing: run
  it on a few sets of numbers, each against the unchanged search on the same set. The
  default numbers also come out better than the three others tried, which is what
  tuning against one set does.
- **Compare a slow mode with the ordinary search given the same time**, not with
  200 layouts: given 5 minutes, hill climbing alone solved dighe1 to 96.9 %.

## Papers

What was read, how closely, and whether it is worth going back to. "Used" means the
code follows it; the main ones used are also listed in [`README.md`](README.md#papers).

| Paper | Read | Verdict |
|---|---|---|
| Burke, Hellier, Kendall, Whitwell (2006). *A new bottom-left-fill heuristic algorithm for the two-dimensional irregular packing problem.* Oper. Res. 54(3). doi:10.1287/opre.1060.0293 | The algorithm summary and local search sections | **Used**: hill climbing over the order. Its other ideas (N Opt, a length-sorted start, lowest-top orientation) were tested and gave nothing. Tabu search (move to the best of five neighbours even when worse) is untested. Nothing more to get from it. |
| Chehrazad, Roose, Wauters (2021). *A fast and scalable bottom-left-fill algorithm ... using a semi-discrete representation.* arXiv:2103.08739 | Placement, rotation and comparison sections | **Used**: the idea of testing against stretches of cells, and resuming a copy where the last went. Its own numbers (a pass in a millisecond or two) show what a pass can cost; worth rereading if pass time matters again. |
| Gardeyn, Vanden Berghe, Wauters (2025). *An open-source heuristic to reboot 2D nesting research* (sparrow). arXiv:2509.13329 | In full; reread for push-apart (its overlap proxy, weights and schedule) | The state of the art, with source code in Rust (not copied). **Used** in push-apart (`squeeze.rs`): overlap cost growing like a square root, multiplicative weights with decay, small strip steps, strikes, swapping two large parts after a failure. These are what made push-apart work on a grid. Its compression phase, position sampling and pole-based proxy are not used yet; the first two are the next things to try. |
| Gardeyn, Vanden Berghe, Wauters (2025). *Decoupling geometry from optimization in 2D irregular cutting and packing problems* (jagua-rs). arXiv:2508.08341 | Not read beyond the abstract | sparrow's collision engine. Read together with sparrow if that route is taken. |
| Umetani, Murakami (2022). *Coordinate descent heuristics for the irregular strip packing problem of rasterized shapes.* arXiv:2104.04525 | Formulation and method sections | Overlap minimisation on a pixel grid, the closest of that family to this engine's representation. Time limits of 1200 s and up. Relevant only for a slow mode. |
| Sato, Martins, Gomes, Tsuzuki (2019). *Raster penetration map applied to the irregular packing problem.* EJOR 279. doi:10.1016/j.ejor.2019.06.008 | The penetration map and the performance discussion | The same family: penetration depths precomputed per pair of parts on a grid. About 480 s per instance. Relevant only for a slow mode; with Umetani & Murakami the one to read for a raster version. Not reread for push-apart; its idea of a table per pair of orientations by offset was the first representation in push-apart (cell counts, not depths) and was dropped for memory and the cost of filling it. |
| Elkeran (2013). *A new approach for sheet nesting problem using guided cuckoo search and pairwise clustering.* EJOR 231. doi:10.1016/j.ejor.2013.06.020 | The clustering section and the results summary | Pairwise clustering was tested and not adopted (above). The rest is overlap minimisation again. No need to return to the clustering part. |
| Li, Milenkovic (1995). *Compaction and separation algorithms for non-convex polygons and their applications.* EJOR 84. | From knowledge of the method, not reread | **Used** in `together.rs` (branch experiment): hold each pair apart by half-planes near where they are, solve a linear program for all shifts, repeat. |
| Dowsland, Dowsland, Bennell (1998). *Jostling for position: local improvement for irregular cutting patterns.* JORS 49. doi:10.1057/palgrave.jors.2600563 | Method and conclusions | Jostling was tested and not adopted (above). Done with. |
| Bennell, Song (2010). *A beam search implementation for the irregular shape packing problem.* J. Heuristics 16. doi:10.1007/s10732-008-9095-x | The revised TOPOS section | Untested here. Its placement criteria (strip length, overlap of bounding rectangles, rectangle enclosure, each in an "incentive" and a "balance" form) are the place to start if dynamic choice of the next part is ever tried. |
| Duin, Voß (1999). *The pilot method: a strategy for heuristic repetition with application to the Steiner problem in graphs.* Networks 34(3). doi:10.1002/(SICI)1097-0037(199910)34:3<181::AID-NET2>3.0.CO;2-Y | Abstract, introduction and the general formulation (read on `idea/pilot-lookahead`) | Tested as the look-ahead for big parts (above): a small, consistent gain on fixed sheets at 200 layouts and more, none at 100. Its ideas for cutting the cost (look ahead only for some decisions, filter candidates first) are what the test used. Nothing more needed from it. |
| Kierkosz, Łuczak (2019). *A one-pass heuristic for nesting problems.* Oper. Res. Decis. 29(1). doi:10.5277/ord190103 | The algorithm and the fitting functions | Chooses the next part and position by how little feasible placement area for the remaining parts it destroys. Interesting as a scoring idea; costly on a grid (a full fit map per remaining part per candidate). Untested. |
| Mundim, Andretta, de Queiroz (2017). *A biased random key genetic algorithm for open dimension nesting problems using no-fit raster.* Expert Syst. Appl. 81. doi:10.1016/j.eswa.2017.03.059 | Skimmed: outline and the heuristics' description | A genetic algorithm over the order with bottom-left on a raster, and a "bottom-left rectangle" rule for nests with two open dimensions (pick the point that keeps the enclosing rectangle smallest), which is what the fill passes do in Auto mode. Low priority. |
| Egeblad, Nielsen, Odgaard (2007). *Fast neighborhood search for two- and three-dimensional nesting problems.* EJOR 183. doi:10.1016/j.ejor.2005.11.063 | Method outline, local search, guided local search, results | The simplest statement of overlap minimisation: shorten the strip, then repeatedly slide ONE part along x or along y to the position of least overlap with the others (overlap measured as area), with penalties on pairs that keep overlapping to escape local minima. 10 minutes per run in the paper. The move is the natural one for a pixel grid (overlap along a line is a count of shared cells per offset), so this is the paper to start from for a push-apart step. **Used** in push-apart (`squeeze.rs`): its move, and its line search as sums of trapezoids over runs of cells. Its penalty scheme as written did not escape the single-cell overlaps of a grid. |
| Umetani, Yagiura, Imahori, Imamichi, Nonobe, Ibaraki (2009). *Solving the irregular strip packing problem via guided local search for overlap minimization.* Int. Trans. Oper. Res. 16. doi:10.1111/j.1475-3995.2009.00707.x | Outline of the whole algorithm | The outer loop the later papers reuse: if the layout is feasible shorten the strip by a rate and drop the protruding parts at random places, else lengthen it a little; resolve overlap in between. 1200 s per instance. Read with Egeblad. Tried in push-apart with its parameters (2 % / 0.5 %, weights raised by overlap over the largest): nothing gained on a grid; sparrow's schedule replaced it. |
| Imamichi, Yagiura, Nagamochi (2009). *An iterated local search algorithm based on nonlinear programming for the irregular strip packing problem.* Discrete Optim. 6. doi:10.1016/j.disopt.2009.04.002 | The overlap-minimisation and separation sections | Swaps two parts, then moves ALL parts at once to reduce overlap, by a quasi-Newton method on penetration depths from no-fit polygons. Needs no-fit polygons and a continuous optimiser; far from this engine. Low priority. |
| Gomes, Oliveira (2006). *Solving irregular strip packing problems by hybridising simulated annealing and linear programming.* EJOR 171(3). doi:10.1016/j.ejor.2004.09.008 | The hybrid algorithm section | Never accepts an overlapping layout: a move swaps two parts in the layout, then compaction and separation (linear programs over no-fit polygons) repair it, under simulated annealing. In spirit a ruin-and-recreate of two parts with a worse-result-now-and-then acceptance rule, which supports trying that here. 22 s to 173 minutes per run. The linear programs themselves need no-fit polygons; with those (`nfp.rs`) they turned out cheap and useful, see "our own search on no-fit regions". |
| Liu, Fu, Zhou, Mao, Fu (2026). *MergeDJD: a fast constructive algorithm with piece merging for the two-dimensional irregular bin packing problem.* arXiv:2603.00484 | Not read | Found in the search, title only. Bin packing (fixed sheets) with piece merging, so possibly relevant to multi-sheet jobs; given how clustering fared, expectations are low. |
| Andrade, Birgin, Morabito (2013). *Two-stage two-dimensional guillotine cutting stock problems with usable leftover.* | Not read | Found in the search. Rectangles and guillotine cuts; of interest only for how usable leftover is defined. |
| Schrimpf, Schneider, Stamm-Wilbrandt, Dueck (2000). *Record breaking optimization results using the ruin and recreate principle.* J. Comput. Phys. 159(2). doi:10.1006/jcph.1999.6413 | Sections I to III (read on `idea/ruin-and-recreate`) | Tested as ruin and recreate on multi-sheet jobs (above): a small gain that depends on the random stream and adds little to the pilot's. Its point that large ruins suit problems with "discontinuous" objectives did not hold on strips here: greedy refilling of holes lost to new orders. |
| Pisinger, Ropke (2007). *A general heuristic for vehicle routing problems.* Comput. Oper. Res. 34(8). doi:10.1016/j.cor.2005.09.012 | Skimmed on `idea/ruin-and-recreate`: the ALNS framework, removal heuristics and acceptance | Several ruin kinds were used, picked uniformly; the adaptive weights were not tried, since the kinds differed little in what they found. Little more to take from it for nesting. |
| Abeysooriya, Bennell, Martinez-Sykora (2018). *Jostle heuristics for the 2D-irregular shapes bin packing problems with free rotation.* Int. J. Prod. Econ. | Not obtained | Jostling on several bins with hole filling. After the jostle result above, not worth fetching. |
