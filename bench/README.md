# Benchmarks

The benchmark suite evaluates nesting quality and speed across:

- Real open-hardware drawings (printer enclosures, laser-cut machine parts, routed panels, plywood blocks, hexapods, a haptic device, a ring-gear clock, a plywood chair).
- Local test fixtures from `tests/fixtures/`.
- Academic ESICUP strip-packing instances.

Most real jobs also have a `<job>-strip` variant (width equal to the sheet's short side, unlimited length) and some have no-sheet (*Auto*) variants so all nesting modes are covered.

Benchmarks run against the compiled WebAssembly module in `nest-core/pkg/`. Run `npm run build:wasm` after changing `nest-core/`.

## Commands

```bash
npm run bench:fetch   # download third-party drawings into bench/data/ (requires git)
npm run bench         # run jobs and compare against bench/baseline.json
npm run bench:show    # nest jobs (200 extra layouts, strips tightened) and render HTML reports
```

### `bench` flags

Pass extra flags after `--`:

| Flag | Purpose |
|---|---|
| `--improve N` | Run `N` extra keep-improving layouts per job (app default is `200`). |
| `--parallel N` | Run up to `N` jobs concurrently in separate processes (faster for stock checks, noisy for timings). |
| `--only a,b` | Only run jobs whose id contains one of the comma-separated substrings. |
| `--repeat N` | Time each job as the best of `N` runs. |
| `--squeeze N` | Run tightening for `N` moves on strip and Auto jobs. |
| `--squeeze-runs N` | With `--squeeze`, run `N` seeds and keep the best (app uses `8`). |
| `--out file.json` | Also write raw figures to a JSON file. |
| `--save` | Overwrite `bench/baseline.json` with the current results. |

### Metric

**Stock consumed** is the sheets used minus reusable leftover (per the optimization goal in [`ALGORITHM.md`](../ALGORITHM.md)), strip length for strip jobs, or bounding-box area for Auto jobs. Lower is better. Strip jobs with published results also print density next to the best published value.

## HTML reports (`bench:show`)

`npm run bench:show` generates two directories:

- `bench/out/nests/` — all jobs.
- `bench/out/nests-public/` — only jobs whose source projects declare a license.

Each directory contains `index.html` (standalone viewer) and `fragment.html` (embeddable body without document shell). Run history is written to `runs/<version>.html` and indexed in `runs/index.json`, which is appended to rather than overwritten. To preserve old runs when publishing, copy the existing `runs/index.json` into the output folder before building.

### Reusing earlier results

To avoid re-nesting unaffected jobs:

```bash
# Nest only jobs missing from old.json
npm run bench:show -- --reuse old.json --new

# Re-nest only jobs matching "strip", "auto", or "esicup"
npm run bench:show -- --reuse old.json strip auto esicup
```

Carried-over jobs are marked as coming from an earlier run. Every result stores a fingerprint of its job definition, source commit, and work budget; if a job's fingerprint changes, it is re-nested automatically. Only reuse results when the code change cannot affect the skipped jobs.

## Third-party drawings and licensing

Third-party drawings are not committed to this repository. `bench/manifest.json` lists each repository, pinned commit, license, file paths, and job settings (stock sizes for real projects are plausible choices, not upstream specifications). `bench/fetch.mjs` downloads only those files into `bench/data/`.

Some sources do not state a license, so treat everything under `bench/data/` as fetch-only and do not redistribute it.

See [`EXPERIMENTS.md`](../EXPERIMENTS.md) before testing a nesting idea, and record measured results there afterward.
