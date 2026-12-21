# DXF Nester

A browser-based 2D DXF nesting tool. Drop in DXF files, pack the parts onto a minimal area or fixed-size sheets, and export a nested DXF. Everything runs locally in your browser; files are never uploaded.

Built with TypeScript and Vite around a Rust/WebAssembly nesting core (`nest-core/`), with zero runtime dependencies.

## Quick start

```bash
npm install
npm run dev       # start dev server
npm run build     # typecheck and build into dist/
npm test          # run unit tests
npm run e2e       # test the built app in a browser (needs `npx playwright install chromium` once)
```

Drop one or more `.dxf` files into the app (or click *load demo parts*), adjust the settings, click **Nest parts**, and download the result. All distances are in your DXF's drawing units; nothing is converted, and files that name different units get a warning.

## Features

- **Sheet modes**:
  - *Auto* — picks a width aiming for the smallest, roughly square bounding area.
  - *Fixed width* — strip nesting with a known width and unlimited length.
  - *Fixed size* — packs onto fixed sheets, overflowing to additional sheets (first-fit) laid out side by side.
- **Part spacing & common-line cutting** — enforces minimum clearance between parts on their exact geometry. Set spacing to `0` to let parts touch, and optionally enable **Merge coincident cut lines on export** to cut shared straight edges (including partial overlaps) only once.
- **Nesting inside parts** — places smaller parts inside holes, pockets, and open profiles (like C-channels) when they fit with spacing respected.
- **Rotations & mirroring** — none, 90°, 45°, 30°, or 15° steps, plus optional mirroring. When 90° or finer is allowed, parts drawn askew are also tried squared up to their minimum bounding box.
- **Part grouping**:
  - *Auto* — chains endpoints within the join tolerance into closed loops; nested loops become holes, loops inside holes become separate parts.
  - *By layer* — each layer moves as one rigid part.
  - *Each closed loop separately* — ignores hole containment; every loop nests independently.
  - *Each entity separately* — no chaining.
- **Background improvement** — shows the first nest immediately, then tries extra placement orders (200 by default; `0` disables) using random reorderings and hill climbing, swapping in better layouts as they are found.
- **Tighten the nest** (Advanced settings, *Automatic* by default) — for *Fixed width* and *Auto* modes, runs an overlap-minimizing push-apart pass after the search to shorten the strip or shrink the bounding box. Runs deterministically with a fixed move budget across 8 parallel seeds.
- **Utilities** — edge margin (fixed-size sheets), per-part quantities, live progress and cancel, pan/zoom preview, and utilization/offcut stats.

## DXF support

**Input:** `LINE`, `ARC`, `CIRCLE`, `LWPOLYLINE` (including bulges), `POLYLINE`/`VERTEX`, `ELLIPSE`, `SPLINE` (sampled), and `INSERT` (blocks with rotation, non-uniform scale, and arrays). Flipped extrusion directions (`210 = 0,0,-1`) are supported. Text, dimensions, hatches, hidden entities, and the paper-space layout are skipped with a warning. Lines and outlines drawn twice on one layer are used once.

**Output:** R12-style DXF (`LINE`, `ARC`, `CIRCLE`, `POLYLINE` with bulges) for broad compatibility; ellipses and splines are exported as polylines. Each part gets its own named layer with a distinct color (or keeps the original layers in *By layer* mode).

- Multi-sheet nests can be downloaded as one combined DXF (sheets side by side) or as separate `nested-sheet-N.dxf` files positioned at the origin.
- **Export each part as a block** (Advanced settings, experimental) wraps each placed part in a DXF block placed by a single unrotated `INSERT`, so CAM tools that treat blocks as groups let you move parts easily. Check the output in your importer before relying on it.

## Optimization goal

When comparing layouts, the nester ranks them in this order (later criteria only break ties):

1. **All parts placed.**
2. **Least material** — fewest sheets or shortest strip.
3. **At spacing 0, shared cut line** — weighed against reusable leftover (can be flipped to *Offcuts first* under Advanced settings).
4. **Most reusable leftover** — continuous free rectangles (including cutouts/windows) above minimum area and width thresholds, weighted to favor fewer large offcuts by default.

