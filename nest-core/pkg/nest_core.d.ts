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
    instanceCount(): number;
    /**
     * The mask a placed part was placed with: [mask, offX, offY, wU, hU], or
     * an empty array (RasterEngine.maskOf in nester.ts).
     */
    maskOf(instance: number, theta: number, mirror: boolean): Float64Array;
    /**
     * parts_json: NestPart[]; opts_json: NestOptions — the exact TS shapes.
     * rotations_json: { partId: degrees[] }, each part's allowed orientations
     * (rotationsJson() in wasm-raster.ts); parts left out use the rotation steps.
     */
    constructor(parts_json: string, opts_json: string, rotations_json: string);
    /**
     * Best free position for an instance (target < 0: no preferred sheet).
     * Returns [sheet, mask, x, y, partId, theta, mirror, offX, offY, wU, hU],
     * or an empty array if the part fits no sheet. Does not stamp.
     */
    place(instance: number, target: number, overhang: boolean): Float64Array;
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
}

export type InitInput = RequestInfo | URL | Response | BufferSource | WebAssembly.Module;

export interface InitOutput {
    readonly memory: WebAssembly.Memory;
    readonly __wbg_nestsession_free: (a: number, b: number) => void;
    readonly nestsession_beginPass: (a: number, b: number, c: number, d: number, e: number) => [number, number];
    readonly nestsession_block: (a: number, b: number, c: number, d: number, e: number, f: number) => void;
    readonly nestsession_instanceCount: (a: number) => number;
    readonly nestsession_maskOf: (a: number, b: number, c: number, d: number) => [number, number];
    readonly nestsession_new: (a: number, b: number, c: number, d: number, e: number, f: number) => [number, number, number];
    readonly nestsession_place: (a: number, b: number, c: number, d: number) => [number, number];
    readonly nestsession_sheetCount: (a: number) => number;
    readonly nestsession_sheetLeftover: (a: number, b: number, c: number, d: number, e: number, f: number, g: number) => [number, number];
    readonly nestsession_stamp: (a: number, b: number, c: number, d: number, e: number, f: number, g: number) => void;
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
