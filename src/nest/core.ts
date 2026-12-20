// The nesting engine, as the app sees it: a thin typed layer over the Rust
// core (nest-core, compiled to WebAssembly). Nothing is computed here; every
// function hands its arguments to the crate as JSON and parses what comes
// back. The types are the JSON shapes the crate reads and writes.
//
// Load the module once before anything else: `await initCore({ module_or_path })`
// in the browser or a worker, initCoreSync({ module: bytes }) elsewhere.

import initCore, {
  NestSession,
  betterPass as coreBetterPass,
  compactPlacements as coreCompact,
  improveFrom as coreImproveFrom,
  initSync as initCoreSync,
  maxBalanceRounds as coreMaxBalanceRounds,
  improveBatch as coreImproveBatch,
  nest as coreNest,
} from '../../nest-core/pkg/nest_core'
import type { Pt } from '../geom'

export { initCore, initCoreSync }

export interface NestPart {
  id: number
  /** Closed outlines: the outer one and any holes. */
  rings: Pt[][]
  /** Open polylines that travel with the part. */
  opens: Pt[][]
  width: number
  height: number
  area: number
  /** Copies to nest. */
  count: number
}

export interface NestOptions {
  /** Minimum distance between parts (0 = parts may touch / share cut lines). */
  gap: number
  /** Clearance from sheet edges. */
  margin: number
  /** Grid resolution in drawing units per pixel; null = auto. */
  resolution: number | null
  /** Sheet width incl. margins; null = auto (aim for a compact, roughly square nest). */
  sheetWidth: number | null
  /** Optional workpiece height limit — parts overflow onto additional sheets. */
  sheetHeight: number | null
  /** Allowed rotation step in degrees (0 = no rotation). */
  rotationStep: number
  /** Also try mirrored placements. */
  mirror: boolean
  /** Use the rotation steps only: do not add a squared-up orientation for
   * parts drawn askew. Default false. */
  exactRotations?: boolean
  /**
   * The smallest leftover worth keeping, as a share of the stock (a sheet; or,
   * without a fixed sheet, the nest's bounding box). Smaller free pieces are
   * scrap and count for nothing. Default 0.03.
   */
  minOffcut?: number
  /**
   * The narrowest leftover worth keeping, as a share of the stock's short
   * side: a thinner piece is scrap however long it is, and one a little wider
   * counts only in part. Default 0.1.
   */
  minOffcutWidth?: number
  /**
   * How leftover pieces compare: 'larger' (default) = fewer, larger pieces,
   * even at some loss in total; 'total' = the most leftover in total;
   * 'balanced' = in between.
   */
  offcuts?: 'larger' | 'balanced' | 'total'
  /**
   * With gap 0, what decides between layouts that place the same parts on the
   * same stock: 'shared' (default) = the most shared cut line first, then the
   * most reusable leftover; 'leftover' = the other way round. With a gap,
   * nothing is shared and only the leftover counts.
   */
  prefer?: 'shared' | 'leftover'
  /**
   * Strips only, off by default: after the search, this many moves of
   * push-apart (nest-core/src/squeeze.rs), a slow mode that lets parts
   * overlap to shorten the strip further. The app calls it "Tighten the
   * nest" and runs it in chunks with beginTighten() instead; nest() with
   * this set and squeezeRuns at tightenRuns() gives the same nest.
   */
  squeeze?: number
  /** With `squeeze`: that many runs, seeds 0 and up, keeping the best. Default 1. */
  squeezeRuns?: number
}

export interface Placement {
  partId: number
  sheet: number
  /** Rotation in radians. Sheet-local world = R(theta) * Mirror(local) + (tx, ty). */
  theta: number
  mirror: boolean
  tx: number
  ty: number
}

export interface SheetInfo {
  usedW: number
  usedH: number
  placed: number
}

/** A rectangle of free stock worth keeping, in sheet units. */
export interface LeftoverPiece {
  sheet: number
  x: number
  y: number
  w: number
  h: number
  /** 0..1: how much of its area counts, given how narrow it is. */
  weight: number
}

export interface Leftover {
  pieces: LeftoverPiece[]
  /** Sum of the pieces' areas. */
  area: number
  /** Sum of the pieces' areas times their weights: what the leftover is worth. */
  worth: number
  /** What layouts are ranked by. */
  score: number
}