See [`ALGORITHM.md`](ALGORITHM.md) for the scoring details and how the nesting, tidying, and tightening passes work.

## Limitations

- 2D only; Z coordinates and 3D polylines are ignored or skipped.
- At spacing `0`, straight edges are brought into exact contact, but which edges end up shared depends on the nest — inspect merged exports before cutting.
- Line merging handles straight segments (full or partial overlap) and identical arcs/circles; partially overlapping arcs are not trimmed.
- No kerf compensation (apply kerf in CAM).

## Architecture & development

- **TypeScript (`src/`)** handles DXF parsing and export, entity grouping, line merging, the UI, and the worker pool.
- **Rust / WASM (`nest-core/`)** handles all nesting, exact outline compaction, scoring, tidying, and tightening. Results are bit-identical across platforms (the crate ships its own `sin`/`cos`). `src/nest/core.ts` is the typed wrapper between them. See [`nest-core/README.md`](nest-core/README.md) to use the crate directly.

The compiled `nest-core/pkg/` is committed, so you don't need Rust to work on the web app. To rebuild after editing `nest-core/`:

```bash
rustup target add wasm32-unknown-unknown
cargo install wasm-bindgen-cli   # match the wasm-bindgen version in Cargo.lock
npm run build:wasm
```

**Tests:**

```bash
npm test                                    # TypeScript tests + golden snapshots
cargo test --release --manifest-path nest-core/Cargo.toml   # Rust core tests
```

`tests/golden.test.ts` records exact deterministic nests; any change that shifts a placement will fail it.

**Benchmarks & research notes:**

- [`bench/README.md`](bench/README.md) — running and comparing benchmark jobs (`npm run bench`, `npm run bench:show`).
- [`ALGORITHM.md`](ALGORITHM.md) — optimization metrics, placement algorithm, and tightening.
- [`EXPERIMENTS.md`](EXPERIMENTS.md) — log of tested ideas, numbers, and papers reviewed.

## Papers

- E. K. Burke, R. S. R. Hellier, G. Kendall, G. Whitwell (2006). *A new bottom-left-fill heuristic algorithm for the two-dimensional irregular packing problem.* Operations Research 54(3), 587–601. [doi:10.1287/opre.1060.0293](https://doi.org/10.1287/opre.1060.0293) — grid bottom-left-fill and order hill climbing (*keep improving*).
- S. Chehrazad, D. Roose, T. Wauters (2021). *A fast and scalable bottom-left-fill algorithm to solve nesting problems using a semi-discrete representation.* [arXiv:2103.08739](https://arxiv.org/abs/2103.08739) — run-based collision skipping in the grid search.
- J. Egeblad, B. K. Nielsen, A. Odgaard (2007). *Fast neighborhood search for two- and three-dimensional nesting problems.* EJOR 183, 1249–1266. [doi:10.1016/j.ejor.2005.11.063](https://doi.org/10.1016/j.ejor.2005.11.063) — single-part line-search overlap minimization in tightening.
- S. Umetani, M. Yagiura, S. Imahori, T. Imamichi, K. Nonobe, T. Ibaraki (2009). *Solving the irregular strip packing problem via guided local search for overlap minimization.* Int. Trans. Oper. Res. 16, 661–683. [doi:10.1111/j.1475-3995.2009.00707.x](https://doi.org/10.1111/j.1475-3995.2009.00707.x) — outer shorten-and-resolve loop.
- J. Gardeyn, G. Vanden Berghe, T. Wauters (2025). *An open-source heuristic to reboot 2D nesting research* (sparrow). [arXiv:2509.13329](https://arxiv.org/abs/2509.13329) — square-root overlap cost, adaptive weights, swaps after failure, and finer-grid compression phase in tightening.

See [`EXPERIMENTS.md`](EXPERIMENTS.md#papers) for notes on these and other papers reviewed.
