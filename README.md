# DXF Nester

A browser-based DXF nesting tool: drop in DXF files and it packs the parts onto the
smallest possible sheet (or onto your fixed-size workpieces), then exports a nested DXF.
Everything runs locally in the browser — files never leave your machine.

Built with TypeScript + Vite around a Rust nesting core (WebAssembly), no runtime
dependencies.

## Usage

```bash
npm install
npm run dev       # start dev server
npm run build     # typecheck + production build into dist/
npm test          # run the unit tests
npm run e2e       # test the built app in a browser (build first; needs `npx playwright install chromium` once)
```

Open the app, drop one or more `.dxf` files (or click *load demo parts*), tweak the
settings, hit **Nest parts**, and download the nested DXF. All distances are in the
drawing units of your DXF. Nothing is converted: files that name different units get a
warning, and many name none or the wrong one, so check the sizes in the parts list.

The window has the settings you change between nests in a bar along the top, the parts
and their quantities on the left, the preview in the middle and the result with the
download on the right; everything else is behind **Advanced settings**. On a narrower
window the result moves to a bar along the bottom, and on a phone the preview sits on
top with the parts, settings and result as three tabs below it.

## Features

- **Spacing between parts** — minimum clearance between adjacent parts. After nesting,
  parts are slid together on their exact geometry until neighbours are exactly that
  far apart (the nesting grid alone leaves up to a cell of extra slack). Set it to `0`
  to let parts touch for common-line cutting: neighbouring edges then really coincide. The optional **merge coincident cut lines**
  switch then cuts every shared stretch only once in the exported DXF, including edges
  that overlap only partly (export is exploded to lines/arcs when enabled).
- **Part grouping switches**:
  - *Auto* — entities are chained into closed loops (endpoints joined within the join
    tolerance); a loop contained in another becomes a hole of that part, loops inside
    holes become independent parts again.
  - *By layer* — everything on a layer moves as one rigid part.
  - *Each closed loop separately* — contained loops are **not** treated as holes and
    nest independently.
  - *Each entity separately* — no chaining at all.
- **Sheet / workpiece modes**:
  - *Auto* — picks a strip width aiming for the smallest, roughly square bounding area.
  - *Fixed width* — strip nesting on material of known width, unlimited length.
  - *Fixed size* — match your actual workpiece; parts that don't fit overflow onto
    additional sheets (first-fit, earlier sheets are topped up before a new one is
    opened). Sheets are laid side by side in the preview and the exported DXF.
- **Rotations** (none / 90° / 45° / 30° / 15° steps) and optional **mirrored**
  placement. With quarter turns or finer allowed, a part that was drawn askew is also
  tried squared up (at the angle where its bounding box is smallest), so a drawing's
  odd angle does not cost material.
- **Keep improving** — the first nest appears right away; the app then keeps trying
  other placement orders in the background, a set number of layouts (200 by default,
  `0` turns it off; a count, so the same job gives the same nest on any machine), and
  swaps in every better nest it finds. The first quarter of those layouts are random
  reorderings of biggest-first; the rest are small changes to the best order found so
  far (two parts swapped, or one moved), which is hill climbing as in Burke et al.
  (2006). **Stop** ends the search early and keeps the
  best so far. How much it gains depends on the job: a lot where irregular
  parts leave gaps that a different order fills, nothing where the first nest is
  already tight.
- **Tighten the nest** (Advanced settings, *Automatic* by default; for *Fixed width* and *Auto*) —
  after the search, the strip is made a little shorter than the nest, so that parts
  overlap, and parts are moved one at a time to where they overlap least until none
  do; each time that works, the strip is shortened again. With no sheet (*Auto*) the
  strip is the nest's own bounding box, which keeps its width and gets shorter. It is
  slow but finds fits the search does not: with the default amount of work, some 7 to
  10 seconds a run, one run takes the average density from 76.8 % to 81.3 % on the
  academic strip jobs and from 71.8 % to 73.4 % on real jobs put on a strip, and the
  bounding box of the same real jobs with no sheet gets 2 % smaller on average; some
  jobs gain several points and others nothing. Which run ends best is largely luck, so
  the app makes 8 runs with their own random numbers, one per worker, and keeps the
  best: about 1.4 points more on the academic strips and 0.6 on the real ones than a
  single run. With 8 workers that takes the time of one run; with fewer, the runs
  queue. *Always* runs it on every such nest, *Automatic* only
  where it tends to pay: when the search left the nest under 83 % dense and the job
  has fewer than 30 different parts (a rule derived on strips). The amount
  of work is a number of moves per run, not seconds, and the number of runs is fixed,
  so the same job gives the same nest on any machine; left empty it is 400,000 divided by the number of orientations a part
  can take (100,000 with quarter turns). Every smaller nest is shown as it is found,
  **Stop** keeps the smallest so far, and the result panel says how much it gained and
  how long it took. On fixed-size sheets it does nothing, and the settings say so.
