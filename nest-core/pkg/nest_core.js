/* @ts-self-types="./nest_core.d.ts" */

export class NestSession {
    __destroy_into_raw() {
        const ptr = this.__wbg_ptr;
        this.__wbg_ptr = 0;
        NestSessionFinalization.unregister(this);
        return ptr;
    }
    free() {
        const ptr = this.__destroy_into_raw();
        wasm.__wbg_nestsession_free(ptr, 0);
    }
    /**
     * Start a pass: policy is "bl" or "contact", with `pool` sheets open;
     * `fill`: 0 = off, 1 = PassSpec.fill, 2 = fill with PassSpec.stack.
     * @param {string} policy
     * @param {number} pool
     * @param {number} fill
     */
    beginPass(policy, pool, fill) {
        const ptr0 = passStringToWasm0(policy, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.nestsession_beginPass(this.__wbg_ptr, ptr0, len0, pool, fill);
        if (ret[1]) {
            throw takeFromExternrefTable0(ret[0]);
        }
    }
    /**
     * Start tightening a finished nest (a NestResult as JSON) on this
     * session, with `moves` moves in all (squeeze::Squeeze). It replaces any
     * phase in progress and lives in the session: run it with runPhase().
     * `seed` picks the run's random numbers (squeeze::SqueezeConfig::seed);
     * the app starts squeeze::TIGHTEN_RUNS runs, seeds 0 and up, and keeps
     * the best, as squeeze::squeeze_runs() does.
     * @param {string} result_json
     * @param {number} moves
     * @param {number} seed
     */
    beginTighten(result_json, moves, seed) {
        const ptr0 = passStringToWasm0(result_json, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.nestsession_beginTighten(this.__wbg_ptr, ptr0, len0, moves, seed);
        if (ret[1]) {
            throw takeFromExternrefTable0(ret[0]);
        }
    }
    /**
     * Mark a rectangle of pixels as taken.
     * @param {number} sheet
     * @param {number} x0
     * @param {number} y0
     * @param {number} x1
     * @param {number} y1
     */
    block(sheet, x0, y0, x1, y1) {
        wasm.nestsession_block(this.__wbg_ptr, sheet, x0, y0, x1, y1);
    }
    /**
     * Drop the phase in progress, if any.
     */
    endPhase() {
        wasm.nestsession_endPhase(this.__wbg_ptr);
    }
    /**
     * The finished nest from the winning pass, tidied and compacted
     * (driver::finalize): a NestResult as JSON.
     * @param {string} pass_json
     * @returns {string}
     */
    finalize(pass_json) {
        let deferred3_0;
        let deferred3_1;
        try {
            const ptr0 = passStringToWasm0(pass_json, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
            const len0 = WASM_VECTOR_LEN;
            const ret = wasm.nestsession_finalize(this.__wbg_ptr, ptr0, len0);
            var ptr2 = ret[0];
            var len2 = ret[1];
            if (ret[3]) {
                ptr2 = 0; len2 = 0;
                throw takeFromExternrefTable0(ret[2]);
            }
            deferred3_0 = ptr2;
            deferred3_1 = len2;
            return getStringFromWasm0(ptr2, len2);
        } finally {
            wasm.__wbindgen_free(deferred3_0, deferred3_1, 1);
        }
    }
    /**
     * A pass on the pixel grid alone (driver::grid_pass): Placement[] JSON.
     * @param {string} spec_json
     * @returns {string}
     */
    gridPass(spec_json) {
        let deferred3_0;
        let deferred3_1;
        try {
            const ptr0 = passStringToWasm0(spec_json, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
            const len0 = WASM_VECTOR_LEN;
            const ret = wasm.nestsession_gridPass(this.__wbg_ptr, ptr0, len0);
            var ptr2 = ret[0];
            var len2 = ret[1];
            if (ret[3]) {
                ptr2 = 0; len2 = 0;
                throw takeFromExternrefTable0(ret[2]);
            }
            deferred3_0 = ptr2;
            deferred3_1 = len2;
            return getStringFromWasm0(ptr2, len2);
        } finally {
            wasm.__wbindgen_free(deferred3_0, deferred3_1, 1);
        }
    }
    /**
     * @returns {number}
     */
    instanceCount() {
        const ret = wasm.nestsession_instanceCount(this.__wbg_ptr);
        return ret >>> 0;
    }
    /**
     * The reusable leftover of a layout (driver::layout_leftover):
     * placements_json is Placement[], sheets_json SheetInfo[]; Leftover JSON.
     * @param {string} placements_json
     * @param {string} sheets_json
     * @returns {string}
     */
    leftover(placements_json, sheets_json) {
        let deferred4_0;
        let deferred4_1;
        try {
            const ptr0 = passStringToWasm0(placements_json, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
            const len0 = WASM_VECTOR_LEN;
            const ptr1 = passStringToWasm0(sheets_json, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
            const len1 = WASM_VECTOR_LEN;
            const ret = wasm.nestsession_leftover(this.__wbg_ptr, ptr0, len0, ptr1, len1);
            var ptr3 = ret[0];
            var len3 = ret[1];
            if (ret[3]) {
                ptr3 = 0; len3 = 0;
                throw takeFromExternrefTable0(ret[2]);
            }
            deferred4_0 = ptr3;
            deferred4_1 = len3;
            return getStringFromWasm0(ptr3, len3);
        } finally {
            wasm.__wbindgen_free(deferred4_0, deferred4_1, 1);
        }
    }
    /**
     * How many distinct orientations of a part have been rasterized so far.
     * @param {number} part_id
     * @returns {number}
     */
    maskCount(part_id) {
        const ret = wasm.nestsession_maskCount(this.__wbg_ptr, part_id);
        return ret >>> 0;
    }
    /**
     * The mask a placed part was placed with: [mask, offX, offY, wU, hU], or
     * an empty array.
     * @param {number} instance
     * @param {number} theta
     * @param {boolean} mirror
     * @returns {Float64Array}
     */
    maskOf(instance, theta, mirror) {
        const ret = wasm.nestsession_maskOf(this.__wbg_ptr, instance, theta, mirror);
        var v1 = getArrayF64FromWasm0(ret[0], ret[1]).slice();
        wasm.__wbindgen_free(ret[0], ret[1] * 8, 8);
        return v1;
    }
    /**
     * The whole nest on this session: every planned pass, `improve` more
     * layouts, tidy and finalize (driver::nest_in). A NestResult as JSON.
     * @param {number} improve
     * @returns {string}
     */
    nest(improve) {
        let deferred1_0;
        let deferred1_1;
        try {
            const ret = wasm.nestsession_nest(this.__wbg_ptr, improve);
            deferred1_0 = ret[0];
            deferred1_1 = ret[1];
            return getStringFromWasm0(ret[0], ret[1]);
        } finally {
            wasm.__wbindgen_free(deferred1_0, deferred1_1, 1);
        }
    }
    /**
     * parts_json: NestPart[]; opts_json: NestOptions — the exact TS shapes.
     * rotations_json: { partId: degrees[] }, each part's allowed orientations
     * ; parts left out use the rotation
     * steps. "" has the session work them out itself (nest::part_orientations).
     * @param {string} parts_json
     * @param {string} opts_json
     * @param {string} rotations_json
     */
    constructor(parts_json, opts_json, rotations_json) {
        const ptr0 = passStringToWasm0(parts_json, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        const ptr1 = passStringToWasm0(opts_json, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len1 = WASM_VECTOR_LEN;
        const ptr2 = passStringToWasm0(rotations_json, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len2 = WASM_VECTOR_LEN;
        const ret = wasm.nestsession_new(ptr0, len0, ptr1, len1, ptr2, len2);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        this.__wbg_ptr = ret[0];
        NestSessionFinalization.register(this, this.__wbg_ptr, this);
        return this;
    }
    /**
     * The phase's best nest so far, a NestResult as JSON.
     * @returns {string}
     */
    phaseBest() {
        let deferred2_0;
        let deferred2_1;
        try {
            const ret = wasm.nestsession_phaseBest(this.__wbg_ptr);
            var ptr1 = ret[0];
            var len1 = ret[1];
            if (ret[3]) {
                ptr1 = 0; len1 = 0;
                throw takeFromExternrefTable0(ret[2]);
            }
            deferred2_0 = ptr1;
            deferred2_1 = len1;
            return getStringFromWasm0(ptr1, len1);
        } finally {
            wasm.__wbindgen_free(deferred2_0, deferred2_1, 1);
        }
    }
    /**
     * Best free position for an instance (target < 0: no preferred sheet).
     * Returns [sheet, mask, x, y, partId, theta, mirror, offX, offY, wU, hU],
     * or an empty array if the part fits no sheet. Does not stamp.
     * @param {number} instance
     * @param {number} target
     * @param {boolean} overhang
     * @returns {Float64Array}
     */
    place(instance, target, overhang) {
        const ret = wasm.nestsession_place(this.__wbg_ptr, instance, target, overhang);
        var v1 = getArrayF64FromWasm0(ret[0], ret[1]).slice();
        wasm.__wbindgen_free(ret[0], ret[1] * 8, 8);
        return v1;
    }
    /**
     * Passes that deal the parts across sheets, planned from the best
     * PassResult so far (driver::plan_balanced).
     * @param {string} best_json
     * @returns {string}
     */
    planBalanced(best_json) {
        let deferred3_0;
        let deferred3_1;
        try {
            const ptr0 = passStringToWasm0(best_json, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
            const len0 = WASM_VECTOR_LEN;
            const ret = wasm.nestsession_planBalanced(this.__wbg_ptr, ptr0, len0);
            var ptr2 = ret[0];
            var len2 = ret[1];
            if (ret[3]) {
                ptr2 = 0; len2 = 0;
                throw takeFromExternrefTable0(ret[2]);
            }
            deferred3_0 = ptr2;
            deferred3_1 = len2;
            return getStringFromWasm0(ptr2, len2);
        } finally {
            wasm.__wbindgen_free(deferred3_0, deferred3_1, 1);
        }
    }
    /**
     * `count` more layouts to try from number `start` on; `from_json`: the
     * spec of the best pass to climb from, or "" for random orders
     * (driver::plan_improve).
     * @param {string} best_json
     * @param {number} start
     * @param {number} count
     * @param {string} from_json
     * @returns {string}
     */
    planImprove(best_json, start, count, from_json) {
        let deferred4_0;
        let deferred4_1;
        try {
            const ptr0 = passStringToWasm0(best_json, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
            const len0 = WASM_VECTOR_LEN;
            const ptr1 = passStringToWasm0(from_json, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
            const len1 = WASM_VECTOR_LEN;
            const ret = wasm.nestsession_planImprove(this.__wbg_ptr, ptr0, len0, start, count, ptr1, len1);
            var ptr3 = ret[0];
            var len3 = ret[1];
            if (ret[3]) {
                ptr3 = 0; len3 = 0;
                throw takeFromExternrefTable0(ret[2]);
            }
            deferred4_0 = ptr3;
            deferred4_1 = len3;
            return getStringFromWasm0(ptr3, len3);
        } finally {
            wasm.__wbindgen_free(deferred4_0, deferred4_1, 1);
        }
    }
    /**
     * The planned first passes, as PassSpec[] JSON (driver::plan_stage1).
     * @returns {string}
     */
    planStage1() {
        let deferred1_0;
        let deferred1_1;
        try {
            const ret = wasm.nestsession_planStage1(this.__wbg_ptr);
            deferred1_0 = ret[0];
            deferred1_1 = ret[1];
            return getStringFromWasm0(ret[0], ret[1]);
        } finally {
            wasm.__wbindgen_free(deferred1_0, deferred1_1, 1);
        }
    }
    /**
     * The grid resolution in use, in drawing units per pixel.
     * @returns {number}
     */
    resolution() {
        const ret = wasm.nestsession_resolution(this.__wbg_ptr);
        return ret;
    }
    /**
     * The orientations a part may take, in degrees.
     * @param {number} part_id
     * @returns {Float64Array}
     */
    rotationsOf(part_id) {
        const ret = wasm.nestsession_rotationsOf(this.__wbg_ptr, part_id);
        var v1 = getArrayF64FromWasm0(ret[0], ret[1]).slice();
        wasm.__wbindgen_free(ret[0], ret[1] * 8, 8);
        return v1;
    }
    /**
     * Run one pass (driver::run_pass): spec_json is a PassSpec, the result a
     * PassResult as JSON. `progress`, if given, is called with (done, total).
     * @param {string} spec_json
     * @param {Function | null} [progress]
     * @returns {string}
     */
    runPass(spec_json, progress) {
        let deferred3_0;
        let deferred3_1;
        try {
            const ptr0 = passStringToWasm0(spec_json, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
            const len0 = WASM_VECTOR_LEN;
            const ret = wasm.nestsession_runPass(this.__wbg_ptr, ptr0, len0, isLikeNone(progress) ? 0 : addToExternrefTable0(progress));
            var ptr2 = ret[0];
            var len2 = ret[1];
            if (ret[3]) {
                ptr2 = 0; len2 = 0;
                throw takeFromExternrefTable0(ret[2]);
            }
            deferred3_0 = ptr2;
            deferred3_1 = len2;
            return getStringFromWasm0(ptr2, len2);
        } finally {
            wasm.__wbindgen_free(deferred3_0, deferred3_1, 1);
        }
    }
    /**
     * Up to `work` more units of the phase in progress. JSON { done, total,
     * finished, better }: work done and the budget, whether it is finished,
     * and whether its best nest changed in this chunk (read it with
     * phaseBest()).
     * @param {number} work
     * @returns {string}
     */
    runPhase(work) {
        let deferred2_0;
        let deferred2_1;
        try {
            const ret = wasm.nestsession_runPhase(this.__wbg_ptr, work);
            var ptr1 = ret[0];
            var len1 = ret[1];
            if (ret[3]) {
                ptr1 = 0; len1 = 0;
                throw takeFromExternrefTable0(ret[2]);
            }
            deferred2_0 = ptr1;
            deferred2_1 = len1;
            return getStringFromWasm0(ptr1, len1);
        } finally {
            wasm.__wbindgen_free(deferred2_0, deferred2_1, 1);
        }
    }
    /**
     * @returns {number}
     */
    sheetCount() {
        const ret = wasm.nestsession_sheetCount(this.__wbg_ptr);
        return ret >>> 0;
    }
    /**
     * The leftover pieces of one sheet, [x, y, w, h, weight] each; placements
     * are [part id, mirrored, cos, sin, tx, ty] each (RasterEngine.sheetLeftover).
     * @param {Float64Array} placements
     * @param {number} w
     * @param {number} h
     * @param {number} min_share
     * @param {number} min_width
     * @returns {Float64Array}
     */
    sheetLeftover(placements, w, h, min_share, min_width) {
        const ptr0 = passArrayF64ToWasm0(placements, wasm.__wbindgen_malloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.nestsession_sheetLeftover(this.__wbg_ptr, ptr0, len0, w, h, min_share, min_width);
        var v2 = getArrayF64FromWasm0(ret[0], ret[1]).slice();
        wasm.__wbindgen_free(ret[0], ret[1] * 8, 8);
        return v2;
    }
    /**
     * Mark a placed part as occupied.
     * @param {number} sheet
     * @param {number} mask
     * @param {number} x
     * @param {number} y
     * @param {boolean} span_x
     * @param {boolean} span_y
     */
    stamp(sheet, mask, x, y, span_x, span_y) {
        wasm.nestsession_stamp(this.__wbg_ptr, sheet, mask, x, y, span_x, span_y);
    }
    /**
     * A pass with its small parts moved out of the offcuts
     * (driver::tidy_small_parts): PassResult JSON, or "" if nothing came of it.
     * @param {string} pass_json
     * @returns {string}
     */
    tidy(pass_json) {
        let deferred3_0;
        let deferred3_1;
        try {
            const ptr0 = passStringToWasm0(pass_json, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
            const len0 = WASM_VECTOR_LEN;
            const ret = wasm.nestsession_tidy(this.__wbg_ptr, ptr0, len0);
            var ptr2 = ret[0];
            var len2 = ret[1];
            if (ret[3]) {
                ptr2 = 0; len2 = 0;
                throw takeFromExternrefTable0(ret[2]);
            }
            deferred3_0 = ptr2;
            deferred3_1 = len2;
            return getStringFromWasm0(ptr2, len2);
        } finally {
            wasm.__wbindgen_free(deferred3_0, deferred3_1, 1);
        }
    }
    /**
     * The default budget of tightening for this finished nest, in moves
     * (squeeze::tighten_moves). result_json: a NestResult.
     * @param {string} result_json
     * @returns {number}
     */
    tightenMoves(result_json) {
        const ptr0 = passStringToWasm0(result_json, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.nestsession_tightenMoves(this.__wbg_ptr, ptr0, len0);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        return ret[0];
    }
    /**
     * Whether the app's "automatic" setting tightens this finished nest
     * (squeeze::tighten_recommended). result_json: a NestResult.
     * @param {string} result_json
     * @returns {boolean}
     */
    tightenRecommended(result_json) {
        const ptr0 = passStringToWasm0(result_json, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.nestsession_tightenRecommended(this.__wbg_ptr, ptr0, len0);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        return ret[0] !== 0;
    }
    /**
     * How many tightening runs the app makes (squeeze::TIGHTEN_RUNS).
     * @returns {number}
     */
    static tightenRuns() {
        const ret = wasm.nestsession_tightenRuns();
        return ret >>> 0;
    }
}
if (Symbol.dispose) NestSession.prototype[Symbol.dispose] = NestSession.prototype.free;

/**
 * Whether pass `a` is better than pass `b` (driver::better_pass); both PassResult JSON.
 * @param {string} a_json
 * @param {string} b_json
 * @returns {boolean}
 */
export function betterPass(a_json, b_json) {
    const ptr0 = passStringToWasm0(a_json, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
    const len0 = WASM_VECTOR_LEN;
    const ptr1 = passStringToWasm0(b_json, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
    const len1 = WASM_VECTOR_LEN;
    const ret = wasm.betterPass(ptr0, len0, ptr1, len1);
    if (ret[2]) {
        throw takeFromExternrefTable0(ret[1]);
    }
    return ret[0] !== 0;
}

/**
 * Slide every placed part down and left on its exact outline until it is
 * `gap` from a neighbour or at the margin (compact.rs). parts_json:
 * NestPart[], placements_json: Placement[]. Returns the moved placements and,
 * per sheet, the far corner of what is on it, as JSON:
 * { placements, extents: [{ maxX, maxY }] }.
 * @param {string} parts_json
 * @param {string} placements_json
 * @param {number} margin
 * @param {number} gap
 * @returns {string}
 */
export function compactPlacements(parts_json, placements_json, margin, gap) {
    let deferred4_0;
    let deferred4_1;
    try {
        const ptr0 = passStringToWasm0(parts_json, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        const ptr1 = passStringToWasm0(placements_json, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len1 = WASM_VECTOR_LEN;
        const ret = wasm.compactPlacements(ptr0, len0, ptr1, len1, margin, gap);
        var ptr3 = ret[0];
        var len3 = ret[1];
        if (ret[3]) {
            ptr3 = 0; len3 = 0;
            throw takeFromExternrefTable0(ret[2]);
        }
        deferred4_0 = ptr3;
        deferred4_1 = len3;
        return getStringFromWasm0(ptr3, len3);
    } finally {
        wasm.__wbindgen_free(deferred4_0, deferred4_1, 1);
    }
}

/**
 * How many improvement layouts are planned at a time (driver::IMPROVE_BATCH).
 * @returns {number}
 */
export function improveBatch() {
    const ret = wasm.improveBatch();
    return ret >>> 0;
}

/**
 * Whether improvement layout number `start` of `attempts` climbs from the
 * best pass so far (driver::improve_from).
 * @param {number} start
 * @param {number} attempts
 * @returns {boolean}
 */
export function improveFrom(start, attempts) {
    const ret = wasm.improveFrom(start, attempts);
    return ret !== 0;
}

/**
 * How many balanced rounds follow the first passes at most (driver::MAX_BALANCE_ROUNDS).
 * @returns {number}
 */
export function maxBalanceRounds() {
    const ret = wasm.maxBalanceRounds();
    return ret >>> 0;
}

/**
 * Nest parts in one call (driver::nest): parts_json is NestPart[], opts_json
 * NestOptions, `improve` the number of extra layouts to try after the planned
 * passes. Returns a NestResult as JSON.
 * @param {string} parts_json
 * @param {string} opts_json
 * @param {number} improve
 * @returns {string}
 */
export function nest(parts_json, opts_json, improve) {
    let deferred4_0;
    let deferred4_1;
    try {
        const ptr0 = passStringToWasm0(parts_json, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        const ptr1 = passStringToWasm0(opts_json, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len1 = WASM_VECTOR_LEN;
        const ret = wasm.nest(ptr0, len0, ptr1, len1, improve);
        var ptr3 = ret[0];
        var len3 = ret[1];
        if (ret[3]) {
            ptr3 = 0; len3 = 0;
            throw takeFromExternrefTable0(ret[2]);
        }
        deferred4_0 = ptr3;
        deferred4_1 = len3;
        return getStringFromWasm0(ptr3, len3);
    } finally {
        wasm.__wbindgen_free(deferred4_0, deferred4_1, 1);
    }
}
function __wbg_get_imports() {
    const import0 = {
        __proto__: null,
        __wbg_Error_92b29b0548f8b746: function(arg0, arg1) {
            const ret = Error(getStringFromWasm0(arg0, arg1));
            return ret;
        },
        __wbg___wbindgen_throw_344f42d3211c4765: function(arg0, arg1) {
            throw new Error(getStringFromWasm0(arg0, arg1));
        },
        __wbg_call_e3b662382210db98: function() { return handleError(function (arg0, arg1, arg2, arg3) {
            const ret = arg0.call(arg1, arg2, arg3);
            return ret;
        }, arguments); },
        __wbindgen_cast_0000000000000001: function(arg0) {
            // Cast intrinsic for `F64 -> Externref`.
            const ret = arg0;
            return ret;
        },
        __wbindgen_init_externref_table: function() {
            const table = wasm.__wbindgen_externrefs;
            const offset = table.grow(4);
            table.set(0, undefined);
            table.set(offset + 0, undefined);
            table.set(offset + 1, null);
            table.set(offset + 2, true);
            table.set(offset + 3, false);
        },
    };
    return {
        __proto__: null,
        "./nest_core_bg.js": import0,
    };
}

const NestSessionFinalization = (typeof FinalizationRegistry === 'undefined')
    ? { register: () => {}, unregister: () => {} }
    : new FinalizationRegistry(ptr => wasm.__wbg_nestsession_free(ptr, 1));

function addToExternrefTable0(obj) {
    const idx = wasm.__externref_table_alloc();
    wasm.__wbindgen_externrefs.set(idx, obj);
    return idx;
}

function getArrayF64FromWasm0(ptr, len) {
    ptr = ptr >>> 0;
    return getFloat64ArrayMemory0().subarray(ptr / 8, ptr / 8 + len);
}

let cachedFloat64ArrayMemory0 = null;
function getFloat64ArrayMemory0() {
    if (cachedFloat64ArrayMemory0 === null || cachedFloat64ArrayMemory0.byteLength === 0) {
        cachedFloat64ArrayMemory0 = new Float64Array(wasm.memory.buffer);
    }
    return cachedFloat64ArrayMemory0;
}

function getStringFromWasm0(ptr, len) {
    return decodeText(ptr >>> 0, len);
}

let cachedUint8ArrayMemory0 = null;
function getUint8ArrayMemory0() {
    if (cachedUint8ArrayMemory0 === null || cachedUint8ArrayMemory0.byteLength === 0) {
        cachedUint8ArrayMemory0 = new Uint8Array(wasm.memory.buffer);
    }
    return cachedUint8ArrayMemory0;
}

function handleError(f, args) {
    try {
        return f.apply(this, args);
    } catch (e) {
        const idx = addToExternrefTable0(e);
        wasm.__wbindgen_exn_store(idx);
    }
}

function isLikeNone(x) {
    return x === undefined || x === null;
}

function passArrayF64ToWasm0(arg, malloc) {
    const ptr = malloc(arg.length * 8, 8) >>> 0;
    getFloat64ArrayMemory0().set(arg, ptr / 8);
    WASM_VECTOR_LEN = arg.length;
    return ptr;
}

function passStringToWasm0(arg, malloc, realloc) {
    if (realloc === undefined) {
        const buf = cachedTextEncoder.encode(arg);
        const ptr = malloc(buf.length, 1) >>> 0;
        getUint8ArrayMemory0().subarray(ptr, ptr + buf.length).set(buf);
        WASM_VECTOR_LEN = buf.length;
        return ptr;
    }

    let len = arg.length;
    let ptr = malloc(len, 1) >>> 0;

    const mem = getUint8ArrayMemory0();

    let offset = 0;

    for (; offset < len; offset++) {
        const code = arg.charCodeAt(offset);
        if (code > 0x7F) break;
        mem[ptr + offset] = code;
    }
    if (offset !== len) {
        if (offset !== 0) {
            arg = arg.slice(offset);
        }
        ptr = realloc(ptr, len, len = offset + arg.length * 3, 1) >>> 0;
        const view = getUint8ArrayMemory0().subarray(ptr + offset, ptr + len);
        const ret = cachedTextEncoder.encodeInto(arg, view);

        offset += ret.written;
        ptr = realloc(ptr, len, offset, 1) >>> 0;
    }

    WASM_VECTOR_LEN = offset;
    return ptr;
}

function takeFromExternrefTable0(idx) {
    const value = wasm.__wbindgen_externrefs.get(idx);
    wasm.__externref_table_dealloc(idx);
    return value;
}

let cachedTextDecoder = new TextDecoder('utf-8', { ignoreBOM: true, fatal: true });
cachedTextDecoder.decode();
const MAX_SAFARI_DECODE_BYTES = 2146435072;
let numBytesDecoded = 0;
function decodeText(ptr, len) {
    numBytesDecoded += len;
    if (numBytesDecoded >= MAX_SAFARI_DECODE_BYTES) {
        cachedTextDecoder = new TextDecoder('utf-8', { ignoreBOM: true, fatal: true });
        cachedTextDecoder.decode();
        numBytesDecoded = len;
    }
    return cachedTextDecoder.decode(getUint8ArrayMemory0().subarray(ptr, ptr + len));
}

const cachedTextEncoder = new TextEncoder();

if (!('encodeInto' in cachedTextEncoder)) {
    cachedTextEncoder.encodeInto = function (arg, view) {
        const buf = cachedTextEncoder.encode(arg);
        view.set(buf);
        return {
            read: arg.length,
            written: buf.length
        };
    };
}

let WASM_VECTOR_LEN = 0;

let wasmModule, wasmInstance, wasm;
function __wbg_finalize_init(instance, module) {
    wasmInstance = instance;
    wasm = instance.exports;
    wasmModule = module;
    cachedFloat64ArrayMemory0 = null;
    cachedUint8ArrayMemory0 = null;
    wasm.__wbindgen_start();
    return wasm;
}

async function __wbg_load(module, imports) {
    if (typeof Response === 'function' && module instanceof Response) {
        if (typeof WebAssembly.instantiateStreaming === 'function') {
            try {
                return await WebAssembly.instantiateStreaming(module, imports);
            } catch (e) {
                const validResponse = module.ok && expectedResponseType(module.type);

                if (validResponse && module.headers.get('Content-Type') !== 'application/wasm') {
                    console.warn("`WebAssembly.instantiateStreaming` failed because your server does not serve Wasm with `application/wasm` MIME type. Falling back to `WebAssembly.instantiate` which is slower. Original error:\n", e);

                } else { throw e; }
            }
        }

        const bytes = await module.arrayBuffer();
        return await WebAssembly.instantiate(bytes, imports);
    } else {
        const instance = await WebAssembly.instantiate(module, imports);

        if (instance instanceof WebAssembly.Instance) {
            return { instance, module };
        } else {
            return instance;
        }
    }

    function expectedResponseType(type) {
        switch (type) {
            case 'basic': case 'cors': case 'default': return true;
        }
        return false;
    }
}

function initSync(module) {
    if (wasm !== undefined) return wasm;


    if (module !== undefined) {
        if (Object.getPrototypeOf(module) === Object.prototype) {
            ({module} = module)
        } else {
            console.warn('using deprecated parameters for `initSync()`; pass a single object instead')
        }
    }

    const imports = __wbg_get_imports();
    if (!(module instanceof WebAssembly.Module)) {
        module = new WebAssembly.Module(module);
    }
    const instance = new WebAssembly.Instance(module, imports);
    return __wbg_finalize_init(instance, module);
}

async function __wbg_init(module_or_path) {
    if (wasm !== undefined) return wasm;


    if (module_or_path !== undefined) {
        if (Object.getPrototypeOf(module_or_path) === Object.prototype) {
            ({module_or_path} = module_or_path)
        } else {
            console.warn('using deprecated parameters for the initialization function; pass a single object instead')
        }
    }

    if (module_or_path === undefined) {
        module_or_path = new URL('nest_core_bg.wasm', import.meta.url);
    }
    const imports = __wbg_get_imports();

    if (typeof module_or_path === 'string' || (typeof Request === 'function' && module_or_path instanceof Request) || (typeof URL === 'function' && module_or_path instanceof URL)) {
        module_or_path = fetch(module_or_path);
    }

    const { instance, module } = await __wbg_load(await module_or_path, imports);

    return __wbg_finalize_init(instance, module);
}

export { initSync, __wbg_init as default };
