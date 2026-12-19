# Notes for agents working on this repository

## Naming

Give variables, parameters, private fields and private types names that say what the
thing is. A reader should understand a line without scrolling up to find out what `c`,
`sp` or `mi` stands for.

- **Spell names out.** `part_index`, `mask_index`, `sheet_index`, `placement`, `state`,
  `contact`, `resolution` in Rust; `entity`, `placement`, `result`, `worker` in
  TypeScript. Not `pi`, `mi`, `si`, `pl`, `st`, `c`, `res`, `e`, `w`.
- **One concept, one name, everywhere.** If it is `part_index` in one file it is not
  `part_idx` or `pidx` in another.
- **Do not reuse a short name for two things** in one function, and do not shadow a name
  with something of a different meaning.

Short names stay where they are conventional and clear on the spot:

- `x`, `y`, `w`, `h` for coordinates and sizes; `dx`, `dy`; `id`; `rng`.
- `i`, `j`, `k`, `n` as counters in a short loop whose body makes their meaning obvious.
- `a` and `b` for the two things a comparison function or sort callback compares.
- The parameter of a one-line closure over a collection whose name already says what it
  holds: `parts.iter().map(|p| p.area)`.
- `cos` and `sin` for a cosine and sine; the rest of a formula keeps its mathematical
  letters, as do the bit arithmetic in `grid.rs`, the u/v coordinates in `compact.rs`,
  and `trig.rs`, which mirrors the C routine it is taken from.
- `e` or `ev` for a DOM event (`event` is a global there).

## Renaming something that exists

A rename must not change what the program does.

- **Interfaces keep their names** unless the change is meant and its users are updated:
  public items of the crate and their fields, serde field names (they are the JSON the
  app, the recorded nests and the benchmark files use), `#[wasm_bindgen]` names, exported
  TypeScript names and interface fields, worker message `kind` and `type` strings, DOM
  ids, settings keys, benchmark manifest and baseline keys, command-line flags.
- **Rename only.** No reordering of operands or statements, no reformatting of lines the
  rename does not touch, no fixes along the way.
- **Check it:** `npx tsc --noEmit`, `npm test` with the recorded nests in
  `tests/__snapshots__` unchanged (never `-u` for a rename), `cargo test --release` in
  `nest-core/`, and `npm run bench -- --parallel 14` reporting every job `=` against the
  baseline. The rebuilt WebAssembly module will differ by a few hundred bytes after a
  rename in the crate: those are the line and column numbers in panic messages.