- **Nesting inside parts** — parts are placed inside the holes, pockets and
  concavities of other parts when they fit (spacing respected). Works for open
  profiles too: a part may protrude through the opening of a C-channel while its body
  sits in the pocket.
- **Sheet margin** (for fixed-size material — auto mode shrink-wraps the sheet around
  the parts, so no margin applies), per-part **quantities**, live progress with cancel
  (nesting runs in a Web Worker), pan/zoom preview, utilization stats.

## Supported DXF input

`LINE`, `ARC`, `CIRCLE`, `LWPOLYLINE` (incl. bulges), `POLYLINE`/`VERTEX`, `ELLIPSE`,
`SPLINE` (NURBS, sampled), and `INSERT` (blocks, incl. rotation, non-uniform scale and
grid inserts). Entities with a flipped extrusion direction (OCS `210 = 0,0,-1`) are
handled. Text, dimensions and hatches are ignored with a warning, and so are hidden
entities and the print layout (paper space), unless a drawing has nothing else. A line
or outline drawn twice on one layer is used once; the same outline on two layers stays
two, since a drawing may hold two sheets of parts one over the other. In a drawing less
than 2 units across, which is one made in metres, the tolerances are scaled down to fit.

The export is written as R12-style DXF (`LINE`, `ARC`, `CIRCLE`, `POLYLINE` with
bulges) for maximum compatibility; ellipses and splines are exported as fine polylines.
Layers are remade on export: every detected part gets its own layer, named after the
part, so importers like LightBurn can select and configure each part directly. With
*By layer* grouping the original layers are kept instead. Where the files agree on a
unit, a comment at the top of the export names it (R12 has no setting for it). All layers are declared in
a layer table with distinct colors.

When a nest needs more than one sheet, the download button opens a choice: all
sheets in one DXF, side by side as in the preview, or a `nested-sheet-N.dxf` for every
sheet, each with its sheet at the origin. (The browser may ask once whether the page
may download several files.) With a single sheet the button just downloads.

One export option is under Advanced settings:

- **Export each part as a block** (experimental): every placed part is written as a DXF block
  of its own, placed by one `INSERT`, instead of loose entities. A program that
  imports a block as one object then gives you a group per part, which saves
  regrouping by hand before moving a single part. Programs differ in how they read
  blocks, and some ignore them, so check that the file opens complete in yours before
  relying on it. The blocks hold the geometry where it ends up and the inserts neither
  move, turn nor scale it, which asks the least of an importer.

## Optimization goal

What a nest is trying to be, in order of priority. Later goals only decide between
layouts that are equal on the earlier ones.

1. **Every part placed.**
2. **Least material:** the fewest sheets (or the shortest strip).
3. **With spacing 0, shared cut line**, so the cutter has less to do, weighed against
   the leftover of goal 4: a nest with more shared line wins unless it gives up clearly
   more leftover for it (a shared line as long as the sheet's short side counts like
   reusable leftover worth 0.4 of a sheet). Shared edges are found by the cutting
   software's path optimizer (LightBurn's, for one), or merged here on export. With a
   spacing above 0 nothing is shared and this goal does not apply. The setting *At
   spacing 0, prefer* can put the leftover first outright.
4. **The most reusable leftover.** Not one big offcut for its own sake: all the
   continuous free surface that is worth keeping, on every sheet. That includes the
   drop from a frame's window, which is an offcut too. A piece below a minimum size
   counts for nothing, however much of it there is: it goes in the bin. So small parts
   belong in the gaps that are already too small to keep, and a part in the middle of
   a free area, splitting it in two, is worse than the same part at its edge even
   though the area used is identical.

Goals 3 and 4 can be swapped (Advanced settings → *At spacing 0, prefer*). They do pull apart:
packing everything tightly onto one sheet shares the most cut line, while spreading
parts into the windows of frames on every sheet can leave more to reuse.

Finding the best nest by these measures is not something a program can guarantee (the
problem is NP-hard); the goal says what "better" means when two layouts are compared,
and what the placement rules should aim at.

How it is measured (`nest-core/src/leftover.rs`, and `shared_cut_length` in `driver.rs`):