export interface NestResult {
  placements: Placement[]
  sheets: SheetInfo[]
  sheetW: number
  sheetH: number | null
  resolution: number
  utilization: number
  /** Part ids that could not be placed at all (too big for the sheet). */
  failures: number[]
  /** The free stock worth keeping, windows in parts included. */
  leftover: Leftover
  /** Gap 0: total length of cut line parts share; null with a gap. */
  sharedCut: number | null
}

/** One greedy placement pass: an instance order, a position policy, and
 * optionally a per-instance target sheet (see PassSpec in nest-core). */
export interface PassSpec {
  order: number[]
  /** 'bl' = lowest-left position; 'contact' = the orientation that touches most. */
  policy: 'bl' | 'contact'
  /** Target sheet for each order entry; fallback is any sheet. */
  assign?: number[]
  /** Slide each part into its exact position as soon as it is placed. */
  settle?: boolean | null
  /** Prefer a position inside what the sheet already uses. */
  fill?: boolean | null
  /** With `fill`: also consider stacking squarely on what is there. */
  stack?: boolean | null
  /** Between orientations that fit a spot equally well, take the one with the
   * part's weight lower, then further left, instead of the first listed. */
  level?: boolean | null
}

/** Outcome of one pass: enough to compare passes and to build the final
 * NestResult from the winner. */
export interface PassResult {
  placements: Placement[]
  sheets: SheetInfo[]
  placedArea: number
  stockArea: number
  usedArea: number
  leftoverScore: number
  sharedCut: number
  sharedFirst: boolean
  /** With sharedFirst: what a stock short side of shared cut line is worth in leftover score. */
  sharedWorth: number
  failures: number[]
  spanArea: number
  settle: boolean
  fill: boolean
  stack: boolean
  level: boolean
}

export type ProgressFn = (done: number, total: number) => void

/**
 * One nest in the making: the crate's context for (parts, options), against
 * which passes are planned and run. Every thread builds its own from the same
 * input; a pass gives the same result on any of them. Call free() when done.
 */
export interface NestContext {
  readonly session: NestSession
  readonly opts: NestOptions
  /** Copies to place in all. */
  readonly instanceCount: number
  /** The grid resolution in use, in drawing units per pixel. */
  readonly res: number
  free(): void
}

/** Build the context for a nest; null when there is nothing to place. */
export function createNestContext(parts: NestPart[], opts: NestOptions): NestContext | null {
  if (!parts.some((p) => p.count > 0 && (p.rings.length > 0 || p.opens.length > 0))) return null
  const session = new NestSession(JSON.stringify(parts), JSON.stringify(opts), '')
  let freed = false
  return {
    session,
    opts,
    instanceCount: session.instanceCount(),
    res: session.resolution(),
    free() {
      if (!freed) session.free()
      freed = true
    },
  }
}

/** The planned first passes. */
export function planStage1(ctx: NestContext): PassSpec[] {
  return JSON.parse(ctx.session.planStage1()) as PassSpec[]
}

/** Passes that deal the parts across sheets, planned from the best result so far. */
export function planBalanced(ctx: NestContext, best: PassResult): PassSpec[] {
  return JSON.parse(ctx.session.planBalanced(JSON.stringify(best))) as PassSpec[]
}

/**
 * `count` more layouts to try, from number `start` on. With `from`, the spec
 * of the best pass so far, they are small changes to its order; without,
 * random reorderings of biggest-first. improveFrom() says when to use which.
 */
export function planImprove(ctx: NestContext, best: PassResult, start: number, count: number, from: PassSpec | null = null): PassSpec[] {
  return JSON.parse(ctx.session.planImprove(JSON.stringify(best), start, count, from ? JSON.stringify(from) : '')) as PassSpec[]
}

/** Whether layout number `start` of `attempts` climbs from the best pass so far. */
export function improveFrom(start: number, attempts: number): boolean {
  return coreImproveFrom(start, attempts)
}

/** How many improvement layouts are planned at a time, each batch from the best so far (driver::IMPROVE_BATCH). */
export function improveBatch(): number {
  return coreImproveBatch()
}

/** How often the balanced stage is repeated at most, each time from a result that saved a sheet. */
export function maxBalanceRounds(): number {
  return coreMaxBalanceRounds()
}

/** Run one pass: grid search, exact positioning, scoring. */
export function runPassSpec(ctx: NestContext, spec: PassSpec, onProgress?: ProgressFn): PassResult {
  return JSON.parse(ctx.session.runPass(JSON.stringify(spec), onProgress)) as PassResult
}

/**
 * Whether the app's "automatic" tightening setting tightens this finished
 * nest: a strip left loosely packed, of not too many different parts. Decided
 * in the crate (squeeze::tighten_recommended).
 */
