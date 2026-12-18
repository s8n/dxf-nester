/* tslint:disable */
/* eslint-disable */

export class NestSession {
    free(): void;
    [Symbol.dispose](): void;
    /**
     * Start a pass: policy is "bl" or "contact", with `pool` sheets open;
     * `fill`: 0 = off, 1 = PassSpec.fill, 2 = fill with PassSpec.stack (nester.ts).
     */
    beginPass(policy: string, pool: number, fill: number): void;
    /**
     * Mark a rectangle of pixels as taken (RasterEngine.block in nester.ts).
     */
    block(sheet: number, x0: number, y0: number, x1: number, y1: number): void;
    /**
     * The finished nest from the winning pass, tidied and compacted
     * (driver::finalize): a NestResult as JSON.
     */
    finalize(pass_json: string): string;
    /**
     * A pass on the pixel grid alone (driver::grid_pass): Placement[] JSON.
     */
    gridPass(spec_json: string): string;
    instanceCount(): number;
    /**
     * The reusable leftover of a layout (driver::layout_leftover):
     * placements_json is Placement[], sheets_json SheetInfo[]; Leftover JSON.
     */
    leftover(placements_json: string, sheets_json: string): string;
    /**
     * How many distinct orientations of a part have been rasterized so far.
     */
    maskCount(part_id: number): number;
    /**
     * The mask a placed part was placed with: [mask, offX, offY, wU, hU], or
     * an empty array (RasterEngine.maskOf in nester.ts).
     */
    maskOf(instance: number, theta: number, mirror: boolean): Float64Array;
    /**
     * The whole nest on this session: every planned pass, `improve` more
     * layouts, tidy and finalize (driver::nest_in). A NestResult as JSON.
     */
    nest(improve: number): string;
    /**
     * parts_json: NestPart[]; opts_json: NestOptions — the exact TS shapes.
     * rotations_json: { partId: degrees[] }, each part's allowed orientations
     * (rotationsJson() in wasm-raster.ts); parts left out use the rotation
     * steps. "" has the session work them out itself (nest::part_orientations).
     */
    constructor(parts_json: string, opts_json: string, rotations_json: string);
    /**
     * Best free position for an instance (target < 0: no preferred sheet).
     * Returns [sheet, mask, x, y, partId, theta, mirror, offX, offY, wU, hU],
     * or an empty array if the part fits no sheet. Does not stamp.
     */
    place(instance: number, target: number, overhang: boolean): Float64Array;
    /**
     * Passes that deal the parts across sheets, planned from the best
     * PassResult so far (driver::plan_balanced).
     */
    planBalanced(best_json: string): string;
    /**
     * `count` more layouts to try from number `start` on; `from_json`: the
     * spec of the best pass to climb from, or "" for random orders
     * (driver::plan_improve).
     */
    planImprove(best_json: string, start: number, count: number, from_json: string): string;
    /**
     * The planned first passes, as PassSpec[] JSON (driver::plan_stage1).
     */
    planStage1(): string;
    /**
     * The grid resolution in use, in drawing units per pixel.
     */
    resolution(): number;
    /**
     * The orientations a part may take, in degrees.
     */
    rotationsOf(part_id: number): Float64Array;
    /**
     * Run one pass (driver::run_pass): spec_json is a PassSpec, the result a
     * PassResult as JSON. `progress`, if given, is called with (done, total).
     */
    runPass(spec_json: string, progress?: Function | null): string;
    sheetCount(): number;
    /**
     * The leftover pieces of one sheet, [x, y, w, h, weight] each; placements
     * are [part id, mirrored, cos, sin, tx, ty] each (RasterEngine.sheetLeftover).
     */
    sheetLeftover(placements: Float64Array, w: number, h: number, min_share: number, min_width: number): Float64Array;
    /**
     * Mark a placed part as occupied (see RasterEngine.stamp in nester.ts).
     */
    stamp(sheet: number, mask: number, x: number, y: number, span_x: boolean, span_y: boolean): void;
    /**
     * A pass with its small parts moved out of the offcuts
     * (driver::tidy_small_parts): PassResult JSON, or "" if nothing came of it.
     */
    tidy(pass_json: string): string;
}

/**
 * Whether pass `a` is better than pass `b` (driver::better_pass); both PassResult JSON.
 */
export function betterPass(a_json: string, b_json: string): boolean;

/**
 * Slide every placed part down and left on its exact outline until it is
 * `gap` from a neighbour or at the margin (compact.rs). parts_json:
 * NestPart[], placements_json: Placement[]. Returns the moved placements and,
 * per sheet, the far corner of what is on it, as JSON:
 * { placements, extents: [{ maxX, maxY }] }.
 */
export function compactPlacements(parts_json: string, placements_json: string, margin: number, gap: number): string;