- **Leftover:** the free space of each sheet, windows inside parts included, is taken
  apart into rectangles, the most valuable first. Three settings under Advanced settings
  say what a piece is worth:
  - *Smallest offcut worth keeping* (default 3 % of a sheet, or of the nest's bounding
    box when there is no fixed sheet): anything smaller is scrap.
  - *Narrowest offcut worth keeping* (default 10 % of the sheet's short side): a
    thinner piece is scrap however long it is, and its area counts for more the wider
    it is, in full from 1.5 times that. A long strip is fine; a thin one is not.
  - *Offcuts: prefer* fewer, larger offcuts (default), the most leftover in total, or
    a balance. A small offcut is much less useful than a large one, so by default a
    piece of share s of a sheet scores s^1.5: shrinking a small offcut to enlarge a
    big one can win even at a net loss of area. "Most in total" scores plain area.

  The result panel lists how many pieces there are, their total and the largest.
- **Shared cut line:** the total length over which a straight edge of one part lies
  on a straight edge of another.

Where the code falls short of the goal: the measures decide which of the layouts that
were tried is kept, but placement itself only partly aims at them. It pursues touching
edges and fills windows before the slack beside a nest; it does not place a big part
with the remaining free rectangle in mind, so a better layout has to turn up among the
passes and the extra layouts tried. Small parts are the exception: once a layout is
chosen, they are moved out of the offcuts (see *How the nesting works*).

## How the nesting works

Parts are rasterized onto a bitset grid (with holes and pockets kept open, plus a
conservative 1-pixel outline so thin features never vanish) and placed greedily from
the bottom up. For each part every allowed orientation's lowest fit is found, and the
winner is chosen by **touching perimeter**: the orientation whose placement touches
the most already-placed material or sheet edge wins. That snugs parts into pockets,
corners and interlocks instead of just stacking columns. Spacing is enforced by
morphologically dilating each placed part's footprint before stamping it into the
occupancy grid — so clearances hold for concave shapes and holes too, not just
bounding boxes.

Several placement orders are tried and the best result wins: plain biggest-first, plus
orders that promote "container" parts (more empty bbox space than material — C-channels,
frames, brackets) so their pockets exist before the parts that could fill them are
placed. Leading with only one or two containers is also tried, which keeps pockets
available for big parts instead of letting containers interlock with each other first.
A classic bottom-left pass runs as a safety net. So do **fill passes**, which prefer
a free spot inside what the sheet already uses (a window in a frame, the gap beside a
shorter part) over a lower one that would make the nest's bounding box bigger; some
also stack a big part squarely on the one below instead of staggering it sideways. The
best pass is kept, judged as the optimization goal above says: parts placed, then
material, then shared cut line and reusable leftover.

On fixed-size sheets the chosen layout is then **tidied**. A pass puts a washer or a
thin strip wherever the search and the dealing across sheets happen to send it, which
can be the middle of a free area or an otherwise empty window. So every part smaller
than the smallest offcut worth keeping is taken out in turn; if that frees leftover,
it goes to the lowest spot on any sheet that lies in no offcut, in space that is scrap
anyway. Small parts on later sheets also move to such a spot on an earlier sheet, the
parts are slid together again, and the result is kept if it ranks better by the
optimization goal.

Positions are searched on a grid, the **nesting resolution** (auto-chosen from sheet
and part sizes, overridable under *Advanced settings*). Each part is rasterized into exactly the
cells it reaches into, so parts never overlap and never sit closer than the spacing.
The grid only finds a free spot; the position itself is exact: parts are slid on their
real outlines until they are the spacing away from their neighbours, either as each one
is placed or once per pass (both are tried, and the better nest is kept — the first
packs rows and columns without losing parts to rounding, the second leaves the slack
that lets interlocking parts drop over each other). Finer resolution nests tighter but
takes longer. This is a heuristic packer — it aims
for a very good nest quickly, not a provably optimal one.

Most of a pass is the search for a free spot, so that search skips what it can prove
is taken. For every row of the sheet it keeps the longest free stretch; a part whose
own widest stretch is longer than that cannot sit in the row, and the row is passed
over without looking. Within a row the search jumps to the next place where that
widest stretch has room, and a collision moves it on past the whole occupied stretch
it ran into. None of this changes where a part ends up: the nests are the same as
with a plain scan, in about a quarter of the time on the benchmark jobs.

**Tightening** (push-apart, `nest-core/src/squeeze.rs`) works the other way round: it
lets parts overlap for a while. The finished nest (a strip, or with no sheet the
nest's bounding box taken as one) is put on a grid of its own,
coarser than the nesting grid (as many cells as a 450 × 450 square over the strip).
Then, over and over, the strip is cut back by a step from the shortest layout found so
far (everything beyond a random line slides down by the step), and the parts that
overlap are moved one at a time, each along the line across the strip or along it
through where it is, in any of its orientations, to the position where it overlaps the
others least. Overlap is counted in shared cells, at a cost that grows like the square
root of the cells so that a sliver still counts, and pairs that keep overlapping count
for more and more (guided local search), which moves the search on from dead ends.
When nothing overlaps, the layout is put back on exact positions and slid together on
the real outlines; if its strip is shorter, it becomes the result. When a length cannot
be resolved, the search goes on from the failed layout with two large parts swapped,
and after several failures from the shortest layout again. The last 20 % of the work
goes on from the shortest layout on a finer grid (1000 cells across instead of 450),
so the strip shortens in smaller steps at the end (the compression phase of
sparrow). The budget is a number of
moves; the app makes 8 runs with their own random numbers on its workers, each in
chunks, and the nest depends neither on how the budget is cut up nor on how many
workers there are.

## The Rust core

All nesting is done by [`nest-core/`](nest-core/), a dependency-light Rust crate
compiled to WebAssembly: the grid search, the exact positioning of parts on their
outlines, the scoring, the planning of passes, the tidying and the final compaction.
The app plans the passes and fans them out across a pool of workers (one fewer than
the threads the browser reports, up to 16: the extra layouts are planned 16 at a time
and tightening makes 8 runs); each worker runs its passes in the crate and the chosen
one is finalized there, while the search goes on, on a spare worker beside the pool.
Tightening then runs its 8 runs on the workers, in chunks. The WebAssembly is built
with SIMD (`.cargo/config.toml`). How many workers there are changes only how fast a
nest comes, never which nest. `src/nest/core.ts` is
the only TypeScript in between: typed wrappers that pass JSON to the crate and back.
Reading and writing DXF, grouping entities into parts, and the user interface are
TypeScript.

The crate is a library in its own right: `nest_core::nest(parts, options, improve,
progress)` gives another program the same nests as the app. See
[`nest-core/README.md`](nest-core/README.md).

A nest is deterministic to the last digit, on any platform (the crate computes sine
and cosine itself, since those differ from one maths library to the next). The tests
make use of that: `tests/golden.test.ts` holds a few nests on record, and any change
that moves a part shows up there.

Rebuilding the WASM module after changing the crate needs the `wasm32-unknown-unknown`
target and `wasm-bindgen-cli` (matching the `wasm-bindgen` version in `Cargo.lock`):

```sh
rustup target add wasm32-unknown-unknown
cargo install wasm-bindgen-cli
npm run build:wasm
```

The generated `nest-core/pkg/` is committed, so the web app builds without a Rust
toolchain. `npm test` runs the behaviour tests against it; `cargo test` in `nest-core/`
runs the crate's own.

## Benchmark jobs

`bench/` holds a set of nesting jobs to judge changes against: drawings from public
open-hardware projects (a printer enclosure, laser-cut machine parts, routed frame
panels, WikiHouse plywood blocks, hexapod robots, a plywood haptic device, a ring-gear
clock, a plywood chair), the fixtures in this repository, and the academic ESICUP
strip-packing instances. Nineteen of the real jobs also appear on a strip
(`<job>-strip`: as wide as the short side of their sheet, no length limit), so that
strip modes can be judged on real parts and not only on the academic ones.

```bash
npm run bench:fetch   # download the drawings into bench/data/ (needs git)
npm run bench:show    # nest every job (200 extra layouts each, strips tightened) and draw each on two pages (below)
npm run bench         # nest every job and compare stock consumed with bench/baseline.json
```

`bench:show` writes two pages, each in a folder of its own: `bench/out/nests/` with
every job, and `bench/out/nests-public/` with only the drawings whose projects state a
licence (several give none, so their drawings are fetched for testing but not shown to
others). Open `index.html` to look at one; `fragment.html` is the same page without the
document shell, for publishing. Each page has a picker of earlier runs: a run's content
also goes to `runs/<version>.html` (the version as the app's footer gives it), and
`runs/index.json` lists the runs. That list is added to, not replaced, so to keep the
older runs, put the published page's `runs/index.json` in the folder before building
and publish the new run's file next to the ones already there.

A run need not nest every job. `npm run bench:show -- --reuse old.json --new` nests
only the jobs that `old.json` (an earlier `nests.json`) lacks, and
`npm run bench:show -- --reuse old.json strip auto esicup` only those whose id holds
one of the words, for instance after a change to tightening, which touches only
strips and jobs with no sheet. Every other job is taken from `old.json` and marked on
the pages as from an earlier run. Each result carries a fingerprint of what it depends
on besides the nester (the job's definition, the commit of its files, the amount of
work); a job whose fingerprint has changed is nested again whatever was asked. Results
from different code are only comparable when the change cannot affect those jobs, so
choose the jobs to nest again with that in mind. The published private page keeps the
latest run's `nests.json` as `data/nests.json` to start the next run from.

"Stock consumed" is the sheets used minus the leftover worth keeping, as defined under
the optimization goal (for a strip, the used length), so one small part on an extra
sheet costs a fraction of a sheet, not a whole one.

The jobs run on the Rust core as built into `nest-core/pkg`, so rebuild it after
changing the crate. `npm run bench -- --improve 200` adds 200 keep-improving layouts
per job, as the app does by default. `npm run bench -- --parallel 8` nests eight jobs
at a time, each in its own process: much quicker for comparing stock, but the jobs
then share the machine, so compare times from a plain run. `npm run bench -- --save`
makes the current results the new baseline. To try a placement idea, change the crate,
rebuild, and run the benchmark against the saved baseline before adopting it. Strip
jobs also show their density, the academic instances next to the best published one.

[`EXPERIMENTS.md`](EXPERIMENTS.md) records what has been tried so far, adopted or not,
with the figures, and the papers read: look there before trying an idea, and add to it
afterwards.

The third-party drawings are not committed: `bench/manifest.json` names each source
repository, the exact commit, its licence and the files used, and `bench/fetch.mjs`
downloads just those files. Several sources state no licence, so treat everything
under `bench/data/` as fetch-only. The manifest also holds each job's settings (stock
size, spacing, rotation); the stock sizes for the real projects are plausible choices,
not anything the original projects specify.

## Limitations

- 2D only; Z coordinates and 3D polylines are ignored/skipped.
- At spacing 0, straight edges are brought into exact contact, but which edges end up
  shared still depends on the nest — check the merged export before cutting.
- Merging handles straight lines (full or partial overlap) and identical arcs/circles;
  partly overlapping arcs are not trimmed.
- No kerf compensation (apply it in CAM).

## Papers this is partly based on

- E. K. Burke, R. S. R. Hellier, G. Kendall, G. Whitwell (2006). *A new bottom-left-fill
  heuristic algorithm for the two-dimensional irregular packing problem.* Operations
  Research 54(3), 587–601. [doi:10.1287/opre.1060.0293](https://doi.org/10.1287/opre.1060.0293).
  Bottom-left-fill placement on a grid of positions, with hill climbing over the
  placement order: the *keep improving* search follows it.
- S. Chehrazad, D. Roose, T. Wauters (2021). *A fast and scalable bottom-left-fill
  algorithm to solve nesting problems using a semi-discrete representation.*
  [arXiv:2103.08739](https://arxiv.org/abs/2103.08739). Testing a position against
  stretches of occupied and free cells instead of single cells, checking first what is
  most likely to rule a position out, and starting each copy of a part where the last
  one went: the grid search's shortcuts come from here.
- J. Egeblad, B. K. Nielsen, A. Odgaard (2007). *Fast neighborhood search for two- and
  three-dimensional nesting problems.* European Journal of Operational Research 183,
  1249–1266. [doi:10.1016/j.ejor.2005.11.063](https://doi.org/10.1016/j.ejor.2005.11.063).
  Overlap minimisation in a strip that is too short, one part at a time along a line:
  tightening's move, and its search along a line as sums over stretches of cells.
- S. Umetani, M. Yagiura, S. Imahori, T. Imamichi, K. Nonobe, T. Ibaraki (2009).
  *Solving the irregular strip packing problem via guided local search for overlap
  minimization.* International Transactions in Operational Research 16, 661–683.
  [doi:10.1111/j.1475-3995.2009.00707.x](https://doi.org/10.1111/j.1475-3995.2009.00707.x).
  The outer loop of shortening the strip and resolving overlap.
- J. Gardeyn, G. Vanden Berghe, T. Wauters (2025). *An open-source heuristic to reboot
  2D nesting research* (sparrow). [arXiv:2509.13329](https://arxiv.org/abs/2509.13329).
  The cost of overlap, the weights, the small strip steps and the swaps after a
  failure that made tightening work on a grid.

The best published results on the academic instances come from that kind of method,
run for minutes per job. Without tightening this nester's density on the academic
strip instances is 3 to 15 points below the best published one (`npm run bench`
prints both), further below on the two that are cut-up rectangles; tightening closes
part of that.