export function tightenRecommended(ctx: NestContext, result: NestResult): boolean {
  return ctx.session.tightenRecommended(JSON.stringify(result))
}

/**
 * The default amount of tightening for this finished nest, in moves: a fixed
 * amount of work shared out over the orientations its parts can take
 * (squeeze::tighten_moves).
 */
export function tightenMoves(ctx: NestContext, result: NestResult): number {
  return ctx.session.tightenMoves(JSON.stringify(result))
}

/** Where a sequential phase has got to, after a chunk of it. */
export interface PhaseProgress {
  /** Work done and the budget, in the phase's unit (moves, for tightening). */
  done: number
  total: number
  finished: boolean
  /** The phase's best nest changed in this chunk: read it with phaseBest(). */
  better: boolean
}

/**
 * How many tightening runs the app makes of a nest, each with its own seed and
 * the full budget, keeping the best (squeeze::TIGHTEN_RUNS). Fixed, so that a
 * job gives the same nest on any machine.
 */
export function tightenRuns(): number {
  return NestSession.tightenRuns()
}

/**
 * Start tightening a finished nest (push-apart: strips only; anything else is
 * finished at once and left as it is) with `moves` moves in all and random
 * numbers from `seed`. The phase lives in this context: run every chunk on the
 * same one. The nest does not depend on how it is chunked, nor on which
 * context of the same parts and options runs it.
 */
export function beginTighten(ctx: NestContext, result: NestResult, moves: number, seed: number): void {
  ctx.session.beginTighten(JSON.stringify(result), moves, seed)
}

/** Up to `work` more units of the phase in progress. */
export function runPhase(ctx: NestContext, work: number): PhaseProgress {
  return JSON.parse(ctx.session.runPhase(work)) as PhaseProgress
}

/** The phase's best nest so far: the nest it started from until it finds a better one. */
export function phaseBest(ctx: NestContext): NestResult {
  return JSON.parse(ctx.session.phaseBest()) as NestResult
}

/** Drop the phase in progress, if any. */
export function endPhase(ctx: NestContext): void {
  ctx.session.endPhase()
}

/** A pass on the pixel grid alone: every part where the grid search puts it. */
export function gridPass(ctx: NestContext, spec: PassSpec): Placement[] {
  return JSON.parse(ctx.session.gridPass(JSON.stringify(spec))) as Placement[]
}

/** Whether pass `a` is better than pass `b`, by the README's optimization goal. Ties keep `b`. */
export function betterPass(a: PassResult, b: PassResult): boolean {
  return coreBetterPass(JSON.stringify(a), JSON.stringify(b))
}

/** The pass with its small parts moved out of the offcuts; the pass itself if nothing came of it. */
export function tidySmallParts(ctx: NestContext, pass: PassResult): PassResult {
  const tidied = ctx.session.tidy(JSON.stringify(pass))
  return tidied ? (JSON.parse(tidied) as PassResult) : pass
}

/** The finished nest from the winning pass: tidied, compacted, measured. */
export function finalizeNest(ctx: NestContext, best: PassResult): NestResult {
  return JSON.parse(ctx.session.finalize(JSON.stringify(best))) as NestResult
}

/** The reusable leftover of a layout, by the options' rules. */
export function layoutLeftover(ctx: NestContext, placements: Placement[], sheets: SheetInfo[]): Leftover {
  return JSON.parse(ctx.session.leftover(JSON.stringify(placements), JSON.stringify(sheets))) as Leftover
}

/**
 * Nest in one call: every planned pass, `improve` more layouts, tidy and
 * finalize, one pass after the other. The app runs the same stages on a
 * worker pool instead (see main.ts); the result is the same.
 */
export function nest(parts: NestPart[], opts: NestOptions, improve = 0): NestResult {
  return JSON.parse(coreNest(JSON.stringify(parts), JSON.stringify(opts), improve)) as NestResult
}

export interface CompactResult {
  /** Same order as the input placements, with tx/ty moved. */
  placements: Placement[]
  /** Per sheet: the far corner of the bounding box of everything on it. */
  extents: { maxX: number; maxY: number }[]
}

/**
 * Slide every placed part down and left on its exact outline until it is
 * `gap` from a neighbour (touching it, for gap 0) or reaches the margin.
 */
export function compactPlacements(parts: NestPart[], placements: Placement[], margin: number, gap = 0): CompactResult {
  return JSON.parse(coreCompact(JSON.stringify(parts), JSON.stringify(placements), margin, gap)) as CompactResult
}