/**
 * Whether improvement layout number `start` of `attempts` climbs from the
 * best pass so far (driver::improve_from).
 */
export function improveFrom(start: number, attempts: number): boolean;

/**
 * How many balanced rounds follow the first passes at most (driver::MAX_BALANCE_ROUNDS).
 */
export function maxBalanceRounds(): number;

/**
 * Nest parts in one call (driver::nest): parts_json is NestPart[], opts_json
 * NestOptions, `improve` the number of extra layouts to try after the planned
 * passes. Returns a NestResult as JSON.
 */
export function nest(parts_json: string, opts_json: string, improve: number): string;

export type InitInput = RequestInfo | URL | Response | BufferSource | WebAssembly.Module;

export interface InitOutput {
    readonly memory: WebAssembly.Memory;
    readonly __wbg_nestsession_free: (a: number, b: number) => void;
    readonly betterPass: (a: number, b: number, c: number, d: number) => [number, number, number];
    readonly compactPlacements: (a: number, b: number, c: number, d: number, e: number, f: number) => [number, number, number, number];
    readonly improveFrom: (a: number, b: number) => number;
    readonly maxBalanceRounds: () => number;
    readonly nest: (a: number, b: number, c: number, d: number, e: number) => [number, number, number, number];
    readonly nestsession_beginPass: (a: number, b: number, c: number, d: number, e: number) => [number, number];
    readonly nestsession_block: (a: number, b: number, c: number, d: number, e: number, f: number) => void;
    readonly nestsession_finalize: (a: number, b: number, c: number) => [number, number, number, number];
    readonly nestsession_gridPass: (a: number, b: number, c: number) => [number, number, number, number];
    readonly nestsession_instanceCount: (a: number) => number;
    readonly nestsession_leftover: (a: number, b: number, c: number, d: number, e: number) => [number, number, number, number];
    readonly nestsession_maskCount: (a: number, b: number) => number;
    readonly nestsession_maskOf: (a: number, b: number, c: number, d: number) => [number, number];
    readonly nestsession_nest: (a: number, b: number) => [number, number];
    readonly nestsession_new: (a: number, b: number, c: number, d: number, e: number, f: number) => [number, number, number];
    readonly nestsession_place: (a: number, b: number, c: number, d: number) => [number, number];
    readonly nestsession_planBalanced: (a: number, b: number, c: number) => [number, number, number, number];
    readonly nestsession_planImprove: (a: number, b: number, c: number, d: number, e: number, f: number, g: number) => [number, number, number, number];
    readonly nestsession_planStage1: (a: number) => [number, number];
    readonly nestsession_resolution: (a: number) => number;
    readonly nestsession_rotationsOf: (a: number, b: number) => [number, number];
    readonly nestsession_runPass: (a: number, b: number, c: number, d: number) => [number, number, number, number];
    readonly nestsession_sheetCount: (a: number) => number;
    readonly nestsession_sheetLeftover: (a: number, b: number, c: number, d: number, e: number, f: number, g: number) => [number, number];
    readonly nestsession_stamp: (a: number, b: number, c: number, d: number, e: number, f: number, g: number) => void;
    readonly nestsession_tidy: (a: number, b: number, c: number) => [number, number, number, number];
    readonly __wbindgen_exn_store: (a: number) => void;
    readonly __externref_table_alloc: () => number;
    readonly __wbindgen_externrefs: WebAssembly.Table;
    readonly __wbindgen_malloc: (a: number, b: number) => number;
    readonly __wbindgen_realloc: (a: number, b: number, c: number, d: number) => number;
    readonly __externref_table_dealloc: (a: number) => void;
    readonly __wbindgen_free: (a: number, b: number, c: number) => void;
    readonly __wbindgen_start: () => void;
}

export type SyncInitInput = BufferSource | WebAssembly.Module;

/**
 * Instantiates the given `module`, which can either be bytes or
 * a precompiled `WebAssembly.Module`.
 *
 * @param {{ module: SyncInitInput }} module - Passing `SyncInitInput` directly is deprecated.
 *
 * @returns {InitOutput}
 */
export function initSync(module: { module: SyncInitInput } | SyncInitInput): InitOutput;

/**
 * If `module_or_path` is {RequestInfo} or {URL}, makes a request and
 * for everything else, calls `WebAssembly.instantiate` directly.
 *
 * @param {{ module_or_path: InitInput | Promise<InitInput> }} module_or_path - Passing `InitInput` directly is deprecated.
 *
 * @returns {Promise<InitOutput>}
 */
export default function __wbg_init (module_or_path?: { module_or_path: InitInput | Promise<InitInput> } | InitInput | Promise<InitInput>): Promise<InitOutput>;
